"""Undo the writes that belong to the test suite rather than to research.

Run:  python scripts/repair_test_writes.py [--since 2026-11-18] [--apply]

On 2026-11-18 a defect in `web/server.py` (`port or settings.web.port` read port `0` as "not given")
let an integration test drive a desk that was already listening on 127.0.0.1:8961, and its offline
fixture replays landed in the real `data/quant.sqlite3`: five `ingest_run` rows, the verdicts they
wrote, and the bars, FX rates and corporate actions of recordings from `tests/fixtures`.

Dry-run by default: it prints the counts and names the runs, and changes nothing until `--apply`, which
writes a consistent backup with the SQLite backup API and refuses to run if that backup already exists.

What it removes is bounded by a timestamp *and* by provenance, never by a guess. A priced row is a
candidate only if it was stamped on or after `--since` **and** its `provider` is `fixture`, so no live
Yahoo or NSE-archive quote is removable here even if it was ingested today. Validation verdicts go by
the ids of those same runs, and an instrument only if it carries no other bars afterwards and was first
seen on or after that date.

`observed_session` is reported but left alone: those rows assert that a market was open on a date, they
carry no price, and the dates in question were real sessions.
"""
from __future__ import annotations

import argparse
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.config.settings import Settings          # noqa: E402 - path setup comes first
from database import db                           # noqa: E402

#: The only provider this script may delete rows for. Everything it targets came from a recording.
ORPHANABLE_PROVIDER = "fixture"

#: priced table -> the column that records when the row was written
STAMPS = {"bar": "ingested_at", "fx_rate": "ingested_at", "corporate_action": "observed_at"}

#: calendar table -> reported for honesty, never deleted
SESSIONS = "observed_session"


def _runs(connection: sqlite3.Connection, since: str) -> list[str]:
    """A run is a candidate only if the fixture chain answered it.

    Bounding by provider as well as by date is what keeps a holdings entry or a live ingest made on the
    same day out of scope: those runs never carry ``fixture``, and their rows are nobody's test debris.
    """
    return [row[0] for row in connection.execute(
        "SELECT id FROM ingest_run WHERE started_at >= ? AND provider = ? ORDER BY started_at",
        (since, ORPHANABLE_PROVIDER))]


def _fixture_rows(connection: sqlite3.Connection, table: str, column: str, since: str) -> int:
    return connection.execute(
        f"SELECT COUNT(*) FROM {table} WHERE {column} >= ? AND provider = ?",
        (since, ORPHANABLE_PROVIDER)).fetchone()[0]


def _orphans(connection: sqlite3.Connection, since: str) -> list[str]:
    """Instruments whose only remaining bars are themselves candidates."""
    return [row[0] for row in connection.execute(
        "SELECT i.id FROM instrument i WHERE i.first_seen_at >= ?"
        " AND NOT EXISTS (SELECT 1 FROM bar b WHERE b.instrument_id = i.id"
        "                   AND NOT (b.ingested_at >= ? AND b.provider = ?))"
        " ORDER BY i.id", (since, since, ORPHANABLE_PROVIDER))]


def plan(connection: sqlite3.Connection, since: str) -> dict[str, Any]:
    """Count what a repair would remove. Reads only, and safe to run against the real database."""
    runs = _runs(connection, since)
    counts: dict[str, int] = {}
    for table, column in STAMPS.items():
        counts[table] = _fixture_rows(connection, table, column, since)
    counts["ingest_run"] = len(runs)
    counts["data_quality_issue"] = connection.execute(
        "SELECT COUNT(*) FROM data_quality_issue WHERE run_id IN (%s)" % ",".join("?" * len(runs)),
        runs).fetchone()[0] if runs else 0
    instruments = _orphans(connection, since)
    counts["orphan_instrument"] = len(instruments)
    counts[SESSIONS] = connection.execute(
        "SELECT COUNT(*) FROM observed_session WHERE first_seen_at >= ?", (since,)).fetchone()[0]
    return {"since": since, "runs": runs, "instruments": instruments, "counts": counts,
            "removable": sum(counts[table] for table in STAMPS) + counts["ingest_run"]
            + counts["data_quality_issue"] + counts["orphan_instrument"]}


def apply(connection: sqlite3.Connection, since: str) -> dict[str, Any]:
    """Delete the rows named by ``plan`` in one transaction. Returns before and after counts."""
    before = plan(connection, since)
    marks = ",".join("?" * len(before["runs"]))
    connection.execute("BEGIN IMMEDIATE")
    if before["runs"]:
        connection.execute(f"DELETE FROM data_quality_issue WHERE run_id IN ({marks})", before["runs"])
        connection.execute(f"DELETE FROM ingest_run WHERE id IN ({marks})", before["runs"])
    for table, column in STAMPS.items():
        connection.execute(f"DELETE FROM {table} WHERE {column} >= ? AND provider = ?",
                           (since, ORPHANABLE_PROVIDER))
    if before["instruments"]:
        connection.execute(
            f"DELETE FROM instrument WHERE id IN ({','.join('?' * len(before['instruments']))})",
            before["instruments"])
    connection.commit()
    return {"before": before, "after": plan(connection, since)}


def backup(path: Path) -> Path:
    """Snapshot the database before touching it, and refuse to clobber an existing snapshot."""
    target = path.with_name(f"{path.stem}.before-repair{path.suffix}")
    if target.exists():
        raise SystemExit(f"{target} already exists; move it away first, or repair is not what you want")
    source = sqlite3.connect(path)
    dest = sqlite3.connect(target)
    try:
        # `with conn` commits a transaction, it does not close the handle; on Windows an open handle on
        # the snapshot keeps the temp directory undeletable for the rest of the session.
        source.backup(dest)
    finally:
        dest.close()
        source.close()
    return target


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--since", default="2026-11-18",
                        help="fixture rows stamped on or after this date are candidates (default 2026-11-18)")
    parser.add_argument("--apply", action="store_true",
                        help="actually delete; without this the script only reports")
    args = parser.parse_args(argv)

    settings = Settings.load()
    database = settings.paths.database
    if not database.exists():
        print(f"no database at {database}; nothing to repair")
        return 0
    if not args.apply:
        with closing(db.connect(database, read_only=True)) as connection:
            report = plan(connection, args.since)
        print(f"{database} - candidates since {report['since']}")
        for table, count in report["counts"].items():
            print(f"  {table:20s} {count}" + ("  (left in place)" if table == SESSIONS else ""))
        for run in report["runs"]:
            print(f"  run  {run}")
        for instrument in report["instruments"]:
            print(f"  instrument  {instrument}")
        if report["removable"]:
            print(f"\n{report['removable']} rows would be removed. "
                  "Re-run with --apply (a backup is written first).")
        else:
            print("\nnothing matches; this database is already clean")
        return 0

    made = backup(database)
    print(f"backup  {made}")
    with closing(db.connect(database)) as connection:
        result = apply(connection, args.since)
    print("removed")
    for table, count in result["before"]["counts"].items():
        if table == SESSIONS:
            print(f"  {table:20s} {count}  (left in place)")
            continue
        print(f"  {table:20s} {count} -> {result['after']['counts'][table]}")
    if result["after"]["removable"]:
        print(f"\n{result['after']['removable']} fixture rows newer than --since still remain; "
              "they were not written by the runs this repairs")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
