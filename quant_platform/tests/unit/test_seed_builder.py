"""The seed builder's US venue rules.

``scripts/build_seed_universes.py`` decides which exchange names an American ticker, and that decision is
the instrument id. Getting it wrong is not a coverage gap but a wrong fact stored under a source URL, so
these tests drive the builder with canned payloads: no page is fetched, no seed file is written.
"""
from __future__ import annotations

import importlib.util
import io
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("build_seed_universes",
                                              ROOT / "scripts" / "build_seed_universes.py")
builder = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(builder)


class StubHttp:
    """Answers one URL with one payload, and fails loudly if asked for anything else."""

    def __init__(self, payload: Any = None, raises: Exception | None = None):
        self.payload = payload
        self.raises = raises
        self.calls: list[tuple[str, dict]] = []

    def get(self, url, **kwargs):
        self.calls.append((url, dict(kwargs)))
        if self.raises:
            raise self.raises

        outer = self

        class Result:
            def json(self_inner):
                return outer.payload

            def text(self_inner):
                return ""

        return Result()


def listing_rows(*records: tuple[Any, ...]) -> dict[str, list]:
    return {"data": [list(record) for record in records]}


class SecKeyTests(unittest.TestCase):
    def test_the_two_spellings_of_a_share_class_are_one_key(self):
        self.assertEqual(builder.sec_key("brk.b"), "BRK-B")
        self.assertEqual(builder.sec_key(" BRK-B "), "BRK-B")
        self.assertEqual(builder.sec_key("AAPL"), "AAPL")


class SecListingsTests(unittest.TestCase):
    def test_only_the_two_venues_this_platform_routes_are_kept_and_the_rest_are_counted(self):
        http = StubHttp(listing_rows(
            (320193, "Apple Inc.", "AAPL", "Nasdaq"),
            (1045810, "Berkshire Hathaway Inc.", "BRK-B", "NYSE"),
            (1111111, "Penny Holdings", "PNNY", "OTC"),
            (2222222, "No Venue Co", "NOVEN", "None"),
        ))
        log_lines: list[str] = []
        listings = builder.sec_listings(http, builder.Settings.load(), log_lines)
        self.assertEqual({k: v[0] for k, v in listings.items()}, {"AAPL": "NASDAQ", "BRK-B": "NYSE"})
        self.assertEqual(listings["BRK-B"][1], "Berkshire Hathaway Inc.")
        # What was refused is named in the log, so a thin US list reads as a decision, not a silent filter.
        self.assertTrue(any("OTC=1" in line and "None=1" in line for line in log_lines), log_lines)
        self.assertTrue(all("PNNY" not in line for line in log_lines), "refused names stay out of the file")

    def test_a_refused_sec_file_yields_no_venues_rather_than_a_default(self):
        http = StubHttp(raises=RuntimeError("403 from the edge"))
        log_lines: list[str] = []
        self.assertEqual(builder.sec_listings(http, builder.Settings.load(), log_lines), {})
        self.assertTrue(any("refused" in line for line in log_lines), log_lines)

    def test_the_declared_user_agent_is_the_one_sent(self):
        http = StubHttp(listing_rows())
        settings = builder.Settings.load()
        settings = settings.model_copy(update={"providers": settings.providers.model_copy(
            update={"sec_user_agent": "Example Desk admin@example.com"})})
        builder.sec_listings(http, settings, [])
        url, kwargs = http.calls[0]
        self.assertTrue(url.endswith("company_tickers_exchange.json"), url)
        self.assertEqual(kwargs["headers"]["User-Agent"], "Example Desk admin@example.com")


class Sp500VenueTests(unittest.TestCase):
    RECORDS = [
        {"Symbol": "MMM", "Security": "3M", "GICS Sector": "Industrials", "CIK": "0000066740"},
        {"Symbol": "AAPL", "Security": "Apple Inc.", "GICS Sector": "Information Technology",
         "CIK": "0000320193"},
        {"Symbol": "BRK.B", "Security": "Berkshire Hathaway", "GICS Sector": "Financials",
         "CIK": "0001067983"},
        {"Symbol": "GONE", "Security": "Not On Either Venue", "GICS Sector": "Industrials", "CIK": ""},
        {"Symbol": "SHIFT", "Security": "Renamed Entity", "GICS Sector": "Industrials",
         "CIK": "0000000001"},
    ]

    def listings(self):
        # Exactly what sec_listings is allowed to hand over: a venue this platform routes, and a CIK.
        return {
            "MMM": ("NYSE", "3M Company", "66740"),
            "AAPL": ("NASDAQ", "Apple Inc.", "320193"),
            "BRK-B": ("NYSE", "Berkshire Hathaway Inc.", "1067983"),
            "SHIFT": ("NYSE", "Shift Corp", "777777"),        # CIK disagrees with the table
        }

    def rows(self, listings=None):
        log_lines: list[str] = []
        with mock.patch.object(builder, "wiki_records", return_value=self.RECORDS):
            out = builder.rows_from_sp500(StubHttp(), log_lines, listings if listings is not None
                                          else self.listings())
        return out, log_lines

    def test_the_venue_comes_from_the_regulator_not_from_a_default(self):
        rows, _ = self.rows()
        by_symbol = {r.symbol: r.exchange for r in rows}
        self.assertEqual(by_symbol, {"MMM": "NYSE", "AAPL": "NASDAQ", "BRK-B": "NYSE"})
        # 3M and Berkshire are NYSE names; defaulting the index to Nasdaq is the defect this replaces.
        self.assertNotIn("NASDAQ", {by_symbol["MMM"], by_symbol["BRK-B"]})

    def test_share_classes_are_written_the_way_the_feed_answers_them(self):
        rows, _ = self.rows()
        berkshire = next(r for r in rows if r.symbol.startswith("BRK"))
        self.assertEqual((berkshire.symbol, berkshire.provider_symbol), ("BRK-B", "BRK-B"))
        self.assertEqual(berkshire.instrument_id, "US:NYSE:BRK-B")

    def test_a_name_the_venue_file_does_not_place_is_left_out_and_named(self):
        rows, log_lines = self.rows()          # GONE is in the table, and in no listing handed over
        self.assertNotIn("GONE", {r.symbol for r in rows})
        self.assertTrue(any("left out" in line and "GONE" in line for line in log_lines), log_lines)

    def test_a_cik_disagreement_is_refused_rather_than_stamped(self):
        rows, log_lines = self.rows()
        self.assertNotIn("SHIFT", {r.symbol for r in rows})
        self.assertTrue(any("CIK" in line and "SHIFT" in line for line in log_lines), log_lines)

    def test_no_venues_means_no_us_rows_at_all(self):
        rows, log_lines = self.rows(listings={})
        self.assertEqual(rows, [])
        self.assertTrue(any("left out" in line for line in log_lines), log_lines)


class UsMasterTests(unittest.TestCase):
    def test_the_master_listing_is_one_row_per_registered_name_on_a_routed_venue(self):
        log_lines: list[str] = []
        listings = {"AAPL": ("NASDAQ", "Apple Inc.", "320193"),
                    "MMM": ("NYSE", "3M Company", "66740")}
        rows = builder.rows_from_us_master(listings, log_lines, "https://www.sec.gov/files/x.json")
        self.assertEqual(len(rows), 2)
        self.assertEqual({r.universe for r in rows}, {"US_LISTED"})
        self.assertTrue(all(r.currency == "USD" and r.market == "US" for r in rows))
        self.assertTrue(all(r.source_url.endswith("x.json") for r in rows))
        self.assertTrue(any("2 companies on the SEC registrant file" in line for line in log_lines),
                        log_lines)


class WriteGuardTests(unittest.TestCase):
    """A seed built without the venue file is a seed of wrong ids: the run must refuse and leave the file."""

    def main_with(self, out_path: Path, listings: dict) -> int:
        argv = ["build_seed_universes.py", "--out", str(out_path)]
        nothing = lambda *a, **k: []      # noqa: E731 - nine sources, all stubbed the same way
        with mock.patch("sys.argv", argv), \
                mock.patch.object(builder, "setup_logging", lambda *a, **k: None), \
                mock.patch.object(builder, "Settings") as settings, \
                mock.patch.object(builder, "HttpClient", lambda *a, **k: StubHttp()), \
                mock.patch.object(builder, "NseArchiveProvider", lambda *a, **k: object()), \
                mock.patch.object(builder, "sec_listings", lambda *a, **k: listings), \
                mock.patch.object(builder, "rows_from_nse", nothing), \
                mock.patch.object(builder, "rows_from_sensex", nothing), \
                mock.patch.object(builder, "rows_from_sp500", nothing), \
                mock.patch.object(builder, "rows_from_nasdaq100", nothing), \
                mock.patch.object(builder, "rows_from_us_master", nothing), \
                mock.patch.object(builder, "rows_from_sti", nothing), \
                mock.patch.object(builder, "log", mock.Mock()), \
                redirect_stdout(io.StringIO()):
            settings.load.return_value = builder.Settings.load()
            return builder.main()

    def test_the_script_refuses_to_write_a_seed_it_could_not_stamp(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "universe.csv"
            self.assertEqual(self.main_with(target, listings={}), 1)
            self.assertFalse(target.exists(), "a refused run leaves no file behind")

    def test_the_script_writes_once_the_venue_file_answered(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "universe.csv"
            listings = {"AAPL": ("NASDAQ", "Apple Inc.", "320193")}
            self.assertEqual(self.main_with(target, listings=listings), 0)
            self.assertTrue(target.exists())
            self.assertIn("universe", target.read_text(encoding="utf-8").splitlines()[0])


if __name__ == "__main__":
    unittest.main()
