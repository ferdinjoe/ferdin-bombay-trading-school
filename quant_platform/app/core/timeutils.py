"""Dates, sessions and clocks. Every timestamp in the platform is aware or says it is not."""
from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from typing import Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.core.errors import ConfigError

EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
UTC = timezone.utc
ISO_DAY = "%Y-%m-%d"
ISO_DT = "%Y-%m-%dT%H:%M:%SZ"
_DAY_FORMATS = (ISO_DAY, "%Y%m%d", "%d-%b-%Y", "%d/%m/%Y", "%d-%m-%Y")


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def iso(dt: datetime | None) -> str | None:
    return None if dt is None else dt.astimezone(timezone.utc).strftime(ISO_DT)


def parse_date(value: str | date | datetime) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value).strip()
    for fmt in _DAY_FORMATS:
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(text).date()
    except ValueError as exc:
        raise ValueError(f"unrecognised date {value!r}") from exc


def to_iso(value: date | datetime) -> str:
    return value.strftime(ISO_DAY) if isinstance(value, date) and not isinstance(value, datetime) else value.strftime(ISO_DT)


def from_epoch(seconds: int | float) -> datetime:
    """A vendor epoch as a UTC instant, without asking the operating system.

    ``datetime.fromtimestamp`` raises ``OSError: [Errno 22]`` on Windows for any negative value, and a
    pre-1970 first-trade date is ordinary for an old NYSE name — 3M's is 1962. Anchoring the arithmetic on
    the epoch itself is exact on every platform, so the same tape parses on both.
    """
    return EPOCH + timedelta(seconds=int(seconds))


def epoch_to_date(seconds: int, tz_name: str) -> date:
    """A bar's session date is the exchange's calendar day, not the UTC day."""
    return from_epoch(seconds).astimezone(zone(tz_name)).date()


def epoch_to_dt(seconds: int, tz_name: str) -> datetime:
    return from_epoch(seconds).astimezone(zone(tz_name))


def zone(tz_name: str) -> ZoneInfo:
    """Resolve an IANA name or refuse it.

    Reading a clock nobody recognises as UTC would shift every session date on an Indian or
    Singaporean tape by hours, and a bar filed under the wrong day is worse than a failed run.
    """
    try:
        return ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ConfigError(f"unknown timezone {tz_name!r}", known="IANA tz database") from exc


def session_start(dt: datetime) -> datetime:
    return datetime.combine(dt.date(), time.min, tzinfo=dt.tzinfo)


def daterange(start: date, end: date) -> Iterable[date]:
    cursor = start
    while cursor <= end:
        yield cursor
        cursor += timedelta(days=1)


def business_days(start: date, end: date) -> list[date]:
    """Mon-Fri only. A gap inside this set is a candidate missing session, never a fabricated bar."""
    return [day for day in daterange(start, end) if day.weekday() < 5]


def months_back(reference: date, months: int) -> date:
    year, month = reference.year, reference.month - months
    while month <= 0:
        month += 12
        year -= 1
    day = min(reference.day, [31, 29 if year % 4 == 0 and (year % 100 != 0 or year % 400 == 0) else 28,
                              31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1])
    return date(year, month, day)
