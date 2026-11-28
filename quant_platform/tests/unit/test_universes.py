"""Universe selection and the India dual-venue expansion.

This is where the NSE + BSE requirement is actually implemented, so the tests pin the ordering as
much as the membership: a limit that lands mid-pair would fetch one venue of a company and call the
other missing.
"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from ingestion.models import InstrumentType, UniverseRow
from ingestion.universes import (
    SEED_COLUMNS,
    coverage,
    expand_india,
    group_by_universe,
    load_seed,
    select,
    write_seed,
)

ROOT = Path(__file__).resolve().parents[2]
SEED = ROOT / "data" / "seed" / "universe.csv"


def row(symbol: str, exchange: str = "NSE", universe: str = "TEST", market: str = "IN",
        kind: InstrumentType = InstrumentType.EQUITY, local: str = "", suffix: str = ".NS") -> UniverseRow:
    return UniverseRow(universe=universe, market=market, exchange=exchange, symbol=symbol,
                       provider_symbol=f"{symbol}{suffix}", instrument_type=kind, local_code=local)


class ExpandIndiaTests(unittest.TestCase):
    def test_a_name_published_on_one_exchange_is_asked_of_both(self):
        expanded = expand_india([row("RELIANCE", "NSE")])
        self.assertEqual([(r.exchange, r.symbol) for r in expanded], [("NSE", "RELIANCE"), ("BSE", "RELIANCE")])
        self.assertEqual(expanded[1].provider_symbol, "RELIANCE.BO")

    def test_the_twin_records_which_venue_it_was_made_from(self):
        expanded = expand_india([row("TCS", "NSE", local="INE467B01029")])
        self.assertEqual(expanded[1].local_code, "NSE:INE467B01029")

    def test_a_name_already_published_on_both_is_not_doubled(self):
        expanded = expand_india([row("INFY", "NSE"), row("INFY", "BSE")])
        self.assertEqual([(r.exchange) for r in expanded], ["NSE", "BSE"])

    def test_a_name_and_its_twin_stay_adjacent_so_a_limit_splits_neither(self):
        rows = [row(name, "NSE") for name in ("A", "B", "C")]
        expanded = expand_india(rows)
        self.assertEqual([r.symbol for r in expanded], ["A", "A", "B", "B", "C", "C"])
        first_four = [r.symbol for r in expanded[:4]]
        self.assertEqual(sorted(set(first_four)), ["A", "B"])     # --limit 4 = two whole companies

    def test_an_index_or_a_foreign_name_is_left_alone(self):
        self.assertEqual(len(expand_india([row("^NSEI", kind=InstrumentType.INDEX)])), 1)
        self.assertEqual(len(expand_india([row("AAPL", "NASDAQ", market="US", suffix="")])), 1)

    def test_one_configured_exchange_means_no_expansion_at_all(self):
        expanded = expand_india([row("RELIANCE", "NSE")], exchanges=("NSE",))
        self.assertEqual([r.exchange for r in expanded], ["NSE"])

    def test_sensex_rows_gain_their_nse_side(self):
        # The BSE-published index is an Indian listing too: the requirement is both venues, not
        # "whichever venue the source happened to print".
        expanded = expand_india([row("ADANIPORTS", "BSE", universe="SENSEX", suffix=".BO")])
        self.assertEqual({r.exchange for r in expanded}, {"BSE", "NSE"})
        self.assertEqual(expanded[1].provider_symbol, "ADANIPORTS.NS")


class SelectTests(unittest.TestCase):
    ROWS = [row("A", "NSE", universe="NIFTY50"), row("B", "NSE", universe="NIFTY50"),
            row("C", "BSE", universe="SENSEX"), row("D", "NASDAQ", universe="SP500", market="US", suffix="")]

    def test_filters_compose(self):
        self.assertEqual([r.symbol for r in select(self.ROWS, universes=["NIFTY50"])], ["A", "B"])
        self.assertEqual([r.symbol for r in select(self.ROWS, exchanges=["BSE"])], ["C"])
        self.assertEqual([r.symbol for r in select(self.ROWS, markets=["US"])], ["D"])
        self.assertEqual(select(self.ROWS, universes=["NIFTY50"], exchanges=["BSE"]), [])

    def test_limit_applies_after_filtering_and_keeps_seed_order(self):
        self.assertEqual([r.symbol for r in select(self.ROWS, limit=2)], ["A", "B"])
        self.assertEqual([r.symbol for r in select(self.ROWS, universes=["NIFTY50", "SP500"], limit=3)],
                         ["A", "B", "D"])

    def test_grouping_and_coverage_read_the_same_rows(self):
        grouped = group_by_universe(self.ROWS)
        self.assertEqual(sorted(grouped), ["NIFTY50", "SENSEX", "SP500"])
        # Coverage answers "both NSE and BSE" with a number: it is per market, per exchange.
        cov = coverage(self.ROWS)
        self.assertEqual(cov["IN"], {"NSE": 2, "BSE": 1})
        self.assertEqual(cov["US"], {"NASDAQ": 1})

    def test_matching_is_case_insensitive(self):
        self.assertEqual(len(select(self.ROWS, universes=["nifty50"], markets=["in"])), 2)


class SeedFileTests(unittest.TestCase):
    def test_round_trip_keeps_every_column_the_pipeline_reads(self):
        rows = [row("RELIANCE", "NSE", local="INE002A01018"), row("TCS", "BSE", suffix=".BO")]
        with tempfile.TemporaryDirectory() as tmp:
            path = write_seed(Path(tmp) / "universe.csv", rows)
            back = load_seed(path)
        self.assertEqual([r.instrument_id for r in back], [r.instrument_id for r in rows])
        self.assertEqual(back[0].local_code, "INE002A01018")
        self.assertEqual(back[1].provider_symbol, "TCS.BO")
        self.assertEqual(list(SEED_COLUMNS), ["universe", "market", "exchange", "symbol", "provider_symbol",
                                              "name", "sector", "local_code", "source_url", "retrieved_at",
                                              "instrument_type", "currency"])

    def test_a_missing_seed_says_what_to_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(FileNotFoundError) as caught:
                load_seed(Path(tmp) / "nope.csv")
        self.assertIn("build_seed_universes.py", str(caught.exception))

    @unittest.skipUnless(SEED.exists(), "seed not built yet")
    def test_the_shipped_seed_covers_all_three_markets_on_their_real_venues(self):
        rows = load_seed(SEED)
        by_market = {(r.market, r.exchange) for r in rows}
        for venue in {("IN", "NSE"), ("IN", "BSE"), ("US", "NYSE"), ("US", "NASDAQ"), ("SG", "SGX")}:
            self.assertIn(venue, by_market)
        universes = set(group_by_universe(rows))
        for name in ("NIFTY50", "NIFTY100", "SENSEX", "SP500", "NASDAQ100", "STI", "INDICES", "FX"):
            self.assertIn(name, universes)
        # A BSE row without a 6-digit script code cannot be checked against the exchange's own list.
        sensex = [r for r in rows if r.universe == "SENSEX"]
        self.assertEqual(len(sensex), 30)
        self.assertTrue(all(r.local_code.isdigit() and len(r.local_code) == 6 for r in sensex),
                        [r.local_code for r in sensex][:3])
        self.assertTrue(all(r.provider_symbol.endswith(".BO") for r in sensex))

    @unittest.skipUnless(SEED.exists(), "seed not built yet")
    def test_no_seed_row_is_a_duplicate_of_the_same_name_on_the_same_venue(self):
        rows = load_seed(SEED)
        keys = [(r.universe, r.exchange, r.symbol) for r in rows]
        self.assertEqual(len(keys), len(set(keys)))

    @unittest.skipUnless(SEED.exists(), "seed not built yet")
    def test_every_row_can_build_a_provider_symbol(self):
        for r in load_seed(SEED):
            self.assertTrue(r.provider_symbol, r.instrument_id)
            self.assertFalse(r.symbol.endswith((".NS", ".BO", ".SI")),
                             f"{r.instrument_id} carries its vendor suffix in the name")


if __name__ == "__main__":
    unittest.main()
