"""Core primitives: identity, time, the raw archive, exchange routing, configuration.

These carry the guarantees every later phase leans on, so they are tested at the seams where a
wrong answer would silently corrupt data: symbol normalisation, the exchange a session date belongs
to, and the rule that a secret never reaches the config fingerprint.
"""
from __future__ import annotations

import inspect
import os
import tempfile
import time
import unittest
from datetime import date, datetime, timezone
from pathlib import Path

from app.config.markets import (
    EXCHANGES,
    get_exchange,
    get_market,
    markets_for,
    resolve_exchange_hint,
)
from app.config.settings import Settings
from app.core.errors import ConfigError
from app.core.fs import archive_path, read_raw, store_raw
from app.core.http import HttpClient, HostLimiter
from app.core.ids import instrument_id, normalise_symbol, short, sha256_text, split_instrument_id
from app.core.timeutils import EPOCH, business_days, epoch_to_date, from_epoch, parse_date, to_iso, zone


class IdentityTests(unittest.TestCase):
    def test_keeps_the_punctuation_real_tickters_use(self):
        self.assertEqual(normalise_symbol(" brk.b "), "BRK.B")
        self.assertEqual(normalise_symbol("M&M"), "M&M")
        self.assertEqual(normalise_symbol("^NSEI"), "^NSEI")
        self.assertEqual(normalise_symbol("BAJAJ-AUTO"), "BAJAJ-AUTO")

    def test_rejects_a_symbol_with_no_characters(self):
        with self.assertRaises(ValueError):
            normalise_symbol("...")
        with self.assertRaises(ValueError):
            normalise_symbol("   ")

    def test_instrument_id_carries_the_venue(self):
        # RELIANCE on NSE and RELIANCE on BSE are two instruments, not one with a suffix.
        self.assertEqual(instrument_id("IN", "NSE", "RELIANCE"), "IN:NSE:RELIANCE")
        self.assertNotEqual(instrument_id("IN", "NSE", "RELIANCE"), instrument_id("IN", "BSE", "RELIANCE"))
        self.assertEqual(split_instrument_id("IN:BSE:TCS"), ("IN", "BSE", "TCS"))

    def test_short_is_stable_and_bounded(self):
        digest = sha256_text("payload")
        self.assertEqual(short(digest), digest[:16])
        self.assertEqual(len(short(digest, 8)), 8)


class TimeTests(unittest.TestCase):
    def test_parses_the_formats_the_sources_print(self):
        # NSE archive files say 31-Mar-2026, Nasdaq says 20260331, a CSV says 31/03/2026.
        for text in ("2026-03-31", "20260331", "31-03-2026", "31/03/2026", "31-Mar-2026",
                     "2026-03-31T09:15:00+05:30"):
            self.assertEqual(parse_date(text), date(2026, 3, 31), text)
        self.assertEqual(parse_date(date(2026, 3, 31)), date(2026, 3, 31))

    def test_a_date_no_source_prints_is_an_error_not_a_default(self):
        for junk in ("not a date", "2026-13-45", ""):
            with self.assertRaises(ValueError, msg=junk):
                parse_date(junk)

    def test_a_session_epoch_becomes_the_exchange_day_not_the_utc_day(self):
        # 2026-11-16T18:30Z is 2026-11-17 morning in Kolkata: the NSE close belongs to the 17th.
        epoch = int(datetime(2026, 11, 16, 18, 30, tzinfo=timezone.utc).timestamp())
        self.assertEqual(epoch_to_date(epoch, "Asia/Kolkata"), date(2026, 11, 17))
        self.assertEqual(epoch_to_date(epoch, "UTC"), date(2026, 11, 16))

    def test_a_pre_1970_epoch_reads_the_same_on_windows_as_everywhere_else(self):
        # fromtimestamp(-252_322_200) raises OSError [Errno 22] on this platform and works on Linux,
        # which is how an old NYSE name's first trade date used to kill a live ingest mid-run.
        self.assertEqual(from_epoch(-252322200).date(), date(1962, 1, 2))
        self.assertEqual(from_epoch(0), EPOCH)
        self.assertEqual(epoch_to_date(-252322200, "America/New_York"), date(1962, 1, 2))

    def test_business_days_are_weekdays_inclusive_and_skip_weekends(self):
        # The gap checker filters the endpoints itself, so the helper must not quietly drop them.
        days = business_days(date(2026, 11, 13), date(2026, 11, 20))   # Fri -> Fri
        self.assertEqual(days, [date(2026, 11, day) for day in (13, 16, 17, 18, 19, 20)])

    def test_unknown_timezone_is_refused_not_assumed(self):
        # Falling back to UTC would file an NSE session under the wrong calendar day.
        with self.assertRaises(ConfigError):
            zone("Mars/Phobos")

    def test_to_iso_round_trips(self):
        self.assertEqual(to_iso(date(2026, 1, 5)), "2026-01-05")


class ExchangeRoutingTests(unittest.TestCase):
    def test_india_has_both_venues_and_neither_is_an_alias_of_the_other(self):
        self.assertEqual({m.code for m in markets_for(["IN"])}, {"IN"})
        self.assertEqual({m.code for m in markets_for(None)}, {"IN", "US", "SG"})
        self.assertEqual(get_market("IN").exchanges, (get_exchange("NSE"), get_exchange("BSE")))
        self.assertEqual(get_exchange("NSE").yahoo_suffix, ".NS")
        self.assertEqual(get_exchange("BSE").yahoo_suffix, ".BO")
        self.assertEqual(get_exchange("NSE").timezone, "Asia/Kolkata")

    def test_suffix_is_applied_once(self):
        nse = get_exchange("NSE")
        self.assertEqual(nse.provider_symbol("RELIANCE"), "RELIANCE.NS")
        self.assertEqual(nse.provider_symbol("RELIANCE.NS"), "RELIANCE.NS")
        self.assertEqual(get_exchange("SGX").provider_symbol("D05"), "D05.SI")

    def test_us_and_indices_travel_bare(self):
        self.assertEqual(get_exchange("NASDAQ").provider_symbol("AAPL"), "AAPL")
        self.assertEqual(get_exchange("NYSE").provider_symbol("BRK.B"), "BRK.B")
        self.assertEqual(get_exchange("NSE").provider_symbol("^NSEI"), "^NSEI")
        self.assertEqual(get_exchange("FX").provider_symbol("USDINR"), "USDINR=X")
        self.assertEqual(get_exchange("FX").provider_symbol("USDINR=X"), "USDINR=X")

    def test_hint_parser_accepts_written_venues_and_refuses_to_invent_one(self):
        for raw, code, tick in (("NSE:RELIANCE", "NSE", "RELIANCE"), ("BSE:TCS.BO", "BSE", "TCS"),
                                ("TCS.BO", "BSE", "TCS"), ("RELIANCE.NS", "NSE", "RELIANCE"),
                                ("^BSESN", "BSE", "^BSESN"), ("^NSEI", "NSE", "^NSEI"),
                                ("D05.SI", "SGX", "D05")):
            exchange, parsed = resolve_exchange_hint(raw)
            self.assertEqual((exchange.code, parsed), (code, tick), raw)
        # A bare ticker names no venue: RELIANCE trades on both Indian exchanges and nothing in
        # "AAPL" says NYSE rather than NASDAQ, so the seed listing answers those, not this parser.
        for raw in ("RELIANCE", "AAPL"):
            with self.assertRaises(ConfigError, msg=raw):
                resolve_exchange_hint(raw)
        self.assertEqual(resolve_exchange_hint("AAPL", default=get_exchange("NASDAQ"))[0].code, "NASDAQ")

    def test_a_ticker_returned_without_its_vendor_suffix(self):
        # The suffix identifies the exchange, so it must not survive into the name and the id.
        self.assertEqual(resolve_exchange_hint("BSE:TCS.BO"), (get_exchange("BSE"), "TCS"))
        self.assertEqual(instrument_id("IN", "BSE", resolve_exchange_hint("TCS.BO")[1]), "IN:BSE:TCS")
        with self.assertRaises(ConfigError):
            resolve_exchange_hint("NSE:TCS.BO")     # two venues in one symbol is a contradiction

    def test_every_registered_exchange_belongs_to_a_registered_market(self):
        for code, exchange in EXCHANGES.items():
            self.assertIs(get_exchange(code), exchange)
            self.assertEqual(get_market(exchange.market).code, exchange.market)


class RawArchiveTests(unittest.TestCase):
    def test_stores_gzip_content_addressed_and_skips_a_repeat(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            when = datetime(2026, 11, 17, 6, 0, tzinfo=timezone.utc)
            first, digest = store_raw(root, "yahoo", when, b'{"chart":1}', "json")
            self.assertTrue(first.exists())
            self.assertEqual(read_raw(first), b'{"chart":1}')
            self.assertEqual([first.parents[i].name for i in (2, 1, 0)], ["2026", "11", "17"])
            self.assertEqual(archive_path(root, "yahoo", when, digest, "json"), first)
            again, digest2 = store_raw(root, "yahoo", when, b'{"chart":1}', "json")
            self.assertEqual((again, digest2), (first, digest))     # same bytes -> same file

    def test_different_bytes_are_a_different_object(self):
        with tempfile.TemporaryDirectory() as tmp:
            when = datetime(2026, 11, 17, 6, 0, tzinfo=timezone.utc)
            a, _ = store_raw(Path(tmp), "yahoo", when, b"a", "json")
            b, _ = store_raw(Path(tmp), "yahoo", when, b"b", "json")
            self.assertNotEqual(a, b)


class BudgetTests(unittest.TestCase):
    def test_a_host_earns_its_spacing(self):
        limiter = HostLimiter(min_interval_s=0.05, per_minute=60)
        started = time.monotonic()
        limiter.acquire()
        limiter.acquire()
        self.assertGreaterEqual(time.monotonic() - started, 0.04)

    def test_only_a_retryable_status_earns_a_second_attempt(self):
        # 429 and 5xx can recover by waiting; 403 and 404 are the venue answering, so hammering it
        # spends the free budget for nothing and gets this host blocked.
        default = inspect.signature(HttpClient.get).parameters["retry_statuses"].default
        self.assertEqual(sorted(default), [408, 425, 429, 500, 502, 503, 504])
        for refused in (401, 403, 404):
            self.assertNotIn(refused, default)


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.saved = {k: v for k, v in os.environ.items() if k.startswith("QP__")}
        for key in self.saved:
            del os.environ[key]

    def tearDown(self):
        for key in [k for k in os.environ if k.startswith("QP__") or k == "ALPHAVANTAGE_API_KEY"]:
            del os.environ[key]
        os.environ.update(self.saved)

    def test_loads_the_shipped_file(self):
        settings = Settings.load()
        self.assertEqual(settings.base_currency, "INR")
        self.assertTrue(settings.paths.database.name.endswith(".sqlite3"))
        self.assertIn("yahoo", settings.ingest.provider_order)

    def test_a_configured_root_relocates_the_whole_tree(self):
        # Nothing else in the platform takes a data directory argument, so this override is how a
        # scratch run is kept out of the working database. It used to be re-stamped back to the
        # install directory after the overrides ran, which quietly sent test writes into real data.
        os.environ["QP__PATHS__ROOT"] = str(Path(tempfile.gettempdir()) / "qp-scratch-root")
        settings = Settings.load()
        self.assertEqual(settings.paths.root.name, "qp-scratch-root")
        self.assertEqual(settings.paths.database.parts[-3:], ("qp-scratch-root", "data", "quant.sqlite3"))
        self.assertEqual(settings.paths.raw.parent.name, "data")

    def test_env_overrides_both_documented_shapes(self):
        os.environ["QP__INGEST__MAX_INSTRUMENTS"] = "5"
        os.environ["QP__LOG__LEVEL"] = "DEBUG"
        os.environ["QP__INGEST__PROVIDER_ORDER"] = "yahoo,fixture"
        settings = Settings.load()
        self.assertEqual(settings.ingest.max_instruments, 5)
        self.assertEqual(settings.log_level, "DEBUG")
        self.assertEqual(list(settings.ingest.provider_order), ["yahoo", "fixture"])

    def test_an_override_that_names_nothing_fails_loudly(self):
        os.environ["QP__INGEST__NOT_A_SETTING"] = "1"
        with self.assertRaises(ConfigError):
            Settings.load()

    def test_fingerprint_ignores_the_api_key_but_not_a_limit(self):
        without = Settings.load()
        os.environ["ALPHAVANTAGE_API_KEY"] = "secret-value"
        with_key = Settings.load()
        self.assertEqual(with_key.providers.alpha_vantage_api_key, "secret-value")
        self.assertEqual(with_key.config_fingerprint, without.config_fingerprint)
        os.environ["QP__VALIDATION__MAX_CALENDAR_GAP"] = "9"
        self.assertNotEqual(Settings.load().config_fingerprint, without.config_fingerprint)

    def test_a_non_numeric_override_is_rejected_by_the_schema(self):
        os.environ["QP__INGEST__MAX_INSTRUMENTS"] = "many"
        with self.assertRaises(ConfigError):
            Settings.load()


if __name__ == "__main__":
    unittest.main()
