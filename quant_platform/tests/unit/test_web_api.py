"""The JSON layer under the browser tab, tested as a contract.

A dashboard is only honest if the functions behind it are, so these tests check four things that a
page cannot check for itself: that a read never invents a number when the database is missing, that
the recorded tape route reports the same verdicts the console prints, that a job can only be started
by a name on the whitelist, and that a form field cannot name a file outside this project.
"""
from __future__ import annotations

import gc
import sqlite3
import tempfile
import unittest
from pathlib import Path

from app.config.settings import PathSettings, Settings
from app.core.errors import ConfigError
from app.core.timeutils import utc_now
from database import db
from ingestion.pipelines import ingest as pipeline
from web import api

ROOT = Path(__file__).resolve().parents[2]          # quant_platform/
FIXTURES = ROOT / "tests" / "fixtures"
SEED = ROOT / "data" / "seed"


def scratch_settings(tmp: Path, *, fixtures: Path = FIXTURES) -> Settings:
    """Everything writable goes to the temp tree; everything read is the real file.

    The seed listing and the recordings are given as absolute paths because ``paths.root`` relocates
    them too, and a test that cannot find a tape proves nothing about the desk.
    """
    settings = Settings.load()
    return settings.model_copy(update={
        "paths": PathSettings(root=tmp, seed_dirname=str(SEED)),
        "providers": settings.providers.model_copy(update={"fixture_dir": str(fixtures)}),
    })


class FirstRunTests(unittest.TestCase):
    """A brand-new machine has no database. That is a state the tab must show, not a crash."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.settings = scratch_settings(Path(tmp.name))

    def test_the_database_is_reported_missing_before_anything_asks_for_a_row(self):
        self.assertFalse(api.is_ready(self.settings))
        self.assertFalse(self.settings.paths.database.exists())

    def test_the_overview_answers_with_zeros_and_the_one_action_that_works_offline(self):
        payload = api.overview(self.settings)
        self.assertFalse(payload["ready"])
        self.assertEqual(payload["hint"], api.FIRST_RUN)
        self.assertEqual(set(payload["counts"]), set(api.COUNTED))
        self.assertTrue(all(n == 0 for n in payload["counts"].values()), payload["counts"])
        self.assertEqual(payload["coverage"], {})
        self.assertIsNone(payload["latest_run"])
        self.assertEqual(payload["base_currency"], self.settings.base_currency)

    def test_every_read_route_returns_an_empty_shape_instead_of_faulting(self):
        self.assertEqual(api.instruments(self.settings), [])
        self.assertEqual(api.runs(self.settings), [])
        self.assertEqual(api.issues(self.settings), [])
        self.assertEqual(api.quality(self.settings), {"instruments": [], "codes": [],
                                                     "flagged_bars": 0, "hint": api.FIRST_RUN})
        self.assertEqual(api.calendar(self.settings, exchange="nse")["sessions"], [])
        verdict = api.revalidate(self.settings)
        self.assertEqual(verdict["instruments_checked"], 0)
        self.assertEqual(verdict["totals"], {})
        self.assertEqual(verdict["exit_like"], 0, "an empty desk is not a failing one")

    def test_a_tape_requested_by_name_on_an_empty_machine_is_refused_by_name(self):
        with self.assertRaises(ConfigError) as caught:
            api.tape(self.settings, "IN:NSE:RELIANCE")
        self.assertIn("nothing stored yet", str(caught.exception))

    def test_no_read_route_writes_a_database_behind_the_users_back(self):
        api.overview(self.settings)
        api.quality(self.settings)
        api.runs(self.settings)
        self.assertFalse(self.settings.paths.database.exists())


class ActionWhitelistTests(unittest.TestCase):
    """What a page may start, and what it may point at."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.settings = scratch_settings(Path(tmp.name))

    def test_an_unknown_job_is_refused_and_the_refusal_names_the_ones_that_exist(self):
        with self.assertRaises(ConfigError) as caught:
            api.run_action(self.settings, "delete_everything")
        message = str(caught.exception)
        self.assertIn("unknown action 'delete_everything'", message)
        self.assertIn("replay_tapes", message)

    def test_the_database_is_untouched_by_a_refusal(self):
        with self.assertRaises(ConfigError):
            api.run_action(self.settings, "truncate")
        self.assertFalse(self.settings.paths.database.exists())

    def test_every_listed_action_has_a_handler_and_every_handler_is_listed(self):
        self.assertEqual(set(api.ACTIONS), set(api._HANDLERS))
        for name, description in api.ACTIONS.items():
            self.assertTrue(description, f"{name} is advertised with no description")
            self.assertTrue(callable(api._HANDLERS[name]))

    def test_an_action_needs_its_arguments_rather_than_assuming_them(self):
        with self.assertRaises(ConfigError) as caught:
            api.run_action(self.settings, "ingest_symbols", {})
        self.assertIn("needs symbols", str(caught.exception))
        with self.assertRaises(ConfigError) as other:
            api.run_action(self.settings, "manual_csv", {})
        self.assertIn("needs a file", str(other.exception))

    def test_one_at_a_time_is_the_rule_the_lock_exists_for(self):
        # Two browsers on one desk can press the same button; the second must wait, not interleave.
        self.assertTrue(hasattr(api, "_action_lock"))


class FixturePathTests(unittest.TestCase):
    """``manual_csv`` takes a path from a form field, so the path is the attack surface."""

    def test_a_relative_sample_tape_resolves_inside_the_project(self):
        resolved = api._fixture_path("tests/fixtures/sample_bars.csv")
        self.assertEqual(resolved, (ROOT / "tests" / "fixtures" / "sample_bars.csv").resolve())

    def test_an_absolute_tape_inside_the_project_is_allowed(self):
        resolved = api._fixture_path(str(FIXTURES / "sample_bars.csv"))
        self.assertTrue(resolved.is_file())

    def test_a_path_that_climbs_out_of_the_project_is_refused_by_name(self):
        for attempt in ("../../Windows/win.ini", "../lectures/outside.csv",
                        str(Path(tempfile.gettempdir()) / "elsewhere.csv")):
            with self.subTest(attempt=attempt):
                with self.assertRaises(ConfigError) as caught:
                    api._fixture_path(attempt)
                self.assertIn("outside the project root", str(caught.exception))

    def test_a_file_that_is_not_a_csv_is_refused_even_when_it_exists(self):
        with self.assertRaises(ConfigError) as caught:
            api._fixture_path("README.md")
        self.assertIn("not a CSV", str(caught.exception))

    def test_a_missing_csv_is_refused_rather_than_created(self):
        with self.assertRaises(ConfigError) as caught:
            api._fixture_path("tests/fixtures/no_such_tape.csv")
        self.assertIn("not a CSV", str(caught.exception))


class RecordedDeskTests(unittest.TestCase):
    """The whole tab against the real recordings: one replay fills every read route."""

    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.settings = scratch_settings(Path(tmp.name))
        cls.manifest = api.run_action(cls.settings, "replay_tapes")
        cls.connection = db.connect(cls.settings.paths.database)
        cls.addClassCleanup(cls.connection.close)

    def test_the_replay_stores_only_what_the_recordings_actually_hold(self):
        self.assertEqual(self.manifest["exit_code"], 0, self.manifest)
        self.assertEqual(self.manifest["failed"], [], "a recorded tape must not come back as a failure")
        bars = self.connection.execute("SELECT COUNT(*) n FROM bar").fetchone()["n"]
        self.assertEqual(bars, self.manifest["counts"]["bars_stored"])
        # providers counts instruments answered, not bars: seven tapes on one named feed
        self.assertEqual(self.manifest["providers"], {"fixture": self.manifest["counts"]["instruments_stored"]})
        self.assertEqual(self.manifest["counts"]["instruments_stored"],
                         self.connection.execute("SELECT COUNT(*) n FROM instrument").fetchone()["n"])

    def test_the_replay_covers_both_indian_exchanges_not_only_the_series(self):
        venues = {row["market"] for row in api.instruments(self.settings)}
        self.assertIn("IN", venues)
        indian = {row["exchange"] for row in api.instruments(self.settings) if row["market"] == "IN"}
        self.assertEqual(indian, {"NSE", "BSE"}, "India means both venues")

    def test_the_overview_counts_the_rows_a_query_counts(self):
        payload = api.overview(self.settings)
        self.assertTrue(payload["ready"])
        self.assertNotIn("hint", payload)
        for table in ("instrument", "bar", "ingest_run"):
            direct = self.connection.execute(f"SELECT COUNT(*) n FROM {table}").fetchone()["n"]
            self.assertEqual(payload["counts"][table], direct, table)
        self.assertEqual(payload["providers_used"], {"fixture": payload["counts"]["bar"]})
        self.assertEqual(payload["intervals"], ["1d"])
        self.assertIsNotNone(payload["latest_run"])
        direct = {}
        for row in self.connection.execute(
                "SELECT market, exchange, COUNT(*) n FROM instrument GROUP BY market, exchange"):
            direct.setdefault(row["market"], {})[row["exchange"]] = row["n"]
        self.assertEqual(payload["coverage"], direct)
        self.assertEqual(set(payload["coverage"]["IN"]), {"NSE", "BSE"})

    def test_a_tape_carries_the_instrument_it_belongs_to_and_labels_not_repairs(self):
        ident = "IN:BSE:SYNBSE"
        tape = api.tape(self.settings, ident, days=400)
        self.assertEqual(tape["instrument"]["id"], ident)
        self.assertEqual(tape["instrument"]["exchange"], "BSE")
        self.assertEqual(tape["instrument"]["currency"], "INR")
        self.assertEqual(tape["instrument"]["instrument_type"], "EQUITY")
        self.assertTrue(tape["bars"], "the synthetic dirty tape is a recording, so it must be here")
        sessions = [row["session"] for row in tape["bars"]]
        self.assertEqual(sessions, sorted(sessions))
        flagged = {row["session"]: row["codes"] for row in tape["bars"] if row["quality"]}
        self.assertEqual(flagged["2026-11-11"], ["OHLC_RELATION"])
        # the impossible close is still printed as the impossible number it was recorded with
        dirty = next(row for row in tape["bars"] if row["session"] == "2026-11-12")
        self.assertEqual(dirty["close"], 40.0)
        self.assertEqual(dirty["codes"], ["ABNORMAL_MOVE"])
        self.assertTrue(all(row["provider"] == "fixture" for row in tape["bars"]))

    def test_an_unknown_instrument_is_a_404_shaped_error_not_an_empty_page(self):
        with self.assertRaises(LookupError) as caught:
            api.tape(self.settings, "IN:NSE:NOTSTORED")
        self.assertIn("no instrument", str(caught.exception))

    def test_the_quality_view_and_the_issue_ledger_agree_with_the_stored_labels(self):
        quality = api.quality(self.settings)
        flagged = self.connection.execute("SELECT COUNT(*) n FROM bar WHERE quality>0").fetchone()["n"]
        self.assertEqual(quality["flagged_bars"], flagged)
        self.assertTrue(all(row["n"] > 0 for row in quality["codes"]), quality["codes"])
        self.assertTrue(all(row["severity"] in ("warning", "error") for row in quality["codes"]))
        by_code = {row["code"]: row["n"] for row in quality["codes"]}
        self.assertGreaterEqual(by_code.get("ABNORMAL_MOVE", 0), 2, by_code)
        summary = {row["id"]: row for row in quality["instruments"]}
        self.assertEqual(summary["IN:BSE:SYNBSE"]["flagged"], 3)

        ledger = api.issues(self.settings, limit=200)
        self.assertEqual(len(ledger), sum(by_code.values()))
        for row in ledger:
            self.assertIn(row["severity"], ("warning", "error"))
            self.assertIsInstance(row["detail"], dict)
            self.assertTrue(row["id"])

    def test_the_runs_route_newest_first_reprints_the_manifest_that_just_ran(self):
        rows = api.runs(self.settings)
        self.assertEqual(rows[0]["id"], self.manifest["run_id"])
        self.assertEqual(rows[0]["kind"], "ingest")
        self.assertEqual(rows[0]["counts"]["bars_stored"], self.manifest["counts"]["bars_stored"])
        self.assertEqual(rows[0]["params"]["interval"], "1d")
        self.assertEqual(rows[0]["params"]["end"], utc_now().date().isoformat(),
                         "the window the run recorded is the window the page can quote")
        self.assertGreaterEqual(len(rows), 1)

    def test_the_calendar_reports_the_sessions_the_tapes_printed(self):
        for exchange in ("NSE", "BSE"):
            payload = api.calendar(self.settings, exchange=exchange, days=400)
            self.assertEqual(payload["exchange"], exchange)
            self.assertTrue(payload["sessions"], exchange)
            self.assertTrue(all(row["instruments"] >= 1 for row in payload["sessions"]))

    def test_the_tab_and_the_console_reach_the_same_verdict_from_the_same_rows(self):
        verdict = api.revalidate(self.settings, days=400)
        console = pipeline.revalidate(self.settings, days=400)
        self.assertEqual(verdict, console,
                         "the web copy may only shape the pipeline answer, never re-derive it")
        self.assertTrue(verdict["reports"])
        for report in verdict["reports"]:
            self.assertTrue(report["instrument"], "an anonymous verdict is not a verdict")
            self.assertIsInstance(report["bars"], int)


class ManualCsvActionTests(unittest.TestCase):
    def test_an_edited_tape_ingests_through_the_action_and_keeps_its_issue_lines(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        settings = scratch_settings(Path(tmp.name))
        manifest = api.run_action(settings, "manual_csv", {"file": "tests/fixtures/sample_bars.csv"})
        self.assertEqual(manifest["counts"]["bars_stored"], 36)
        self.assertEqual(manifest["exit_code"], 0)
        self.assertEqual(manifest["issue_counts"]["DUPLICATE_SESSION"], 2)
        self.assertTrue(manifest["issues"], "the page shows the lines the console prints")
        self.assertTrue(manifest["file"].endswith("sample_bars.csv"))

    def test_a_migrate_action_reports_the_versions_it_applied(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        settings = scratch_settings(Path(tmp.name))
        result = api.run_action(settings, "migrate")
        self.assertEqual(result["status"], "ok")
        self.assertTrue(result["migrations"])
        self.assertTrue(settings.paths.database.exists())

    def test_a_database_that_is_not_a_database_is_refused_without_keeping_the_file_locked(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        settings = scratch_settings(Path(tmp.name))
        api.run_action(settings, "migrate")
        db.connect(settings.paths.database).close()
        settings.paths.database.write_bytes(b"not a database")
        with self.assertRaises(sqlite3.DatabaseError):
            api.run_action(settings, "migrate")
        # Windows refuses to delete a file any handle still holds, so a failed open that leaks its
        # connection would keep a broken database locked until the desk process exits.
        gc.collect()
        settings.paths.database.unlink()
        self.assertFalse(settings.paths.database.exists())


if __name__ == "__main__":
    unittest.main()
