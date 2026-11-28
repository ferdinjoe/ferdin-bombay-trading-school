"""Declared holdings: what the owner says they hold, marked only with what the repository can prove.

The interesting cases are the ones where a number is missing. A position whose instrument has no tape,
one in a currency nobody published a rate for, and a cost basis the owner left blank all have to print
as themselves - "no tape", "no rate", "unknown" - because a holdings desk that fills those gaps with an
assumption is the fastest way to a wrong net worth.
"""
from __future__ import annotations

import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

from app.core.errors import ConfigError
from app.core.timeutils import utc_now
from database import db, repository
from ingestion import holdings
from ingestion.models import Bar, BarBatch, Instrument, InstrumentType
from tests.unit.test_web_api import scratch_settings

YESTERDAY = utc_now().date() - timedelta(days=1)


def make_instrument(symbol: str, exchange: str, currency: str, market: str = "IN") -> Instrument:
    return Instrument(market=market, exchange=exchange, symbol=symbol,
                      provider_symbol=f"{symbol}.NS" if exchange == "NSE" else symbol,
                      name=f"{symbol} test row", currency=currency, timezone="Asia/Kolkata",
                      instrument_type=InstrumentType.EQUITY)


class DeskBase(unittest.TestCase):
    """A scratch database with four names: two venues for one Indian equity, a US name with a tape,
    an Indian name without one, and a USD->INR rate."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.settings = scratch_settings(Path(tmp.name))
        self.connection = db.connect(self.settings.paths.database)
        db.migrate(self.connection)
        self.addCleanup(self.connection.close)

        self.reliance_nse = make_instrument("RELIANCE", "NSE", "INR")
        self.reliance_bse = make_instrument("RELIANCE", "BSE", "INR")
        self.aapl = make_instrument("AAPL", "NASDAQ", "USD", market="US")
        self.tcs = make_instrument("TCS", "NSE", "INR")
        for instrument in (self.reliance_nse, self.reliance_bse, self.aapl, self.tcs):
            repository.upsert_instrument(connection=self.connection, instrument=instrument)
        self.store(self.reliance_nse, [YESTERDAY - timedelta(days=2), YESTERDAY], 1_400.0)
        self.store(self.aapl, [YESTERDAY], 250.0)
        self.connection.execute(
            "INSERT INTO fx_rate(base_ccy, quote_ccy, session_date, rate, provider, ingested_at)"
            " VALUES ('USD','INR',?,86.5,'yahoo',?)",
            (YESTERDAY.isoformat(), utc_now().isoformat()))
        self.connection.commit()

    def store(self, instrument: Instrument, days: list[date], close: float, *,
              provider: str = "yahoo", quality: dict | None = None) -> None:
        batch = BarBatch(instrument=instrument, provider=provider, interval="1d", bars=[
            Bar(instrument_id=instrument.id, interval="1d", session_date=day, open=close,
                high=close * 1.01, low=close * 0.99, close=close, volume=100_000.0,
                currency=instrument.currency, provider=provider)
            for day in days])
        repository.insert_bars(self.connection, batch, quality)
        self.connection.commit()

    def set_one(self, instrument: str, quantity, cost=None, **extra) -> dict:
        return holdings.set_position(self.connection, self.settings,
                                     {"instrument": instrument, "quantity": quantity,
                                      "average_cost": cost, **extra})


class ResolveTests(DeskBase):
    def test_a_name_the_owner_typed_exactly_resolves_to_one_instrument(self):
        self.assertEqual("IN:NSE:RELIANCE",
                         holdings.resolve_instrument(self.connection, "NSE:RELIANCE")["id"])
        self.assertEqual("IN:NSE:RELIANCE",
                         holdings.resolve_instrument(self.connection, "IN:NSE:RELIANCE")["id"])
        self.assertEqual("US:NASDAQ:AAPL",
                         holdings.resolve_instrument(self.connection, "AAPL")["id"])

    def test_a_symbol_published_on_both_Indian_venues_refuses_instead_of_choosing(self):
        with self.assertRaises(ConfigError) as caught:
            holdings.resolve_instrument(self.connection, "RELIANCE")
        message = str(caught.exception)
        self.assertIn("more than one venue", message)
        for instrument_id in ("IN:NSE:RELIANCE", "IN:BSE:RELIANCE"):
            self.assertIn(instrument_id, message)

    def test_a_name_with_no_tape_is_a_lookup_failure_that_names_the_command_to_fix_it(self):
        with self.assertRaises(LookupError) as caught:
            holdings.resolve_instrument(self.connection, "NOTLISTED")
        self.assertIn("python main.py ingest --symbol NOTLISTED", str(caught.exception))

    def test_an_empty_instrument_is_refused_before_any_query_runs(self):
        with self.assertRaises(ConfigError):
            holdings.resolve_instrument(self.connection, "   ")


class ParseTests(DeskBase):
    def test_a_quantity_a_broker_exported_with_separators_is_the_number_it_looks_like(self):
        position = holdings.parse_position(self.connection,
                                           {"instrument": "NSE:RELIANCE", "quantity": "1,250"})
        self.assertEqual(1250.0, position.quantity)
        self.assertEqual("INR", position.currency)      # taken from the instrument, not the file
        self.assertEqual(holdings.DEFAULT_ACCOUNT, position.account)
        self.assertIsNone(position.average_cost)

    def test_a_quantity_that_is_not_positive_is_refused_with_the_value_that_arrived(self):
        for bad in ("0", "-5", "", "many", "inf", "nan"):
            with self.subTest(quantity=bad), self.assertRaises(ConfigError) as caught:
                holdings.parse_position(self.connection,
                                        {"instrument": "NSE:RELIANCE", "quantity": bad})
            self.assertIn("HOLDING_BAD_QUANTITY", str(caught.exception.context))

    def test_a_cost_that_is_left_blank_is_unknown_but_a_cost_that_is_rubbish_is_refused(self):
        self.assertIsNone(holdings.parse_position(
            self.connection, {"instrument": "NSE:RELIANCE", "quantity": 1, "average_cost": ""}
        ).average_cost)
        self.assertEqual(0.0, holdings.parse_position(
            self.connection, {"instrument": "NSE:RELIANCE", "quantity": 1, "average_cost": "0"}
        ).average_cost)                        # a bonus allotment really does cost nothing
        for bad in ("twelve", "-1"):
            with self.subTest(cost=bad), self.assertRaises(ConfigError):
                holdings.parse_position(self.connection, {"instrument": "NSE:RELIANCE",
                                                          "quantity": 1, "average_cost": bad})

    def test_a_file_that_disagrees_about_the_currency_of_a_name_is_refused(self):
        with self.assertRaises(ConfigError) as caught:
            holdings.parse_position(self.connection, {"instrument": "NSE:RELIANCE", "quantity": 1,
                                                      "currency": "USD"})
        self.assertIn("trades in INR, not USD", str(caught.exception))

    def test_a_start_date_is_parsed_from_the_forms_a_human_uses_and_a_future_one_is_refused(self):
        self.assertEqual(date(2026, 3, 2), holdings.parse_position(
            self.connection, {"instrument": "NSE:RELIANCE", "quantity": 1,
                              "opened_on": "2026-03-02"}).opened_on)
        self.assertEqual(date(2026, 3, 2), holdings.parse_position(
            self.connection, {"instrument": "NSE:RELIANCE", "quantity": 1,
                              "opened_on": "02-03-2026"}).opened_on)
        with self.assertRaises(ConfigError):
            holdings.parse_position(self.connection, {"instrument": "NSE:RELIANCE", "quantity": 1,
                                                      "opened_on": "2038-01-01"})
        with self.assertRaises(ConfigError):
            holdings.parse_position(self.connection, {"instrument": "NSE:RELIANCE", "quantity": 1,
                                                      "opened_on": "whenever"})


class WriteTests(DeskBase):
    def test_declaring_a_position_stores_it_and_reports_the_mark_it_will_be_shown_at(self):
        result = self.set_one("NSE:RELIANCE", 25, 1240.5, note="class demo")
        self.assertEqual("new", result["status"])
        self.assertEqual("IN:NSE:RELIANCE", result["position"]["instrument"])
        self.assertEqual(1_400.0, result["mark"]["mark"])
        self.assertEqual("yahoo", result["mark"]["mark_provider"])
        row = repository.select_holdings(self.connection)[0]
        self.assertEqual(25.0, row["quantity"])
        self.assertEqual("class demo", row["note"])

    def test_the_same_declaration_twice_changes_nothing_and_a_different_one_is_reported_as_changed(self):
        self.assertEqual("new", self.set_one("NSE:RELIANCE", 25, 1240.5)["status"])
        self.assertEqual("kept", self.set_one("NSE:RELIANCE", 25, 1240.5)["status"])
        self.assertEqual("changed", self.set_one("NSE:RELIANCE", 30, 1240.5)["status"])
        self.assertEqual(30.0, repository.select_holdings(self.connection)[0]["quantity"])

    def test_an_import_that_leaves_the_cost_blank_replaces_a_stored_cost_rather_than_keeping_it(self):
        self.set_one("NSE:RELIANCE", 25, 1240.5)
        self.set_one("NSE:RELIANCE", 25, "")
        self.assertIsNone(repository.select_holdings(self.connection)[0]["average_cost"],
                          "a blank cost means the owner does not know it, not that it is unchanged")

    def test_two_accounts_can_hold_the_same_name_without_colliding(self):
        self.set_one("NSE:RELIANCE", 10, 1000, account="family")
        self.set_one("NSE:RELIANCE", 15, 1100, account="huf")
        stored = {row["account"]: row["quantity"]
                  for row in repository.select_holdings(self.connection)}
        self.assertEqual({"family": 10.0, "huf": 15.0}, stored)

    def test_removing_a_position_forgets_the_claim_and_leaves_the_tape_alone(self):
        self.set_one("NSE:RELIANCE", 10, 1000)
        self.assertEqual("removed", holdings.remove_position(
            self.connection, self.settings, "NSE:RELIANCE")["status"])
        self.assertEqual([], repository.select_holdings(self.connection))
        self.assertEqual("not held", holdings.remove_position(
            self.connection, self.settings, "NSE:RELIANCE")["status"])
        self.assertGreater(self.connection.execute(
            "SELECT COUNT(*) FROM bar WHERE instrument_id='IN:NSE:RELIANCE'").fetchone()[0], 0)


class BookTests(DeskBase):
    def setUp(self):
        super().setUp()
        self.set_one("NSE:RELIANCE", 25, 1240.5)
        self.set_one("AAPL", 10, 200)

    def test_an_indian_holding_is_marked_at_its_last_close_and_needs_no_conversion(self):
        row = self._row("IN:NSE:RELIANCE")
        self.assertEqual(1_400.0, row["mark"])
        self.assertEqual(35_000.0, row["value"])
        self.assertEqual(31_012.5, row["cost_value"])
        self.assertEqual(3_987.5, row["unrealised"])
        self.assertEqual(12.86, row["return_pct"])
        self.assertEqual(1.0, row["fx"]["rate"])
        self.assertEqual("identity", row["fx"]["direction"])
        self.assertEqual(35_000.0, row["value_base"])

    def test_a_foreign_holding_is_converted_only_through_a_rate_someone_published(self):
        row = self._row("US:NASDAQ:AAPL")
        self.assertEqual(2_500.0, row["value"])
        self.assertEqual("direct", row["fx"]["direction"])
        self.assertEqual(86.5, row["fx"]["rate"])
        self.assertEqual(216_250.0, row["value_base"])
        self.assertEqual("yahoo", row["fx"]["provider"])

    def test_the_totals_add_up_only_what_they_can_price_and_say_so(self):
        totals = holdings.book(self.connection, self.settings)["totals"]
        self.assertEqual(2, totals["positions"])
        self.assertEqual(2, totals["priced"])
        self.assertEqual(251_250.0, totals["value_base"])     # 35,000 INR + 2,500 USD at 86.5
        self.assertEqual(204_012.5, totals["cost_base"])       # 31,012.5 + 2,000 USD at 86.5
        self.assertEqual(47_237.5, totals["unrealised_base"])
        self.assertEqual([], totals["excluded"])

    def test_a_position_with_no_tape_contributes_nothing_and_is_named_as_unpriced(self):
        self.set_one("TCS", 12, 3_800)
        book = holdings.book(self.connection, self.settings)
        row = self._row("IN:NSE:TCS", book)
        self.assertIsNone(row["mark"])
        self.assertIsNone(row["value"])
        self.assertIsNone(row["value_base"])
        excluded = {item["instrument"]: item["why"] for item in book["totals"]["excluded"]}
        self.assertIn("IN:NSE:TCS", excluded)
        self.assertIn("no INR tape stored", excluded["IN:NSE:TCS"])
        self.assertEqual(2, book["totals"]["priced"])
        self.assertEqual(251_250.0, book["totals"]["value_base"])

    def test_a_currency_nobody_published_a_rate_for_is_left_out_of_the_base_total_not_guessed(self):
        sgb = make_instrument("D05", "SGX", "SGD", market="SG")
        repository.upsert_instrument(connection=self.connection, instrument=sgb)
        self.store(sgb, [YESTERDAY], 16.0)
        self.set_one("SG:SGX:D05", 100, 12)
        book = holdings.book(self.connection, self.settings)
        row = self._row("SG:SGX:D05", book)
        self.assertEqual(1_600.0, row["value"])            # priced in its own currency
        self.assertIsNone(row["fx"])
        self.assertIsNone(row["value_base"])               # and there the base figures stop
        excluded = {item["instrument"]: item["why"] for item in book["totals"]["excluded"]}
        self.assertIn("no stored SGD->INR rate", excluded["SG:SGX:D05"])
        self.assertEqual(251_250.0, book["totals"]["value_base"])

    def test_a_rate_stored_the_other_way_round_is_reported_as_an_inverse_not_a_published_pair(self):
        sgb = make_instrument("D05", "SGX", "SGD", market="SG")
        repository.upsert_instrument(connection=self.connection, instrument=sgb)
        self.store(sgb, [YESTERDAY], 16.0)
        self.connection.execute(
            "INSERT INTO fx_rate(base_ccy, quote_ccy, session_date, rate, provider, ingested_at)"
            " VALUES ('INR','SGD',?,0.0185,'yahoo',?)", (YESTERDAY.isoformat(), utc_now().isoformat()))
        self.set_one("SG:SGX:D05", 100, 12)
        row = self._row("SG:SGX:D05", holdings.book(self.connection, self.settings))
        self.assertEqual("inverse", row["fx"]["direction"])
        self.assertAlmostEqual(1 / 0.0185, row["fx"]["rate"], places=6)
        self.assertAlmostEqual(1_600.0 / 0.0185, row["value_base"], places=2)

    def test_a_mark_taken_from_a_flagged_bar_carries_the_verdict_that_flagged_it(self):
        self.store(self.reliance_nse, [YESTERDAY], 2_800.0,
                   quality={YESTERDAY.isoformat(): (1, ("ABNORMAL_MOVE",))})
        row = self._row("IN:NSE:RELIANCE", holdings.book(self.connection, self.settings))
        self.assertEqual(2_800.0, row["mark"])             # the number is kept, not repaired
        self.assertEqual(1, row["mark_quality"])
        self.assertEqual(["ABNORMAL_MOVE"], row["mark_codes"])

    def test_a_book_carried_at_zero_cost_reports_no_percentage_rather_than_infinity(self):
        holdings.remove_position(self.connection, self.settings, "NSE:RELIANCE")
        holdings.remove_position(self.connection, self.settings, "AAPL")
        self.set_one("NSE:RELIANCE", 10, 0)
        totals = holdings.book(self.connection, self.settings)["totals"]
        self.assertEqual(0.0, totals["cost_base"])
        self.assertIsNone(totals["return_pct"])

    def test_as_of_earlier_than_every_session_prices_nothing_and_names_why(self):
        book = holdings.book(self.connection, self.settings,
                             as_of=(YESTERDAY - timedelta(days=40)).isoformat())
        self.assertEqual(2, len(book["rows"]), "a position outside the window is shown unpriced, not hidden")
        self.assertEqual(0, book["totals"]["priced"])
        self.assertIsNone(book["totals"]["value_base"])
        self.assertEqual(2, len(book["totals"]["excluded"]))
        for item in book["totals"]["excluded"]:
            self.assertIn("tape stored", item["why"])

    def _row(self, instrument_id: str, book: dict | None = None) -> dict:
        source = book or holdings.book(self.connection, self.settings)
        return next(row for row in source["rows"] if row["instrument"] == instrument_id)


class ImportTests(DeskBase):
    def write(self, text: str) -> Path:
        path = self.settings.paths.root / "positions.csv"
        path.write_text(text, encoding="utf-8")
        return path

    def test_a_file_of_good_rows_lands_and_one_bad_row_is_named_by_line_number(self):
        path = self.write(
            "instrument,quantity,average_cost,account,currency,opened_on,note\n"
            "NSE:RELIANCE,25,1240.50,primary,INR,2026-03-02,first lot\n"
            "AAPL,10,,primary,USD,,\n"
            "NSE:TCS,zero,3800,,,,\n")
        result = holdings.import_csv(self.connection, self.settings, path)
        self.assertEqual(2, result["positions_stored"])
        self.assertEqual([2, 3], [row["line"] for row in result["applied"]])
        self.assertEqual(1, len(result["refused"]))
        self.assertEqual(4, result["refused"][0]["line"])
        self.assertEqual("HOLDING_BAD_QUANTITY", result["refused"][0]["code"])
        self.assertIn("zero", result["refused"][0]["detail"])
        stored = {row["instrument_id"] for row in repository.select_holdings(self.connection)}
        self.assertEqual({"IN:NSE:RELIANCE", "US:NASDAQ:AAPL"}, stored)

    def test_the_import_writes_a_run_row_that_says_who_typed_it(self):
        path = self.write("instrument,quantity\nNSE:RELIANCE,25\nBSE:RELIANCE,10\n")
        result = holdings.import_csv(self.connection, self.settings, path)
        row = self.connection.execute("SELECT kind, provider, status, counts_json FROM ingest_run"
                                      " WHERE id=?", (result["run_id"],)).fetchone()
        self.assertEqual(("holdings", "user", "completed"), (row["kind"], row["provider"], row["status"]))
        self.assertIn('"positions_stored": 2', row["counts_json"])

    def test_a_file_with_refusals_leaves_a_partial_run_because_the_book_is_incomplete(self):
        path = self.write("instrument,quantity\nNSE:RELIANCE,25\nNOPE,25\n")
        result = holdings.import_csv(self.connection, self.settings, path)
        self.assertEqual("partial", self.connection.execute(
            "SELECT status FROM ingest_run WHERE id=?", (result["run_id"],)).fetchone()["status"])
        self.assertEqual("LookupError", result["refused"][0]["code"])

    def test_a_file_without_the_two_required_columns_is_refused_whole(self):
        path = self.write("symbol,units\nRELIANCE,25\n")
        with self.assertRaises(ConfigError) as caught:
            holdings.import_csv(self.connection, self.settings, path)
        self.assertIn("needs a header with instrument, quantity", str(caught.exception))

    def test_a_column_the_platform_does_not_know_about_is_reported_not_silently_used(self):
        path = self.write("instrument,quantity,broker\nNSE:RELIANCE,25,KITE\n")
        result = holdings.import_csv(self.connection, self.settings, path)
        self.assertEqual(["broker"], result["ignored_columns"])
        self.assertEqual(1, result["positions_stored"])

    def test_a_missing_file_is_a_lookup_failure_and_an_absurd_row_count_is_refused(self):
        with self.assertRaises(LookupError):
            holdings.import_csv(self.connection, self.settings,
                                self.settings.paths.root / "nope.csv")
        path = self.write("instrument,quantity\n" + "NSE:RELIANCE,1\n" * 5)
        original = holdings.MAX_ROWS
        holdings.MAX_ROWS = 2
        self.addCleanup(setattr, holdings, "MAX_ROWS", original)
        with self.assertRaises(ConfigError) as caught:
            holdings.import_csv(self.connection, self.settings, path)
        self.assertIn("over the 2 this will hold", str(caught.exception))

    def test_the_template_the_desk_offers_is_the_header_the_importer_demands(self):
        lines = holdings.template_lines()
        self.assertEqual(list(holdings.CSV_COLUMNS), lines[0].split(","))


class EmptyDeskTests(unittest.TestCase):
    def test_a_book_with_no_positions_totals_zero_and_invents_nothing(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        settings = scratch_settings(Path(tmp.name))
        connection = db.connect(settings.paths.database)
        self.addCleanup(connection.close)
        db.migrate(connection)
        book = holdings.book(connection, settings)
        self.assertEqual([], book["rows"])
        self.assertEqual(0, book["totals"]["positions"])
        self.assertIsNone(book["totals"]["value_base"])
        self.assertEqual("INR", book["base_currency"])


if __name__ == "__main__":
    unittest.main()
