"""Provider contract.

A provider either declares a capability or it does not answer for it. The pipeline routes by
capability and by exchange coverage, so adding a licensed feed later is one file, not a refactor.
"""
from __future__ import annotations

import json
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import date
from enum import Enum
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from app.config.markets import Exchange
from app.core.errors import ProviderUnavailable
from app.core.fs import store_raw
from app.core.http import HttpClient
from app.core.ids import short
from app.core.logs import get_logger
from app.core.timeutils import iso, to_iso, utc_now
from ingestion.models import (
    BarBatch,
    CorporateAction,
    FundamentalFact,
    Instrument,
    ProviderStatus,
    UniverseRow,
)


class Capability(str, Enum):
    BARS = "bars"
    CORPORATE_ACTIONS = "corporate_actions"
    FUNDAMENTALS = "fundamentals"
    UNIVERSE = "universe"
    FX = "fx"
    INDICES = "indices"


@dataclass
class RawRecord:
    raw_id: str
    provider: str
    endpoint: str
    params: Mapping[str, Any]
    http_status: int | None
    payload_bytes: int
    sha256: str
    path: str
    fetched_at: str
    transport: str


class MarketDataProvider(ABC):
    """Base class: HTTP plumbing, raw archival and capability reporting live here."""

    name: str = "base"
    capabilities: frozenset[Capability] = frozenset()
    exchanges: frozenset[str] = frozenset()      # empty means "exchange agnostic"
    requires_key: bool = False

    def __init__(
        self,
        settings: Any,
        http: HttpClient | None = None,
        raw_root: Path | None = None,
        on_raw: Callable[[RawRecord], None] | None = None,
    ) -> None:
        self.settings = settings
        self.http = http or HttpClient(
            timeout_s=settings.http.timeout_s,
            max_attempts=settings.http.max_attempts,
            backoff_s=settings.http.backoff_s,
            min_interval_s=settings.http.min_interval_s,
            per_minute=settings.http.per_minute,
            impersonate=settings.http.impersonate,
        )
        self.raw_root = Path(raw_root if raw_root is not None else settings.paths.raw)
        self.on_raw = on_raw or (lambda record: None)
        self.log = get_logger(f"provider.{self.name}")

    # --- capability routing ---------------------------------------------------------

    def supports(self, capability: Capability, instrument: Instrument | None = None) -> bool:
        if capability not in self.capabilities:
            return False
        if not self.exchanges:
            return True
        if instrument is None:
            return True
        return instrument.exchange.upper() in self.exchanges

    def available(self) -> bool:
        return not self.requires_key or bool(self._api_key())

    def _api_key(self) -> str:
        return ""

    @abstractmethod
    def probe(self) -> ProviderStatus:
        """Cheap, honest, and the only thing the CLI prints before a run spends the request budget."""

    # --- data -----------------------------------------------------------------------

    def fetch_bars(self, instrument: Instrument, *, interval: str = "1d",
                   start: date | None = None, end: date | None = None) -> BarBatch:
        raise ProviderUnavailable(self.name, f"{self.name} does not offer {interval} bars")

    def fetch_corporate_actions(self, instrument: Instrument, *, start: date | None = None,
                                end: date | None = None) -> Sequence[CorporateAction]:
        return ()

    def fetch_fundamentals(self, instrument: Instrument) -> Sequence[FundamentalFact]:
        return ()

    def fetch_universe(self, code: str) -> Sequence[UniverseRow]:
        raise ProviderUnavailable(self.name, f"{self.name} publishes no universe named {code}")

    # --- plumbing -------------------------------------------------------------------

    def get(self, url: str, *, params: Mapping[str, Any] | None = None,
            headers: Mapping[str, str] | None = None, suffix: str = "json") -> tuple[Any, RawRecord | None]:
        """Fetch, archive the bytes, and register the receipt. Returns (parsed, raw record)."""
        result = self.http.get(url, params=params, headers=headers, provider=self.name)
        record = self.archive(result.url, params or {}, result.status, result.body, suffix,
                              transport=self.http.transport)
        if not result.ok:
            raise ProviderUnavailable(
                self.name, f"HTTP {result.status} from {url.split('/v8')[0]} ({len(result.body)} bytes)",
                status=result.status, raw_id=record.raw_id,
            )
        parsed = json.loads(result.text()) if suffix == "json" else result.text()
        return parsed, record

    def archive(self, endpoint: str, params: Mapping[str, Any], status: int | None, body: bytes,
                suffix: str = "json", transport: str = "") -> RawRecord:
        now = utc_now()
        if not self.settings.providers.store_raw:
            return RawRecord("-", self.name, endpoint, params, status, len(body), "-", "-", iso(now), transport)
        path, digest = store_raw(self.raw_root, self.name, now, body, suffix)
        record = RawRecord(short(digest, 24), self.name, endpoint, params, status, len(body), digest,
                           str(path.relative_to(self.raw_root)), iso(now), transport)
        self.on_raw(record)
        return record

    def status(self, available: bool, detail: str, sample: Mapping[str, Any] | None = None) -> ProviderStatus:
        return ProviderStatus(
            provider=self.name,
            available=available,
            detail=detail,
            capabilities=tuple(sorted(cap.value for cap in self.capabilities)),
            checked_at=iso(utc_now()),
            sample=dict(sample or {}),
        )


def window_params(start: date | None, end: date | None, interval: str) -> dict[str, Any]:
    """Either an explicit period window or a range the provider understands."""
    if start and end:
        return {"interval": interval, "period1": _epoch(start), "period2": _epoch(end)}
    return {"interval": interval, "range": range_for(start, end)}


def _epoch(day: date) -> int:
    from datetime import datetime, timezone

    return int(datetime.combine(day, datetime.min.time(), tzinfo=timezone.utc).timestamp())


def range_for(start: date | None, end: date | None) -> str:
    if start is None:
        return "1y"
    days = (end or utc_now().date()) - start
    span = days.days
    for limit, label in ((10, "1mo"), (40, "2mo"), (75, "3mo"), (190, "6mo"), (420, "1y"),
                         (800, "2y"), (1900, "5y"), (3800, "10y")):
        if span <= limit:
            return label
    return "max"


def describe_exchange(exchange: Exchange) -> str:
    return f"{exchange.code} ({exchange.country}, {exchange.currency})"


__all__ = [
    "Capability",
    "MarketDataProvider",
    "RawRecord",
    "describe_exchange",
    "iso",
    "range_for",
    "to_iso",
    "window_params",
]
