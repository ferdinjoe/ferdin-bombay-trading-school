"""Universe handling: read the seed CSV, expand it, and keep Indian names on both exchanges.

The seed file is the boundary between what an exchange published and what this platform asked a
quote vendor for. Rows carry their source URL and retrieval date, so a universe can be re-derived
or argued about later instead of being trusted.
"""
from __future__ import annotations

import csv
from dataclasses import replace
from pathlib import Path
from typing import Iterable, Sequence

from app.config.markets import EXCHANGES, get_exchange
from app.core.logs import get_logger
from ingestion.models import InstrumentType, UniverseRow

log = get_logger("universe")

SEED_COLUMNS = ["universe", "market", "exchange", "symbol", "provider_symbol", "name", "sector",
                "local_code", "source_url", "retrieved_at", "instrument_type", "currency"]
INDIAN_EXCHANGES = ("NSE", "BSE")


def load_seed(path: Path) -> list[UniverseRow]:
    """Read data/seed/universe.csv. A missing file is a clear error, not an empty universe."""
    source = Path(path)
    if not source.exists():
        raise FileNotFoundError(
            f"{source} is missing; run python scripts/build_seed_universes.py to vendor the "
            f"constituent lists first"
        )
    rows: list[UniverseRow] = []
    with source.open("r", encoding="utf-8-sig", newline="") as handle:
        for record in csv.DictReader(handle):
            row = _row_from_csv(record)
            if row is not None:
                rows.append(row)
    log.info("seed universe: %s rows from %s", len(rows), source.name)
    return rows


def _row_from_csv(record: dict[str, str]) -> UniverseRow | None:
    symbol = (record.get("symbol") or "").strip().upper()
    exchange = (record.get("exchange") or "").strip().upper()
    market = (record.get("market") or "").strip().upper()
    if not symbol or exchange not in EXCHANGES:
        return None
    suffix = ""
    provider_symbol = (record.get("provider_symbol") or "").strip().upper()
    if not provider_symbol:
        provider_symbol = get_exchange(exchange).provider_symbol(symbol)
        suffix = provider_symbol[len(symbol):] if provider_symbol.endswith(symbol) else ""
    kind = (record.get("instrument_type") or "").strip().upper()
    if not kind:
        kind = "INDEX" if symbol.startswith("^") else ("CURRENCY" if suffix == "=X" or market == "FX" else "EQUITY")
    return UniverseRow(
        universe=(record.get("universe") or "SEED").strip().upper(),
        market=market,
        exchange=exchange,
        symbol=symbol,
        provider_symbol=provider_symbol,
        name=(record.get("name") or "").strip(),
        sector=(record.get("sector") or "").strip(),
        local_code=(record.get("local_code") or "").strip(),
        source_url=(record.get("source_url") or "").strip(),
        retrieved_at=(record.get("retrieved_at") or "").strip(),
        instrument_type=InstrumentType.parse(kind),
        currency=(record.get("currency") or "").strip() or None,
    )


def write_seed(path: Path, rows: Sequence[UniverseRow]) -> Path:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=SEED_COLUMNS, lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow(
                {
                    "universe": row.universe,
                    "market": row.market,
                    "exchange": row.exchange,
                    "symbol": row.symbol,
                    "provider_symbol": row.provider_symbol,
                    "name": row.name,
                    "sector": row.sector,
                    "local_code": row.local_code,
                    "source_url": row.source_url,
                    "retrieved_at": row.retrieved_at,
                    "instrument_type": row.instrument_type.value,
                    "currency": row.currency or "",
                }
            )
    return target


def select(rows: Iterable[UniverseRow], universes: Sequence[str] | None = None,
           markets: Sequence[str] | None = None, exchanges: Sequence[str] | None = None,
           limit: int | None = None) -> list[UniverseRow]:
    """Filter by universe code, market or exchange, preserving seed order."""
    wanted_universes = {u.strip().upper() for u in universes} if universes else None
    wanted_markets = {m.strip().upper() for m in markets} if markets else None
    wanted_exchanges = {e.strip().upper() for e in exchanges} if exchanges else None
    out: list[UniverseRow] = []
    for row in rows:
        if wanted_universes and row.universe not in wanted_universes:
            continue
        if wanted_markets and row.market not in wanted_markets:
            continue
        if wanted_exchanges and row.exchange not in wanted_exchanges:
            continue
        out.append(row)
        if limit and len(out) >= limit:
            break
    return out


def expand_india(rows: Sequence[UniverseRow], exchanges: Sequence[str] = INDIAN_EXCHANGES) -> list[UniverseRow]:
    """Give every Indian name a row on each configured Indian exchange.

    RELIANCE is listed on both, so a universe that only carries the NSE row can never show a
    student the same company's BSE tape. The twin keeps `local_code` pointing at the original and
    is verified by the tape that answers, not by this function: if the vendor has no BSE series for
    that name the run records that as a no-series fact.
    """
    wanted = [code.upper() for code in exchanges if code.upper() in INDIAN_EXCHANGES]
    if len(wanted) < 2:
        return list(rows)
    published = {(row.universe, row.exchange, row.symbol) for row in rows}
    output: list[UniverseRow] = []
    for row in rows:
        output.append(row)
        if row.market != "IN" or row.instrument_type is not InstrumentType.EQUITY:
            continue
        # A name and its twins stay adjacent on purpose: --limit 8 must buy four companies on both
        # Indian exchanges, not eight NSE rows with the BSE half cut off the end of the list.
        for exchange in wanted:
            if exchange == row.exchange or (row.universe, exchange, row.symbol) in published:
                continue
            output.append(
                replace(
                    row,
                    exchange=exchange,
                    provider_symbol=get_exchange(exchange).provider_symbol(row.symbol),
                    local_code=f"{row.exchange}:{row.local_code}" if row.local_code else row.exchange,
                    source_url=row.source_url,
                )
            )
    return output


def group_by_universe(rows: Iterable[UniverseRow]) -> dict[str, list[UniverseRow]]:
    grouped: dict[str, list[UniverseRow]] = {}
    for row in rows:
        grouped.setdefault(row.universe, []).append(row)
    return grouped


def coverage(rows: Sequence[UniverseRow]) -> dict[str, dict[str, int]]:
    """Per-market exchange counts, so 'both NSE and BSE' is a number and not an intention."""
    table: dict[str, dict[str, int]] = {}
    for row in rows:
        table.setdefault(row.market, {}).setdefault(row.exchange, 0)
        table[row.market][row.exchange] += 1
    return table
