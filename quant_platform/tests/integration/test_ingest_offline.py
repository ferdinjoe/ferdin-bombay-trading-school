"""End-to-end runs with no network: the recorded tapes go through the real pipeline into a real database.

These are the tests that answer "would a research number read back correctly later", because they
exercise selection, the chain, validation, storage, membership and the manifest together. Everything
writes into a temporary root, so a test run never leaves a receipt in the project's own data
directory, and every input it reads (the seed CSV, the recorded payloads) is the real file.
"""
from __future__ import annotations

import json
import tempfile
import unittest
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path

from app.config.settings import PathSettings, Settings
from app.core.timeutils import to_iso
from database import db, repository
from ingestion.models import Bar, BarBatch, Instrument, UniverseRow
from ingestion.normalizers import instrument_from_row
from ingestion.pipelines import ingest as pipeline
from ingestion.universes import load_seed

ROOT = Path(__file__).resolve().parents[2]          # quant_platform/
FIXTURES = ROOT / "tests" / "fixtures"
SEED = ROOT / "data" / "seed" / "universe.csv"
BASELINE = date(2026, 11, 13)


class OfflineRun(unittest.TestCase):
    """Shared wiring: temp root for everything writable, real files for everything read."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        settings = Settings.load()
        self.settings = settings.model_copy(update={
            "paths": PathSettings(root=self.tmp),
            "providers": settings.providers.model_copy(update={"fixture_dir": str(FIXTURES)}),
        })
        self.connection = db.connect(self.settings.paths.database)
        self.addCleanup(self.connection.close)
        db.migrate(self.connection)
        self.chain = pipeline.build_chain(self.settings, self.connection, provider_order=["fixture"])
        self.rows = load_seed(SEED)

    def pick(self, universe: str, symbol: str, exchange: str | None = None) -> UniverseRow:
        for row in self.rows:
            if row.universe == universe and row.symbol == symbol and (exchange is None
                                                                      or row.exchange == exchange):
                return row
        raise AssertionError(f"{universe}/{symbol} is not in the seed listing the pipeline reads")

    def ingest(self, *rows: UniverseRow, **kw) -> pipeline.IngestResult:
        """Not named ``run``: that would shadow TestCase.run and skip setUp."""
        kw.setdefault("start", BASELINE - timedelta(days=120))
        kw.setdefault("end", BASELINE)
        return pipeline.run_ingest(self.connection, self.settings, rows=list(rows), chain=self.chain, **kw)

    def one(self, sql: str, params=()):
        return self.connection.execute(sql, params).fetchone()

    def many(self, sql: str, params=()):
        return self.connection.execute(sql, params).fetchall()


class SingleTapeTests(OfflineRun):
    def test_a_recorded_tape_lands_in_the_database_with_the_window_it_was_asked_for(self):
        result = self.ingest(self.pick("NIFTY50", "RELIANCE"), start=date(2026, 1, 1), end=date(2026, 3, 31))
        self.assertEqual(result.instruments_stored, 1)
        self.assertEqual(result.failed, [])
        self.assertEqual(result.bars_stored, self.one("SELECT COUNT(*) n FROM bar")["n"])
        self.assertGreater(result.bars_stored, 40)
        span = self.one("SELECT MIN(session_date) a, MAX(session_date) b FROM bar")
        self.assertGreaterEqual(span["a"], "2026-01-01")
        self.assertLessEqual(span["b"], "2026-03-31")
        # one named feed, one interval, one currency, and every bar traceable to the run that stored it
        self.assertEqual({r["p"] for r in self.many("SELECT DISTINCT provider p FROM bar")}, {"fixture"})
        self.assertEqual({r["c"] for r in self.many("SELECT DISTINCT currency c FROM bar")}, {"INR"})
        self.assertEqual(result.used_provider, {"IN:NSE:RELIANCE": "fixture"})

    def test_the_run_writes_one_ledger_row_that_says_how_it_went(self):
        result = self.ingest(self.pick("NIFTY50", "RELIANCE"))
        row = self.one("SELECT * FROM ingest_run")
        self.assertEqual(row["id"], result.run_id)
        self.assertEqual(row["kind"], "ingest")
        self.assertEqual(row["status"], "completed")
        self.assertEqual(row["provider"], "fixture")
        self.assertEqual(row["config_fingerprint"], self.settings.config_fingerprint)
        params = json.loads(row["params_json"])
        self.assertEqual(params["end"], "2026-11-13")
        self.assertEqual(params["interval"], "1d")
        self.assertEqual(json.loads(row["counts_json"])["bars_stored"], result.bars_stored)

    def test_the_manifest_is_the_same_numbers_as_a_json_file(self):
        result = self.ingest(self.pick("NIFTY50", "RELIANCE"))
        written = list((self.tmp / "data" / "processed").glob("run_*.json"))
        self.assertEqual(len(written), 1)
        payload = json.loads(written[0].read_text(encoding="utf-8"))
        self.assertEqual(payload["run_id"], result.run_id)
        self.assertEqual(payload["providers"]["chain"], ["fixture"])
        self.assertEqual(payload["providers"]["answered"], {"fixture": 1})
        self.assertEqual(payload["counts"]["bars_stored"], result.bars_stored)
        self.assertEqual(payload["window"], {"start": "2026-07-16", "end": "2026-11-13", "interval": "1d"})
        self.assertEqual(payload["stored_coverage"], {"IN": {"NSE": 1}})

    def test_a_second_run_of_the_same_window_stores_the_same_rows(self):
        first = self.ingest(self.pick("NIFTY50", "RELIANCE"))
        bars = self.one("SELECT COUNT(*) n FROM bar")["n"]
        instruments = self.one("SELECT COUNT(*) n FROM instrument")["n"]
        second = self.ingest(self.pick("NIFTY50", "RELIANCE"))
        self.assertEqual(self.one("SELECT COUNT(*) n FROM bar")["n"], bars)
        self.assertEqual(self.one("SELECT COUNT(*) n FROM instrument")["n"], instruments)
        self.assertEqual(first.bars_stored, second.bars_stored)
        self.assertEqual(self.one("SELECT COUNT(*) n FROM ingest_run")["n"], 2)
        # The calendar's peer evidence must not grow when the same tape is read twice.
        peers = self.one("SELECT instruments n FROM observed_session WHERE exchange='NSE'"
                         " AND session_date='2026-11-13'")
        self.assertEqual(peers["n"], 1)

    def test_membership_is_recorded_from_the_published_rows_not_the_tape_that_happened_to_answer(self):
        result = self.ingest(self.pick("NIFTY50", "RELIANCE"))
        self.assertEqual(result.membership, {"NIFTY50": {"added": 1, "closed": 0, "kept": 0}})
        member = self.one("SELECT * FROM universe_member WHERE universe='NIFTY50'")
        self.assertEqual(member["instrument_id"], "IN:NSE:RELIANCE")
        self.assertIsNone(member["effective_to"])
        self.assertIsNotNone(member["effective_from"])
        self.assertIn("ind_nifty50list", member["source_url"])

    def test_membership_rows_are_closed_not_deleted_when_a_name_leaves_the_index(self):
        # A synthetic index made of two names the offline tape really carries: RELIANCE on NSE and
        # TCS on BSE. The point is the second listing, which drops one of them.
        reliance = replace(self.pick("NIFTY50", "RELIANCE"), universe="TESTIDX")
        tcs = replace(self.pick("SENSEX", "TCS", exchange="BSE"), universe="TESTIDX")
        first = self.ingest(reliance, tcs)
        self.assertEqual(first.membership["TESTIDX"], {"added": 2, "closed": 0, "kept": 0})
        second = self.ingest(tcs)
        self.assertEqual(second.membership["TESTIDX"], {"added": 0, "closed": 1, "kept": 1})
        rows = self.many("SELECT instrument_id, effective_from, effective_to FROM universe_member"
                         " WHERE universe='TESTIDX' ORDER BY instrument_id")
        by_id = {r["instrument_id"]: r for r in rows}
        self.assertEqual(len(rows), 2, "a departed name is closed, not deleted, or survivorship returns")
        self.assertIsNotNone(by_id["IN:NSE:RELIANCE"]["effective_to"])
        self.assertIsNotNone(by_id["IN:NSE:RELIANCE"]["effective_from"])
        self.assertIsNone(by_id["IN:BSE:TCS"]["effective_to"])


class DegradationTests(OfflineRun):
    def test_an_absent_recording_is_a_failed_fetch_and_nothing_is_invented_for_it(self):
        result = self.ingest(self.pick("NIFTY50", "RELIANCE"), self.pick("NIFTY50", "INFY"))
        self.assertEqual(result.instruments_seen, 2)
        self.assertEqual(result.instruments_stored, 1)
        self.assertEqual(len(result.failed), 1)
        self.assertIn("IN:NSE:INFY", result.failed[0]["instrument"])
        self.assertEqual(self.one("SELECT COUNT(*) n FROM instrument")["n"], 1)
        self.assertIsNone(self.one("SELECT * FROM instrument WHERE id='IN:NSE:INFY'"))
        self.assertEqual(self.one("SELECT status FROM ingest_run")["status"], "partial")
        self.assertIn("no recorded tape", result.failed[0]["error"])

    def test_a_symbol_the_venue_does_not_list_is_a_fact_about_the_venue_not_a_failure(self):
        # Asking the vendor for a BSE numeric code as if it were a series is answered with an
        # explicit Not Found. Recording that as no_series rather than failed is what keeps a wrong
        # code or a delisting distinguishable from an outage.
        result = self.ingest(replace(self.pick("SENSEX", "RELIANCE", exchange="BSE"),
                                     symbol="500325", provider_symbol="500325.BO", local_code="500325"))
        self.assertEqual(len(result.no_series), 1)
        self.assertTrue(result.no_series[0].startswith("IN:BSE:500325"), result.no_series)
        self.assertEqual(result.failed, [])
        self.assertEqual(self.one("SELECT status FROM ingest_run")["status"], "completed")
        self.assertEqual(self.one("SELECT COUNT(*) n FROM bar")["n"], 0)

    def test_a_mixed_run_stores_each_market_under_its_own_currency_and_venue(self):
        result = self.ingest(
            self.pick("NIFTY50", "RELIANCE"),
            self.pick("SENSEX", "TCS", exchange="BSE"),
            self.pick("SP500", "AAPL"),
            self.pick("STI", "D05"),
            self.pick("INDICES", "^NSEI"),
            self.pick("FX", "USDINR"),
        )
        stored = {r["id"]: (r["market"], r["exchange"], r["currency"]) for r in
                  self.many("SELECT id, market, exchange, currency FROM instrument")}
        self.assertEqual(result.instruments_stored, 6, stored)
        self.assertEqual(stored["IN:NSE:RELIANCE"], ("IN", "NSE", "INR"))
        self.assertEqual(stored["IN:BSE:TCS"], ("IN", "BSE", "INR"))
        self.assertEqual(stored["US:NASDAQ:AAPL"], ("US", "NASDAQ", "USD"))
        self.assertEqual(stored["SG:SGX:D05"], ("SG", "SGX", "SGD"))
        self.assertEqual(stored["FX:FX:USDINR"], ("FX", "FX", "INR"))
        self.assertEqual({i.split(":")[1] for i in stored}, {"NSE", "BSE", "NASDAQ", "SGX", "FX"})
        self.assertTrue(result.used_provider["IN:NSE:RELIANCE"])

    def test_the_currency_series_becomes_fx_rows_and_keeps_its_daily_tape(self):
        result = self.ingest(self.pick("FX", "USDINR"), start=date(2026, 9, 1), end=BASELINE)
        self.assertEqual(result.fx_stored, result.bars_stored)
        fx = self.one("SELECT * FROM fx_rate ORDER BY session_date DESC LIMIT 1")
        self.assertEqual((fx["base_ccy"], fx["quote_ccy"]), ("USD", "INR"))
        self.assertGreater(fx["rate"], 50.0)
        self.assertLess(fx["rate"], 150.0)
        self.assertEqual(self.one("SELECT COUNT(*) n FROM fx_rate"
                                  " WHERE base_ccy='USD' AND quote_ccy='INR'")["n"],
                         result.bars_stored)

    def test_an_index_tape_is_stored_exactly_as_the_feed_printed_it(self):
        row = self.pick("INDICES", "^NSEI")
        result = self.ingest(row)
        self.assertEqual(self.one("SELECT instrument_type FROM instrument WHERE id='IN:NSE:^NSEI'")
                         ["instrument_type"], "INDEX")
        served = {to_iso(bar.session_date): bar.volume for bar in
                  self.chain_for_fixture().fetch_bars(
                      instrument_from_row(row), start=BASELINE - timedelta(days=120),
                      end=BASELINE).bars}
        stored = {r["session_date"]: r["volume"] for r in
                  self.many("SELECT session_date, volume FROM bar WHERE instrument_id='IN:NSE:^NSEI'")}
        self.assertEqual(stored, served, "a stored volume must be the feed's own number")
        # This index tape prints a volume for every session in the window, so the NULL case is not
        # demonstrated here; test_yahoo_parse covers the sessions where the feed prints nothing.
        self.assertEqual(result.bars_stored, len(stored))
        self.assertEqual({r["t"] for r in self.many(
            "SELECT DISTINCT provider t FROM bar WHERE instrument_id='IN:NSE:^NSEI'")}, {"fixture"})
        self.assertNotIn("FUTURE_SESSION", {issue.code for issue in result.issues})

    def chain_for_fixture(self):
        from ingestion.providers.fixture import FixtureProvider

        return FixtureProvider(self.settings)


class CalendarPassTests(OfflineRun):
    def test_one_tape_alone_cannot_declare_a_missing_session(self):
        # With a single instrument on the venue, a silent weekday is unverified, not a gap. The
        # platform has no holiday list it trusts, so it must refuse to invent one.
        result = self.ingest(self.pick("NIFTY50", "RELIANCE"))
        self.assertNotIn("MISSING_SESSION", {issue.code for issue in result.issues})
        self.assertEqual(result.issues, [])

    def test_three_peers_trading_make_the_fourth_tapes_silence_a_real_gap(self):
        since, until = date(2026, 10, 26), date(2026, 11, 6)
        days = [since + timedelta(days=offset) for offset in range(12)]
        sessions = [day for day in days if day.weekday() < 5]
        for index in range(4):
            instrument = Instrument(market="IN", exchange="NSE", symbol=f"PEER{index}", currency="INR",
                                    name=f"Peer {index}", provider_symbol=f"PEER{index}.NS")
            batch = BarBatch(instrument=instrument, provider="fixture", interval="1d", bars=[
                Bar(instrument_id=instrument.id, interval="1d", session_date=day, close=100.0 + index,
                    open=100.0 + index, high=101.0 + index, low=99.0 + index, volume=1000.0,
                    currency="INR", provider="fixture")
                for day in sessions
                # the fourth tape goes quiet on the third session while the peers print it
                if not (index == 3 and day == sessions[2])
            ])
            with db.transaction(self.connection):
                repository.upsert_instrument(self.connection, instrument)
                repository.insert_bars(self.connection, batch, {})

        result = pipeline.IngestResult(run_id=repository.start_run(self.connection, "ingest", "fixture",
                                                                   {}, "fp"), started_at="2026-11-13T00:00:00Z")
        for symbol in ("PEER0", "PEER1", "PEER2", "PEER3"):
            result.used_provider[f"IN:NSE:{symbol}"] = "fixture"
        issues = pipeline._calendar_pass(self.connection, result, "1d", since, until)
        gap = [issue for issue in issues if issue.code == "MISSING_SESSION"]
        self.assertEqual([issue.instrument_id for issue in gap], ["IN:NSE:PEER3"])
        self.assertEqual(gap[0].session_date, sessions[2])
        self.assertEqual(gap[0].detail["peers_trading"], len(sessions))
        self.assertEqual(self.one("SELECT COUNT(*) n FROM data_quality_issue")["n"], 1,
                         "the calendar pass must also persist what it found")


class ManualCsvTests(OfflineRun):
    """The editable-sample mode: a hand-written tape is validated, labelled and kept, never repaired."""

    def setUp(self):
        super().setUp()
        self.result = pipeline.ingest_fixture_csv(self.connection, self.settings,
                                                 FIXTURES / "sample_bars.csv")

    def test_the_edited_tape_is_stored_once_per_session_even_when_a_date_is_pasted_twice(self):
        # sample_bars.csv really does paste 2026-10-08 and 2026-10-09 twice, because that is what an
        # edited file looks like when someone appends the bad rows instead of replacing them.
        self.assertEqual(len(self.result.reports), 3)
        self.assertEqual(self.result.bars_stored, 36)
        self.assertEqual(self.one("SELECT COUNT(*) n FROM bar")["n"], 36)
        self.assertEqual(self.one("SELECT COUNT(*) n FROM instrument")["n"], 3)
        self.assertEqual(self.result.clean_bars + self.result.flagged_bars, 36)
        self.assertEqual(self.result.issue_counts()["DUPLICATE_SESSION"], 2)

    def test_the_planted_defects_are_the_only_flagged_sessions(self):
        flagged = {r["session_date"]: r["quality_codes"].split(",") for r in
                   self.many("SELECT session_date, quality_codes FROM bar WHERE quality>0"
                             " AND instrument_id='IN:NSE:DEMO'")}
        self.assertEqual(sorted(flagged), ["2026-10-08", "2026-10-09", "2026-10-10"])
        self.assertIn("DUPLICATE_SESSION", flagged["2026-10-08"])
        self.assertIn("OHLC_RELATION", flagged["2026-10-08"])
        self.assertIn("ABNORMAL_MOVE", flagged["2026-10-09"])
        # the collapse is followed by a rebound measured from the collapsed print, and the validator
        # names that session too instead of letting it pass as a recovery
        self.assertEqual(flagged["2026-10-10"], ["ABNORMAL_MOVE"])
        others = self.one("SELECT COUNT(*) n FROM bar WHERE quality>0 AND instrument_id<>'IN:NSE:DEMO'")
        self.assertEqual(others["n"], 0, "only the planted rows are dirty in this file")

    def test_a_flagged_bar_keeps_the_numbers_the_user_wrote(self):
        row = self.one("SELECT open, high, low, close FROM bar WHERE instrument_id='IN:NSE:DEMO'"
                       " AND session_date='2026-10-08'")
        self.assertEqual((row["open"], row["high"], row["low"], row["close"]),
                         (110.0, 108.0, 109.0, 107.0))

    def test_the_verdict_lands_in_the_issue_table_so_a_later_reader_can_query_it(self):
        rows = {r["code"]: (r["severity"], r["n"]) for r in self.many(
            "SELECT code, severity, COUNT(*) n FROM data_quality_issue GROUP BY code, severity")}
        self.assertEqual(rows["DUPLICATE_SESSION"], ("error", 2))
        self.assertEqual(rows["OHLC_RELATION"], ("error", 2))
        self.assertEqual(rows["ABNORMAL_MOVE"], ("warning", 2))
        self.assertEqual(self.one("SELECT COUNT(DISTINCT run_id) n FROM data_quality_issue")["n"], 1)

    def test_the_quality_view_names_the_worst_tapes_first(self):
        summary = {row["id"]: row for row in pipeline.data_quality_summary(self.connection)}
        self.assertEqual(summary["IN:NSE:DEMO"]["flagged"], 3)
        self.assertEqual(summary["IN:BSE:DEMO"]["flagged"], 0)
        self.assertEqual(summary["IN:NSE:DEMO"]["providers"], "fixture")
        self.assertEqual(summary["IN:NSE:DEMO"]["bars"], 12)


class LiveValidationTests(OfflineRun):
    """The synthetic dirty tape, served through the same code path a live provider answer takes."""

    def setUp(self):
        super().setUp()
        self.row = UniverseRow(universe="SYNTH", market="IN", exchange="BSE", symbol="SYNBSE",
                               provider_symbol="SYNBSE.BO", name="Synthetic BSE Fixture Co",
                               currency="INR", source_url="tests/fixtures",
                               retrieved_at="2026-11-13T00:00:00Z")
        self.result = self.ingest(self.row, start=date(2026, 11, 1), end=BASELINE)

    def test_a_dirty_tape_is_stored_labelled_rather_than_corrected_or_dropped(self):
        self.assertEqual(self.result.bars_stored, 5)
        self.assertEqual(self.one("SELECT COUNT(*) n FROM bar")["n"], 5)
        self.assertEqual((self.result.clean_bars, self.result.flagged_bars), (2, 3))
        self.assertEqual(self.result.failed, [])
        self.assertEqual(self.one("SELECT status FROM ingest_run")["status"], "completed")

    def test_each_planted_violation_carries_its_own_code(self):
        tape = {r["session_date"]: (r["quality"], r["quality_codes"]) for r in self.many(
            "SELECT session_date, quality, quality_codes FROM bar ORDER BY session_date")}
        self.assertEqual(tape["2026-11-09"], (0, None))
        self.assertEqual(tape["2026-11-10"], (0, None))
        self.assertEqual(tape["2026-11-11"], (2, "OHLC_RELATION"))
        self.assertEqual(tape["2026-11-12"], (1, "ABNORMAL_MOVE"))
        self.assertEqual(tape["2026-11-13"], (1, "ABNORMAL_MOVE"))

    def test_the_impossible_close_is_kept_at_its_impossible_value(self):
        row = self.one("SELECT close, quality, quality_codes FROM bar WHERE session_date='2026-11-12'")
        self.assertEqual(row["close"], 40.0)
        self.assertEqual(row["quality"], 1)

    def test_the_verdict_is_queryable_without_reopening_the_manifest(self):
        rows = {r["code"]: (r["severity"], r["n"]) for r in self.many(
            "SELECT code, severity, COUNT(*) n FROM data_quality_issue GROUP BY code, severity")}
        self.assertEqual(rows["OHLC_RELATION"], ("error", 1))
        self.assertEqual(rows["ABNORMAL_MOVE"], ("warning", 2))
        issue = self.one("SELECT detail_json FROM data_quality_issue WHERE code='ABNORMAL_MOVE'"
                         " ORDER BY session_date LIMIT 1")
        self.assertIn("limit_pct", json.loads(issue["detail_json"]))


class SelectionTests(OfflineRun):
    def test_a_limited_run_buys_whole_companies_on_both_indian_exchanges(self):
        selection = pipeline.resolve_rows(self.settings, universes=["NIFTY50"], limit=6, seed_path=SEED)
        self.assertEqual(len(selection.published), 50)
        fetched = [(row.market, row.exchange, row.symbol) for row in selection.fetched]
        self.assertEqual(len(fetched), 6)
        self.assertEqual(fetched[0][:2], ("IN", "NSE"))
        self.assertEqual(fetched[1][:2], ("IN", "BSE"))
        self.assertEqual(fetched[0][2], fetched[1][2], "--limit must not cut a company in half")
        self.assertEqual(coverage_markets(selection), {"IN": {"NSE": 3, "BSE": 3}})

    def test_overlapping_universes_publish_every_membership_but_fetch_each_name_once(self):
        selection = pipeline.resolve_rows(self.settings, universes=["NIFTY50", "NIFTY100"], seed_path=SEED)
        published = [(r.universe, r.exchange, r.symbol) for r in selection.published]
        self.assertEqual(len(published), 150)
        n50 = {r.symbol for r in selection.published if r.universe == "NIFTY50"}
        n100 = {r.symbol for r in selection.published if r.universe == "NIFTY100"}
        self.assertTrue(n50 & n100, "a NIFTY50 name must also sit in the NIFTY100 listing")
        fetched = [(r.market, r.exchange, r.symbol) for r in selection.fetched]
        self.assertEqual(len(fetched), len(set(fetched)), "one name must be one fetch")
        # the fetch list is the deduplicated membership doubled across the two Indian venues
        self.assertEqual(len(fetched), 2 * len({(m, s) for m, e, s in fetched if m == "IN"}))
        self.assertEqual(coverage_markets(selection)["IN"], {"NSE": 100, "BSE": 100})


def coverage_markets(selection) -> dict[str, dict[str, int]]:
    return selection.seed_coverage()


if __name__ == "__main__":
    unittest.main()
