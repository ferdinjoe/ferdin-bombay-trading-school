"""Identity and hashing helpers. An instrument id is stable across providers on purpose."""
from __future__ import annotations

import hashlib
import re
from typing import Iterable

_SEP = ":"
_UNSAFE = re.compile(r"[^A-Z0-9^$.&%=\-]+")
_MEANINGFUL = re.compile(r"[A-Z0-9^]")


def normalise_symbol(symbol: str) -> str:
    """Upper-case and squeeze whitespace, keeping the punctuation real tickers use (BRK.B, M&M, ^NSEI)."""
    text = _UNSAFE.sub("", str(symbol).strip().upper())
    if not _MEANINGFUL.search(text):
        # "..." and "--" survive the filter as punctuation but name nothing: accepting them would
        # mint an instrument id no feed can answer for.
        raise ValueError(f"symbol {symbol!r} has no usable characters")
    return text


def instrument_id(market: str, exchange: str, symbol: str) -> str:
    return _SEP.join(
        (
            market.strip().upper(),
            exchange.strip().upper(),
            normalise_symbol(symbol),
        )
    )


def split_instrument_id(value: str) -> tuple[str, str, str]:
    parts = value.split(_SEP)
    if len(parts) != 3:
        raise ValueError(f"{value!r} is not a MARKET:EXCHANGE:SYMBOL id")
    return parts[0], parts[1], parts[2]


def slug(value: str, limit: int = 96) -> str:
    """Filesystem-safe form of an id or url, for directory names and cache keys."""
    text = re.sub(r"[^A-Za-z0-9._-]+", "_", value.strip()).strip("_")
    return (text[:limit] or "unnamed").lower()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def short(digest: str, length: int = 16) -> str:
    return digest[:length]


def stable_hash(parts: Iterable[object]) -> str:
    """Order-sensitive fingerprint used for dataset and config versioning."""
    joined = "|".join("" if part is None else str(part) for part in parts)
    return sha256_text(joined)[:16]
