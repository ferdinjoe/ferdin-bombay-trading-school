"""The repair script is the one piece of code allowed to delete research rows, so its bounds are tested.

What has to stay true is narrower than "it deletes the right count": a live provider quote stamped on
the repair date must survive, an older fixture row must survive, and an instrument must only go when its
last surviving bar was itself a candidate. Each case writes rows with raw SQL against the real schema.
"""
from __future__ import annotations

import io
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest import mock

from database import db
from scripts import repair_test_writes as repair

SINCE = "2026-11-18"
OLD = "2026-11-17T16:29:40Z"
NEW = "2026-11-18T15:57:32Z"


def add_instrument(connection: sqlite3.Connection, instrument_id: str, first_seen: str) -> None:
    connection.execute(
        "INSERT INTO instrument(id, market, exchange, symbol, provider_symbol, name, currency,"
        " instrument_type, timezone, active, first_seen_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (instrument_id, "IN", "NSE", instrument_id.rsplit(":", 1)[-1], instrument_id + ".NS",
         instrument_id, "INR", "EQUITY", "Asia/Kolkata", 1, first_seen, first_seen))


def add_bar(connection: sqlite3.Connection, instrument_id: str, session: str, provider: str,
            stamp: str) -> None:
    connection.execute(
        "INSERT INTO bar(instrument_id, interval, session_date, open, high, low, close, volume,"
        " currency, provider, quality, ingested_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (instrument_id, "1d", session, 100.0, 105.0, 99.0, 104.0, 1000.0, "INR", provider, 0, stamp, stamp))


def add_run(connection: sqlite3.Connection, run_id: str, started: str) -> None:
    connection.execute(
        "INSERT INTO ingest_run(id, kind, status, started_at, provider) VALUES (?,?,?,?,?)",
        (run_id, "ingest", "completed", started, "fixture"))


def add_issue(connection: sqlite3.Connection, run_id: str, code: str = "ABNORMAL_MOVE") -> None:
    connection.execute(
        "INSERT INTO data_quality_issue(run_id, code, severity, created_at) VALUES (?,?,?,?)",
        (run_id, code, "warning", NEW))


class ScratchDesk(unittest.TestCase):
    """One migrated database holding a live row, an old fixture row and a stray fixture row."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        # Under data/ so `QP__PATHS__ROOT` pointed at this directory finds the same file.
        self.root = Path(tmp.name)
        self.path = self.root / "data" / "quant.sqlite3"
        with closing(db.connect(self.path)) as connection:
            db.migrate(connection)
            # STRAY came from a recording on the repair date; LIVE is a real quote from the same date;
            # OLD is a fixture row from the day before, which this repair does not claim to cover.
            add_instrument(connection, "IN:NSE:STRAY", NEW)
            add_instrument(connection, "IN:NSE:LIVE", NEW)
            add_instrument(connection, "IN:NSE:OLD", OLD)
            add_bar(connection, "IN:NSE:STRAY", "2026-02-02", "fixture", NEW)
            add_bar(connection, "IN:NSE:LIVE", "2026-02-02", "yahoo", NEW)
            add_bar(connection, "IN:NSE:OLD", "2026-02-02", "fixture", OLD)
            connection.execute(
                "INSERT INTO fx_rate(base_ccy, quote_ccy, session_date, rate, provider, ingested_at)"
                " VALUES ('USD','INR','2026-11-17',86.5,'fixture',?)", (NEW,))
            connection.execute(
                "INSERT INTO corporate_action(instrument_id, action_type, ex_date, amount, currency,"
                " provider, observed_at) VALUES ('IN:NSE:OLD','dividend','2024-08-19',12.6,'INR',"
                " 'fixture',?)", (NEW,))
            add_run(connection, "ingest-stray", NEW)
            add_run(connection, "ingest-live", NEW)
            add_run(connection, "ingest-old", OLD)
            add_issue(connection, "ingest-stray")
            add_issue(connection, "ingest-stray", "OHLC_RELATION")
            add_issue(connection, "ingest-live", "FUTURE_SESSION")
            connection.execute(
                "INSERT INTO observed_session(exchange, session_date, instruments, first_seen_at)"
                " VALUES ('BSE','2026-11-09',1,?)", (NEW,))
            connection.commit()
        self.connection = db.connect(self.path)
        self.addCleanup(self.connection.close)

    def rows(self, sql: str) -> list[str]:
        return [row[0] for row in self.connection.execute(sql)]


class PlanTests(ScratchDesk):
    def test_the_plan_names_only_fixture_rows_stamped_on_or_after_the_date(self):
        report = repair.plan(self.connection, SINCE)
        self.assertEqual(["ingest-stray", "ingest-live"], report["runs"])
        self.assertEqual({"bar": 1, "fx_rate": 1, "corporate_action": 1, "ingest_run": 2,
                          "data_quality_issue": 3, "orphan_instrument": 1, "observed_session": 1},
                         report["counts"])
        self.assertEqual(["IN:NSE:STRAY"], report["instruments"])
        self.assertEqual(9, report["removable"])

    def test_an_instrument_with_a_surviving_live_bar_is_not_an_orphan(self):
        add_bar(self.connection, "IN:NSE:STRAY", "2026-02-03", "yahoo", NEW)
        self.connection.commit()
        self.assertEqual([], repair.plan(self.connection, SINCE)["instruments"])

    def test_reading_the_plan_leaves_the_database_alone(self):
        before = self.rows("SELECT instrument_id || session_date FROM bar ORDER BY 1")
        repair.plan(self.connection, SINCE)
        self.assertEqual(before, self.rows("SELECT instrument_id || session_date FROM bar ORDER BY 1"))

    def test_a_date_after_every_row_matches_nothing(self):
        report = repair.plan(self.connection, "2027-01-01")
        self.assertEqual([], report["runs"])
        self.assertEqual(0, report["removable"])


class ApplyTests(ScratchDesk):
    def test_apply_removes_the_candidates_and_keeps_the_live_and_older_rows(self):
        result = repair.apply(self.connection, SINCE)
        self.assertEqual(0, result["after"]["removable"])
        self.assertEqual(["IN:NSE:LIVE|2026-02-02", "IN:NSE:OLD|2026-02-02"],
                         self.rows("SELECT instrument_id || '|' || session_date FROM bar ORDER BY 1"))
        self.assertEqual(["ingest-old"], self.rows("SELECT id FROM ingest_run ORDER BY id"))
        self.assertEqual([], self.rows("SELECT base_ccy || quote_ccy FROM fx_rate"))
        # The corporate action is a fixture row on a live-ish instrument, so it goes by provider+stamp.
        self.assertEqual([], self.rows("SELECT instrument_id FROM corporate_action"))
        # Verdicts go with their run: the stray pair and the live one's row are both run-scoped.
        self.assertEqual([], self.rows("SELECT code FROM data_quality_issue ORDER BY code"))

    def test_a_live_quote_ingested_on_the_repair_date_survives(self):
        repair.apply(self.connection, SINCE)
        self.assertEqual(["IN:NSE:LIVE"], self.rows(
            "SELECT id FROM instrument WHERE id = 'IN:NSE:LIVE'"))
        self.assertEqual(1, self.connection.execute(
            "SELECT COUNT(*) FROM bar WHERE provider = 'yahoo'").fetchone()[0])

    def test_an_orphaned_instrument_goes_and_one_with_bars_stays(self):
        repair.apply(self.connection, SINCE)
        self.assertEqual(["IN:NSE:LIVE", "IN:NSE:OLD"],
                         self.rows("SELECT id FROM instrument ORDER BY id"))

    def test_running_the_repair_twice_removes_nothing_the_second_time(self):
        repair.apply(self.connection, SINCE)
        second = repair.apply(self.connection, SINCE)
        self.assertEqual(0, second["before"]["removable"])
        self.assertEqual(["ingest-old"], self.rows("SELECT id FROM ingest_run"))


class BackupTests(ScratchDesk):
    def setUp(self):
        super().setUp()
        self.connection.execute("INSERT INTO ingest_run(id, kind, status, started_at)"
                                " VALUES ('to-copy','ingest','completed',?)", (NEW,))
        self.connection.commit()

    def test_the_backup_is_a_queryable_snapshot_and_a_second_one_is_refused(self):
        self.connection.close()
        made = repair.backup(self.path)
        self.assertEqual("quant.before-repair.sqlite3", made.name)
        with closing(sqlite3.connect(made)) as copied:
            self.assertIn("to-copy", [row[0] for row in
                                      copied.execute("SELECT id FROM ingest_run")])
        with self.assertRaises(SystemExit) as caught:
            repair.backup(self.path)
        self.assertIn("already exists", str(caught.exception))


class MainTests(ScratchDesk):
    def test_a_missing_database_is_reported_as_nothing_to_repair(self):
        self.connection.close()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        buffer = io.StringIO()
        with mock.patch.dict(os.environ, {"QP__PATHS__ROOT": tmp.name}), redirect_stdout(buffer):
            self.assertEqual(0, repair.main([]))
        self.assertIn("no database", buffer.getvalue())

    def test_dry_run_prints_the_candidates_without_touching_them(self):
        self.connection.close()
        buffer = io.StringIO()
        with mock.patch.dict(os.environ, {"QP__PATHS__ROOT": str(self.root)}), \
                redirect_stdout(buffer):
            self.assertEqual(0, repair.main([]))
        printed = buffer.getvalue()
        self.assertIn("ingest-stray", printed)
        self.assertIn("would be removed", printed)
        self.assertIn("(left in place)", printed)
        with closing(db.connect(self.path, read_only=True)) as check:
            self.assertEqual(3, check.execute("SELECT COUNT(*) FROM ingest_run").fetchone()[0])
            self.assertEqual(3, check.execute("SELECT COUNT(*) FROM bar").fetchone()[0])


if __name__ == "__main__":
    unittest.main()
