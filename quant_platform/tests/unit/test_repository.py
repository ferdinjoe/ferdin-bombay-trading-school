"""Storage: the repository is the only module that writes SQL, so it is where provenance is proved.

Every test runs against a real SQLite file in a temp directory. A mocked database would only prove
that the mock agrees with itself.
"""
from __future__ import annotations

import sqlite3
import tempfile
import unittest
from datetime import date, datetime, timezone
from pathlib import Path

from app.config.settings import PathSettings
from app.core.errors import StorageError
from database import db, repository
from ingestion.models import (
    Bar,
    BarBatch,
    CorporateAction,
    FundamentalFact,
    FxRate,
    Instrument,
    InstrumentType,
    UniverseRow,
)
from ingestion.validators import Issue

TODAY = date(2026, 11, 17)


def make_instrument(symbol: str = "RELIANCE", exchange: str = "NSE", **kw) -> Instrument:
    fields = dict(market="IN", exchange=exchange, symbol=symbol, provider_symbol=f"{symbol}.NS",
                  currency="INR", name="Reliance Industries", timezone="Asia/Kolkata",
                  instrument_type=InstrumentType.EQUITY)
    fields.update(kw)
    return Instrument(**fields)


def make_batch(instrument: Instrument, days=(10, 11, 12, 13), provider="yahoo") -> BarBatch:
    bars = [
        Bar(instrument_id=instrument.id, interval="1d", session_date=date(2026, 11, day),
            close=100.0 + day, open=100.0 + day, high=101.0 + day, low=99.0 + day,
            adj_close=99.0 + day, volume=1000.0 + day, currency="INR", provider=provider)
        for day in days
    ]
    return BarBatch(instrument=instrument, provider=provider, interval="1d", bars=bars)


class RepositoryTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "test.sqlite3"
        self.connection = db.connect(self.path)
        db.migrate(self.connection)

    def tearDown(self):
        self.connection.close()

    def rows(self, sql, params=()):
        return self.connection.execute(sql, params).fetchall()


class MigrationTests(RepositoryTestCase):
    def test_every_table_exists_after_one_migrate(self):
        counts = db.table_counts(self.connection)
        for table in ("instrument", "bar", "universe_member", "raw_response", "fundamental_fact",
                      "observed_session", "ingest_run", "data_quality_issue", "fx_rate",
                      "corporate_action", "holding", "schema_migration"):
            self.assertIn(table, counts)
        self.assertEqual(counts["schema_migration"], len(db.MIGRATIONS))

    def test_migrate_is_idempotent_and_stamps_once(self):
        db.migrate(self.connection)
        db.migrate(self.connection)
        # One row per declared migration, whatever the number is today: re-running must not re-stamp.
        self.assertEqual(len(self.rows("SELECT version FROM schema_migration")), len(db.MIGRATIONS))

    def test_a_re_migrate_is_quiet_about_the_stamp_it_did_not_write(self):
        # Migration 2 legitimately leaves migration 1's stamp pointing at the pre-book schema. A drift check
        # that read every stamp would warn on every run from then on, and the warning would stop meaning
        # anything - which is exactly how it behaved before the book existed.
        with self.assertNoLogs("qp.db", level="WARNING"):
            db.migrate(self.connection)

    def test_a_schema_edit_under_the_newest_stamp_is_named(self):
        self.connection.execute(
            "UPDATE schema_migration SET name = substr(name, 1, instr(name, ':')) || '000000000000'"
            " WHERE version = (SELECT MAX(version) FROM schema_migration)")
        with self.assertLogs("qp.db", level="WARNING") as caught:
            db.migrate(self.connection)
        self.assertTrue(any("schema.sql changed after migration" in line for line in caught.output),
                        caught.output)

    def test_foreign_keys_and_wal_are_actually_on(self):
        self.assertEqual(self.connection.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        self.assertEqual(self.connection.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")

    def test_a_read_only_connection_refuses_a_missing_database(self):
        self.connection.close()
        with self.assertRaises(StorageError):
            db.connect(Path(self.tmp.name) / "nope.sqlite3", read_only=True)
        self.connection = db.connect(self.path)


class InstrumentTests(RepositoryTestCase):
    def test_a_second_write_fills_holes_without_erasing_what_is_known(self):
        first = make_instrument(isin=None, series=None, face_value=None)
        repository.upsert_instrument(self.connection, first)
        stamped = self.rows("SELECT first_seen_at FROM instrument")[0]["first_seen_at"]

        richer = make_instrument(isin="INE002A01018", series="EQ", face_value=10.0, name="")
        repository.upsert_instrument(self.connection, richer)

        row = self.rows("SELECT * FROM instrument")[0]
        self.assertEqual(row["isin"], "INE002A01018")
        self.assertEqual(row["face_value"], 10.0)
        self.assertEqual(row["name"], "Reliance Industries")   # an empty name did not overwrite it
        self.assertEqual(row["first_seen_at"], stamped)         # provenance of the first sighting
        self.assertEqual(len(self.rows("SELECT id FROM instrument")), 1)

    def test_the_two_indian_venues_of_one_company_are_two_rows(self):
        repository.upsert_instrument(self.connection, make_instrument("TCS", "NSE"))
        repository.upsert_instrument(self.connection, make_instrument("TCS", "BSE",
                                                                     provider_symbol="TCS.BO"))
        ids = sorted(r["id"] for r in self.rows("SELECT id FROM instrument"))
        self.assertEqual(ids, ["IN:BSE:TCS", "IN:NSE:TCS"])

    def test_an_instrument_round_trips_through_read_back(self):
        repository.upsert_instrument(self.connection, make_instrument(isin="INE002A01018"))
        back = repository.instrument_by_id(self.connection, "IN:NSE:RELIANCE")
        self.assertIsNotNone(back)
        self.assertEqual(back.isin, "INE002A01018")
        self.assertEqual(back.currency, "INR")
        self.assertIsNone(repository.instrument_by_id(self.connection, "IN:NSE:NOTHING"))


class BarTests(RepositoryTestCase):
    def setUp(self):
        super().setUp()
        self.instrument = make_instrument()
        repository.upsert_instrument(self.connection, self.instrument)

    def test_counts_split_clean_from_flagged_and_land_on_the_right_sessions(self):
        batch = make_batch(self.instrument)
        quality = {"2026-11-11": (2, ("OHLC_RELATION",)), "2026-11-12": (1, ("ABNORMAL_MOVE",))}
        clean, flagged = repository.insert_bars(self.connection, batch, quality)
        self.assertEqual((clean, flagged), (2, 2))
        rows = {r["session_date"]: r for r in self.rows("SELECT * FROM bar")}
        self.assertEqual(rows["2026-11-11"]["quality"], 2)
        self.assertEqual(rows["2026-11-11"]["quality_codes"], "OHLC_RELATION")
        self.assertEqual(rows["2026-11-10"]["quality"], 0)
        self.assertIsNone(rows["2026-11-10"]["quality_codes"])

    def test_every_stored_bar_names_the_provider_that_produced_it(self):
        repository.insert_bars(self.connection, make_batch(self.instrument))
        providers = {r["provider"] for r in self.rows("SELECT provider FROM bar")}
        self.assertEqual(providers, {"yahoo"})

    def test_rewriting_a_session_updates_it_rather_than_doubling_it(self):
        batch = make_batch(self.instrument)
        repository.insert_bars(self.connection, batch)
        corrected = BarBatch(instrument=self.instrument, provider="alpha_vantage", interval="1d",
                             bars=[Bar(**{**batch.bars[0].__dict__, "close": 111.0})])
        clean, flagged = repository.insert_bars(self.connection, corrected)
        self.assertEqual((clean, flagged), (1, 0))
        row = self.rows("SELECT close, provider FROM bar WHERE session_date='2026-11-10'")[0]
        self.assertEqual(row["close"], 111.0)
        self.assertEqual(row["provider"], "alpha_vantage")
        self.assertEqual(len(self.rows("SELECT * FROM bar")), 4)

    def test_a_null_volume_stays_null_because_zero_would_lie(self):
        batch = make_batch(self.instrument, days=(10,))
        batch.bars[0] = Bar(**{**batch.bars[0].__dict__, "volume": None})
        repository.insert_bars(self.connection, batch)
        self.assertIsNone(self.rows("SELECT volume FROM bar")[0]["volume"])

    def test_a_null_adjusted_close_is_not_written_as_the_close(self):
        batch = make_batch(self.instrument, days=(10,))
        batch.bars[0] = Bar(**{**batch.bars[0].__dict__, "adj_close": None})
        repository.insert_bars(self.connection, batch)
        self.assertIsNone(self.rows("SELECT adj_close FROM bar")[0]["adj_close"])

    def test_an_empty_batch_writes_nothing(self):
        empty = BarBatch(instrument=self.instrument, provider="yahoo", interval="1d")
        self.assertEqual(repository.insert_bars(self.connection, empty), (0, 0))

    def test_sessions_are_observed_per_exchange_for_the_calendar(self):
        repository.insert_bars(self.connection, make_batch(self.instrument))
        rows = self.rows("SELECT * FROM observed_session WHERE exchange='NSE'")
        self.assertEqual(len(rows), 4)
        self.assertEqual(rows[0]["instruments"], 1)
        twin = make_instrument("TCS", "NSE", provider_symbol="TCS.NS")
        repository.upsert_instrument(self.connection, twin)
        repository.insert_bars(self.connection, make_batch(twin))
        again = self.rows("SELECT * FROM observed_session WHERE exchange='NSE' ORDER BY session_date")
        self.assertEqual(again[0]["instruments"], 2)     # a second tape on the same day

    def test_re_ingesting_one_tape_does_not_invent_extra_peers(self):
        # The calendar threshold is a count of instruments, so double-counting one re-run would
        # turn an unverified calendar into a "confirmed" missing session.
        batch = make_batch(self.instrument)
        repository.insert_bars(self.connection, batch)
        repository.insert_bars(self.connection, batch)
        repository.insert_bars(self.connection, batch)
        rows = self.rows("SELECT * FROM observed_session WHERE exchange='NSE' ORDER BY session_date")
        self.assertEqual([r["instruments"] for r in rows], [1, 1, 1, 1])
        self.assertEqual(len(self.rows("SELECT * FROM bar")), 4)

    def test_load_bars_window_and_as_of_guard(self):
        repository.insert_bars(self.connection, make_batch(self.instrument))
        self.assertEqual(len(repository.load_bars(self.connection, "IN:NSE:RELIANCE")), 4)
        self.assertEqual(len(repository.load_bars(self.connection, "IN:NSE:RELIANCE",
                                                  start="2026-11-11", end="2026-11-12")), 2)
        # Point in time: a decision taken on the 11th cannot see the 12th's close.
        visible = repository.load_bars(self.connection, "IN:NSE:RELIANCE", as_of="2026-11-11")
        self.assertEqual([r["session_date"] for r in visible], ["2026-11-10", "2026-11-11"])
        self.assertEqual(repository.latest_session(self.connection, "IN:NSE:RELIANCE"), "2026-11-13")
        self.assertIsNone(repository.latest_session(self.connection, "IN:NSE:NOWHERE"))

    def test_a_bar_for_an_unknown_instrument_is_refused(self):
        stranger = make_instrument("GHOST")
        with self.assertRaises(sqlite3.IntegrityError):
            repository.insert_bars(self.connection, make_batch(stranger))


class ActionFxFactTests(RepositoryTestCase):
    def setUp(self):
        super().setUp()
        self.instrument = make_instrument()
        repository.upsert_instrument(self.connection, self.instrument)

    def test_corporate_actions_are_stored_once_per_ex_date(self):
        actions = [
            CorporateAction(self.instrument.id, "dividend", date(2026, 8, 13), amount=12.0,
                            currency="INR", provider="yahoo"),
            CorporateAction(self.instrument.id, "split", date(2026, 9, 1), ratio_numerator=1.0,
                            ratio_denominator=2.0, provider="yahoo"),
        ]
        self.assertEqual(repository.insert_actions(self.connection, actions), 2)
        repository.insert_actions(self.connection, actions)      # a re-run must not double-print
        kinds = {r["action_type"] for r in self.rows("SELECT * FROM corporate_action")}
        self.assertEqual(kinds, {"dividend", "split"})
        self.assertEqual(len(self.rows("SELECT * FROM corporate_action")), 2)

    def test_a_corrected_action_replaces_the_earlier_one(self):
        first = [CorporateAction(self.instrument.id, "dividend", date(2026, 8, 13), amount=12.0,
                                 provider="yahoo")]
        repository.insert_actions(self.connection, first)
        repository.insert_actions(self.connection,
                                  [CorporateAction(self.instrument.id, "dividend", date(2026, 8, 13),
                                                   amount=18.0, provider="alpha_vantage")])
        rows = self.rows("SELECT * FROM corporate_action")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["amount"], 18.0)

    def test_fx_is_keyed_by_pair_and_day(self):
        rates = [FxRate("USD", "INR", date(2026, 11, 16), 93.4, "yahoo"),
                 FxRate("USD", "INR", date(2026, 11, 17), 93.9, "yahoo")]
        repository.insert_fx(self.connection, rates)
        repository.insert_fx(self.connection, rates)
        stored = self.rows("SELECT * FROM fx_rate ORDER BY session_date")
        self.assertEqual([r["rate"] for r in stored], [93.4, 93.9])   # one row per pair per day

    def test_a_fact_keeps_the_date_it_could_first_be_known(self):
        # available_at is what makes a fundamental usable without look-ahead: a period ending 30 Jun
        # is only knowable from the filing date, not from the quarter end.
        facts = [FundamentalFact(self.instrument.id, "return_on_equity", date(2026, 6, 30), 0.142,
                                 datetime(2026, 8, 1, 9, 0, tzinfo=timezone.utc), unit="ratio",
                                 provider="yahoo")]
        self.assertEqual(repository.insert_facts(self.connection, facts), 1)
        row = self.rows("SELECT * FROM fundamental_fact")[0]
        self.assertEqual(row["as_of_date"], "2026-06-30")
        self.assertTrue(row["available_at"].startswith("2026-08-01"))


class MembershipTests(RepositoryTestCase):
    def setUp(self):
        super().setUp()
        for symbol in ("A", "B", "C"):
            repository.upsert_instrument(self.connection, make_instrument(symbol))
        self.members = [UniverseRow(universe="NIFTY50", market="IN", exchange="NSE", symbol=s,
                                    provider_symbol=f"{s}.NS", source_url="http://x")
                        for s in ("A", "B")]

    def test_the_first_sync_opens_every_membership(self):
        result = repository.sync_universe(self.connection, "NIFTY50", self.members)
        self.assertEqual(result["added"], 2)
        self.assertEqual(result["closed"], 0)
        self.assertTrue(all(r["effective_to"] is None
                            for r in self.rows("SELECT * FROM universe_member")))

    def test_a_name_that_drops_out_is_closed_not_deleted(self):
        repository.sync_universe(self.connection, "NIFTY50", self.members)
        later = [self.members[0],
                 UniverseRow(universe="NIFTY50", market="IN", exchange="NSE", symbol="C",
                             provider_symbol="C.NS")]
        result = repository.sync_universe(self.connection, "NIFTY50", later)
        self.assertEqual((result["added"], result["closed"], result["kept"]), (1, 1, 1))
        left = self.rows("SELECT * FROM universe_member WHERE instrument_id='IN:NSE:B'")[0]
        self.assertIsNotNone(left["effective_to"])              # the exit has a date
        self.assertEqual(len(self.rows("SELECT * FROM universe_member")), 3)   # nothing erased

    def test_members_as_of_walks_the_dated_history(self):
        # Rebuild by hand what several months of runs would accumulate: A and B from March, B out in June.
        for member_id, since, until in (("IN:NSE:A", "2026-03-02", None), ("IN:NSE:B", "2026-03-02", "2026-06-30"),
                                        ("IN:NSE:C", "2026-07-01", None)):
            self.connection.execute(
                "INSERT INTO universe_member(universe, instrument_id, effective_from, effective_to,"
                " first_seen_at, last_seen_at) VALUES ('NIFTY50',?,?,?,?,?)",
                (member_id, since, until, since, until or "2026-11-17"))
        self.assertEqual(sorted(repository.members_as_of(self.connection, "NIFTY50", "2026-05-01")),
                         ["IN:NSE:A", "IN:NSE:B"])
        self.assertEqual(repository.members_as_of(self.connection, "NIFTY50", "2026-08-15"),
                         ["IN:NSE:A", "IN:NSE:C"])
        self.assertEqual(repository.members_as_of(self.connection, "NIFTY50", "2026-01-01"), [])
        self.assertEqual(sorted(repository.members_as_of(self.connection, "NIFTY50", "2026-06-30")),
                         ["IN:NSE:A", "IN:NSE:B"])     # the exit day still counts as a member

    def test_the_universe_row_reports_its_size(self):
        repository.sync_universe(self.connection, "NIFTY50", self.members)
        row = self.rows("SELECT * FROM universe WHERE code='NIFTY50'")[0]
        self.assertEqual(row["member_count"], 2)
        self.assertEqual(row["market"], "IN")


class RunAndProvenanceTests(RepositoryTestCase):
    def test_a_run_is_opened_closed_and_its_counts_stored(self):
        run_id = repository.start_run(self.connection, "ingest", "yahoo", {"days": 90}, "fp123")
        self.assertEqual(self.rows("SELECT status FROM ingest_run")[0]["status"], "running")
        repository.finish_run(self.connection, run_id, "completed", {"bars_stored": 12})
        row = self.rows("SELECT * FROM ingest_run")[0]
        self.assertEqual(row["status"], "completed")
        self.assertIsNotNone(row["finished_at"])
        self.assertIn("12", row["counts_json"])
        self.assertEqual(row["config_fingerprint"], "fp123")

    def test_two_runs_in_the_same_second_are_two_rows(self):
        ids = {repository.start_run(self.connection, "ingest", "yahoo", {}, "fp") for _ in range(5)}
        self.assertEqual(len(ids), 5)

    def test_a_run_left_running_by_a_dead_process_is_named(self):
        # A crash mid-fetch leaves a row claiming work is in progress. Only rows older than this
        # process may be reaped, so plant the predecessor by hand with an ancient timestamp and
        # check that a run started here is left alone while the orphan is named.
        orphan = "ingest-20261101T000000Z-dead01"
        self.connection.execute(
            "INSERT INTO ingest_run(id, kind, status, started_at, provider, config_fingerprint)"
            " VALUES (?,?,'running',?,?,?)",
            (orphan, "ingest", "2026-11-01T00:00:00Z", "yahoo", "fp"),
        )
        live = repository.start_run(self.connection, "ingest", "yahoo", {}, "fp")
        status = {r["id"]: r["status"] for r in self.rows("SELECT id, status FROM ingest_run")}
        self.assertEqual(status[orphan], "abandoned")
        self.assertEqual(status[live], "running")
        self.assertTrue(self.rows("SELECT error FROM ingest_run WHERE id=?", (orphan,))[0]["error"])

    def test_transactions_roll_the_whole_batch_back(self):
        instrument = make_instrument("ROLL")
        with self.assertRaises(RuntimeError):
            with db.transaction(self.connection):
                repository.upsert_instrument(self.connection, instrument)
                repository.insert_bars(self.connection, make_batch(instrument))
                raise RuntimeError("provider died mid-write")
        self.assertEqual(len(self.rows("SELECT * FROM instrument")), 0)
        self.assertEqual(len(self.rows("SELECT * FROM bar")), 0)

    def test_a_raw_receipt_records_where_the_bytes_went(self):
        from app.core.fs import store_raw
        # Archive under a temp root so the test proves the production layout without writing into
        # the real data directory.
        raw_root = PathSettings(root=Path(self.tmp.name)).raw
        self.assertTrue(raw_root.is_relative_to(Path(self.tmp.name)))
        path, digest = store_raw(raw_root, "yahoo",
                                 datetime(2026, 11, 17, tzinfo=timezone.utc), b'{"x":1}')
        repository.record_raw(self.connection, raw_id="raw-1", provider="yahoo", endpoint="chart",
                              params={"i": "RELIANCE.NS"}, status=200, payload_bytes=7, sha256=digest,
                              path=path, fetched_at="2026-11-17T00:00:00Z", transport="curl_cffi")
        row = self.rows("SELECT * FROM raw_response")[0]
        self.assertEqual(row["sha256"], digest)
        self.assertEqual(row["http_status"], 200)
        self.assertTrue(Path(row["path"]).exists())
        # provider/YYYY/MM/DD/<sha>.json.gz — the date partition is what makes a re-run findable.
        self.assertEqual(Path(row["path"]).relative_to(raw_root).parts[:4],
                         ("yahoo", "2026", "11", "17"))

    def test_issues_are_stored_with_their_severity_for_later_queries(self):
        run_id = repository.start_run(self.connection, "ingest", "yahoo", {}, "fp")
        issues = [Issue("OHLC_RELATION", "error", "IN:NSE:RELIANCE", date(2026, 11, 11), {"high": 1.0}),
                  Issue("STALE_TAPE", "warning", "IN:NSE:RELIANCE", date(2026, 11, 1))]
        self.assertEqual(repository.add_issues(self.connection, run_id, issues), 2)
        rows = self.rows("SELECT * FROM data_quality_issue ORDER BY code")
        self.assertEqual([r["code"] for r in rows], ["OHLC_RELATION", "STALE_TAPE"])
        self.assertEqual(rows[0]["severity"], "error")
        self.assertIn("high", rows[0]["detail_json"])
        self.assertEqual(repository.add_issues(self.connection, run_id, []), 0)

    def test_the_bar_key_is_stable_and_session_specific(self):
        a = repository.make_bar_key("IN:NSE:RELIANCE", date(2026, 11, 11))
        self.assertEqual(a, repository.make_bar_key("IN:NSE:RELIANCE", date(2026, 11, 11)))
        self.assertNotEqual(a, repository.make_bar_key("IN:NSE:RELIANCE", date(2026, 11, 12)))
        self.assertNotEqual(a, repository.make_bar_key("IN:BSE:RELIANCE", date(2026, 11, 11)))


if __name__ == "__main__":
    unittest.main()
