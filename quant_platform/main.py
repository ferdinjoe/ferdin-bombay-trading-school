"""Quant platform CLI (Phase 1).

    python main.py status
    python main.py migrate
    python main.py ingest --universe NIFTY50 --universe SENSEX --limit 20 --days 90
    python main.py ingest --fixture --universe INDICES --days 90     # offline, no network
    python main.py quality
    python main.py validate
    python main.py manual --file tests/fixtures/sample_bars.csv
    python main.py holdings                              # the declared book, marked from stored tapes
    python main.py holdings --set NSE:RELIANCE --qty 25 --cost 1240.50
    python main.py holdings --import data/seed/positions_template.csv
    python main.py holdings --remove NSE:RELIANCE
    python main.py selftest
    python main.py serve                                   # opens the desk in a browser tab
    python main.py serve --port 9001 --no-browser          # server only

Every command is a thin wrapper over a function in the package; nothing lives only in the CLI.
"""
from __future__ import annotations

import argparse
import json
import sys
import unittest
from pathlib import Path
from typing import Sequence

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.config.settings import Settings                          # noqa: E402
from app.core.logs import close_log_sinks, get_logger, setup_logging  # noqa: E402
from app.core.errors import ConfigError, ProviderError, SymbolNotFound  # noqa: E402
from app.core.timeutils import iso, parse_date, utc_now          # noqa: E402
from database import db, repository                               # noqa: E402
from ingestion.pipelines import ingest as pipeline                # noqa: E402
from ingestion.validators import validate_batch                   # noqa: E402
from ingestion.providers import PROVIDERS                         # noqa: E402
from ingestion.validators import report_lines                     # noqa: E402

log = get_logger("cli")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="main.py", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config", type=Path, default=None, help="path to settings.toml")
    sub = parser.add_subparsers(dest="command", required=True)

    status = sub.add_parser("status", help="environment, providers and what is stored")
    status.add_argument("--no-probe", action="store_true", help="skip the live provider probes")

    sub.add_parser("migrate", help="create or upgrade the SQLite schema")

    run = sub.add_parser("ingest", help="fetch, validate and store bars for a universe")
    run.add_argument("--universe", action="append", dest="universes", default=None)
    run.add_argument("--market", action="append", dest="markets", default=None)
    run.add_argument("--exchange", action="append", dest="exchanges", default=None)
    run.add_argument("--symbol", action="append", dest="symbols", default=None,
                     help="fetch this name only; repeat the flag per symbol, "
                          "e.g. --symbol NSE:RELIANCE --symbol BSE:TCS.BO --symbol BRK-B")
    run.add_argument("--limit", type=int, default=None)
    run.add_argument("--days", type=int, default=None)
    run.add_argument("--start", default=None)
    run.add_argument("--end", default=None)
    run.add_argument("--interval", default="1d")
    run.add_argument("--fundamentals", action="store_true")
    run.add_argument("--provider", action="append", dest="providers", default=None,
                     help=f"override the provider order; known: {', '.join(sorted(PROVIDERS))}")
    run.add_argument("--fixture", action="store_true", help="offline: recorded payloads only")
    run.add_argument("--seed", type=Path, default=None)

    quality = sub.add_parser("quality", help="freshness and issue loadout per instrument")
    quality.add_argument("--limit", type=int, default=25)

    check = sub.add_parser("validate", help="re-run the validators over what is already stored")
    check.add_argument("--days", type=int, default=365)
    check.add_argument("--limit", type=int, default=40)

    manual = sub.add_parser("manual", help="ingest an edited CSV tape")
    manual.add_argument("--file", type=Path, required=True)

    book = sub.add_parser("holdings", help="record and mark the positions you declare")
    book.add_argument("--set", dest="set_instrument", default=None, metavar="INSTRUMENT",
                      help="declare one position, e.g. NSE:RELIANCE (bare names must be unambiguous)")
    book.add_argument("--qty", type=float, default=None, help="units held; required with --set")
    book.add_argument("--cost", default=None, help="average cost per unit, blank for unknown")
    book.add_argument("--account", default=None, help="your own label for where it is held")
    book.add_argument("--opened", default=None, help="ISO date the position was taken, when known")
    book.add_argument("--note", default=None)
    book.add_argument("--remove", dest="remove_instrument", default=None, metavar="INSTRUMENT")
    book.add_argument("--import", dest="import_file", type=Path, default=None, metavar="CSV",
                      help="apply a positions file; bad rows are named by line and the rest land")
    book.add_argument("--as-of", dest="as_of", default=None, help="mark the book as at this date")
    book.add_argument("--json", action="store_true", help="print the raw book payload the tab renders")

    sub.add_parser("selftest", help="run the unit suite (no network)")

    desk = sub.add_parser("serve", help="serve the browser desk on loopback and open a tab")
    desk.add_argument("--host", default=None, help="bind address; loopback unless you mean otherwise")
    desk.add_argument("--port", type=int, default=None)
    desk.add_argument("--no-browser", action="store_true", help="start the server but do not open a tab")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    settings = Settings.load(args.config)
    setup_logging(settings.log_level, settings.paths.logs, f"{args.command}-{utc_now():%Y%m%dT%H%M%S}")
    try:
        handler = {
            "status": command_status,
            "migrate": command_migrate,
            "ingest": command_ingest,
            "quality": command_quality,
            "validate": command_validate,
            "manual": command_manual,
            "holdings": command_holdings,
            "selftest": command_selftest,
            "serve": command_serve,
        }[args.command]
        return handler(args, settings)
    finally:
        close_log_sinks()


def command_status(args: argparse.Namespace, settings: Settings) -> int:
    connection = db.connect(settings.paths.database)
    db.migrate(connection)
    print(f"platform      : {settings.app_name} {settings.version}")
    print(f"config        : fingerprint {settings.config_fingerprint}, base currency {settings.base_currency}")
    print(f"database      : {settings.paths.database}")
    print(f"raw archive   : {settings.paths.raw}")
    from web.server import port_is_live  # noqa: PLC0415 - the console pays for serving only when asked
    print(f"desk tab      : {settings.url} "
          f"{'answering' if port_is_live(settings.web.host, settings.web.port) else '- not running; python main.py serve'}")
    print(f"python stack  : {_stack_line()}")
    print(f"providers     : {', '.join(settings.ingest.provider_order)}")
    if not args.no_probe:
        print("\nprovider probes")
        for status in pipeline.provider_statuses(settings):
            mark = "ok  " if status.available else "no  "
            print(f"  [{mark}] {status.provider:14s} {status.detail}")
            if status.capabilities:
                print(f"          capabilities: {', '.join(status.capabilities)}")
    print("\nstored")
    for table, count in sorted(db.table_counts(connection).items()):
        if count:
            print(f"  {table:22s} {count}")
    connection.close()
    return 0


def _stack_line() -> str:
    from app.core.http import HttpClient

    modules = []
    for name in ("pandas", "numpy", "pydantic", "sklearn", "scipy", "yfinance"):
        try:
            module = __import__(name)
            modules.append(f"{name}={getattr(module, '__version__', '?')}")
        except Exception:
            modules.append(f"{name}=absent")
    return f"http={HttpClient().transport}, " + ", ".join(modules)


def command_migrate(args: argparse.Namespace, settings: Settings) -> int:
    connection = db.connect(settings.paths.database)
    applied = db.migrate(connection)
    print(applied[0] if applied else "schema already current")
    print(f"tables: {sorted(db.table_counts(connection))}")
    connection.close()
    return 0


def command_ingest(args: argparse.Namespace, settings: Settings) -> int:
    connection = db.connect(settings.paths.database)
    db.migrate(connection)
    order = ["fixture"] if args.fixture else (args.providers or list(settings.ingest.provider_order))

    rows = pipeline.rows_for_symbols(args.symbols, settings, markets=args.markets,
                             exchanges=args.exchanges) if args.symbols else None
    result = pipeline.run_ingest(
        connection, settings, universes=args.universes, markets=args.markets,
        exchanges=args.exchanges, limit=args.limit, days=args.days, start=args.start,
        end=args.end, interval=args.interval, with_fundamentals=args.fundamentals,
        seed_path=args.seed, provider_order=order, rows=rows,
    )
    print(json.dumps({"run_id": result.run_id, "counts": result.counts,
                      "issue_counts": result.issue_counts(),
                      "providers": result.used_provider and _tally(result.used_provider)}, indent=2, default=str))
    if result.no_series:
        print("\nno series for (never substituted):")
        for line in result.no_series[:12]:
            print(f"  - {line}")
    if result.failed:
        print("\nfailed:")
        for item in result.failed[:12]:
            print(f"  - {item['instrument']}: {item['error']}")
    if result.issues:
        print("\nvalidation (first 12):")
        for line in report_lines(result.reports, limit=12):
            print(f"  {line}")
    connection.close()
    return 0 if not result.failed and result.instruments_stored else (2 if result.instruments_stored else 1)


def _date(value: str | None):
    return None if value is None else parse_date(value)


def _tally(used: dict[str, str]) -> dict[str, int]:
    out: dict[str, int] = {}
    for name in used.values():
        out[name] = out.get(name, 0) + 1
    return out


def command_quality(args: argparse.Namespace, settings: Settings) -> int:
    connection = db.connect(settings.paths.database, read_only=True)
    rows = pipeline.data_quality_summary(connection, limit=args.limit)
    if not rows:
        print("nothing stored yet - run: python main.py ingest --fixture --universe INDICES")
        connection.close()
        return 1
    print(f"{'instrument':26s} {'bars':>5s} {'first':10s} {'last':10s} {'flag':>5s}  providers")
    for row in rows:
        print(f"{row['id']:26s} {row['bars']:>5d} {row['first_session']:10s} {row['last_session']:10s}"
              f" {row['flagged']:>5d}  {row['providers']}")
    print("\nrecent runs")
    for run in connection.execute(
        "SELECT id, kind, status, provider, counts_json FROM ingest_run ORDER BY started_at DESC LIMIT 8"
    ):
        print(f"  {run['id']:36s} {run['status']:9s} {run['provider']:20s} {run['counts_json']}")
    connection.close()
    return 0


def command_validate(args: argparse.Namespace, settings: Settings) -> int:
    """Re-check stored bars without fetching. Answers 'is the tape still sound today?'."""
    verdict = pipeline.revalidate(settings, days=args.days, limit=args.limit)
    for report in verdict["reports"]:
        print(f"{report['instrument']:28s} {report['bars']:4d} bars  {report['counts']}")
    print("\nchecked since", verdict["since"], "-", verdict["instruments_checked"],
          "instruments have verdicts")
    print("totals:", json.dumps(verdict["totals"], indent=2) if verdict["totals"] else "clean")
    return int(verdict["exit_like"])


def command_manual(args: argparse.Namespace, settings: Settings) -> int:
    connection = db.connect(settings.paths.database)
    db.migrate(connection)
    result = pipeline.ingest_fixture_csv(connection, settings, args.file)
    print(json.dumps({"run_id": result.run_id, **result.counts}, indent=2))
    for line in report_lines(result.reports, limit=15):
        print(f"  {line}")
    connection.close()
    return 0


def command_holdings(args: argparse.Namespace, settings: Settings) -> int:
    """The owner's own positions: declare them here, price them only from stored tapes."""
    from ingestion import holdings  # noqa: PLC0415 - the book is one command, not a startup cost

    connection = db.connect(settings.paths.database)
    db.migrate(connection)
    try:
        if args.import_file:
            result = holdings.import_csv(connection, settings, args.import_file)
            print(json.dumps({key: value for key, value in result.items()
                              if key != "totals"}, indent=2, default=str))
            _print_totals(result["totals"])
            return 0 if not result["refused"] else 2
        if args.set_instrument:
            if args.qty is None:
                print("holdings --set needs --qty; run `python main.py holdings --help`")
                return 1
            result = holdings.set_position(connection, settings, {
                "instrument": args.set_instrument, "quantity": args.qty,
                "average_cost": args.cost, "account": args.account,
                "opened_on": args.opened, "note": args.note})
            print(json.dumps(result, indent=2, default=str))
            return 0
        if args.remove_instrument:
            result = holdings.remove_position(connection, settings, args.remove_instrument,
                                              account=args.account or holdings.DEFAULT_ACCOUNT)
            print(json.dumps(result, indent=2, default=str))
            return 0 if result["status"] == "removed" else 1
        book = holdings.book(connection, settings, account=args.account, as_of=args.as_of)
        if args.json:
            print(json.dumps(book, indent=2, default=str))
            return 0
        _print_book(book)
        return 0
    except (ConfigError, LookupError) as exc:
        print(f"refused: {exc}")
        return 1
    finally:
        connection.close()


def _print_book(book: dict) -> None:
    rows = book["rows"]
    if not rows:
        print(f"no positions recorded in {book['as_of']} book - "
              "add one with: python main.py holdings --set NSE:RELIANCE --qty 25 --cost 1240.50")
        return
    base = book["base_currency"]
    print(f"declared positions, marked from stored daily closes and reported in {base}")
    print(f"{'instrument':26s} {'account':10s} {'units':>9s} {'cost':>10s} {'mark':>10s}"
          f" {'session':10s} {'value':>12s} {'unrealised':>12s}")
    for row in rows:
        source = "" if row["mark"] is None else (
            f"  {row['mark_provider']}" + (" flagged " + ",".join(row["mark_codes"])
                                          if row["mark_quality"] else ""))
        print(f"{row['instrument']:26s} {row['account']:10s} {row['quantity']:>9,.0f}"
              f" {_cell(row['average_cost']):>10s} {_cell(row['mark']):>10s}"
              f" {(row['mark_session'] or 'no tape'):10s} {_cell(row['value']):>12s}"
              f" {_cell(row['unrealised']):>12s}" + source)
    _print_totals(book["totals"])


def _print_totals(totals: dict) -> None:
    print(f"\npriced {totals['priced']} of {totals['positions']} position(s): "
          f"value {_cell(totals['value_base'])}, cost {_cell(totals['cost_base'])}, "
          f"unrealised {_cell(totals['unrealised_base'])} "
          f"({_cell(totals['return_pct'])}%) in {totals['base']}")
    for item in totals["excluded"]:
        print(f"  left out  {item['instrument']} [{item['account']}]: {item['why']}")


def _cell(value) -> str:
    return "—" if value is None else (f"{value:,.2f}" if isinstance(value, float) else str(value))


def command_serve(args: argparse.Namespace, settings: Settings) -> int:
    """Hand the port to the module that owns it: the CLI adds no serving logic of its own."""
    from web.server import serve

    return serve(settings, host=args.host, port=args.port,
                 open_browser=False if args.no_browser else None)


def command_selftest(args: argparse.Namespace, settings: Settings) -> int:
    loader = unittest.TestLoader()
    suite = loader.discover(str(ROOT / "tests"), pattern="test_*.py")
    runner = unittest.TextTestRunner(verbosity=2)
    return 0 if runner.run(suite).wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
