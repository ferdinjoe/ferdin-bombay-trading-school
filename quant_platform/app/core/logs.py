"""Structured logging: human console lines plus a JSONL audit file per run."""
from __future__ import annotations

import json
import logging
import sys
import time
from pathlib import Path
from typing import Any

_CONSOLE_CONFIGURED = False
_JSON_HANDLERS: dict[str, logging.Handler] = {}


class JsonLineHandler(logging.Handler):
    """Appends one JSON object per record so a run can be replayed after the console scrolled away."""

    def __init__(self, path: Path) -> None:
        super().__init__()
        path.parent.mkdir(parents=True, exist_ok=True)
        self.stream = path.open("a", encoding="utf-8")

    def emit(self, record: logging.LogRecord) -> None:
        payload: dict[str, Any] = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created))
            + f".{int(record.msecs):03d}Z",
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        extra = getattr(record, "fields", None)
        if isinstance(extra, dict):
            payload.update(extra)
        if record.exc_info:
            payload["exc"] = self.format(record)
        try:
            self.stream.write(json.dumps(payload, ensure_ascii=False, default=str) + "\n")
            self.stream.flush()
        except (OSError, ValueError):
            pass  # logging must never be the reason a run dies

    def close(self) -> None:
        try:
            self.stream.close()
        finally:
            super().close()


def setup_logging(level: str = "INFO", log_dir: Path | None = None, run_id: str | None = None) -> logging.Logger:
    """Configure the root logger once; add a JSONL sink when a log directory is given."""
    global _CONSOLE_CONFIGURED
    root = logging.getLogger("qp")
    root.setLevel(getattr(logging, level.upper(), logging.INFO))
    if not _CONSOLE_CONFIGURED:
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)-5s %(name)-22s %(message)s", "%H:%M:%S"))
        root.addHandler(handler)
        root.propagate = False
        _CONSOLE_CONFIGURED = True
    if log_dir is not None and run_id is not None:
        key = str(run_id)
        if key not in _JSON_HANDLERS:
            sink = JsonLineHandler(Path(log_dir) / f"{run_id}.jsonl")
            root.addHandler(sink)
            _JSON_HANDLERS[key] = sink
    return root


def get_logger(name: str) -> logging.Logger:
    return logging.getLogger(f"qp.{name}")


def close_log_sinks() -> None:
    for handler in _JSON_HANDLERS.values():
        logging.getLogger("qp").removeHandler(handler)
        handler.close()
    _JSON_HANDLERS.clear()
