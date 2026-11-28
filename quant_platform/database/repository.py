"""Storage operations. Every write here keeps the provenance columns filled.

The repository is the only module allowed to know SQL. Providers produce dataclasses, the
pipeline decides order of operations, and this file decides how a row lands.
"""
from __future__ import annotations

import json
import sqlite3
from datetime import date
import uuid
from pathlib import Path
from typing import Iterable, Mapping, Sequence

from app.core.logs import get_logger
from app.core.timeutils import iso, parse_date, to_iso, utc_now
from ingestion.models import (
    BarBatch,
    InstrumentType,
    CorporateAction,
    FundamentalFact,
    FxRate,
    Instrument,
    Position,
    UniverseRow,
)

log = get_logger("repo")

# Anything stamped before this instant was written by an earlier process.
PROCESS_START = iso(utc_now())


def _json(value: object) -> str | None:
    return None if value is None else json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)


def start_run(connection: sqlite3.Connection, kind: str, provider: str, params: Mapping[str, object],
              fingerprint: str) -> str:
    reap_abandoned_runs(connection)
    # The seconds alone collide as soon as a test suite runs two ingests back to back, and the id is
    # the primary key, so a suffix keeps every run's receipt its own row.
    run_id = f"{kind}-{utc_now().strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:6]}"
    connection.execute(
        "INSERT INTO ingest_run(id, kind, status, started_at, provider, config_fingerprint, params_json)"
        " VALUES (?,?,?,?,?,?,?)",
        (run_id, kind, "running", iso(utc_now()), provider, fingerprint, _json(dict(params))),
    )
    return run_id


def reap_abandoned_runs(connection: sqlite3.Connection) -> int:
    """Close out runs still marked ``running`` when this process cannot have started them.

    A row older than this process belongs to one that died mid-fetch, and leaving the ledger claiming
    work is in progress is worse than naming it. Anything started here is left alone, so a run is
    never reaped while it is being written.
    """
    rows = connection.execute(
        "SELECT id FROM ingest_run WHERE status='running' AND started_at < ?", (PROCESS_START,)
    ).fetchall()
    for row in rows:
        connection.execute(
            "UPDATE ingest_run SET status='abandoned', error='still running when a later run started',"
            " finished_at=? WHERE id=?",
            (iso(utc_now()), row["id"]),
        )
    return len(rows)


def finish_run(connection: sqlite3.Connection, run_id: str, status: str, counts: Mapping[str, object],
               error: str | None = None) -> None:
    connection.execute(
        "UPDATE ingest_run SET status=?, finished_at=?, counts_json=?, error=? WHERE id=?",
        (status, iso(utc_now()), _json(dict(counts)), error, run_id),
    )


def record_raw(connection: sqlite3.Connection, *, raw_id: str, provider: str, endpoint: str,
               params: Mapping[str, object] | None, status: int | None, payload_bytes: int,
               sha256: str, path: Path | str, fetched_at: str, transport: str) -> None:
    connection.execute(
        "INSERT OR IGNORE INTO raw_response(id, provider, endpoint, params_json, http_status, bytes, sha256,"
        " path, fetched_at, transport) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (raw_id, provider, endpoint, _json(dict(params or {})), status, payload_bytes, sha256,
         str(path), fetched_at, transport),
    )


def upsert_instrument(connection: sqlite3.Connection, instrument: Instrument) -> str:
    now = iso(utc_now())
    existing = connection.execute("SELECT id FROM instrument WHERE id=?", (instrument.id,)).fetchone()
    connection.execute(
        """
        INSERT INTO instrument(id, market, exchange, symbol, provider_symbol, name, currency,
            instrument_type, timezone, isin, series, industry, lot_size, face_value, listed_on,
            universe_code, local_code, active, first_seen_at, updated_at, provenance)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
            provider_symbol=excluded.provider_symbol,
            name=COALESCE(NULLIF(excluded.name,''), instrument.name),
            currency=excluded.currency,
            instrument_type=excluded.instrument_type,
            timezone=CASE WHEN excluded.timezone='UTC' THEN instrument.timezone ELSE excluded.timezone END,
            isin=COALESCE(NULLIF(excluded.isin,''), instrument.isin),
            series=COALESCE(NULLIF(excluded.series,''), instrument.series),
            industry=COALESCE(NULLIF(excluded.industry,''), instrument.industry),
            lot_size=COALESCE(excluded.lot_size, instrument.lot_size),
            face_value=COALESCE(excluded.face_value, instrument.face_value),
            listed_on=COALESCE(NULLIF(excluded.listed_on,''), instrument.listed_on),
            universe_code=COALESCE(excluded.universe_code, instrument.universe_code),
            local_code=COALESCE(NULLIF(excluded.local_code,''), instrument.local_code),
            active=1,
            updated_at=excluded.updated_at,
            provenance=excluded.provenance
        """,
        (
            instrument.id, instrument.market, instrument.exchange, instrument.symbol,
            instrument.provider_symbol or instrument.symbol, instrument.name, instrument.currency.upper(),
            instrument.instrument_type.value, instrument.timezone, instrument.isin, instrument.series,
            instrument.industry, instrument.lot_size, instrument.face_value, instrument.listed_on,
            instrument.universe_code, instrument.local_code,
            _first_seen(connection, instrument.id) or now,
            now, _json(dict(instrument.provenance)),
        ),
    )
    return "existing" if existing else "new"


def _first_seen(connection: sqlite3.Connection, instrument_pk: str) -> str | None:
    row = connection.execute("SELECT first_seen_at FROM instrument WHERE id=?", (instrument_pk,)).fetchone()
    return row["first_seen_at"] if row else None


def insert_bars(connection: sqlite3.Connection, batch: BarBatch,
                quality: Mapping[str, tuple[int, Sequence[str]]] | None = None) -> tuple[int, int]:
    """Write every session a batch carries. Returns (clean, flagged) counts for the run manifest.

    The counts come out of the rows that survived the upsert, not the rows handed in: an edited tape
    can paste one session twice, and a manifest that reports a bar the table does not hold is a
    manifest nobody can reconcile.
    """
    if not batch.bars:
        return 0, 0
    now = iso(utc_now())
    final: dict[str, tuple[Bar, int, Sequence[str]]] = {}
    for bar in batch.bars:
        level, codes = (quality or {}).get(to_iso(bar.session_date), (0, ()))
        final[to_iso(bar.session_date)] = (bar, level, codes)
    rows: list[tuple[object, ...]] = []
    for day in sorted(final):
        bar, level, codes = final[day]
        rows.append(
            (
                bar.instrument_id, bar.interval, day,
                iso(bar.session_start) if bar.session_start else None,
                bar.open, bar.high, bar.low, bar.close, bar.adj_close, bar.volume, bar.turnover,
                (bar.currency or batch.instrument.currency).upper(), batch.provider, bar.raw_id,
                level, ",".join(codes) or None, now, now,
            )
        )
    connection.executemany(
        """
        INSERT INTO bar(instrument_id, interval, session_date, session_start, open, high, low, close,
            adj_close, volume, turnover, currency, provider, raw_id, quality, quality_codes,
            ingested_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(instrument_id, interval, session_date) DO UPDATE SET
            open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
            adj_close=excluded.adj_close, volume=excluded.volume, turnover=excluded.turnover,
            currency=excluded.currency, provider=excluded.provider, raw_id=excluded.raw_id,
            quality=excluded.quality, quality_codes=excluded.quality_codes, updated_at=excluded.updated_at
        """,
        rows,
    )
    observe_sessions(connection, batch.instrument.exchange, [bar.session_date for bar in batch.bars])
    clean = sum(1 for _, level, _ in final.values() if level == 0)
    return clean, len(final) - clean


def insert_actions(connection: sqlite3.Connection, actions: Iterable[CorporateAction]) -> int:
    rows = [
        (
            action.instrument_id, action.action_type, to_iso(action.ex_date), action.amount,
            action.ratio_numerator, action.ratio_denominator,
            (action.currency or "").upper() or None, action.provider, action.raw_id, iso(utc_now()),
        )
        for action in actions
    ]
    if not rows:
        return 0
    connection.executemany(
        "INSERT OR REPLACE INTO corporate_action(instrument_id, action_type, ex_date, amount,"
        " ratio_numerator, ratio_denominator, currency, provider, raw_id, observed_at)"
        " VALUES (?,?,?,?,?,?,?,?,?,?)",
        rows,
    )
    return len(rows)


def insert_fx(connection: sqlite3.Connection, rates: Iterable[FxRate]) -> int:
    rows = [
        (rate.base_ccy.upper(), rate.quote_ccy.upper(), to_iso(rate.session_date), rate.rate,
         rate.provider, rate.raw_id, iso(utc_now()))
        for rate in rates
    ]
    if not rows:
        return 0
    connection.executemany(
        "INSERT OR REPLACE INTO fx_rate(base_ccy, quote_ccy, session_date, rate, provider, raw_id, ingested_at)"
        " VALUES (?,?,?,?,?,?,?)",
        rows,
    )
    return len(rows)


def insert_facts(connection: sqlite3.Connection, facts: Iterable[FundamentalFact]) -> int:
    rows = [
        (fact.instrument_id, fact.metric, to_iso(fact.as_of_date), iso(fact.available_at), fact.value,
         fact.unit, fact.provider, fact.raw_id)
        for fact in facts
    ]
    if not rows:
        return 0
    connection.executemany(
        "INSERT OR REPLACE INTO fundamental_fact(instrument_id, metric, as_of_date, available_at, value,"
        " unit, provider, raw_id) VALUES (?,?,?,?,?,?,?,?)",
        rows,
    )
    return len(rows)


def observe_sessions(connection: sqlite3.Connection, exchange: str, days: Iterable[date]) -> None:
    """Count distinct instruments per exchange-session, which is the calendar's only evidence.

    A plain increment would count the same tape again on every re-run and inflate the peer threshold
    that decides whether a weekday with no bar was a holiday or a missing feed.
    """
    now = iso(utc_now())
    connection.executemany(
        "INSERT INTO observed_session(exchange, session_date, instruments, first_seen_at) VALUES (?,?,1,?)"
        " ON CONFLICT(exchange, session_date) DO UPDATE SET instruments ="
        " (SELECT COUNT(DISTINCT b.instrument_id) FROM bar b JOIN instrument i ON i.id = b.instrument_id"
        "   WHERE i.exchange = observed_session.exchange AND b.session_date = observed_session.session_date)",
        [(exchange, to_iso(day), now) for day in sorted(set(days))],
    )


def sync_universe(connection: sqlite3.Connection, universe: str, rows: Sequence[UniverseRow],
                  source_url: str = "") -> dict[str, int]:
    """Open memberships for new names and close the ones that dropped out.

    This is the survivorship-bias mechanism: nothing is deleted, and every name keeps the dates
    it was a member. The first run seeds the history; later runs extend it.
    """
    if not rows:
        return {"added": 0, "closed": 0, "kept": 0}
    today = to_iso(utc_now().date())
    incoming = {row.instrument_id: row for row in rows}
    known = {
        r["instrument_id"]: r
        for r in connection.execute(
            "SELECT instrument_id, effective_from FROM universe_member WHERE universe=? AND effective_to IS NULL",
            (universe,),
        )
    }
    added = closed = kept = 0
    now = iso(utc_now())
    for member_id, row in incoming.items():
        if member_id in known:
            connection.execute(
                "UPDATE universe_member SET last_seen_at=?, source_url=COALESCE(NULLIF(?, ''), source_url)"
                " WHERE universe=? AND instrument_id=? AND effective_to IS NULL",
                (now, source_url or row.source_url, universe, member_id),
            )
            kept += 1
            continue
        connection.execute(
            "INSERT INTO universe_member(universe, instrument_id, effective_from, effective_to, source_url,"
            " first_seen_at, last_seen_at) VALUES (?,?,?,NULL,?,?,?)",
            (universe, member_id, today, source_url or row.source_url, now, now),
        )
        added += 1
    for member_id in known.keys() - incoming.keys():
        connection.execute(
            "UPDATE universe_member SET effective_to=?, last_seen_at=? WHERE universe=? AND instrument_id=?"
            " AND effective_to IS NULL",
            (today, now, universe, member_id),
        )
        closed += 1
    connection.execute(
        "INSERT INTO universe(code, name, market, member_count, source_url, retrieved_at, updated_at)"
        " VALUES (?,?,?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET member_count=excluded.member_count,"
        " source_url=COALESCE(NULLIF(excluded.source_url,''), universe.source_url),"
        " retrieved_at=COALESCE(NULLIF(excluded.retrieved_at,''), universe.retrieved_at),"
        " updated_at=excluded.updated_at",
        (universe, universe, rows[0].market, len(incoming), source_url or rows[0].source_url,
         rows[0].retrieved_at, now),
    )
    return {"added": added, "closed": closed, "kept": kept}


# --- holdings ---------------------------------------------------------------------------
# The owner's own positions. User-declared rows, so the provenance column is not a provider name:
# every write here is stamped with the run that recorded it and the source the owner chose.


def upsert_holding(connection: sqlite3.Connection, position: Position) -> str:
    """Store the position as declared. An unknown cost or start date stays NULL, and replaces NULL."""
    now = iso(utc_now())
    existing = connection.execute(
        "SELECT quantity, average_cost, opened_on, note FROM holding"
        " WHERE instrument_id=? AND account=?",
        (position.instrument_id, position.account),
    ).fetchone()
    connection.execute(
        """
        INSERT INTO holding(instrument_id, account, quantity, average_cost, currency, opened_on,
            source, note, recorded_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(instrument_id, account) DO UPDATE SET
            quantity=excluded.quantity,
            average_cost=excluded.average_cost,
            currency=excluded.currency,
            opened_on=excluded.opened_on,
            source=excluded.source,
            note=excluded.note,
            updated_at=excluded.updated_at
        """,
        (position.instrument_id, position.account, position.quantity, position.average_cost,
         position.currency.upper(), to_iso(position.opened_on) if position.opened_on else None,
         position.source, position.note or None, now, now),
    )
    if existing is None:
        return "new"
    same = (existing["quantity"] == position.quantity
            and existing["average_cost"] == position.average_cost
            and existing["opened_on"] == (to_iso(position.opened_on) if position.opened_on else None)
            and existing["note"] == (position.note or None))
    return "kept" if same else "changed"


def delete_holding(connection: sqlite3.Connection, instrument_pk: str, account: str) -> int:
    cursor = connection.execute("DELETE FROM holding WHERE instrument_id=? AND account=?",
                                (instrument_pk, account))
    return cursor.rowcount


def select_holdings(connection: sqlite3.Connection, *, account: str | None = None,
                    interval: str = "1d", as_of: date | str | None = None) -> list[sqlite3.Row]:
    """Every declared position with the last session the repository holds for it.

    The mark is whatever is stored, including a flagged bar and including a bar whose source is a
    recording: the row carries ``mark_provider`` and ``mark_codes`` so the caller can say which it is
    instead of quietly preferring one. No bar at all is a NULL mark, never a price from elsewhere.

    ``as_of`` narrows the mark inside the join, not in a WHERE clause. Filtering the joined row after a
    LEFT JOIN turns it into an inner join, and a position whose tape had not started yet would vanish
    from the book instead of showing the "no tape" that is actually true about it.
    """
    until = to_iso(parse_date(as_of)) if as_of is not None else "9999-12-31"
    sql = ["""
        SELECT h.instrument_id, h.account, h.quantity, h.average_cost, h.currency, h.opened_on,
               h.source, h.note, h.recorded_at, h.updated_at,
               i.name, i.symbol, i.market, i.exchange, i.instrument_type, i.active,
               m.session_date AS mark_session, m.close AS mark, m.adj_close AS mark_adj,
               m.provider AS mark_provider, m.quality AS mark_quality,
               m.quality_codes AS mark_codes
        FROM holding h
        JOIN instrument i ON i.id = h.instrument_id
        LEFT JOIN bar m ON m.instrument_id = h.instrument_id AND m.interval = ?
             AND m.session_date = (SELECT MAX(b.session_date) FROM bar b
                                   WHERE b.instrument_id = h.instrument_id AND b.interval = ?
                                     AND b.session_date <= ?)
        WHERE 1=1"""]
    params: list[object] = [interval, interval, until]
    if account:
        sql.append("AND h.account = ?")
        params.append(account)
    sql.append("ORDER BY i.market, i.exchange, i.symbol, h.account")
    return connection.execute(" ".join(sql), params).fetchall()


def fx_quote(connection: sqlite3.Connection, from_ccy: str, to_ccy: str,
             on_or_before: date | str | None = None) -> sqlite3.Row | None:
    """The newest stored rate that converts ``from_ccy`` into ``to_ccy``, in either stored direction.

    Returning the direction is the point: an inverse of a published rate is arithmetic on a real
    number, and the desk has to be able to say so. A pair nobody published answers None.
    """
    day = to_iso(parse_date(on_or_before)) if on_or_before is not None else None
    where = "AND session_date <= ?" if day else ""
    tail = " ORDER BY session_date DESC LIMIT 1"
    for direction, (base, quote) in (("direct", (from_ccy, to_ccy)), ("inverse", (to_ccy, from_ccy))):
        params = [base.upper(), quote.upper()] + ([day] if day else [])
        row = connection.execute(
            f"SELECT base_ccy, quote_ccy, session_date, rate, provider, ? AS direction FROM fx_rate"
            f" WHERE base_ccy=? AND quote_ccy=? {where}" + tail,
            [direction, *params],
        ).fetchone()
        if row is not None:
            return row
    return None


def add_issues(connection: sqlite3.Connection, run_id: str, issues: Iterable[object]) -> int:
    now = iso(utc_now())
    rows = [
        (run_id, getattr(issue, "instrument_id", None),
         to_iso(issue.session_date) if getattr(issue, "session_date", None) else None,
         getattr(issue, "code", "UNKNOWN"), getattr(issue, "severity", "warning"),
         _json(getattr(issue, "detail", {}) or {}), now)
        for issue in issues
    ]
    if not rows:
        return 0
    connection.executemany(
        "INSERT INTO data_quality_issue(run_id, instrument_id, session_date, code, severity, detail_json,"
        " created_at) VALUES (?,?,?,?,?,?,?)",
        rows,
    )
    return len(rows)


# --- queries ---------------------------------------------------------------------------


def load_bars(connection: sqlite3.Connection, instrument_pk: str, interval: str = "1d",
              start: date | str | None = None, end: date | str | None = None,
              as_of: date | str | None = None) -> list[sqlite3.Row]:
    """Read a tape. `as_of` is the look-ahead guard every later phase queries through."""
    sql = ["SELECT * FROM bar WHERE instrument_id=? AND interval=?"]
    params: list[object] = [instrument_pk, interval]
    if start is not None:
        sql.append("AND session_date>=?")
        params.append(to_iso(parse_date(start)))
    if end is not None:
        sql.append("AND session_date<=?")
        params.append(to_iso(parse_date(end)))
    if as_of is not None:
        sql.append("AND session_date<=?")
        params.append(to_iso(parse_date(as_of)))
    sql.append("ORDER BY session_date")
    return connection.execute(" ".join(sql), params).fetchall()


def latest_session(connection: sqlite3.Connection, instrument_pk: str, interval: str = "1d") -> str | None:
    row = connection.execute(
        "SELECT MAX(session_date) AS last FROM bar WHERE instrument_id=? AND interval=?",
        (instrument_pk, interval),
    ).fetchone()
    return row["last"] if row and row["last"] else None


def members_as_of(connection: sqlite3.Connection, universe: str, on_day: date | str) -> list[str]:
    day = to_iso(parse_date(on_day))
    return [
        row["instrument_id"]
        for row in connection.execute(
            "SELECT instrument_id FROM universe_member WHERE universe=? AND effective_from<=?"
            " AND (effective_to IS NULL OR effective_to>=?)",
            (universe, day, day),
        )
    ]


def instrument_by_id(connection: sqlite3.Connection, member_id: str) -> Instrument | None:
    row = connection.execute("SELECT * FROM instrument WHERE id=?", (member_id,)).fetchone()
    if row is None:
        return None
    from app.config.markets import get_exchange

    exchange = get_exchange(row["exchange"])
    return Instrument(
        market=row["market"],
        exchange=row["exchange"],
        symbol=row["symbol"],
        provider_symbol=row["provider_symbol"] or exchange.provider_symbol(row["symbol"]),
        name=row["name"] or "",
        currency=row["currency"],
        instrument_type=InstrumentType.parse(row["instrument_type"]),
        timezone=row["timezone"],
        isin=row["isin"],
        series=row["series"],
        industry=row["industry"],
        lot_size=row["lot_size"],
        face_value=row["face_value"],
        listed_on=row["listed_on"],
        universe_code=row["universe_code"],
        local_code=row["local_code"],
    )


def make_bar_key(instrument_pk: str, session: date, interval: str = "1d") -> str:
    return f"{instrument_pk}|{interval}|{to_iso(session)}"
