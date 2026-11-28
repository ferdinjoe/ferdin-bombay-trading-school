"""The CLI is the only surface a reader meets, so its promises are tested here.

Three things are checked: that every documented command parses to a handler, that a symbol typed at
the prompt resolves to the venue the published listings name rather than to a guess, and that a
report command judges a stored tape by the instrument it really is.
"""
from __future__ import annotations

import argparse
import io
import json
import os
import socket
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from datetime import date, timedelta
from pathlib import Path
from unittest import mock

import main as cli
from app.config.settings import Settings
from app.core.errors import ConfigError
from database import db, repository
from ingestion.models import Bar, BarBatch, Instrument, InstrumentType
from ingestion.pipelines import ingest as pipeline
from ingestion.providers import PROVIDERS

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests" / "fixtures"


class ParserTests(unittest.TestCase):
    def setUp(self):
        self.parser = cli.build_parser()

    def parse(self, *argv):
        return self.parser.parse_args(list(argv))

    def test_every_command_in_the_help_text_has_a_handler(self):
        for name in ("status", "migrate", "ingest", "quality", "validate", "manual", "holdings",
                     "selftest"):
            if name == "manual":
                args = self.parse("manual", "--file", "x.csv")
            elif name == "holdings":
                args = self.parse("holdings", "--set", "NSE:RELIANCE", "--qty", "25")
            else:
                args = self.parse(name)
            self.assertEqual(args.command, name)
            self.assertTrue(callable(getattr(cli, f"command_{name}")), f"{name} has no handler")

    def test_repeated_flags_accumulate_instead_of_overwriting(self):
        args = self.parse("ingest", "--universe", "NIFTY50", "--universe", "SENSEX",
                          "--symbol", "NSE:RELIANCE", "--symbol", "AAPL", "--provider", "yahoo")
        self.assertEqual(args.universes, ["NIFTY50", "SENSEX"])
        self.assertEqual(args.symbols, ["NSE:RELIANCE", "AAPL"])
        self.assertEqual(args.providers, ["yahoo"])
        self.assertTrue(args.fixture is False)

    def test_the_defaults_are_the_ones_the_config_file_agrees_to(self):
        settings = Settings.load()
        args = self.parse("ingest")
        self.assertIsNone(args.limit, "no limit means the configured ceiling applies")
        self.assertEqual(args.interval, settings.ingest.interval)
        self.assertEqual(tuple(settings.ingest.provider_order), ("yahoo", "nse_archive", "fixture"))
        self.assertTrue(set(settings.ingest.provider_order) <= set(PROVIDERS))

    def test_an_unknown_command_is_refused_before_any_handler_runs(self):
        with self.assertRaises(SystemExit):
            with redirect_stdout(io.StringIO()):
                self.parse("backtest")

    def test_manual_demands_a_file_rather_than_assuming_the_sample(self):
        with self.assertRaises(SystemExit):
            with redirect_stdout(io.StringIO()):
                self.parse("manual")


class SymbolResolutionTests(unittest.TestCase):
    """What a typed symbol means: the listing answers, and only the listing."""

    def setUp(self):
        self.settings = Settings.load()

    def rows(self, *symbols, **kw):
        return pipeline.rows_for_symbols(list(symbols), self.settings, **kw)

    def test_a_bare_name_returns_every_venue_that_publishes_it(self):
        rows = self.rows("RELIANCE")
        self.assertEqual({row.exchange for row in rows}, {"NSE", "BSE"})
        self.assertEqual({row.market for row in rows}, {"IN"})
        self.assertTrue(all(row.symbol == "RELIANCE" for row in rows))

    def test_a_written_venue_is_a_constraint_not_a_suggestion(self):
        self.assertEqual({row.exchange for row in self.rows("NSE:RELIANCE")}, {"NSE"})
        self.assertEqual({row.exchange for row in self.rows("TCS.BO")}, {"BSE"})
        self.assertEqual({row.symbol for row in self.rows("BSE:TCS")}, {"TCS"})

    def test_an_exchange_filter_narrows_a_bare_name(self):
        rows = self.rows("RELIANCE", exchanges=["NSE"])
        self.assertEqual({row.exchange for row in rows}, {"NSE"})

    def test_an_index_carries_its_venue_from_the_seed(self):
        rows = self.rows("^NSEI")
        self.assertEqual({(row.exchange, row.instrument_type) for row in rows},
                         {("NSE", InstrumentType.INDEX)})

    def test_a_name_no_listing_publishes_on_no_venue_named_is_refused(self):
        with self.assertRaises(ConfigError) as caught:
            self.rows("QQZZWWX")
        self.assertIn("NSE:QQZZWWX", str(caught.exception))

    def test_one_name_is_one_row_even_when_six_universes_publish_it(self):
        rows = self.rows("RELIANCE", "RELIANCE", "NSE:RELIANCE")
        ids = [row.instrument_id for row in rows]
        self.assertEqual(len(ids), len(set(ids)), "the fetch list must not repeat a tape")


class CommandTests(unittest.TestCase):
    """Handlers get their own temporary root, so a test never writes into the project's data dir."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.env = {"QP__PATHS__ROOT": str(self.tmp), "QP__PROVIDERS__FIXTURE_DIR": str(FIXTURES)}

    def test_migrate_creates_a_schema_at_the_configured_root(self):
        buffer = io.StringIO()
        with mock.patch.dict(os.environ, self.env), redirect_stdout(buffer):
            self.assertEqual(cli.main(["migrate"]), 0)
        created = self.tmp / "data" / "quant.sqlite3"
        self.assertTrue(created.exists(), buffer.getvalue())
        with closing(sqlite3.connect(created)) as connection:
            names = {row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
        for table in ("instrument", "bar", "universe_member", "raw_response", "ingest_run",
                      "data_quality_issue", "holding", "schema_migration"):
            self.assertIn(table, names)
        # A second migrate must not re-apply or double-stamp anything.
        with mock.patch.dict(os.environ, self.env), redirect_stdout(io.StringIO()):
            self.assertEqual(cli.main(["migrate"]), 0)
        with closing(sqlite3.connect(created)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM schema_migration").fetchone()[0],
                             len(db.MIGRATIONS))

    def test_status_names_the_desk_tab_and_says_whether_it_is_answering(self):
        # The console is where a reader checks the config, so it has to say where the tab lives and
        # whether pressing the shortcut will find a server. A wrong URL here means a blank tab later.
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        free_port = probe.getsockname()[1]
        probe.close()
        buffer = io.StringIO()
        with mock.patch.dict(os.environ, {**self.env, "QP__WEB__PORT": str(free_port)}), \
                redirect_stdout(buffer):
            self.assertEqual(cli.main(["status", "--no-probe"]), 0)
        text = buffer.getvalue()
        self.assertIn(f"http://127.0.0.1:{free_port}/", text)
        self.assertIn("not running", text)
        self.assertIn("fingerprint", text)

    def test_an_offline_ingest_through_the_cli_stores_the_recorded_tape(self):
        buffer = io.StringIO()
        with mock.patch.dict(os.environ, self.env), redirect_stdout(buffer):
            code = cli.main(["ingest", "--fixture", "--symbol", "NSE:RELIANCE",
                             "--start", "2026-02-02", "--end", "2026-02-27"])
        payload = json.loads(buffer.getvalue().split("\n\n")[0])
        self.assertEqual(code, 0, buffer.getvalue())
        self.assertEqual(payload["counts"]["instruments_stored"], 1)
        self.assertGreater(payload["counts"]["bars_stored"], 10)
        self.assertEqual(payload["providers"], {"fixture": 1})
        manifest = list((self.tmp / "data" / "processed").glob("run_*.json"))
        self.assertEqual(len(manifest), 1)
        stored = json.loads(manifest[0].read_text(encoding="utf-8"))
        self.assertEqual(stored["window"], {"start": "2026-02-02", "end": "2026-02-27",
                                            "interval": "1d"})

    def test_the_exit_code_separates_a_clean_run_from_a_partial_one(self):
        buffer = io.StringIO()
        with mock.patch.dict(os.environ, self.env), redirect_stdout(buffer):
            code = cli.main(["ingest", "--fixture", "--symbol", "NSE:RELIANCE", "--symbol", "NSE:INFY",
                             "--start", "2026-02-02", "--end", "2026-02-27"])
        self.assertEqual(code, 2, "one tape stored and one refused is a partial run")
        self.assertIn("IN:NSE:INFY", buffer.getvalue())


class HoldingsCommandTests(CommandTests):
    """The console writes the owner's book, so its exit codes and its printed numbers are the contract."""

    def tape(self) -> None:
        with mock.patch.dict(os.environ, self.env), redirect_stdout(io.StringIO()):
            self.assertEqual(cli.main(["ingest", "--fixture", "--symbol", "NSE:RELIANCE",
                                       "--start", "2026-02-02", "--end", "2026-02-27"]), 0)

    def invoke(self, *argv) -> tuple[int, str]:
        buffer = io.StringIO()
        with mock.patch.dict(os.environ, self.env), redirect_stdout(buffer):
            code = cli.main(list(argv))
        return code, buffer.getvalue()

    def test_an_empty_book_tells_the_reader_how_to_fill_it(self):
        code, text = self.invoke("holdings")
        self.assertEqual(code, 0, text)
        self.assertIn("no positions recorded", text)
        self.assertIn("holdings --set", text)

    def test_a_declared_position_is_marked_from_the_stored_tape_and_says_which_source(self):
        self.tape()
        code, text = self.invoke("holdings", "--set", "NSE:RELIANCE", "--qty", "25", "--cost", "1240.50")
        self.assertEqual(code, 0, text)
        printed = json.loads(text)
        self.assertEqual(printed["status"], "new")
        self.assertEqual(printed["position"]["instrument"], "IN:NSE:RELIANCE")
        self.assertIsNotNone(printed["mark"]["mark"], text)
        code, text = self.invoke("holdings")
        self.assertEqual(code, 0, text)
        self.assertIn("IN:NSE:RELIANCE", text)
        self.assertIn("fixture", text, "a mark must name the provider it came from")
        self.assertIn("priced 1 of 1 position", text)

    def test_a_set_without_a_quantity_is_refused_rather_than_defaulted(self):
        self.tape()
        code, text = self.invoke("holdings", "--set", "NSE:RELIANCE")
        self.assertEqual(code, 1, text)
        self.assertIn("needs --qty", text)

    def test_a_name_the_repository_does_not_hold_is_refused_not_created(self):
        code, text = self.invoke("holdings", "--set", "NSE:NOSTORED", "--qty", "10")
        self.assertEqual(code, 1, text)
        self.assertIn("no stored instrument", text)

    def test_a_window_before_the_tape_leaves_the_position_unpriced_and_names_it(self):
        self.tape()
        self.invoke("holdings", "--set", "NSE:RELIANCE", "--qty", "25", "--cost", "1240.50")
        code, text = self.invoke("holdings", "--as-of", "2025-01-01")
        self.assertEqual(code, 0, text)
        self.assertIn("no tape", text)
        self.assertIn("left out  IN:NSE:RELIANCE [primary]: no INR tape stored for it", text)
        self.assertIn("priced 0 of 1", text)

    def test_the_json_flag_prints_the_same_book_the_tab_renders(self):
        self.tape()
        self.invoke("holdings", "--set", "NSE:RELIANCE", "--qty", "25", "--cost", "1240.50")
        code, text = self.invoke("holdings", "--json")
        self.assertEqual(code, 0, text)
        payload = json.loads(text)
        self.assertEqual(payload["base_currency"], "INR")
        self.assertEqual(len(payload["rows"]), 1)
        self.assertEqual(payload["totals"]["priced"], 1)
        self.assertEqual(payload["totals"]["excluded"], [])

    def test_forgetting_a_position_nobody_declared_exits_one(self):
        self.tape()
        code, text = self.invoke("holdings", "--remove", "NSE:RELIANCE")
        self.assertEqual(code, 1, text)
        self.assertIn("not held", text)

    def test_the_shipped_template_is_refused_row_by_row_and_exits_two(self):
        self.tape()
        code, text = self.invoke("holdings", "--import", str(ROOT / "data" / "seed"
                                                            / "positions_template.csv"))
        self.assertEqual(code, 2, text)
        payload = json.loads(text.split("\n\n")[0])
        self.assertEqual(payload["positions_stored"], 0)
        self.assertEqual(len(payload["refused"]), 2)
        self.assertIn("priced 0 of 0", text)


class ReportCommandTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.settings = Settings.load()
        from app.config.settings import PathSettings

        self.settings = self.settings.model_copy(update={"paths": PathSettings(root=Path(tmp.name))})
        self.connection = db.connect(self.settings.paths.database)
        self.addCleanup(self.connection.close)
        db.migrate(self.connection)

    def store(self, symbol: str, kind: InstrumentType, volume: float | None) -> None:
        instrument = Instrument(market="IN", exchange="NSE", symbol=symbol, currency="INR",
                                provider_symbol=f"{symbol}.NS", instrument_type=kind,
                                timezone="Asia/Kolkata")
        days = [date.today() - timedelta(days=offset) for offset in (5, 4, 3)]
        batch = BarBatch(instrument=instrument, provider="fixture", interval="1d", bars=[
            Bar(instrument_id=instrument.id, interval="1d", session_date=day, close=100.0 + index,
                open=100.0 + index, high=101.0 + index, low=99.0 + index, volume=volume,
                currency="INR", provider="fixture")
            for index, day in enumerate(days)
        ])
        with db.transaction(self.connection):
            repository.upsert_instrument(self.connection, instrument)
            repository.insert_bars(self.connection, batch, {})

    def test_validate_judges_a_currency_tape_as_a_currency_not_as_a_quiet_equity(self):
        self.store("SYNTHIDX", InstrumentType.CURRENCY, 0.0)
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            code = cli.command_validate(argparse.Namespace(days=30, limit=10), self.settings)
        printed = buffer.getvalue()
        self.assertEqual(code, 0, printed)
        self.assertNotIn("VOLUME_SPARSE", printed,
                         "an equity-only rule must not be spent on a currency series")
        self.assertNotIn("NULL_VOLUME", printed)

    def test_validate_reports_a_real_relation_break_and_returns_a_failing_code(self):
        instrument = Instrument(market="IN", exchange="NSE", symbol="SYNBBAD", currency="INR",
                                provider_symbol="SYNBBAD.NS", timezone="Asia/Kolkata")
        days = [date.today() - timedelta(days=offset) for offset in (4, 3)]
        batch = BarBatch(instrument=instrument, provider="fixture", interval="1d", bars=[
            Bar(instrument_id=instrument.id, interval="1d", session_date=days[0], close=100.0,
                open=100.0, high=101.0, low=99.0, volume=10.0, currency="INR", provider="fixture"),
            Bar(instrument_id=instrument.id, interval="1d", session_date=days[1], close=102.0,
                open=102.0, high=101.0, low=100.0, volume=10.0, currency="INR", provider="fixture"),
        ])
        with db.transaction(self.connection):
            repository.upsert_instrument(self.connection, instrument)
            repository.insert_bars(self.connection, batch, {})
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            code = cli.command_validate(argparse.Namespace(days=30, limit=10), self.settings)
        self.assertEqual(code, 1, buffer.getvalue())
        self.assertIn("OHLC_RELATION", buffer.getvalue())

    def test_quality_lists_the_stored_tapes_with_their_verdict(self):
        self.store("SYNTHQ", InstrumentType.EQUITY, 1000.0)
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            code = cli.command_quality(argparse.Namespace(limit=10), self.settings)
        self.assertEqual(code, 0)
        self.assertIn("IN:NSE:SYNTHQ", buffer.getvalue())


if __name__ == "__main__":
    unittest.main()
