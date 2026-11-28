"""JSON for the browser tab. Every route answers from the functions the CLI already calls.

Two rules hold this layer together. A read never fetches: the pages that open by default query the
repository, and anything that touches a vendor is an explicit action or the probe endpoint. And an
action runs the same pipeline entry point as the console, so a tape stored from the browser carries
the same manifest, the same verdicts and the same raw receipts as one stored from a prompt.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from datetime import date, timedelta
from pathlib import Path
from typing import Any, Sequence

from app.config.settings import PROJECT_ROOT, Settings
from app.core.errors import ConfigError
from app.core.logs import get_logger
from app.core.timeutils import parse_date, utc_now
from database import db, repository
from ingestion import holdings
from ingestion.models import Bar, BarBatch, Instrument, InstrumentType
from ingestion.pipelines import ingest as pipeline
from ingestion.validators import validate_batch

log = get_logger("web.api")

#: Tables a dashboard may count. A name outside this list is not reachable from a route.
COUNTED = ("instrument", "bar", "corporate_action", "fx_rate", "fundamental_fact",
           "observed_session", "ingest_run", "data_quality_issue", "raw_response",
           "universe", "universe_member", "holding")

_action_lock = threading.Lock()


def is_ready(settings: Settings) -> bool:
    """Does a database exist yet? A brand-new machine is a state, not a server fault."""
    return settings.paths.database.exists()


FIRST_RUN = "nothing stored yet: press Load the recorded tapes, or run python main.py ingest"
SCHEMA_BEHIND = ("this database was made before the book existed: press Migrate schema here, "
                 "or run python main.py migrate")


def connect(settings: Settings, *, write: bool = False) -> sqlite3.Connection:
    """One connection per request. SQLite handles the concurrency; WAL keeps readers unblocked."""
    connection = db.connect(settings.paths.database, read_only=not write)
    if write:
        try:
            db.migrate(connection)
        except Exception:
            # A file that is not a database fails here, and a handle left behind on that failure
            # keeps the file locked on Windows for the rest of the desk's life.
            connection.close()
            raise
    return connection


def overview(settings: Settings) -> dict[str, Any]:
    """What the desk looks like before anyone presses a button: no network, only the repository."""
    if not is_ready(settings):
        return {"ready": False, "platform": f"{settings.app_name} {settings.version}",
                "phase": "Phase 1 - data foundation",
                "base_currency": settings.base_currency,
                "config_fingerprint": settings.config_fingerprint,
                "database": str(settings.paths.database),
                "raw_archive": str(settings.paths.raw),
                "generated_at": utc_now().isoformat(),
                "counts": {table: 0 for table in COUNTED},
                "coverage": {}, "latest_run": None, "intervals": [], "providers_used": {},
                "hint": FIRST_RUN}
    connection = connect(settings)
    try:
        counts = {table: _count(connection, table) for table in COUNTED}
        return {
            "ready": True,
            "platform": f"{settings.app_name} {settings.version}",
            "phase": "Phase 1 - data foundation",
            "base_currency": settings.base_currency,
            "config_fingerprint": settings.config_fingerprint,
            "database": str(settings.paths.database),
            "raw_archive": str(settings.paths.raw),
            "generated_at": utc_now().isoformat(),
            "counts": counts,
            "coverage": pipeline.repository_coverage(connection),
            "latest_run": _latest_run(connection),
            "intervals": [row["interval"] for row in connection.execute(
                "SELECT DISTINCT interval FROM bar ORDER BY interval")],
            "providers_used": _provider_tally(connection),
        }
    finally:
        connection.close()


def probe(settings: Settings) -> dict[str, Any]:
    """Ask the providers whether they answer. This is the only read route that touches a vendor."""
    statuses = pipeline.provider_statuses(settings, settings.ingest.provider_order)
    return {"providers": [_status_row(status) for status in statuses],
            "order": list(settings.ingest.provider_order)}


def instruments(settings: Settings) -> list[dict[str, Any]]:
    """Every instrument the repository knows, with the shape of the tape it holds."""
    if not is_ready(settings):
        return []
    connection = connect(settings)
    try:
        rows = connection.execute(
            """
            SELECT i.id, i.name, i.symbol, i.market, i.exchange, i.currency, i.instrument_type,
                   i.timezone, i.provider_symbol,
                   (SELECT COUNT(*) FROM bar b WHERE b.instrument_id = i.id) AS bars,
                   (SELECT MIN(b.session_date) FROM bar b WHERE b.instrument_id = i.id) AS first_session,
                   (SELECT MAX(b.session_date) FROM bar b WHERE b.instrument_id = i.id) AS last_session,
                   (SELECT COUNT(*) FROM bar b WHERE b.instrument_id = i.id AND b.quality > 0) AS flagged,
                   (SELECT GROUP_CONCAT(DISTINCT b.provider) FROM bar b WHERE b.instrument_id = i.id)
                       AS providers
            FROM instrument i ORDER BY i.market, i.exchange, i.symbol
            """
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        connection.close()


def tape(settings: Settings, instrument_id: str, *, days: int = 180,
         interval: str = "1d") -> dict[str, Any]:
    """One instrument's sessions, with the verdict each carries. Labels are shown, not filtered out."""
    if not is_ready(settings):
        # A hand-typed URL on a brand-new machine cannot name an instrument, and opening a read-only
        # connection to a missing file would report that as a server fault.
        raise ConfigError(FIRST_RUN)
    connection = connect(settings)
    try:
        instrument = repository.instrument_by_id(connection, instrument_id)
        if instrument is None:
            raise LookupError(f"no instrument {instrument_id!r} in {settings.paths.database}")
        since = utc_now().date() - timedelta(days=max(1, int(days)))
        rows = repository.load_bars(connection, instrument_id, interval, start=since)
        return {
            "instrument": {
                "id": instrument.id, "name": instrument.name, "symbol": instrument.symbol,
                "market": instrument.market, "exchange": instrument.exchange,
                "currency": instrument.currency, "instrument_type": instrument.instrument_type.value,
                "timezone": instrument.timezone,
            },
            "interval": interval,
            "since": since.isoformat(),
            "bars": [
                {
                    "session": row["session_date"], "open": row["open"], "high": row["high"],
                    "low": row["low"], "close": row["close"], "adj_close": row["adj_close"],
                    "volume": row["volume"], "provider": row["provider"],
                    "quality": row["quality"], "codes": _codes(row["quality_codes"]),
                } for row in rows
            ],
            "issues": _issue_rows(connection, instrument_id=instrument_id, limit=40),
        }
    finally:
        connection.close()


def quality(settings: Settings, *, limit: int = 40) -> dict[str, Any]:
    """Freshness per instrument plus the standing issue loadout by code."""
    if not is_ready(settings):
        return {"instruments": [], "codes": [], "flagged_bars": 0, "hint": FIRST_RUN}
    connection = connect(settings)
    try:
        return {"instruments": pipeline.data_quality_summary(connection, limit=limit),
                "codes": [dict(row) for row in connection.execute(
                    "SELECT code, severity, COUNT(*) AS n FROM data_quality_issue"
                    " GROUP BY code, severity ORDER BY n DESC")],
                "flagged_bars": _count(connection, "bar", "quality > 0")}
    finally:
        connection.close()


def issues(settings: Settings, *, limit: int = 60, run_id: str | None = None) -> list[dict[str, Any]]:
    """The persisted verdict ledger: which session, which rule, what the numbers were."""
    if not is_ready(settings):
        return []
    connection = connect(settings)
    try:
        return _issue_rows(connection, limit=limit, run_id=run_id)
    finally:
        connection.close()


def runs(settings: Settings, *, limit: int = 25) -> list[dict[str, Any]]:
    if not is_ready(settings):
        return []
    connection = connect(settings)
    try:
        rows = connection.execute(
            "SELECT id, kind, status, started_at, finished_at, provider, config_fingerprint,"
            " params_json, counts_json, error FROM ingest_run ORDER BY started_at DESC LIMIT ?",
            (limit,),
        ).fetchall()
        return [{**dict(row), "params": _loads(row["params_json"]),
                 "counts": _loads(row["counts_json"])} for row in rows]
    finally:
        connection.close()


def calendar(settings: Settings, *, exchange: str, days: int = 40) -> dict[str, Any]:
    """What the learned calendar says about one exchange: which sessions printed, and how many tapes."""
    if not is_ready(settings):
        return {"exchange": exchange.upper(), "since": None, "sessions": []}
    connection = connect(settings)
    try:
        since = (utc_now().date() - timedelta(days=max(1, int(days)))).isoformat()
        rows = connection.execute(
            "SELECT session_date, instruments FROM observed_session"
            " WHERE exchange = ? AND session_date >= ? ORDER BY session_date",
            (exchange.upper(), since),
        ).fetchall()
        return {"exchange": exchange.upper(), "since": since,
                "sessions": [{"session": row["session_date"], "instruments": row["instruments"]}
                             for row in rows]}
    finally:
        connection.close()


def book(settings: Settings, *, account: str | None = None,
         as_of: str | None = None) -> dict[str, Any]:
    """The owner's declared positions, marked from the stored tape. No fetch, no inference.

    This is the same payload the console prints for ``python main.py holdings``: the tab adds no
    marking rule of its own, which is the only way the two surfaces can be trusted to agree.
    """
    if not is_ready(settings):
        return _no_book(settings, FIRST_RUN)
    connection = connect(settings)
    try:
        if "holding" not in db.table_counts(connection):
            # A database written before migration 2 is a state the reader can act on, not a fault.
            # And a GET does not repair it: upgrading a file another surface may be holding is a write,
            # which is what the Migrate action and ``python main.py migrate`` are for.
            return _no_book(settings, SCHEMA_BEHIND)
        payload = holdings.book(connection, settings, account=account, as_of=as_of)
        payload["ready"] = True
        payload["accounts"] = _accounts(connection)
        payload["template"] = holdings.template_lines()
        return payload
    finally:
        connection.close()


def _no_book(settings: Settings, hint: str) -> dict[str, Any]:
    return {"ready": False, "base_currency": settings.base_currency.upper(), "as_of": None,
            "rows": [], "totals": holdings.empty_totals(settings.base_currency),
            "accounts": [], "hint": hint, "template": holdings.template_lines()}


# ---------------------------------------------------------------- actions
#: name -> (handler, one-line description shown in the tab). Anything else is refused by name.
ACTIONS = {
    "migrate": "create or upgrade the schema",
    "ingest_symbols": "fetch, validate and store bars for typed symbols",
    "ingest_universe": "fetch, validate and store bars for a universe",
    "ingest_fixture": "the same run with the recorded tapes, no network",
    "replay_tapes": "replay every tape the fixture provider has recorded, no network",
    "validate": "re-run the validators over stored bars without fetching",
    "manual_csv": "ingest an edited CSV tape",
    "holding_set": "declare one position you hold",
    "holding_remove": "forget one position you no longer hold",
    "holding_import": "apply a positions CSV: good rows land, bad rows are named by line",
}


def run_action(settings: Settings, name: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
    """Run one whitelisted job. One at a time: two ingests into one database is a race, not a feature."""
    if name not in ACTIONS:
        raise ConfigError(f"unknown action {name!r}; available: {', '.join(sorted(ACTIONS))}")
    arguments = dict(params or {})
    with _action_lock:
        log.info("action %s %s", name, {k: v for k, v in arguments.items() if "key" not in k})
        handler = _HANDLERS[name]
        return handler(settings, arguments)


def _migrate(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    connection = connect(settings, write=True)
    try:
        applied = connection.execute("SELECT version FROM schema_migration ORDER BY version").fetchall()
        return {"status": "ok", "migrations": [row["version"] for row in applied],
                "database": str(settings.paths.database)}
    finally:
        connection.close()


def _ingest(settings: Settings, params: dict[str, Any], *, rows: Sequence[Any] | None = None,
            order: Sequence[str] | None = None) -> dict[str, Any]:
    connection = connect(settings, write=True)
    try:
        result = pipeline.run_ingest(
            connection, settings,
            universes=[str(u) for u in params.get("universes") or ()],
            markets=[str(m) for m in params.get("markets") or ()],
            exchanges=[str(e) for e in params.get("exchanges") or ()],
            limit=int(params.get("limit") or 0) or None,
            days=int(params.get("days") or settings.ingest.lookback_days),
            interval=str(params.get("interval") or settings.ingest.interval),
            provider_order=list(order or params.get("providers") or settings.ingest.provider_order),
            rows=rows,
        )
        return _manifest(result)
    finally:
        connection.close()


def _ingest_symbols(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    symbols = [str(s).strip() for s in params.get("symbols") or () if str(s).strip()]
    if not symbols:
        raise ConfigError("ingest_symbols needs symbols")
    rows = pipeline.rows_for_symbols(symbols, settings, markets=list(params.get("markets") or ()),
                                     exchanges=list(params.get("exchanges") or ()))
    return _ingest(settings, params, rows=rows)


def _ingest_universe(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    return _ingest(settings, params)


def _ingest_fixture(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    """The offline path: the chain is asked to answer from recordings and nothing else."""
    return _ingest(settings, params, order=["fixture"])


def _validate(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    return revalidate(settings, days=int(params.get("days") or 90),
                      limit=int(params.get("limit") or 200))


def _manual_csv(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    path = _fixture_path(str(params.get("file") or ""))
    connection = connect(settings, write=True)
    try:
        result = pipeline.ingest_fixture_csv(connection, settings, path)
        manifest = _manifest(result)
        manifest["file"] = str(path)
        manifest["issue_lines"] = [line for line in _report_lines(result)]
        return manifest
    finally:
        connection.close()


def recorded_tapes(settings: Settings) -> list[str]:
    """Which provider symbols the recordings actually cover, straight from the provider."""
    from ingestion.providers.fixture import FixtureProvider

    return sorted(FixtureProvider(settings).probe().sample.get("symbols", ()))


def _holding_set(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    """Declare one position. The instrument text is the owner's, the quantity is theirs, and the mark is
    the repository's - the three never get confused for each other here."""
    connection = connect(settings, write=True)
    try:
        return holdings.set_position(connection, settings, {
            "instrument": params.get("instrument"), "quantity": params.get("quantity"),
            "average_cost": params.get("average_cost"), "account": params.get("account"),
            "currency": params.get("currency"), "opened_on": params.get("opened_on"),
            "note": params.get("note")})
    finally:
        connection.close()


def _holding_remove(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    connection = connect(settings, write=True)
    try:
        return holdings.remove_position(connection, settings, str(params.get("instrument") or ""),
                                        account=str(params.get("account") or holdings.DEFAULT_ACCOUNT))
    finally:
        connection.close()


def _holding_import(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    """Apply a positions file from the Actions form. Same confinement as a tape CSV: inside the project."""
    path = _fixture_path(str(params.get("file") or ""))
    connection = connect(settings, write=True)
    try:
        result = holdings.import_csv(connection, settings, path)
        result["file"] = str(path)
        return result
    finally:
        connection.close()


def _replay_tapes(settings: Settings, params: dict[str, Any]) -> dict[str, Any]:
    """Replay every recorded tape. A universe would name ten indices the recordings do not cover."""
    symbols = recorded_tapes(settings)
    if not symbols:
        raise ConfigError(f"no recorded tapes under {Path(settings.providers.fixture_dir)}")
    rows = pipeline.rows_for_symbols(symbols, settings)
    return _ingest(settings, {**params, "days": params.get("days") or 400}, rows=rows,
                   order=["fixture"])


_HANDLERS = {
    "migrate": _migrate,
    "ingest_symbols": _ingest_symbols,
    "ingest_universe": _ingest_universe,
    "ingest_fixture": _ingest_fixture,
    "replay_tapes": _replay_tapes,
    "validate": _validate,
    "manual_csv": _manual_csv,
    "holding_set": _holding_set,
    "holding_remove": _holding_remove,
    "holding_import": _holding_import,
}


def revalidate(settings: Settings, *, days: int = 90, limit: int = 200,
               include: Sequence[str] = ()) -> dict[str, Any]:
    """Judge what is already stored, without fetching.

    The rule engine itself lives in the pipeline, because the console prompt and this tab must
    reach the same verdict from the same rows; the copy here only shapes it for JSON.
    """
    if not is_ready(settings):
        return {"since": None, "instruments_checked": 0, "totals": {}, "reports": [],
                "exit_like": 0, "hint": FIRST_RUN}
    return pipeline.revalidate(settings, days=days, limit=limit, include=include)


# ---------------------------------------------------------------- internals
def _manifest(result) -> dict[str, Any]:
    return {
        "run_id": result.run_id,
        "counts": result.counts,
        "issue_counts": result.issue_counts(),
        "providers": {name: count for name, count in sorted(_tally(result.used_provider).items())}
        if result.used_provider else {},
        "no_series": list(result.no_series)[:20],
        "failed": list(result.failed)[:20],
        "issues": _report_lines(result)[:20],
        "exit_code": 0 if not result.failed and result.instruments_stored else (
            2 if result.instruments_stored else 1),
    }


def _report_lines(result, limit: int = 20) -> list[str]:
    from ingestion.validators import report_lines

    return list(report_lines(result.reports, limit=limit))


def _fixture_path(text: str) -> Path:
    """Accept a CSV inside the project only. A form field that names any path on this machine is a bug."""
    if not text.strip():
        raise ConfigError("manual_csv needs a file")
    candidate = Path(text)
    if not candidate.is_absolute():
        candidate = PROJECT_ROOT / candidate
    resolved = candidate.resolve()
    root = PROJECT_ROOT.resolve()
    if root not in resolved.parents and resolved != root:
        raise ConfigError(f"{text} is outside the project root ({root}); keep tapes inside it")
    if not resolved.exists() or resolved.suffix.lower() != ".csv":
        raise ConfigError(f"{resolved} is not a CSV that exists")
    return resolved


def _issue_rows(connection, *, instrument_id: str | None = None, run_id: str | None = None,
                limit: int = 60) -> list[dict[str, Any]]:
    sql = ("SELECT q.id, q.run_id, q.instrument_id, q.session_date, q.code, q.severity, q.detail_json,"
           " q.created_at, i.name FROM data_quality_issue q"
           " LEFT JOIN instrument i ON i.id = q.instrument_id WHERE 1=1")
    params: list[object] = []
    if instrument_id:
        sql += " AND q.instrument_id = ?"
        params.append(instrument_id)
    if run_id:
        sql += " AND q.run_id = ?"
        params.append(run_id)
    sql += " ORDER BY q.created_at DESC, q.id DESC LIMIT ?"
    params.append(limit)
    out = []
    for row in connection.execute(sql, params):
        item = dict(row)
        item["detail"] = _loads(item.pop("detail_json"))
        out.append(item)
    return out


def _latest_run(connection) -> dict[str, Any] | None:
    row = connection.execute(
        "SELECT id, kind, status, started_at, finished_at, provider, counts_json, error"
        " FROM ingest_run ORDER BY started_at DESC LIMIT 1").fetchone()
    if row is None:
        return None
    item = dict(row)
    item["counts"] = _loads(item.pop("counts_json"))
    return item


def _accounts(connection) -> list[dict[str, Any]]:
    """Which labels the owner has used, with how many positions each carries."""
    return [dict(row) for row in connection.execute(
        "SELECT account, COUNT(*) AS positions, SUM(quantity) AS units FROM holding"
        " GROUP BY account ORDER BY account")]


def _provider_tally(connection) -> dict[str, int]:
    return {row["provider"]: row["n"] for row in connection.execute(
        "SELECT provider, COUNT(*) n FROM bar GROUP BY provider ORDER BY n DESC")}


def _tally(used: dict[str, str]) -> dict[str, int]:
    out: dict[str, int] = {}
    for name in used.values():
        out[name] = out.get(name, 0) + 1
    return out


def _count(connection, table: str, where: str = "") -> int:
    if table not in COUNTED:
        raise ConfigError(f"table {table!r} is not exposed")
    sql = f"SELECT COUNT(*) AS n FROM {table}"
    if where:
        sql += f" WHERE {where}"
    return int(connection.execute(sql).fetchone()["n"])


def _codes(text: str | None) -> list[str]:
    return [part for part in (text or "").split(",") if part]


def _loads(text: str | None) -> Any:
    return None if not text else json.loads(text)


def _status_row(status) -> dict[str, Any]:
    return {"name": status.provider, "available": status.available, "detail": status.detail,
            "capabilities": sorted(status.capabilities), "checked_at": status.checked_at,
            "sample": dict(status.sample)}
