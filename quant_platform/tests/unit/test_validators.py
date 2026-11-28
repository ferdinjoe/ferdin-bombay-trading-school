"""Validators: each check must fire on its own defect and stay quiet on a clean tape.

`today` is always passed in. A suite that reads the wall clock goes red or green depending on the
date it happens to run, which is exactly how a real data defect gets mistaken for a flaky test.
"""
from __future__ import annotations

import unittest
from datetime import date, timedelta

from app.config.settings import Settings
from ingestion.models import Bar, BarBatch, Instrument, InstrumentType
from ingestion.validators import (
    ERROR,
    INFO,
    WARNING,
    as_of_filter,
    compare_providers,
    report_lines,
    validate_batch,
)

TODAY = date(2026, 11, 17)
RULES = Settings.load().validation


def instrument(symbol: str = "TEST", kind: InstrumentType = InstrumentType.EQUITY,
               currency: str = "INR") -> Instrument:
    return Instrument(market="IN", exchange="NSE", symbol=symbol, provider_symbol=f"{symbol}.NS",
                      currency=currency, instrument_type=kind)


def bar(day: date, close: float = 100.0, *, open_=None, high=None, low=None, volume=1000.0,
        adj=None, curr: str = "INR", inst: str = "IN:NSE:TEST") -> Bar:
    open_ = close if open_ is None else open_
    high = max(open_, close) if high is None else high
    low = min(open_, close) if low is None else low
    return Bar(instrument_id=inst, interval="1d", session_date=day, close=close, open=open_,
               high=high, low=low, adj_close=close if adj is None else adj, volume=volume,
               currency=curr, provider="fixture")


def batch(bars, inst=None, provider: str = "fixture") -> BarBatch:
    return BarBatch(instrument=inst or instrument(), provider=provider, interval="1d", bars=list(bars))


def clean_series(days: int = 12, end: date = TODAY) -> list[Bar]:
    """The last `days` weekdays up to and including `end`, drifting up 0.5% a session."""
    out: list[Bar] = []
    cursor, price = end, 100.0 * (1.005 ** days)
    while len(out) < days:
        if cursor.weekday() < 5:
            out.append(bar(cursor, round(price, 2)))
            price /= 1.005
        cursor -= timedelta(days=1)
    return list(reversed(out))


def codes(report) -> set[str]:
    return {issue.code for issue in report.issues}


def run(bars, *, peers=None, exchange_last_session=None, inst=None, rules=RULES):
    return validate_batch(batch(bars, inst), rules, peer_sessions=peers,
                          exchange_last_session=exchange_last_session, today=TODAY)


class CleanTapeTests(unittest.TestCase):
    def test_a_healthy_series_produces_no_issue_at_all(self):
        report = run(clean_series())
        self.assertEqual(report.issues, [], report_lines([report]))
        self.assertEqual(report.bars_checked, 12)
        self.assertEqual(report.quality(), {})
        self.assertTrue(report.summary().endswith("clean (12 bars)"))

    def test_an_index_with_no_volume_is_not_flagged(self):
        bars = [replace_volume(b, None) for b in clean_series(6)]
        report = run(bars, inst=instrument("^NSEI", InstrumentType.INDEX))
        self.assertNotIn("NULL_VOLUME", codes(report))

    def test_an_equity_with_no_volume_is_a_warning_not_an_error(self):
        bars = [replace_volume(b, None) for b in clean_series(6)]
        report = run(bars)
        self.assertIn("NULL_VOLUME", codes(report))
        self.assertEqual([i.severity for i in report.issues if i.code == "NULL_VOLUME"], [WARNING] * 6)


def replace_volume(source: Bar, volume) -> Bar:
    return Bar(**{**source.__dict__, "volume": volume})


class ShapeTests(unittest.TestCase):
    def test_missing_close_stops_at_that_bar(self):
        bars = clean_series(4)
        broken = Bar(**{**bars[1].__dict__, "close": None})
        report = run([bars[0], broken, bars[2], bars[3]])
        self.assertIn("MISSING_CLOSE", codes(report))
        self.assertEqual([i.session_date for i in report.errors if i.code == "MISSING_CLOSE"],
                         [bars[1].session_date])

    def test_a_zero_or_negative_price_is_an_error(self):
        bars = clean_series(3)
        report = run([bars[0], Bar(**{**bars[1].__dict__, "close": 0.0, "low": 0.0}), bars[2]])
        self.assertIn("NONPOSITIVE_PRICE", codes(report))

    def test_high_below_low_and_a_close_outside_the_range_are_caught(self):
        bars = clean_series(3)
        inside = Bar(**{**bars[1].__dict__, "high": 90.0, "low": 110.0})
        outside = Bar(**{**bars[1].__dict__, "high": 101.0, "low": 99.0, "close": 130.0})
        self.assertIn("OHLC_RELATION", codes(run([bars[0], inside, bars[2]])))
        self.assertIn("OHLC_RELATION", codes(run([bars[0], outside, bars[2]])))

    def test_a_negative_volume_is_an_error(self):
        bars = clean_series(3)
        report = run([bars[0], Bar(**{**bars[1].__dict__, "volume": -5.0}), bars[2]])
        self.assertIn("NEGATIVE_VOLUME", codes(report))

    def test_an_adjusted_close_far_above_the_close_is_doubted(self):
        bars = clean_series(3)
        report = run([bars[0], Bar(**{**bars[1].__dict__, "adj_close": bars[1].close * 3}), bars[2]])
        self.assertIn("ADJ_CLOSE_DIVERGENCE", codes(report))

    def test_a_bar_in_the_wrong_currency_never_stands(self):
        bars = clean_series(3)
        report = run([bars[0], Bar(**{**bars[1].__dict__, "currency": "USD"}), bars[2]])
        self.assertIn("CURRENCY_MISMATCH", codes(report))

    def test_a_bar_before_the_epoch_is_refused_as_implausible(self):
        old = bar(date(1961, 4, 12), 100.0)
        self.assertIn("IMPLAUSIBLE_DATE", codes(run([old])))

    def test_a_session_dated_in_the_future_is_an_error(self):
        bars = clean_series(3)
        tomorrow = bar(TODAY + timedelta(days=1), 101.0)
        report = run([*bars, tomorrow])
        self.assertIn("FUTURE_SESSION", codes(report))
        self.assertEqual(report.errors[0].detail["today"], "2026-11-17")

    def test_the_same_session_printed_twice_is_a_duplicate(self):
        bars = clean_series(4)
        report = run([*bars, bars[2]])
        self.assertIn("DUPLICATE_SESSION", codes(report))

    def test_an_empty_answer_is_reported_as_empty(self):
        report = run([])
        self.assertEqual(codes(report), {"EMPTY_BATCH"})
        self.assertEqual(report.bars_checked, 0)


class StatisticalTests(unittest.TestCase):
    def test_a_move_past_the_configured_limit_is_flagged(self):
        bars = clean_series(3)
        spike = Bar(**{**bars[2].__dict__, "close": bars[1].close * 1.5, "open": bars[1].close * 1.5,
                       "high": bars[1].close * 1.5, "low": bars[1].close * 1.49})
        report = run([bars[0], bars[1], spike])
        self.assertIn("ABNORMAL_MOVE", codes(report))

    def test_a_move_inside_the_limit_is_left_alone(self):
        bars = clean_series(3)
        calm = Bar(**{**bars[2].__dict__, "close": bars[1].close * 1.05, "open": bars[1].close,
                      "high": bars[1].close * 1.05, "low": bars[1].close})
        self.assertNotIn("ABNORMAL_MOVE", codes(run([bars[0], bars[1], calm])))

    def test_an_impossible_intraday_span_is_flagged(self):
        bars = clean_series(3)
        wide = Bar(**{**bars[1].__dict__, "high": bars[1].close * 2, "low": bars[1].close * 0.2})
        self.assertIn("IMPLAUSIBLE_RANGE", codes(run([bars[0], wide, bars[2]])))

    def test_a_tape_of_identical_closes_is_read_as_stale_not_still(self):
        # A real market prints different prices; a feed that repeats one is broken, and a student
        # measuring volatility on it would conclude the stock is riskless.
        days = [d for d in (TODAY - timedelta(days=n) for n in range(20, 6, -1)) if d.weekday() < 5]
        report = run([bar(day, 100.0) for day in days])
        self.assertIn("FLAT_TAPE", codes(report))

    def test_sparse_volume_on_an_equity_is_flagged(self):
        bars = clean_series(8)
        thin = [replace_volume(b, None if i % 4 else 1000.0) for i, b in enumerate(bars)]
        self.assertIn("VOLUME_SPARSE", codes(run(thin)))


class CalendarTests(unittest.TestCase):
    def test_a_gap_the_peers_traded_through_is_a_missing_session(self):
        first, last = TODAY - timedelta(days=40), TODAY - timedelta(days=20)
        kept = [bar(first + timedelta(days=n), 100.0 + n) for n in range(0, 8)]
        kept += [bar(last + timedelta(days=n), 110.0 + n) for n in range(18, 20)]
        peers = [d for d in (first + timedelta(days=n) for n in range(0, 21)) if d.weekday() < 5]
        report = run(kept, peers=peers)
        missing = [i for i in report.issues if i.code == "MISSING_SESSION"]
        self.assertTrue(missing)
        self.assertTrue(all(i.severity == WARNING for i in missing))
        self.assertTrue(all(i.session_date in peers for i in missing))

    def test_a_long_gap_nobody_else_confirms_is_marked_unverified(self):
        first = TODAY - timedelta(days=60)
        kept = [bar(first + timedelta(days=n), 100.0) for n in (0, 1, 2, 30, 31, 32)]
        report = run(kept, peers=[])
        self.assertIn("UNVERIFIED_CALENDAR", codes(report))
        self.assertNotIn("MISSING_SESSION", codes(report))

    def test_a_short_weekend_gap_is_never_called_a_missing_session(self):
        # Three weekdays in a row, then a public holiday the peers traded through: under five
        # calendar days is a weekend, and the desk must not invent a hole in the tape.
        days = [date(2026, 11, 9), date(2026, 11, 10), date(2026, 11, 13)]
        report = run([bar(d, 100.0 + i) for i, d in enumerate(days)], peers=days)
        self.assertNotIn("MISSING_SESSION", codes(report))

    def test_a_tape_far_behind_the_exchange_is_stale(self):
        bars = clean_series(6, end=date(2026, 3, 20))
        report = run(bars, exchange_last_session=date(2026, 11, 17))
        self.assertIn("STALE_TAPE", codes(report))

    def test_a_tape_ending_last_week_is_not_stale(self):
        report = run(clean_series(8, end=date(2026, 11, 13)), exchange_last_session=date(2026, 11, 17))
        self.assertNotIn("STALE_TAPE", codes(report))


class QualityLabelTests(unittest.TestCase):
    def test_levels_are_per_session_and_take_the_worst_issue(self):
        bars = clean_series(4)
        bad = Bar(**{**bars[1].__dict__, "high": 90.0, "low": 110.0})
        warn = replace_volume(bars[2], None)
        report = run([bars[0], bad, warn, bars[3]])
        quality = report.quality()
        self.assertEqual(quality[to(bars[1].session_date)][0], 2)         # error
        self.assertEqual(quality[to(bars[2].session_date)][0], 1)         # warning
        self.assertNotIn(to(bars[0].session_date), quality)               # clean bars are absent
        self.assertIn("OHLC_RELATION", quality[to(bars[1].session_date)][1])

    def test_an_issue_without_a_session_never_labels_a_bar(self):
        report = run([], inst=instrument())
        self.assertEqual(report.quality(), {})

    def test_counts_and_lines_describe_the_same_report(self):
        bars = clean_series(3)
        report = run([*bars, Bar(**{**bars[0].__dict__, "close": None})])
        self.assertEqual(sum(report.counts().values()), len(report.issues))
        lines = report_lines([report], limit=2)
        self.assertEqual(len(lines), 2)
        self.assertTrue(lines[0].startswith(("ERROR", "WARNING", "INFO")))


def to(day: date) -> str:
    return day.isoformat()


class CrossFeedTests(unittest.TestCase):
    def test_two_feeds_one_price_within_tolerance(self):
        bars = clean_series(4)
        issues = compare_providers({"yahoo": batch(bars), "alpha_vantage": batch(bars, provider="av")},
                                   tolerance_pct=0.5)
        self.assertEqual(issues, [])

    def test_a_divergent_close_is_named_with_both_prices(self):
        bars = clean_series(4)
        other = [Bar(**{**b.__dict__, "close": b.close * 1.03}) for b in bars]
        issues = compare_providers({"yahoo": batch(bars), "alpha_vantage": batch(other, provider="av")})
        self.assertEqual(len(issues), 4)
        self.assertTrue(all(i.code == "PROVIDER_DIVERGENCE" and i.severity == WARNING for i in issues))
        self.assertIn("prices", issues[0].detail)
        self.assertEqual(sorted(issues[0].detail["prices"]), ["alpha_vantage", "yahoo"])


class AsOfTests(unittest.TestCase):
    ROWS = [{"session_date": "2026-01-05"}, {"session_date": "2026-06-30"}, {"session_date": "2026-11-17"}]

    def test_a_decision_date_hides_every_session_after_it(self):
        self.assertEqual(len(as_of_filter(self.ROWS, "2026-06-30")), 2)
        self.assertEqual(len(as_of_filter(self.ROWS, date(2026, 1, 5))), 1)

    def test_no_cutoff_is_the_whole_table(self):
        self.assertEqual(len(as_of_filter(self.ROWS, None)), 3)

    def test_a_string_key_can_be_checked_too(self):
        rows = [{"available_at": "2026-03-01T00:00:00Z"}, {"available_at": "2026-09-01T00:00:00Z"}]
        self.assertEqual(len(as_of_filter(rows, "2026-05-01", key="available_at")), 1)


class SeverityTests(unittest.TestCase):
    def test_the_three_labels_are_distinct_strings(self):
        self.assertEqual((ERROR, WARNING, INFO), ("error", "warning", "info"))


if __name__ == "__main__":
    unittest.main()
