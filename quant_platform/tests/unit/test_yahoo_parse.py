"""The Yahoo v8 chart parser, exercised only against recorded payloads.

Every number asserted here came off the wire once and is now frozen in tests/fixtures, so a parser
edit cannot pass by re-fetching a different tape. The 5-year RELIANCE recording is the one with
corporate actions and a long series; the short recordings pin the per-venue shapes.
"""
from __future__ import annotations

import json
import unittest
from datetime import date
from pathlib import Path

from app.core.errors import ProviderUnavailable, SymbolNotFound
from app.config.settings import Settings
from ingestion.models import Instrument, InstrumentType, UniverseRow
from ingestion.normalizers import instrument_from_row, merge_provider_meta
from ingestion.providers.fixture import FixtureProvider
from ingestion.providers.yahoo import parse_chart_payload

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"

RELIANCE = Instrument(market="IN", exchange="NSE", symbol="RELIANCE", provider_symbol="RELIANCE.NS",
                      currency="INR", name="Reliance Industries", timezone="Asia/Kolkata")


def payload(name: str) -> dict:
    document = json.loads((FIXTURES / name).read_text(encoding="utf-8"))
    chart = document.get("chart") or document
    return (chart.get("result") or [{}])[0]


class ChartParseTests(unittest.TestCase):
    def test_five_year_nse_tape_parses_in_full(self):
        bars, actions, meta = parse_chart_payload(payload("yahoo_reliance_5y.json"), RELIANCE, "1d", "yahoo", None)
        self.assertEqual(len(bars), 1236)
        self.assertEqual(bars[0].session_date, date(2021, 11, 17))
        self.assertEqual(bars[-1].session_date, date(2026, 11, 17))
        self.assertEqual(meta["venue"], "NSE")
        self.assertEqual(meta["exchange_code"], "NSI")        # the code Yahoo prints, before mapping
        self.assertTrue(all(bar.instrument_id == "IN:NSE:RELIANCE" for bar in bars))
        self.assertTrue(all(bar.currency == "INR" for bar in bars))

    def test_adj_close_and_close_are_kept_apart(self):
        # Split- and dividend-adjusted close is a different series; overwriting close with it makes
        # every historical return wrong.
        bars, _, _ = parse_chart_payload(payload("yahoo_reliance_5y.json"), RELIANCE, "1d", "yahoo", None)
        first = bars[0]
        self.assertIsNotNone(first.adj_close)
        self.assertNotEqual(first.adj_close, first.close)
        self.assertLess(first.adj_close, first.close)         # older sessions are adjusted down

    def test_every_bar_is_internally_consistent(self):
        bars, _, _ = parse_chart_payload(payload("yahoo_reliance_5y.json"), RELIANCE, "1d", "yahoo", None)
        self.assertTrue(all(bar.is_complete() for bar in bars))
        self.assertTrue(all(bar.high >= bar.low for bar in bars))
        self.assertEqual(bars, sorted(bars, key=lambda bar: bar.session_date))
        self.assertEqual(len({bar.session_date for bar in bars}), len(bars))

    def test_corporate_actions_come_from_the_same_response(self):
        _, actions, _ = parse_chart_payload(payload("yahoo_reliance_5y.json"), RELIANCE, "1d", "yahoo", None)
        self.assertEqual(len(actions), 6)
        self.assertEqual({action.action_type for action in actions}, {"dividend", "split"})
        self.assertTrue(all(action.instrument_id == RELIANCE.id for action in actions))
        self.assertTrue(all(action.ex_date is not None for action in actions))
        splits = [action for action in actions if action.action_type == "split"]
        self.assertTrue(all(s.ratio_numerator and s.ratio_denominator for s in splits))

    def test_each_venue_keeps_its_own_currency_and_timezone(self):
        cases = {
            "yahoo_tcs_bse.json": ("IN", "BSE", "INR", "Asia/Kolkata"),
            "yahoo_dbs.json": ("SG", "SGX", "SGD", "Asia/Singapore"),
            "yahoo_aapl.json": ("US", "NASDAQ", "USD", "America/New_York"),
        }
        for name, (market, exchange, currency, tz) in cases.items():
            instrument = Instrument(market=market, exchange=exchange, symbol="X", currency=currency)
            bars, _, meta = parse_chart_payload(payload(name), instrument, "1d", "yahoo", None)
            self.assertTrue(bars, name)
            self.assertEqual(meta["currency"], currency, name)
            self.assertEqual(meta["timezone"], tz, name)
            self.assertEqual(bars[0].session_date, bars[0].session_start.date())
            self.assertEqual(bars[0].session_start.utcoffset().total_seconds() / 3600,
                             {"Asia/Kolkata": 5.5, "Asia/Singapore": 8.0, "America/New_York": -5.0}[tz],
                             name)   # the session is stamped in the exchange's own clock

    def test_an_index_reports_what_it_reports_without_a_volume_being_invented(self):
        bars, _, meta = parse_chart_payload(payload("yahoo_nsei.json"),
                                            Instrument(market="IN", exchange="NSE", symbol="^NSEI",
                                                       currency="INR", instrument_type=InstrumentType.INDEX),
                                            "1d", "yahoo", None)
        self.assertEqual(len(bars), 5)
        self.assertEqual(meta["venue"], "NSE")
        self.assertTrue(all(bar.close is not None for bar in bars))


class OldNameEpochTests(unittest.TestCase):
    """A first trade date before 1970 is ordinary for an old NYSE name, and was fatal on Windows.

    ``datetime.fromtimestamp`` raises ``OSError: [Errno 22]`` for any negative value on this platform, so a
    live ingest of 3M died in the parser while the same code passed on Linux.
    """

    def result_with(self, value):
        result = payload("yahoo_aapl.json")
        return {**result, "meta": {**result["meta"], "firstTradeDate": value}}

    def parse(self, value):
        instrument = Instrument(market="US", exchange="NYSE", symbol="MMM", provider_symbol="MMM",
                                currency="USD", name="3M")
        _, _, meta = parse_chart_payload(self.result_with(value), instrument, "1d", "yahoo", None)
        return meta["first_trade_date"]

    def test_a_pre_1970_first_trade_date_is_a_date_not_an_error(self):
        self.assertEqual(self.parse(-252322200), date(1962, 1, 2))   # 3M's own value, off the wire

    def test_an_unusable_epoch_is_recorded_as_missing_never_invented(self):
        for value in (None, "1962-01-02", True, 10 ** 18):
            with self.subTest(value=value):
                self.assertIsNone(self.parse(value))

    def test_a_post_epoch_value_still_reads_the_same(self):
        self.assertEqual(self.parse(315532800), date(1980, 1, 1))    # Apple's own first trade date


class ProviderMetaMergeTests(unittest.TestCase):
    def test_provider_fills_holes_without_losing_the_seed_identity(self):
        seed_row = UniverseRow(universe="NIFTY50", market="IN", exchange="NSE", symbol="RELIANCE",
                               provider_symbol="RELIANCE.NS", name="Reliance Industries Ltd",
                               currency="INR", local_code="2898")
        instrument = instrument_from_row(seed_row)
        document = json.loads((FIXTURES / "yahoo_reliance_5y.json").read_text(encoding="utf-8"))
        meta = document["chart"]["result"][0]["meta"]
        merged = merge_provider_meta(instrument, meta, "yahoo")
        self.assertEqual(merged.exchange, "NSE")             # venue code NSI maps back to NSE
        self.assertEqual(merged.market, "IN")
        self.assertEqual(merged.symbol, "RELIANCE")          # never the vendor's suffixed string
        self.assertEqual(merged.local_code, "2898")          # the seed's own fact survives the merge
        self.assertEqual(merged.currency, "INR")

    def test_an_unknown_venue_leaves_the_exchange_alone(self):
        instrument = instrument_from_row(UniverseRow(universe="X", market="US", exchange="NASDAQ",
                                                     symbol="AAPL", provider_symbol="AAPL", currency="USD"))
        merged = merge_provider_meta(instrument, {"venue": "SOMEWHEREODD"}, "yahoo")
        self.assertEqual(merged.exchange, "NASDAQ")


class FixtureProviderTests(unittest.TestCase):
    def setUp(self):
        self.provider = FixtureProvider(Settings.load())

    def test_replays_a_recording_through_the_live_parser(self):
        batch = self.provider.fetch_bars(RELIANCE, interval="1d", start=date(2026, 1, 1), end=date(2026, 3, 31))
        self.assertEqual(batch.provider, "fixture")
        self.assertTrue(all(date(2026, 1, 1) <= bar.session_date <= date(2026, 3, 31) for bar in batch.bars))
        self.assertLess(len(batch.bars), 1236)
        self.assertIn("nothing was fetched", batch.notes[0])

    def test_a_symbol_with_no_recording_reports_an_absent_feed_not_an_absent_company(self):
        # The venue may well list it: only this machine has no tape, so the chain must keep walking.
        with self.assertRaises(ProviderUnavailable):
            self.provider.fetch_bars(Instrument(market="IN", exchange="NSE", symbol="INFY",
                                                provider_symbol="INFY.NS", currency="INR"))

    def test_a_recorded_not_found_is_read_as_no_series(self):
        with self.assertRaises(SymbolNotFound):
            self.provider.fetch_bars(Instrument(market="IN", exchange="BSE", symbol="500325",
                                                provider_symbol="500325.BO", currency="INR"))

    def test_probe_lists_the_tapes_without_touching_the_network(self):
        status = self.provider.probe()
        self.assertTrue(status.available)
        self.assertIn("RELIANCE.NS", status.sample["symbols"])


if __name__ == "__main__":
    unittest.main()
