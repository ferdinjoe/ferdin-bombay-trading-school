"""The canonical schema. Providers translate into these; nothing downstream reads vendor JSON.

Deliberately plain dataclasses rather than frames: a bar has to be checkable field by field
before it reaches storage, and a NaN in a DataFrame is how bad prices used to get into a backtest.
"""
from __future__ import annotations

from dataclasses import dataclass, field, asdict
from datetime import date, datetime
from enum import Enum
from typing import Any, Iterable, Mapping

from app.core.ids import instrument_id as make_id
from app.core.ids import normalise_symbol


class InstrumentType(str, Enum):
    EQUITY = "EQUITY"
    INDEX = "INDEX"
    CURRENCY = "CURRENCY"
    ETF = "ETF"

    @classmethod
    def parse(cls, value: str | None, default: "InstrumentType" = EQUITY) -> "InstrumentType":
        if not value:
            return default
        text = str(value).strip().upper()
        if text in ("EQUITY", "STOCK", "COMMON"):
            return cls.EQUITY
        if text in ("INDEX", "INDX"):
            return cls.INDEX
        if text in ("CURRENCY", "CCY", "FX"):
            return cls.CURRENCY
        if text in ("ETF",):
            return cls.ETF
        return default


@dataclass(frozen=True)
class Instrument:
    market: str
    exchange: str
    symbol: str
    currency: str
    instrument_type: InstrumentType = InstrumentType.EQUITY
    provider_symbol: str = ""
    name: str = ""
    timezone: str = "UTC"
    isin: str | None = None
    series: str | None = None
    industry: str | None = None
    lot_size: float | None = None
    face_value: float | None = None
    listed_on: str | None = None
    universe_code: str | None = None
    local_code: str | None = None
    provenance: Mapping[str, Any] = field(default_factory=dict)

    @property
    def id(self) -> str:
        return make_id(self.market, self.exchange, self.symbol)

    def with_provider_symbol(self, provider: str, value: str) -> "Instrument":
        return Instrument(**{**asdict(self), "provider_symbol": value})

    def key(self) -> tuple[str, str, str]:
        return (self.market, self.exchange, normalise_symbol(self.symbol))


@dataclass(frozen=True)
class Bar:
    """One OHLCV observation. NULL is preserved on purpose: an index has no volume, and 0 lies."""

    instrument_id: str
    interval: str
    session_date: date
    close: float | None
    open: float | None = None
    high: float | None = None
    low: float | None = None
    adj_close: float | None = None
    volume: float | None = None
    turnover: float | None = None
    currency: str = ""
    provider: str = ""
    raw_id: str | None = None
    session_start: datetime | None = None

    def is_complete(self) -> bool:
        return self.close is not None and self.open is not None and self.high is not None and self.low is not None


@dataclass
class CorporateAction:
    instrument_id: str
    action_type: str            # dividend | split | bonus
    ex_date: date
    amount: float | None = None
    ratio_numerator: float | None = None
    ratio_denominator: float | None = None
    currency: str | None = None
    provider: str = ""
    raw_id: str | None = None


@dataclass
class FxRate:
    base_ccy: str
    quote_ccy: str
    session_date: date
    rate: float
    provider: str = ""
    raw_id: str | None = None


@dataclass
class FundamentalFact:
    instrument_id: str
    metric: str
    as_of_date: date
    value: float | None
    available_at: datetime
    unit: str | None = None
    provider: str = ""
    raw_id: str | None = None


@dataclass
class UniverseRow:
    universe: str
    market: str
    exchange: str
    symbol: str
    provider_symbol: str
    name: str = ""
    sector: str = ""
    local_code: str = ""
    source_url: str = ""
    retrieved_at: str = ""
    instrument_type: InstrumentType = InstrumentType.EQUITY
    currency: str | None = None

    @property
    def instrument_id(self) -> str:
        return make_id(self.market, self.exchange, self.symbol)


@dataclass
class Position:
    """One holding as its owner declares it.

    Deliberately not derived: a price series says what something costs, never what anyone owns, so a
    position only ever enters through the owner's own keystrokes or their CSV. ``average_cost`` and
    ``opened_on`` stay None when unknown, and the desk prints that rather than filling it in.
    """

    instrument_id: str
    quantity: float
    account: str = "primary"
    average_cost: float | None = None
    currency: str = ""
    opened_on: date | None = None
    source: str = "manual"
    note: str = ""


@dataclass
class BarBatch:
    """What one provider call produced for one instrument, with the receipt attached."""

    instrument: Instrument
    provider: str
    interval: str
    bars: list[Bar] = field(default_factory=list)
    actions: list[CorporateAction] = field(default_factory=list)
    raw_id: str | None = None
    meta: dict[str, Any] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)

    def dates(self) -> list[date]:
        return sorted(bar.session_date for bar in self.bars)

    def span(self) -> tuple[date, date] | None:
        if not self.bars:
            return None
        days = self.dates()
        return days[0], days[-1]


@dataclass
class ProviderStatus:
    provider: str
    available: bool
    detail: str = ""
    capabilities: tuple[str, ...] = ()
    checked_at: str = ""
    sample: Mapping[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


def summarise(batches: Iterable[BarBatch]) -> dict[str, int]:
    total_bars = sum(len(batch.bars) for batch in batches)
    return {"bars": total_bars}
