"""Phase 1 ingestion pipeline.

Shape of a run, and why it is in this order:

1. read the seed universe and expand India onto both NSE and BSE,
2. ask the provider chain for one instrument at a time, archiving every raw payload,
3. validate the tape that came back, structurally and against its own neighbours,
4. store instruments, bars, actions, FX and membership, then write a run manifest.

Nothing reaches storage without a validation verdict attached, and no bar is written by a path
that did not fetch it from a named provider.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Iterable, Sequence

from app.config.markets import resolve_exchange_hint
from app.config.settings import Settings
from app.core.errors import ConfigError, ProviderError, ProviderUnavailable, SymbolNotFound
from app.core.http import HttpClient
from app.core.logs import get_logger
from app.core.timeutils import iso, parse_date, to_iso, utc_now
from database import db, repository
from ingestion.models import (Bar, BarBatch, FxRate, Instrument, InstrumentType, ProviderStatus,
                              UniverseRow)
from ingestion.normalizers import apply_exchange_reference, instrument_from_row, merge_provider_meta
from ingestion.providers import ProviderChain, build_provider
from ingestion.providers.base import MarketDataProvider, RawRecord
from ingestion.universes import coverage, expand_india, group_by_universe, load_seed, select
from ingestion.validators import Issue, ValidationReport, validate_batch

log = get_logger("ingest")
PEER_MIN = 3            # sessions must be printed by this many instruments before a gap is a gap


@dataclass
class Selection:
    """What a run was asked for: the published rows, and the rows actually fetched."""

    published: list[UniverseRow]
    fetched: list[UniverseRow]

    def seed_coverage(self) -> dict[str, dict[str, int]]:
        return coverage(self.fetched)


@dataclass
class IngestResult:
    run_id: str
    started_at: str
    instruments_seen: int = 0
    instruments_stored: int = 0
    bars_stored: int = 0
    clean_bars: int = 0
    flagged_bars: int = 0
    actions_stored: int = 0
    fx_stored: int = 0
    facts_stored: int = 0
    membership: dict[str, dict[str, int]] = field(default_factory=dict)
    no_series: list[str] = field(default_factory=list)
    failed: list[dict[str, str]] = field(default_factory=list)
    issues: list[Issue] = field(default_factory=list)
    reports: list[ValidationReport] = field(default_factory=list)
    used_provider: dict[str, str] = field(default_factory=dict)

    @property
    def counts(self) -> dict[str, object]:
        return {
            "instruments_seen": self.instruments_seen,
            "instruments_stored": self.instruments_stored,
            "bars_stored": self.bars_stored,
            "clean_bars": self.clean_bars,
            "flagged_bars": self.flagged_bars,
            "actions_stored": self.actions_stored,
            "fx_rows_stored": self.fx_stored,
            "facts_stored": self.facts_stored,
            "no_series": len(self.no_series),
            "failed": len(self.failed),
            "issues": len(self.issues),
        }

    def issue_counts(self) -> dict[str, int]:
        return _issue_counts(self.issues)


def build_chain(settings: Settings, connection, http: HttpClient | None = None,
                provider_order: Sequence[str] | None = None) -> ProviderChain:
    """Instantiate the configured providers and wire raw receipts straight into storage."""

    def on_raw(record: RawRecord) -> None:
        repository.record_raw(
            connection,
            raw_id=record.raw_id,
            provider=record.provider,
            endpoint=record.endpoint,
            params=record.params,
            status=record.http_status,
            payload_bytes=record.payload_bytes,
            sha256=record.sha256,
            path=record.path,
            fetched_at=record.fetched_at,
            transport=record.transport,
        )

    order = list(provider_order or settings.ingest.provider_order)
    providers: list[MarketDataProvider] = [
        build_provider(name, settings, http=http, raw_root=settings.paths.raw, on_raw=on_raw)
        for name in order
    ]
    return ProviderChain(providers)


def provider_statuses(settings: Settings, provider_order: Sequence[str] | None = None) -> list[ProviderStatus]:
    statuses: list[ProviderStatus] = []
    for name in list(provider_order or settings.ingest.provider_order):
        try:
            provider = build_provider(name, settings)
        except Exception as exc:
            statuses.append(ProviderStatus(name, False, f"construction failed: {exc}"))
            continue
        statuses.append(ProviderChain([provider]).statuses()[0])
    return statuses


def resolve_rows(settings: Settings, *, universes: Sequence[str] | None = None,
                 markets: Sequence[str] | None = None, exchanges: Sequence[str] | None = None,
                 limit: int | None = None, seed_path: Path | None = None,
                 india_exchanges: Sequence[str] | None = None) -> Selection:
    """Seed CSV -> published rows -> rows to fetch, with India expanded across both exchanges."""
    rows = load_seed(seed_path or (settings.paths.seed / "universe.csv"))
    picked = select(rows, universes=universes or settings.ingest.universes, markets=markets,
                    exchanges=exchanges)
    # Overlapping universes (NIFTY50 and NIFTY100 both list RELIANCE) keep every membership row for
    # the point-in-time sync, but the name is fetched once: the free relay budget is spent on
    # instruments, not on duplicates of one.
    unique: list[UniverseRow] = []
    seen: set[tuple[str, str, str]] = set()
    for row in picked:
        key = (row.market.upper(), row.exchange.upper(), row.symbol.upper())
        if key not in seen:
            seen.add(key)
            unique.append(row)
    expanded = expand_india(unique, india_exchanges or ("NSE", "BSE"))
    return Selection(published=picked, fetched=expanded[: limit or len(expanded)])


def run_ingest(connection, settings: Settings, *, universes: Sequence[str] | None = None,
               markets: Sequence[str] | None = None, exchanges: Sequence[str] | None = None,
               limit: int | None = None, days: int | None = None, start: date | str | None = None,
               end: date | str | None = None, interval: str = "1d",
               with_fundamentals: bool = False, seed_path: Path | None = None,
               chain: ProviderChain | None = None,
               provider_order: Sequence[str] | None = None,
               rows: Sequence[UniverseRow] | None = None) -> IngestResult:
    """Fetch, validate and store. Returns the manifest the CLI prints and the tests assert on.

    `rows` overrides the seed selection: an explicit symbol list runs through this same function so
    a hand-picked name gets the same validation, membership sync and manifest as a universe run.
    """
    if rows is not None:
        selection = Selection(published=list(rows), fetched=list(rows))
    else:
        selection = resolve_rows(settings, universes=universes, markets=markets, exchanges=exchanges,
                                 limit=limit, seed_path=seed_path)
    chain = chain or build_chain(settings, connection, provider_order=provider_order)
    until = parse_date(end) if end else utc_now().date()
    since = parse_date(start) if start else until - timedelta(days=days or settings.ingest.lookback_days)

    result = IngestResult(run_id="", started_at=iso(utc_now()))
    result.run_id = repository.start_run(
        connection, "ingest", ",".join(chain.names()),
        {"universes": list(universes or settings.ingest.universes), "markets": list(markets or []),
         "start": to_iso(since), "end": to_iso(until), "interval": interval,
         "rows_published": len(selection.published), "rows_fetched": len(selection.fetched),
         "fundamentals": with_fundamentals},
        settings.config_fingerprint,
    )
    log.info(
        "run %s: %s instruments (%s after India expansion), window %s..%s via %s",
        result.run_id, len(selection.published), len(selection.fetched), to_iso(since), to_iso(until),
        "->".join(chain.names()),
    )

    for row in selection.fetched:
        result.instruments_seen += 1
        instrument = instrument_from_row(row)
        try:
            outcome = chain.fetch_bars(instrument, interval=interval, start=since, end=until)
        except SymbolNotFound as exc:
            result.no_series.append(f"{instrument.id}: {exc}")
            log.info("no series for %s (%s)", instrument.id, exc)
            continue
        except (ProviderUnavailable, ProviderError) as exc:
            result.failed.append({"instrument": instrument.id, "error": str(exc)})
            log.warning("fetch failed for %s: %s", instrument.id, exc)
            continue
        batch = outcome.bars
        if batch is None:                                  # unreachable today, loud if a provider changes
            result.failed.append({"instrument": instrument.id, "error": "chain answered with no batch"})
            continue

        instrument = merge_provider_meta(instrument, batch.meta, batch.provider)
        if instrument.exchange == "NSE":
            instrument = _enrich_from_nse_master(instrument, chain)
        facts = chain.fetch_fundamentals(instrument).facts if with_fundamentals else ()

        report = validate_batch(batch, settings.validation)
        result.reports.append(report)
        result.issues.extend(report.issues)

        with db.transaction(connection):
            repository.upsert_instrument(connection, instrument)
            clean, flagged = repository.insert_bars(connection, batch, report.quality())
            # The verdict belongs in the ledger, not only in the manifest: a reader six months from
            # now asks which sessions were abnormal and at what severity, and that is a SQL question.
            repository.add_issues(connection, result.run_id, report.issues)
            actions = repository.insert_actions(connection, batch.actions)
            fx_rows = _store_fx(connection, instrument, batch)
            stored_facts = repository.insert_facts(connection, facts)
        result.instruments_stored += 1
        result.bars_stored += clean + flagged
        result.clean_bars += clean
        result.flagged_bars += flagged
        result.actions_stored += actions
        result.fx_stored += fx_rows
        result.facts_stored += stored_facts
        result.used_provider[instrument.id] = batch.provider
        if batch.notes:
            log.debug("%s notes: %s", instrument.id, "; ".join(batch.notes))

    _sync_membership(connection, selection, result)
    result.issues.extend(_calendar_pass(connection, result, interval, since, until))

    status = "completed" if not result.failed else ("partial" if result.instruments_stored else "failed")
    repository.finish_run(connection, result.run_id, status, result.counts,
                          error=json.dumps(result.failed[:20]) if result.failed else None)
    write_manifest(connection, settings, result, selection, since, until, interval, chain)
    log.info("run %s %s: %s", result.run_id, status, result.counts)
    return result


def _enrich_from_nse_master(instrument: Instrument, chain: ProviderChain) -> Instrument:
    """Fold ISIN / series / face value / listing date in from the exchange's own master file."""
    for provider in chain.providers:
        facts_for = getattr(provider, "facts_for", None)
        if facts_for is None:
            continue
        try:
            facts = facts_for(instrument.symbol, instrument.id, provider.name)
        except Exception as exc:
            log.debug("exchange master lookup failed for %s: %s", instrument.symbol, exc)
            continue
        if facts:
            return apply_exchange_reference(instrument, facts, provider.name)
    return instrument


def _store_fx(connection, instrument: Instrument, batch: BarBatch) -> int:
    if instrument.market != "FX" or not batch.bars:
        return 0
    text = instrument.symbol.upper().replace("=X", "")
    if len(text) != 6:
        return 0
    base, quote = text[:3], text[3:]
    return repository.insert_fx(connection, [
        FxRate(base, quote, bar.session_date, bar.close, batch.provider, bar.raw_id)
        for bar in batch.bars
        if bar.close is not None
    ])


def _sync_membership(connection, selection: Selection, result: IngestResult) -> None:
    """Record index membership as dated rows, for the names the platform actually holds.

    Membership follows the published universe, not the expanded fetch list: an Indian name is a
    Nifty constituent on NSE, and whether a vendor happens to carry its BSE twin is a data
    availability fact recorded in the run, not a membership fact.
    """
    known = {row["id"] for row in connection.execute("SELECT id FROM instrument")}
    for universe, members in group_by_universe(selection.published).items():
        held = [row for row in members if row.instrument_id in known]
        if len(held) != len(members):
            # A limited run leaves names unattempted, so this must not read as "the feed refused".
            log.info("%s: %s of %s published names have no stored tape (%s rows attempted this run)",
                     universe, len(members) - len(held), len(members), len(selection.fetched))
        result.membership[universe] = repository.sync_universe(
            connection, universe, held, source_url=members[0].source_url
        ) if held else {"added": 0, "closed": 0, "kept": 0}


def _calendar_pass(connection, result: IngestResult, interval: str, since: date, until: date) -> list[Issue]:
    """Second pass: with every tape of the run stored, a session the peers printed is a real gap.

    This is how the platform distinguishes a market holiday from a missing feed without a hard-coded
    holiday list it has not verified: NSE, BSE and SGX all closed on different days, and the only
    calendar authority here is the tapes themselves.
    """
    if not result.used_provider:
        return []
    peer_days: dict[str, set[date]] = {}
    rows = connection.execute(
        "SELECT i.exchange AS exchange, b.session_date AS day, COUNT(DISTINCT b.instrument_id) AS n"
        " FROM bar b JOIN instrument i ON i.id = b.instrument_id"
        " WHERE b.interval = ? AND b.session_date BETWEEN ? AND ?"
        " GROUP BY i.exchange, b.session_date HAVING n >= ?",
        (interval, to_iso(since), to_iso(until), PEER_MIN),
    )
    for row in rows:
        peer_days.setdefault(row["exchange"], set()).add(parse_date(row["day"]))

    issues: list[Issue] = []
    for instrument_pk in result.used_provider:
        exchange = instrument_pk.split(":")[1]
        owned = {parse_date(row["session_date"]) for row in connection.execute(
            "SELECT session_date FROM bar WHERE instrument_id=? AND interval=?", (instrument_pk, interval)
        )}
        if not owned:
            continue
        window = sorted(peer_days.get(exchange, set()))
        first, last = min(owned), max(owned)
        missing = [day for day in window if first < day < last and day not in owned]
        for day in missing:
            issues.append(Issue("MISSING_SESSION", "warning", instrument_pk, day,
                                {"exchange": exchange, "peers_trading": len(window)}))
    if issues:
        repository.add_issues(connection, result.run_id, issues)
    return issues


def _issue_counts(issues: Iterable[Issue]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for issue in issues:
        counts[issue.code] = counts.get(issue.code, 0) + 1
    return counts


def write_manifest(connection, settings: Settings, result: IngestResult, selection: Selection,
                   since: date, until: date, interval: str, chain: ProviderChain) -> Path:
    payload = {
        "run_id": result.run_id,
        "started_at": result.started_at,
        "finished_at": iso(utc_now()),
        "config_fingerprint": settings.config_fingerprint,
        "providers": {"chain": chain.names(), "answered": _provider_tally(result)},
        "window": {"start": to_iso(since), "end": to_iso(until), "interval": interval},
        "counts": result.counts,
        "seed_coverage": selection.seed_coverage(),
        "stored_coverage": repository_coverage(connection),
        "membership": result.membership,
        "issue_counts": result.issue_counts(),
        "sample_issues": [str(issue) for issue in result.issues[:40]],
        "no_series": result.no_series[:50],
        "failed": result.failed[:50],
    }
    target = settings.paths.processed
    target.mkdir(parents=True, exist_ok=True)
    path = target / f"run_{result.run_id}.json"
    path.write_text(json.dumps(payload, indent=2, default=str) + "\n", encoding="utf-8")
    return path


def _provider_tally(result: IngestResult) -> dict[str, int]:
    tally: dict[str, int] = {}
    for name in result.used_provider.values():
        tally[name] = tally.get(name, 0) + 1
    return tally


def repository_coverage(connection) -> dict[str, dict[str, int]]:
    rows = connection.execute(
        "SELECT market, exchange, COUNT(*) AS n FROM instrument GROUP BY market, exchange"
    )
    table: dict[str, dict[str, int]] = {}
    for row in rows:
        table.setdefault(row["market"], {})[row["exchange"]] = row["n"]
    return table


def ingest_fixture_csv(connection, settings: Settings, csv_path: Path) -> IngestResult:
    """Manual-override mode: store an edited tape through the same validation path."""
    from ingestion.providers.fixture import FixtureProvider

    provider = FixtureProvider(settings, directory=csv_path.parent)
    result = IngestResult(
        run_id=repository.start_run(connection, "manual_csv", provider.name, {"file": str(csv_path)},
                                    settings.config_fingerprint),
        started_at=iso(utc_now()),
    )
    for instrument, batch in provider.load_sample_bars(csv_path):
        report = validate_batch(batch, settings.validation)
        result.reports.append(report)
        result.issues.extend(report.issues)
        with db.transaction(connection):
            repository.upsert_instrument(connection, instrument)
            clean, flagged = repository.insert_bars(connection, batch, report.quality())
            repository.add_issues(connection, result.run_id, report.issues)
        result.instruments_seen += 1
        result.instruments_stored += 1
        result.bars_stored += clean + flagged
        result.clean_bars += clean
        result.flagged_bars += flagged
        result.used_provider[instrument.id] = provider.name
    repository.finish_run(connection, result.run_id, "completed", result.counts)
    return result


def data_quality_summary(connection, *, limit: int = 20) -> list[dict[str, object]]:
    """Per-instrument freshness and issue loadout, which is what a dashboard page shows first."""
    rows = connection.execute(
        """
        SELECT b.instrument_id AS id, i.name AS name, i.market AS market, i.exchange AS exchange,
               COUNT(*) AS bars, MIN(b.session_date) AS first_session, MAX(b.session_date) AS last_session,
               SUM(CASE WHEN b.quality > 0 THEN 1 ELSE 0 END) AS flagged,
               GROUP_CONCAT(DISTINCT b.provider) AS providers
        FROM bar b JOIN instrument i ON i.id = b.instrument_id
        GROUP BY b.instrument_id
        ORDER BY last_session DESC, bars DESC
        LIMIT ?
        """,
        (limit,),
    )
    return [dict(row) for row in rows]


def rows_for_symbols(symbols: Sequence[str], settings: Settings, *, markets: Sequence[str] = (),
                     exchanges: Sequence[str] = ()) -> list[UniverseRow]:
    """Turn typed symbols into universe rows: the published listing first, the ticker shape second.

    Looking a symbol up in the seed answers "which venue does RELIANCE trade on" from data the
    exchange published. Only a symbol that is not in the seed falls through to the suffix parser,
    and a bare symbol on an unknown venue is refused rather than guessed at.

    This is data-layer work, not CLI work: the console and the browser tab both ask for a tape by
    name, and they must get the same venue answer when they do.
    """
    markets = [m for m in (markets or ()) if m]
    exchanges = [e for e in (exchanges or ()) if e]
    seed: list[UniverseRow] = []
    seed_file = settings.paths.seed / "universe.csv"
    if seed_file.exists():
        seed = load_seed(seed_file)

    rows: list[UniverseRow] = []
    for raw in symbols:
        tick = raw.strip().upper()
        # A written venue (NSE:RELIANCE, TCS.BO) is a constraint, so honour it; a bare symbol is a
        # question, so answer it from every listing that publishes the name.
        hint = None
        if ":" in tick or "." in tick:
            try:
                hint = resolve_exchange_hint(tick)
            except Exception:  # not a shape this parser knows: fall through to the seed lookup
                hint = None
        bare = tick.split(":")[-1].split(".")[0]
        want_exchanges = {e.upper() for e in exchanges} or (
            {hint[0].code.upper()} if hint else set())
        want_markets = {m.upper() for m in markets} or ({hint[0].market.upper()} if hint else set())
        candidates = [
            row for row in seed
            if (row.symbol.upper() == bare or row.provider_symbol.upper() == tick)
            and (not want_exchanges or row.exchange.upper() in want_exchanges)
            and (not want_markets or row.market.upper() in want_markets)
        ]
        if candidates:
            # A dual-listed Indian name asked for bare is wanted on both venues, which is the whole
            # point of the NSE + BSE requirement; the tape or a recorded no-series answers for each.
            # RELIANCE sits in six NSE universes though, and one name is one fetch.
            for row in candidates:
                if row.instrument_id not in {r.instrument_id for r in rows}:
                    rows.append(row)
            continue
        if hint is None:
            raise ConfigError(
                f"{raw!r} is neither in the seed listing nor written with a venue; "
                f"write it as NSE:{raw} or build the seed with scripts/build_seed_universes.py")
        exchange, tick_only = hint
        rows.append(UniverseRow(
            universe="MANUAL", market=exchange.market, exchange=exchange.code, symbol=tick_only,
            provider_symbol=exchange.provider_symbol(tick_only), name=tick_only, currency=exchange.currency,
            instrument_type=InstrumentType.INDEX if tick_only.startswith("^") else InstrumentType.EQUITY,
            source_url="rows_for_symbols", retrieved_at=iso(utc_now()),
        ))
    return rows


def revalidate(settings: Settings, *, days: int = 90, limit: int = 200,
               include: Sequence[str] = ()) -> dict[str, object]:
    """Judge what is already stored, without fetching.

    One implementation behind two surfaces: the console prints what this returns and the browser
    tab renders it, so a disagreement between them is a bug in a caller rather than in the rules.
    """
    connection = db.connect(settings.paths.database, read_only=True)
    try:
        since = utc_now().date() - timedelta(days=days)
        wanted = {i.upper() for i in include}
        instruments = connection.execute(
            "SELECT id, market, exchange, symbol, currency, instrument_type, timezone, provider_symbol"
            " FROM instrument ORDER BY market, exchange, symbol LIMIT ?", (limit,),
        ).fetchall()
        totals: dict[str, int] = {}
        per_instrument: list[dict[str, Any]] = []
        for row in instruments:
            if wanted and row["id"].upper() not in wanted:
                continue
            # instrument_type belongs in the reconstruction: an index or a currency prints no volume,
            # and judging it as an equity would report a sparse tape that the venue never promised.
            instrument = Instrument(market=row["market"], exchange=row["exchange"], symbol=row["symbol"],
                                    currency=row["currency"], provider_symbol=row["provider_symbol"],
                                    timezone=row["timezone"],
                                    instrument_type=InstrumentType.parse(row["instrument_type"]))
            bars = [
                Bar(row["id"], b["interval"], parse_date(b["session_date"]), b["close"], b["open"],
                    b["high"], b["low"], b["adj_close"], b["volume"], None, b["currency"], b["provider"],
                    b["raw_id"])
                for b in connection.execute(
                    "SELECT * FROM bar WHERE instrument_id=? AND session_date>=? ORDER BY session_date",
                    (row["id"], since.isoformat()))
            ]
            if not bars:
                continue
            report = validate_batch(BarBatch(instrument=instrument,
                                             provider=bars[0].provider, interval="1d", bars=bars),
                                    settings.validation)
            for code, count in report.counts().items():
                totals[code] = totals.get(code, 0) + count
            if report.issues:
                per_instrument.append({
                    "instrument": row["id"], "bars": len(bars),
                    "counts": report.counts(),
                    "issues": [{"code": issue.code, "severity": issue.severity,
                                "session": issue.session_date.isoformat() if issue.session_date else None,
                                "detail": issue.detail} for issue in report.issues[:20]],
                })
        return {"since": since.isoformat(), "days": days, "instruments_checked": len(per_instrument),
                "totals": totals, "reports": per_instrument,
                "exit_like": 0 if not (totals.get("MISSING_CLOSE") or totals.get("OHLC_RELATION")) else 1}
    finally:
        connection.close()
