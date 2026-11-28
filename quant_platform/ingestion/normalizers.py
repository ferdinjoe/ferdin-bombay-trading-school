"""Normalisation: vendor shapes in, canonical schema out.

Everything a provider learned about an instrument (currency, timezone, exchange name, first
trade) is merged here onto the row that came from the universe file. The rule for every merge is
the same: a provider only fills a hole, it never overwrites what the exchange itself published.
"""
from __future__ import annotations

from datetime import date
from typing import Any, Iterable, Mapping

from app.config.markets import EXCHANGES, Market, get_exchange, get_market
from app.core.ids import normalise_symbol
from app.core.timeutils import parse_date
from ingestion.models import Bar, BarBatch, Instrument, InstrumentType, UniverseRow

MARKET_CURRENCY = {"IN": "INR", "US": "USD", "SG": "SGD", "FX": "USD"}
# Yahoo calls the venue something slightly different per instrument; these are the ones seen live.
VENUE_TO_EXCHANGE = {
    "NSE": "NSE", "NSI": "NSE", "BSE": "BSE", "BSEX": "BSE",
    "NYSE": "NYSE", "NASDAQGS": "NASDAQ", "NASDAQGM": "NASDAQ", "NASDAQ": "NASDAQ",
    "NMS": "NASDAQ", "SES": "SGX", "SGX": "SGX", "CCY": "FX", "CRYPTO": "FX",
    "SNP": "INDEX", "INDEX": "INDEX",
}


def instrument_from_row(row: UniverseRow) -> Instrument:
    """A seed-CSV line becomes a canonical instrument."""
    exchange = EXCHANGES.get(row.exchange.upper()) or get_exchange("FX")
    currency = (row.currency or MARKET_CURRENCY.get(row.market.upper(), exchange.currency)).upper()
    symbol = normalise_symbol(row.symbol)
    return Instrument(
        market=row.market.upper(),
        exchange=exchange.code,
        symbol=symbol,
        provider_symbol=(row.provider_symbol or exchange.provider_symbol(symbol)).upper(),
        name=row.name or symbol,
        currency=currency,
        instrument_type=row.instrument_type,
        timezone=exchange.timezone,
        local_code=row.local_code or None,
        universe_code=row.universe or None,
        industry=row.sector or None,
        provenance={"source": "seed_universe", "universe": row.universe, "source_url": row.source_url},
    )


def merge_provider_meta(instrument: Instrument, meta: Mapping[str, Any], provider: str) -> Instrument:
    """Fold a chart response's meta block onto the instrument without losing exchange facts."""
    venue = str(meta.get("venue") or meta.get("exchange_code") or "").upper()
    exchange_code = VENUE_TO_EXCHANGE.get(venue, instrument.exchange)
    timezone = str(meta.get("timezone") or instrument.timezone)
    currency = str(meta.get("currency") or instrument.currency).upper()
    name = str(meta.get("name") or "") or instrument.name
    instrument_type = InstrumentType.parse(meta.get("instrument_type"), instrument.instrument_type)
    return Instrument(
        market=instrument.market,
        exchange=exchange_code if exchange_code in EXCHANGES else instrument.exchange,
        symbol=instrument.symbol,
        provider_symbol=str(meta.get("provider_symbol") or instrument.provider_symbol),
        name=name,
        currency=currency,
        instrument_type=instrument_type,
        timezone=timezone,
        isin=instrument.isin,
        series=instrument.series,
        industry=instrument.industry or str(meta.get("industry") or "") or None,
        lot_size=instrument.lot_size,
        face_value=instrument.face_value,
        listed_on=instrument.listed_on,
        universe_code=instrument.universe_code,
        local_code=instrument.local_code,
        provenance={**instrument.provenance, provider: {
            "venue": meta.get("venue"),
            "first_trade_date": str(meta.get("first_trade_date") or ""),
            "granularity": meta.get("granularity"),
        }},
    )


def apply_exchange_reference(instrument: Instrument, facts: Mapping[str, Any], source: str) -> Instrument:
    """Merge the NSE master (ISIN, series, face value, listing date) onto an instrument."""
    updates: dict[str, Any] = {}
    for field in ("isin", "series", "face_value", "lot_size", "listed_on", "name"):
        value = facts.get(field)
        if value in (None, ""):
            continue
        if field == "name" and instrument.name:
            continue
        updates[field] = value
    merged = Instrument(
        **{
            **instrument.__dict__,
            **updates,
            "provenance": {**instrument.provenance, source: dict(facts)},
        }
    )
    return merged


def bars_in_window(bars: Iterable[Bar], start: date | None, end: date | None) -> list[Bar]:
    return [
        bar for bar in bars
        if not ((start and bar.session_date < start) or (end and bar.session_date > end))
    ]


def batch_market(batch: BarBatch) -> Market:
    return get_market(batch.instrument.market)


def as_day(value: date | str | None) -> date | None:
    return None if value is None else parse_date(value)
