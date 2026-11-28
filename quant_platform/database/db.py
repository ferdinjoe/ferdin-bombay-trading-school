"""SQLite access: one connection factory, one migration path, no ORM in front of the money."""
from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from app.core.errors import StorageError
from app.core.fs import ensure_dir
from app.core.ids import sha256_text
from app.core.logs import get_logger
from app.core.timeutils import iso, utc_now

log = get_logger("db")

SCHEMA_PATH = Path(__file__).resolve().parent / "schema.sql"
MIGRATIONS: tuple[tuple[int, str], ...] = ((1, "phase1_initial"), (2, "phase1_holdings"))


def connect(db_path: Path, *, read_only: bool = False) -> sqlite3.Connection:
    """Open the research database with the pragmas every run depends on."""
    path = Path(db_path)
    if read_only:
        if not path.exists():
            raise StorageError(f"{path} does not exist; run an ingest first")
        connection = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
    else:
        ensure_dir(path.parent)
        connection = sqlite3.connect(path, timeout=30.0, isolation_level=None)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=NORMAL")
    connection.execute("PRAGMA foreign_keys=ON")
    connection.row_factory = sqlite3.Row
    return connection


@contextmanager
def transaction(connection: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """Explicit transaction so a batch either lands completely or not at all."""
    connection.execute("BEGIN IMMEDIATE")
    try:
        yield connection
    except Exception:
        connection.execute("ROLLBACK")
        raise
    connection.execute("COMMIT")


def migrate(connection: sqlite3.Connection) -> list[str]:
    """Apply schema.sql and stamp any migration not yet recorded. Safe to call on every run."""
    sql = SCHEMA_PATH.read_text(encoding="utf-8")
    connection.executescript(sql)
    digest = sha256_text(sql)[:12]
    applied = {row["version"]: row["name"] for row in connection.execute("SELECT version, name FROM schema_migration")}
    notes: list[str] = []
    for version, name in MIGRATIONS:
        if version in applied:
            continue
        connection.execute(
            "INSERT INTO schema_migration(version, name, applied_at) VALUES (?,?,?)",
            (version, f"{name}:{digest}", iso(utc_now())),
        )
        notes.append(f"applied {version}:{name}")
    # Only the newest stamp can describe the file on disk: every older one was written under the schema it
    # migrated, so checking them would warn forever after any legitimate migration and hide real drift.
    if not notes:
        newest = max(applied) if applied else None
        stamped = applied.get(newest)
        if stamped is not None and not stamped.endswith(f":{digest}"):
            log.warning("schema.sql changed after migration %s (%s vs stamped %s)",
                        newest, digest, stamped.rsplit(":", 1)[-1])
    if notes:
        log.info("database migrated: %s", ", ".join(notes))
    return notes


def table_counts(connection: sqlite3.Connection) -> dict[str, int]:
    tables = [
        row["name"]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        )
    ]
    counts: dict[str, int] = {}
    for table in tables:
        try:
            counts[table] = int(connection.execute(f"SELECT COUNT(*) AS n FROM {table}").fetchone()["n"])  # noqa: S608
        except sqlite3.Error:
            counts[table] = -1
    return counts


def init_db(db_path: Path) -> sqlite3.Connection:
    connection = connect(db_path)
    migrate(connection)
    return connection
