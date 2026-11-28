"""The owner's own positions: what they say they hold, marked against what the repository holds.

Three rules keep this honest, and every one of them is visible on the face of the desk.

*Nothing here infers a holding.* A price series says what something costs, never that anyone owns it,
so a position only enters through ``set_position``, ``remove_position`` or ``import_csv`` — the owner's
keystrokes or their file.
*Nothing here invents a price.* The mark is the newest stored daily close, with its provider and its
verdict printed beside it. An instrument with no tape prints "no tape" and contributes nothing to a
total; it is never marked at cost, at the last lot, or at a number from another venue.
*Nothing here converts a currency it has no rate for.* Same-currency is 1.0 by definition; otherwise
the newest stored pair on or before the mark's session is used, and if the only stored pair runs the
other way the row says so in ``fx_direction``. No rate means no base-currency figure, named as such.

A holding is one row per (instrument, account): an import states the position as it stands, it does not
append a history. Lot-level cost basis is Phase 7's job; this module is the ledger Phase 1 can actually
verify.
"""
from __future__ import annotations

import csv
import math
from datetime import date
from pathlib import Path
from typing import Any, Mapping, Sequence

from app.config.settings import Settings
from app.core.errors import ConfigError
from app.core.logs import get_logger
from app.core.timeutils import parse_date, to_iso, utc_now
from database import db, repository
from ingestion.models import Position

log = get_logger("holdings")

DEFAULT_ACCOUNT = "primary"
#: header row a positions file has to carry. ``note`` and the rest are optional.
CSV_REQUIRED = ("instrument", "quantity")
CSV_COLUMNS = ("instrument", "quantity", "average_cost", "account", "currency", "opened_on", "note")
#: how many names one write may carry - a file that claims fifty thousand lines is not a portfolio
MAX_ROWS = 2_000

_NUMBER_FIELDS = {"quantity": "HOLDING_BAD_QUANTITY", "average_cost": "HOLDING_BAD_COST"}


def _number(text: object) -> float | None:
    """Parse a number a human typed or a broker exported: thousands separators and a currency sign."""
    if text is None:
        return None
    if isinstance(text, (int, float)):
        value = float(text)
    else:
        cleaned = str(text).strip().replace(",", "").replace("₹", "").replace("$", "").replace(" ", "")
        if cleaned in ("", "-", "—", "nil", "None"):
            return None
        try:
            value = float(cleaned)
        except ValueError:
            return None
    return value if math.isfinite(value) else None


def resolve_instrument(connection, text: str) -> dict[str, Any]:
    """Map what the owner typed onto exactly one stored instrument, or refuse by name.

    A qualified name is matched only against ids: ``NSE:RELIANCE`` must not fall through to the bare
    symbol search, because ``RELIANCE`` is stored on two Indian venues and the qualification was the
    owner telling us which one. A bare name resolves when exactly one stored row carries it as symbol,
    provider symbol or local code, and refuses with both ids when two do. An instrument the repository
    has never seen is a lookup failure, not a reason to mint a row from a guess.
    """
    wanted = str(text or "").strip().upper()
    if not wanted:
        raise ConfigError("a holding needs an instrument, e.g. NSE:RELIANCE")
    bare = wanted.split(":")[-1]
    if ":" in wanted:
        where, params = ("UPPER(id) = ? OR UPPER(id) LIKE ?", [wanted, f"%:{wanted}"])
    else:
        where = ("symbol = ? OR provider_symbol = ? OR local_code = ? OR UPPER(id) LIKE ?")
        params = [bare, bare, bare, f"%:{bare}"]
    rows = [dict(row) for row in connection.execute(
        "SELECT id, market, exchange, symbol, name, currency, instrument_type FROM instrument"
        f" WHERE {where}", params).fetchall()]
    if not rows:
        raise LookupError(f"no stored instrument matches {text!r}; fetch its tape first: "
                          f"python main.py ingest --symbol {bare}")
    if len(rows) > 1:
        venues = ", ".join(sorted(row["id"] for row in rows))
        raise ConfigError(f"{text!r} is stored on more than one venue ({venues}); name the one you hold")
    return rows[0]


def parse_position(connection, fields: Mapping[str, Any], *, source: str = "manual",
                   line: int | None = None) -> Position:
    """Validate one declared position. Every refusal carries a code and the value it refused."""
    where = f"line {line}: " if line else ""
    instrument = resolve_instrument(connection, str(fields.get("instrument") or ""))
    quantity = _number(fields.get("quantity"))
    if quantity is None or quantity <= 0:
        raise ConfigError(f"{where}quantity {fields.get('quantity')!r} is not a positive number",
                          code="HOLDING_BAD_QUANTITY", instrument=instrument["id"])
    cost_raw = fields.get("average_cost")
    cost = _number(cost_raw)
    if cost is None and str(cost_raw or "").strip() not in ("", "-", "—", "nil", "None"):
        raise ConfigError(f"{where}average_cost {cost_raw!r} is not a number",
                          code="HOLDING_BAD_COST", instrument=instrument["id"])
    if cost is not None and cost < 0:
        raise ConfigError(f"{where}average_cost {cost} is negative", code="HOLDING_BAD_COST",
                          instrument=instrument["id"])
    typed_ccy = str(fields.get("currency") or "").strip().upper()
    if typed_ccy and typed_ccy != instrument["currency"].upper():
        # The instrument row owns the currency; a file that disagrees about it is a wrong row, and
        # quietly marking an INR equity in USD would mis-state every total on the page.
        raise ConfigError(f"{where}{instrument['id']} trades in {instrument['currency']}, "
                          f"not {typed_ccy}", code="HOLDING_CURRENCY_MISMATCH",
                          instrument=instrument["id"])
    account = str(fields.get("account") or DEFAULT_ACCOUNT).strip() or DEFAULT_ACCOUNT
    opened = None
    if str(fields.get("opened_on") or "").strip():
        try:
            opened = parse_date(str(fields["opened_on"]).strip())
        except ValueError as exc:
            raise ConfigError(f"{where}opened_on {fields['opened_on']!r} is not a date "
                              f"(try 2026-03-02)", code="HOLDING_BAD_DATE",
                              instrument=instrument["id"]) from exc
        if opened > utc_now().date():
            raise ConfigError(f"{where}opened_on {opened} is in the future",
                              code="HOLDING_FUTURE_DATE", instrument=instrument["id"])
    return Position(instrument_id=instrument["id"], quantity=quantity, account=account,
                    average_cost=cost, currency=instrument["currency"], opened_on=opened,
                    source=source, note=str(fields.get("note") or "").strip())


def set_position(connection, settings: Settings, fields: Mapping[str, Any], *,
                 source: str = "manual") -> dict[str, Any]:
    """Record one declared position and say what the stored row now claims."""
    position = parse_position(connection, fields, source=source)
    with db.transaction(connection):
        outcome = repository.upsert_holding(connection, position)
    log.info("holding %s %s (%s)", outcome, position.instrument_id, position.account)
    return {"status": outcome, "position": _echo(position),
            "mark": mark_one(connection, settings, position.instrument_id, account=position.account)}


def remove_position(connection, settings: Settings, text: str,
                    account: str = DEFAULT_ACCOUNT) -> dict[str, Any]:
    """Forget a position the owner says they no longer hold. The tape stays; it is not the owner's."""
    instrument = resolve_instrument(connection, text)
    gone = repository.delete_holding(connection, instrument["id"], account)
    return {"status": "removed" if gone else "not held",
            "instrument": instrument["id"], "account": account}


def import_csv(connection, settings: Settings, path: Path) -> dict[str, Any]:
    """Apply a positions file. Good rows land, bad rows are named by line, and nothing is half-written.

    A row that parses is a statement about a position, so an empty ``average_cost`` means "unknown"
    and stores NULL - it does not keep whatever was there before. That is the difference between a
    ledger and a cache, and it is printed in the result so an owner sees it.
    """
    if not path.is_file():
        raise LookupError(f"{path} does not exist")
    with path.open(newline="", encoding="utf-8-sig") as handle:
        reader = csv.DictReader(handle)
        header = [name.strip().lower() for name in (reader.fieldnames or [])]
        if not all(column in header for column in CSV_REQUIRED):
            raise ConfigError(f"{path.name} needs a header with {', '.join(CSV_REQUIRED)}; "
                              f"found {header or 'nothing'}")
        unknown = [name for name in header if name and name not in CSV_COLUMNS]
        raw_rows = list(reader)
    if len(raw_rows) > MAX_ROWS:
        raise ConfigError(f"{path.name} has {len(raw_rows)} rows, over the {MAX_ROWS} this will hold")
    applied: list[dict[str, Any]] = []
    refused: list[dict[str, Any]] = []
    run_id = repository.start_run(connection, "holdings", "user",
                                  {"file": str(path), "rows": len(raw_rows)},
                                  settings.config_fingerprint)
    with db.transaction(connection):
        for offset, row in enumerate(raw_rows, start=2):
            fields = {key: value for key, value in row.items() if key}
            if not str(fields.get("instrument") or "").strip():
                refused.append({"line": offset, "code": "HOLDING_NO_INSTRUMENT",
                                "detail": "blank instrument"})
                continue
            try:
                position = parse_position(connection, fields, source="csv", line=offset)
            except (ConfigError, LookupError) as exc:
                refused.append({"line": offset,
                                "code": getattr(exc, "context", {}).get("code") or type(exc).__name__,
                                "detail": str(exc)})
                continue
            outcome = repository.upsert_holding(connection, position)
            applied.append({"line": offset, "status": outcome, "instrument": position.instrument_id,
                            "account": position.account, "quantity": position.quantity,
                            "average_cost": position.average_cost})
    repository.finish_run(connection, run_id, "completed" if not refused else "partial",
                          {"positions_stored": len(applied), "refused": len(refused)})
    return {"run_id": run_id, "file": str(path), "positions_stored": len(applied),
            "applied": applied, "refused": refused,
            "ignored_columns": unknown, "totals": book(connection, settings)["totals"]}


def mark_one(connection, settings: Settings, instrument_id: str, *,
             account: str = DEFAULT_ACCOUNT) -> dict[str, Any]:
    """The marked view of a single position, or why there is not one."""
    entry = next((row for row in book(connection, settings, account=account)["rows"]
                  if row["instrument"] == instrument_id), None)
    return entry or {"instrument": instrument_id, "mark": None, "why": "no tape stored for it"}


def book(connection, settings: Settings, *, account: str | None = None,
         as_of: date | str | None = None) -> dict[str, Any]:
    """Every declared position, marked from the stored tape, totalled in the base currency.

    The totals only ever add up what they can price: a row with no tape, or in a currency with no
    stored rate, is left out of the base-currency sum and named in ``excluded``. A total that quietly
    dropped an unpriceable position would be the most convincing kind of wrong.
    """
    base = settings.base_currency.upper()
    day = as_of or utc_now().date()
    rates: dict[str, dict[str, Any] | None] = {base: {"rate": 1.0, "direction": "identity",
                                                      "session": to_iso(parse_date(day)),
                                                      "provider": "same currency"}}
    rows: list[dict[str, Any]] = []
    for stored in repository.select_holdings(connection, account=account, as_of=as_of):
        currency = (stored["currency"] or "").upper()
        if currency not in rates:
            quote = repository.fx_quote(connection, currency, base,
                                        on_or_before=stored["mark_session"] or day)
            rates[currency] = None if quote is None else {
                "rate": 1.0 / quote["rate"] if quote["direction"] == "inverse" else quote["rate"],
                "direction": quote["direction"], "session": quote["session_date"],
                "provider": quote["provider"]}
        mark = stored["mark"]
        fx = rates[currency]
        value = None if mark is None else round(stored["quantity"] * mark, 2)
        cost = None if stored["average_cost"] is None else round(
            stored["quantity"] * stored["average_cost"], 2)
        rows.append({
            "instrument": stored["instrument_id"], "name": stored["name"],
            "market": stored["market"], "exchange": stored["exchange"],
            "account": stored["account"], "quantity": stored["quantity"],
            "currency": currency, "average_cost": stored["average_cost"],
            "opened_on": stored["opened_on"], "source": stored["source"], "note": stored["note"],
            "mark": mark, "mark_session": stored["mark_session"], "mark_provider": stored["mark_provider"],
            "mark_quality": stored["mark_quality"],
            "mark_codes": [code for code in (stored["mark_codes"] or "").split(",") if code],
            "value": value, "cost_value": cost,
            "unrealised": None if value is None or cost is None else round(value - cost, 2),
            "return_pct": None if value is None or not cost else round((value / cost - 1) * 100, 2),
            "fx": fx, "value_base": None if value is None or fx is None
            else round(value * fx["rate"], 2),
            "cost_base": None if cost is None or fx is None else round(cost * fx["rate"], 2),
            "unrealised_base": None if value is None or cost is None or fx is None
            else round((value - cost) * fx["rate"], 2),
        })
    return {"base_currency": base, "as_of": to_iso(parse_date(day)), "rows": rows,
            "totals": _totals(rows, base)}


def empty_totals(base_currency: str) -> dict[str, Any]:
    """The totals of a book that does not exist yet, shaped exactly like a real one.

    A desk with no database still has to render a totals row; giving it a different shape is how a
    front end learns to print ``undefined`` where a number belongs.
    """
    return _totals([], base_currency.upper())


def _totals(rows: Sequence[dict[str, Any]], base: str) -> dict[str, Any]:
    priced = [row for row in rows if row["value_base"] is not None]
    valued = [row for row in rows if row["unrealised_base"] is not None]
    value_base = round(sum(row["value_base"] for row in priced), 2) if priced else None
    cost_base = round(sum(row["cost_base"] for row in valued), 2) if valued else None
    return {
        "positions": len(rows),
        "priced": len(priced),
        "value_base": value_base,
        "cost_base": cost_base,
        "unrealised_base": round(sum(row["unrealised_base"] for row in valued), 2) if valued else None,
        # A book carried at zero cost has no percentage to report; dividing by it would print infinity.
        "return_pct": None if not valued or not cost_base else round(
            (sum(row["value_base"] for row in valued) / cost_base - 1) * 100, 2),
        "excluded": _excluded(rows, base),
        "base": base,
    }


def _excluded(rows: Sequence[dict[str, Any]], base: str) -> list[dict[str, str]]:
    """Why each unpriceable row is missing from the total, in the row's own words."""
    out = []
    for row in rows:
        if row["value_base"] is not None:
            continue
        if row["mark"] is None:
            why = f"no {row['currency']} tape stored for it - ingest the name to price it"
        elif row["fx"] is None:
            why = f"no stored {row['currency']}->{base} rate - the total leaves it out"
        else:
            why = "no quantity priced"
        out.append({"instrument": row["instrument"], "account": row["account"], "why": why})
    return out


def _echo(position: Position) -> dict[str, Any]:
    return {"instrument": position.instrument_id, "account": position.account,
            "quantity": position.quantity, "average_cost": position.average_cost,
            "currency": position.currency, "opened_on": to_iso(position.opened_on) if position.opened_on
            else None, "source": position.source, "note": position.note}


def template_lines() -> list[str]:
    """The header a positions file has to carry, plus one row that shows every optional column.

    Kept as text rather than a second fixture so the console and the tab print the same thing.
    """
    return [",".join(CSV_COLUMNS),
            f"NSE:RELIANCE,25,1240.50,{DEFAULT_ACCOUNT},INR,2026-03-02,declared by hand",
            "AAPL,10,,,USD,,cost left blank means unknown, not unchanged"]
