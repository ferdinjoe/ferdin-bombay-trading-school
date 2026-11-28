"""Filesystem primitives: atomic writes and the raw-response archive layout."""
from __future__ import annotations

import gzip
import json
import os
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any

from app.core.ids import short
from app.core.timeutils import UTC


def ensure_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


def atomic_write_bytes(path: Path, data: bytes) -> Path:
    """Write to a sibling temp file then rename, so a crash cannot leave a half-written dataset."""
    ensure_dir(path.parent)
    handle, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".tmp-")
    try:
        with os.fdopen(handle, "wb") as sink:
            sink.write(data)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise
    return path


def atomic_write_text(path: Path, text: str) -> Path:
    return atomic_write_bytes(path, text.encode("utf-8"))


def write_json(path: Path, payload: Any) -> Path:
    return atomic_write_text(path, json.dumps(payload, indent=2, sort_keys=True, default=str) + "\n")


def archive_path(root: Path, provider: str, fetched_at: datetime, digest: str, suffix: str = "json") -> Path:
    """data/raw/<provider>/<YYYY>/<MM>/<DD>/<short-sha>.<suffix>.gz — content-addressed, so a
    re-run that fetches the same payload does not double-store it."""
    stamp = fetched_at.astimezone(UTC)
    return (
        ensure_dir(root / provider / f"{stamp:%Y}" / f"{stamp:%m}" / f"{stamp:%d}")
        / f"{short(digest, 24)}.{suffix}.gz"
    )


def store_raw(root: Path, provider: str, fetched_at: datetime, payload: bytes, suffix: str = "json") -> tuple[Path, str]:
    from app.core.ids import sha256_bytes

    digest = sha256_bytes(payload)
    path = archive_path(root, provider, fetched_at, digest, suffix)
    if not path.exists():
        atomic_write_bytes(path, gzip.compress(payload, compresslevel=6))
    return path, digest


def read_raw(path: Path) -> bytes:
    data = path.read_bytes()
    return gzip.decompress(data) if path.suffix == ".gz" or data[:2] == b"\x1f\x8b" else data
