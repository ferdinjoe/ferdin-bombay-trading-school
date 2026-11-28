"""Data validation. Nothing here repairs a number; it labels one.

A bar that fails a structural check is still stored, with quality=2 and the codes that fired,
because a silently dropped bar is indistinguishable from a market holiday six months later.
The calendar checks are answered by the peer sessions of the same exchange in the same run,
never by a hard-coded holiday list this platform has not verified.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date
from typing import Iterable, Mapping, Sequence

from app.core.timeutils import business_days, iso, to_iso, utc_now
from ingestion.models import Bar, BarBatch
from ingestion.normalizers import as_day

ERROR, WARNING, INFO = "error", "warning", "info"


@dataclass(frozen=True)
class Issue:
    code: str
    severity: str
    instrument_id: str
    session_date: date | None = None
    detail: Mapping[str, object] = field(default_factory=dict)

    def __str__(self) -> str:
        day = f" @{to_iso(self.session_date)}" if self.session_date else ""
        what = ", ".join(f"{key}={value}" for key, value in self.detail.items())
        return f"{self.severity.upper():7s} {self.code}{day} {self.instrument_id}{' ' + what if what else ''}"


@dataclass
class ValidationReport:
    instrument_id: str
    provider: str
    issues: list[Issue] = field(default_factory=list)
    bars_checked: int = 0

    def add(self, code: str, severity: str, session: date | None = None, **detail: object) -> None:
        self.issues.append(Issue(code, severity, self.instrument_id, session, detail))

    @property
    def errors(self) -> list[Issue]:
        return [issue for issue in self.issues if issue.severity == ERROR]

    @property
    def warnings(self) -> list[Issue]:
        return [issue for issue in self.issues if issue.severity == WARNING]

    def counts(self) -> dict[str, int]:
        return dict(Counter(issue.code for issue in self.issues))

    def quality(self) -> dict[str, tuple[int, Sequence[str]]]:
        """Per-session (level, codes) for storage: 2 error, 1 warning, 0 clean."""
        grouped: dict[str, list[Issue]] = defaultdict(list)
        for issue in self.issues:
            if issue.session_date is not None:
                grouped[to_iso(issue.session_date)].append(issue)
        out: dict[str, tuple[int, Sequence[str]]] = {}
        for day, items in grouped.items():
            level = 2 if any(i.severity == ERROR for i in items) else (1 if any(i.severity == WARNING for i in items) else 0)
            codes = tuple(sorted({i.code for i in items}))
            out[day] = (level, codes)
        return out

    def summary(self) -> str:
        if not self.issues:
            return f"{self.instrument_id}: clean ({self.bars_checked} bars)"
        return f"{self.instrument_id}: {self.counts()}"


def validate_batch(batch: BarBatch, validation: object, *, peer_sessions: Iterable[date] | None = None,
                   exchange_last_session: date | None = None, today: date | None = None) -> ValidationReport:
    """Run every structural, statistical and calendar check over one provider's answer."""
    report = ValidationReport(batch.instrument.id, batch.provider)
    bars = sorted(batch.bars, key=lambda bar: bar.session_date)
    report.bars_checked = len(bars)
    now = today or utc_now().date()
    if not bars:
        report.add("EMPTY_BATCH", WARNING, None, provider=batch.provider)
        return report

    instrument = batch.instrument
    allow_null_volume = instrument.instrument_type.value in ("INDEX", "CURRENCY")
    seen: dict[date, Bar] = {}
    previous: Bar | None = None
    reference = {day for day in (peer_sessions or ()) if day <= now}

    for bar in bars:
        _check_shape(report, bar, instrument.currency, allow_null_volume)
        if bar.session_date in seen:
            report.add("DUPLICATE_SESSION", ERROR, bar.session_date,
                       first=to_iso(seen[bar.session_date].session_date))
        seen[bar.session_date] = bar
        if bar.session_date > now:
            report.add("FUTURE_SESSION", ERROR, bar.session_date, today=to_iso(now))
        if bar.session_date < date(1970, 1, 1):
            report.add("IMPLAUSIBLE_DATE", ERROR, bar.session_date)

        if previous is not None:
            gap = (bar.session_date - previous.session_date).days
            if gap > 1:
                missing = [day for day in business_days(previous.session_date, bar.session_date)
                           if day not in seen and previous.session_date < day < bar.session_date]
                _check_gaps(report, missing, reference, gap, validation)
            _check_move(report, previous, bar, validation)
        previous = bar

    _check_series_level(report, bars, instrument, exchange_last_session, now, validation)
    return report


def _check_shape(report: ValidationReport, bar: Bar, currency: str, allow_null_volume: bool) -> None:
    prices = {"open": bar.open, "high": bar.high, "low": bar.low, "close": bar.close}
    if bar.close is None:
        report.add("MISSING_CLOSE", ERROR, bar.session_date)
        return
    if bar.close <= 0:
        report.add("NONPOSITIVE_PRICE", ERROR, bar.session_date, close=bar.close)
    for label in ("open", "high", "low"):        # close is judged above, once
        value = prices[label]
        if value is not None and value <= 0:
            report.add("NONPOSITIVE_PRICE", ERROR, bar.session_date, **{label: value})
    if bar.high is None or bar.low is None or bar.open is None:
        report.add("INCOMPLETE_OHLC", WARNING, bar.session_date,
                   missing=",".join(k for k, v in prices.items() if v is None))
    else:
        if bar.high < bar.low:
            report.add("OHLC_RELATION", ERROR, bar.session_date, high=bar.high, low=bar.low)
        elif bar.high + 1e-9 < max(bar.open, bar.close) or bar.low - 1e-9 > min(bar.open, bar.close):
            report.add("OHLC_RELATION", ERROR, bar.session_date, high=bar.high, low=bar.low,
                       open=bar.open, close=bar.close)
    if bar.volume is None:
        if not allow_null_volume:
            report.add("NULL_VOLUME", WARNING, bar.session_date)
    elif bar.volume < 0:
        report.add("NEGATIVE_VOLUME", ERROR, bar.session_date, volume=bar.volume)
    if bar.adj_close is not None and bar.close and bar.adj_close > bar.close * 1.5:
        report.add("ADJ_CLOSE_DIVERGENCE", WARNING, bar.session_date, adj_close=bar.adj_close,
                   close=bar.close)
    if currency and bar.currency and bar.currency.upper() != currency.upper():
        report.add("CURRENCY_MISMATCH", ERROR, bar.session_date, bar_currency=bar.currency,
                   instrument_currency=currency)


def _check_move(report: ValidationReport, previous: Bar, bar: Bar, validation: object) -> None:
    if previous.close is None or bar.close is None or previous.close <= 0 or bar.close <= 0:
        return      # a non-positive close is already an error; no ratio can be taken on it
    move = abs(bar.close / previous.close - 1.0) * 100.0
    limit = float(getattr(validation, "max_daily_move_pct", 25.0))
    if move > limit:
        report.add("ABNORMAL_MOVE", WARNING, bar.session_date, move_pct=round(move, 3),
                   limit_pct=limit, previous_close=previous.close, close=bar.close)
    if bar.high and bar.low is not None:
        span = (bar.high - bar.low) / bar.close * 100.0
        if span > float(getattr(validation, "max_intraday_range_pct", 40.0)):
            report.add("IMPLAUSIBLE_RANGE", WARNING, bar.session_date, range_pct=round(span, 3))


def _check_gaps(report: ValidationReport, missing: Sequence[date], reference: set[date], gap: int,
              validation: object) -> None:
    """A weekday with no bar is a holiday when the rest of the exchange traded around it.

    Without peer evidence the platform cannot tell a closed market from a missing feed, so it
    records MISSING_SESSION as a warning naming the dates and says the calendar is unverified.
    """
    if gap <= 4:
        return
    if not missing:
        return
    confirmed = [day for day in missing if day in reference]
    if confirmed:
        for day in confirmed:
            report.add("MISSING_SESSION", WARNING, day, reason="peers traded, this tape did not")
    elif len(missing) >= int(getattr(validation, "max_calendar_gap", 5)):
        report.add("UNVERIFIED_CALENDAR", INFO, missing[0], missing_weekdays=len(missing))


def _check_series_level(report: ValidationReport, bars: Sequence[Bar], instrument: object,
                        exchange_last_session: date | None, today: date, validation: object) -> None:
    closes = [bar.close for bar in bars if bar.close is not None]
    if len(closes) >= 5 and len(set(closes)) == 1:
        report.add("FLAT_TAPE", WARNING, bars[-1].session_date, close=closes[0], sessions=len(closes),
                   note="every session identical: a stale feed, not a still market")
    volumes = [bar.volume for bar in bars if bar.volume]
    if bars and instrument is not None and getattr(instrument, "instrument_type", None) is not None:
        if str(getattr(instrument.instrument_type, "value", "")) == "EQUITY":
            ratio = len(volumes) / len(bars)
            minimum = float(getattr(validation, "min_volume_nonzero_ratio", 0.5))
            if ratio < minimum:
                report.add("VOLUME_SPARSE", WARNING, bars[-1].session_date, nonzero_ratio=round(ratio, 3),
                           required=minimum)
    limit = int(getattr(validation, "stale_session_limit", 10))
    newest = bars[-1].session_date
    if exchange_last_session and (exchange_last_session - newest).days > limit:
        report.add("STALE_TAPE", WARNING, newest, exchange_last=to_iso(exchange_last_session),
                   stale_days=(exchange_last_session - newest).days)
    if today and (today - newest).days > 365:
        report.add("TAPE_ENDS_A_YEAR_AGO", INFO, newest, last=to_iso(newest))


def compare_providers(batches: Mapping[str, BarBatch], tolerance_pct: float = 0.5) -> list[Issue]:
    """Cross-feed divergence on the same session, which is the only check that catches a wrong
    adjustment factor rather than a wrong keystroke."""
    issues: list[Issue] = []
    by_day: dict[date, dict[str, float]] = defaultdict(dict)
    instrument_id: str | None = None
    for provider, batch in batches.items():
        instrument_id = batch.instrument.id
        for bar in batch.bars:
            if bar.close is not None:
                by_day[bar.session_date][provider] = bar.close
    for day, prices in sorted(by_day.items()):
        if len(prices) < 2 or instrument_id is None:
            continue
        values = list(prices.values())
        spread = (max(values) - min(values)) / min(values) * 100.0
        if spread > tolerance_pct:
            issues.append(Issue("PROVIDER_DIVERGENCE", WARNING, instrument_id, day,
                                {"spread_pct": round(spread, 3), "prices": dict(prices)}))
    return issues


def report_lines(reports: Iterable[ValidationReport], limit: int = 25) -> list[str]:
    lines = [str(issue) for report in reports for issue in report.issues]
    return lines[:limit]


def as_of_filter(rows: Iterable[Mapping[str, object]], as_of: date | str | None,
                 key: str = "session_date") -> list[Mapping[str, object]]:
    """Point-in-time guard for research code: never read a session after the decision date."""
    day = as_day(as_of)
    materialised = list(rows)
    if day is None:
        return materialised
    cutoff = to_iso(day)
    return [row for row in materialised if str(row.get(key, "")) <= cutoff]


__all__ = ["ERROR", "INFO", "Issue", "ValidationReport", "as_of_filter", "compare_providers",
           "iso", "report_lines", "validate_batch"]
