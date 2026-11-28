"""Market and exchange registry.

Exchange is a first-class dimension, not a suffix on a ticker: the same Indian company is a
different instrument on NSE and on BSE, with its own series, its own liquidity and its own
validation history, and the platform must be able to hold both rows at once.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

from app.core.errors import ConfigError
from app.core.ids import normalise_symbol


@dataclass(frozen=True)
class Exchange:
    code: str            # NSE, BSE, NYSE, NASDAQ, SGX, FX
    market: str          # IN, US, SG, FX
    country: str
    currency: str
    timezone: str
    label: str
    yahoo_suffix: str = ""
    session_open_utc_min: int = 510   # informative only; the calendar is learned from bars
    session_close_utc_min: int = 900

    def provider_symbol(self, symbol: str, provider: str = "yahoo") -> str:
        """Map a venue-native ticker to what a given provider calls it."""
        tick = normalise_symbol(symbol)
        if provider != "yahoo":
            return tick
        if self.code == "FX":
            return tick if tick.endswith("=X") else f"{tick}=X"
        if tick.startswith("^") or self.code in ("NYSE", "NASDAQ"):
            return tick                      # Yahoo carries US equities and indices bare
        suffix = self.yahoo_suffix
        if not suffix:
            return tick
        # The published suffix is ".NS"/".BO"/".SI" — dot included — so appending is idempotent and
        # a symbol that already carries it is not turned into "RELIANCE..NS".
        return tick if tick.endswith(suffix) else f"{tick}{suffix}"


@dataclass(frozen=True)
class Market:
    code: str            # IN, US, SG, FX
    name: str
    base_currency: str
    exchanges: tuple[Exchange, ...]
    benchmarks: tuple[str, ...] = field(default_factory=tuple)

    def exchange(self, code: str) -> "Exchange":
        wanted = code.strip().upper()
        for item in self.exchanges:
            if item.code == wanted:
                return item
        raise ConfigError(f"{wanted} is not an exchange of market {self.code}", market=self.code, requested=code)


NSE = Exchange("NSE", "IN", "India", "INR", "Asia/Kolkata", "National Stock Exchange of India", ".NS", 345, 900)
BSE = Exchange("BSE", "IN", "India", "INR", "Asia/Kolkata", "Bombay Stock Exchange", ".BO", 330, 900)
NYSE = Exchange("NYSE", "US", "United States", "USD", "America/New_York", "New York Stock Exchange", "", 810, 960)
NASDAQ = Exchange("NASDAQ", "US", "United States", "USD", "America/New_York", "Nasdaq Stock Market", "", 810, 960)
SGX = Exchange("SGX", "SG", "Singapore", "SGD", "Asia/Singapore", "Singapore Exchange", ".SI", 300, 540)
FX = Exchange("FX", "FX", "Currency", "USD", "UTC", "Foreign exchange", "", 0, 1440)

INDIA = Market("IN", "India", "INR", (NSE, BSE), ("^NSEI", "^BSESN"))
UNITED_STATES = Market("US", "United States", "USD", (NYSE, NASDAQ), ("^GSPC", "^IXIC", "^NDX", "^DJI"))
SINGAPORE = Market("SG", "Singapore", "SGD", (SGX,), ("^STI",))
CURRENCY = Market("FX", "Foreign exchange", "USD", (FX,), ())

MARKETS: dict[str, Market] = {m.code: m for m in (INDIA, UNITED_STATES, SINGAPORE, CURRENCY)}
EXCHANGES: dict[str, Exchange] = {
    e.code: e for m in MARKETS.values() for e in m.exchanges
}


def get_market(code: str) -> Market:
    key = code.strip().upper()
    if key not in MARKETS:
        raise ConfigError(f"unknown market {code!r}", known=sorted(MARKETS))
    return MARKETS[key]


def get_exchange(code: str) -> Exchange:
    key = code.strip().upper()
    if key not in EXCHANGES:
        raise ConfigError(f"unknown exchange {code!r}", known=sorted(EXCHANGES))
    return EXCHANGES[key]


def resolve_exchange_hint(symbol: str, default: Exchange | None = None) -> tuple[Exchange, str]:
    """Read a venue out of a typed symbol: NSE:RELIANCE, RELIANCE.NS, BSE:TCS.BO, ^NSEI, 500325.BO.

    Returns the exchange plus the bare ticker. Ambiguous input keeps the default rather
    than guessing, because a silent exchange swap is how a backtest ends up on the wrong tape — and
    a returned ticker never carries a vendor suffix, since the suffix belongs to the exchange, not
    to the name.
    """
    text = symbol.strip().upper()
    suffixes = {".NS": NSE, ".BO": BSE, ".SI": SGX}
    written: Exchange | None = None
    tick = text
    if ":" in text:
        venue, _, tick = text.partition(":")
        written = get_exchange(venue)

    for suffix, exchange in suffixes.items():
        if not tick.endswith(suffix):
            continue
        if written is not None and written is not exchange:
            # "NSE:TCS.BO" is a contradiction about which tape to fetch; answering either would be
            # a guess dressed up as a lookup.
            raise ConfigError(f"{symbol!r} names {written.code} and {exchange.code}; pick one venue")
        return exchange or written, normalise_symbol(tick[: -len(suffix)])

    if written is not None:
        return written, normalise_symbol(tick)
    if tick.startswith("^"):
        if tick in ("^BSESN", "^BSE100", "^BSEMCAP"):
            return BSE, normalise_symbol(tick)
        if tick.startswith("^NSE") or tick in ("^INDIAVIX",):
            return NSE, normalise_symbol(tick)
        if tick in ("^STI",):
            return SGX, normalise_symbol(tick)
    if default is not None:
        return default, normalise_symbol(tick)
    raise ConfigError(f"cannot tell which exchange {symbol!r} trades on; write it as NSE:RELIANCE or RELIANCE.NS")


def markets_for(codes: Iterable[str] | None) -> tuple[Market, ...]:
    if not codes:
        return (INDIA, UNITED_STATES, SINGAPORE)
    return tuple(get_market(code) for code in codes)
