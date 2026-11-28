"""NSE's own archive host: official listing, index membership and face values.

www.nseindia.com/api refuses this host (403/503 behind Akamai), but the exchange publishes its
reference files on nsearchives.nseindia.com and those answer with plain CSV. This is the only
provider here that speaks for the exchange rather than for a quote vendor, so it is what the
instrument master is seeded from for NSE names, including the ISIN and face value a later
fundamental join needs.

Corporate-action history (bhavcopy) is deliberately not claimed: every bhavcopy path probed from
this machine returned the archive's 404 page, so the capability is absent rather than faked.
"""
from __future__ import annotations

import csv
import io
from datetime import date
from typing import Any, Mapping, Sequence

from app.core.errors import ProviderUnavailable, SymbolNotFound
from app.core.ids import normalise_symbol
from app.core.timeutils import parse_date, to_iso
from ingestion.models import ProviderStatus, UniverseRow
from ingestion.providers.base import Capability, MarketDataProvider

# Files the exchange publishes at content/indices/. A candidate that 404s is reported, not guessed at.
NSE_INDEX_FILES: dict[str, tuple[str, ...]] = {
    "NIFTY50": ("ind_nifty50list.csv",),
    "NIFTYNEXT50": ("ind_niftynext50list.csv",),
    "NIFTY100": ("ind_nifty100list.csv",),
    "NIFTY200": ("ind_nifty200list.csv",),
    "NIFTYBANK": ("ind_niftybanklist.csv",),
    "NIFTYIT": ("ind_niftyitlist.csv",),
    "NIFTYPHARMA": ("ind_niftypharmalist.csv",),
    "NIFTYFMCG": ("ind_niftyfmcglist.csv",),
    "NIFTYAUTO": ("ind_niftyautolist.csv",),
    "NIFTYENERGY": ("ind_niftyenergylist.csv",),
    "NIFTYRETAIL": ("ind_niftyretaillist.csv",),
    "NIFTYMEDIA": ("ind_niftymedialist.csv",),
    "NIFTYINFRA": ("ind_niftyinfralist.csv",),
    "NIFTYREALTY": ("ind_niftyrealtylist.csv",),
}
EQUITY_MASTER = "equities/EQUITY_L.csv"


class NseArchiveProvider(MarketDataProvider):
    """Official NSE reference files. Read-only, no credentials, and no bars."""

    name = "nse_archive"
    capabilities = frozenset({Capability.UNIVERSE, Capability.INDICES})
    exchanges = frozenset({"NSE"})

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._master_cache: list[Mapping[str, str]] | None = None
        self._missing_index_files: list[str] = []

    @property
    def base(self) -> str:
        root = self.settings.providers.nse_archive_base_url.rstrip("/")
        return root if root.endswith("/content") else root + "/content"

    def probe(self) -> ProviderStatus:
        try:
            rows = self.equity_master()
        except Exception as exc:
            return self.status(False, f"{type(exc).__name__}: {exc}")
        sample = rows[0] if rows else {}
        return self.status(
            True,
            f"equity master answered with {len(rows)} listed companies",
            {"first": dict(sample), "index_files_missing": list(self._missing_index_files)},
        )

    def fetch_bars(self, instrument: Any, *, interval: str = "1d", start: date | None = None,
                   end: date | None = None):
        raise ProviderUnavailable(
            self.name,
            "the archive host publishes reference files only; bhavcopy paths probed from this "
            "machine returned 404, so no bars capability is declared",
        )

    # --- files ----------------------------------------------------------------------

    def _get_csv(self, path: str) -> list[dict[str, str]]:
        url = f"{self.base}/{path.lstrip('/')}"
        try:
            text, record = self.get(url, suffix="csv")
        except ProviderUnavailable as exc:
            if "HTTP 404" in str(exc):
                self._missing_index_files.append(path)
            raise
        return _parse_csv(str(text))

    def equity_master(self) -> list[Mapping[str, str]]:
        """The full NSE equity listing: symbol, company, series, listing date, face value, ISIN."""
        if self._master_cache is None:
            body = self.http.get(f"{self.base}/{EQUITY_MASTER}", provider=self.name,
                                 headers={"Referer": "https://www.nseindia.com/"}).text(encoding="utf-8-sig")
            rows = _parse_csv(body)
            if len(rows) < 100:
                raise ProviderUnavailable(self.name, f"equity master looked truncated ({len(rows)} rows)")
            self._master_cache = rows
        return self._master_cache

    def fetch_universe(self, code: str) -> Sequence[UniverseRow]:
        wanted = code.strip().upper()
        if wanted in ("NSE_EQ_MASTER", "NSE_LISTED"):
            return self._rows_from_master(wanted)
        files = NSE_INDEX_FILES.get(wanted)
        if not files:
            raise SymbolNotFound(
                f"nse_archive has no published file for {code}; known: {', '.join(sorted(NSE_INDEX_FILES))}"
            )
        last_error: Exception | None = None
        for name in files:
            try:
                return self._rows_from_index(wanted, f"indices/{name}")
            except (ProviderUnavailable, ValueError) as exc:
                last_error = exc
        raise ProviderUnavailable(self.name, f"{code}: no published file answered ({last_error})")

    def _rows_from_master(self, universe: str) -> list[UniverseRow]:
        rows: list[UniverseRow] = []
        for record in self.equity_master():
            symbol = normalise_symbol(record.get("SYMBOL", "") or "x")
            if symbol == "X":
                continue
            rows.append(
                UniverseRow(
                    universe=universe,
                    market="IN",
                    exchange="NSE",
                    symbol=symbol,
                    provider_symbol=f"{symbol}.NS",
                    name=(record.get("NAME OF COMPANY") or "").strip(),
                    sector="",
                    local_code=(record.get("ISIN NUMBER") or "").strip(),
                    source_url=f"{self.base}/{EQUITY_MASTER}",
                    retrieved_at=to_iso(date.today()),
                )
            )
        return rows

    def _rows_from_index(self, universe: str, path: str) -> list[UniverseRow]:
        records = self._get_csv(path)
        if not records:
            raise ValueError(f"{path} parsed to zero rows")
        rows: list[UniverseRow] = []
        for record in records:
            symbol = normalise_symbol(_pick(record, "symbol") or "x")
            if symbol == "X":
                continue
            rows.append(
                UniverseRow(
                    universe=universe,
                    market="IN",
                    exchange="NSE",
                    symbol=symbol,
                    provider_symbol=f"{symbol}.NS",
                    name=_pick(record, "company name", "name of company", "company") or "",
                    sector=_pick(record, "industry", "sector", "sub industry") or "",
                    local_code=_pick(record, "isin code", "isin number", "isin") or "",
                    source_url=f"{self.base}/{path}",
                    retrieved_at=to_iso(date.today()),
                    currency="INR",
                )
            )
        if not rows:
            raise ValueError(f"{path} produced no usable constituents")
        return rows

    def describe(self, symbol: str) -> Mapping[str, str] | None:
        """Reference attributes for one NSE ticker, or None when the exchange does not list it."""
        wanted = symbol.strip().upper()
        for record in self.equity_master():
            if (record.get("SYMBOL") or "").strip().upper() == wanted:
                return record
        return None

    def facts_for(self, symbol: str, instrument_pk: str, provider: str) -> dict[str, Any]:
        """Face value, series and listing date for an instrument row from the exchange master."""
        record = self.describe(symbol)
        if not record:
            return {}
        facts: dict[str, Any] = {
            "isin": (record.get("ISIN NUMBER") or "").strip() or None,
            "series": (record.get("SERIES") or "").strip() or None,
            "name": (record.get("NAME OF COMPANY") or "").strip() or None,
        }
        face = record.get("FACE VALUE") or record.get("PAID UP VALUE")
        try:
            facts["face_value"] = float(face) if face not in (None, "") else None
        except ValueError:
            facts["face_value"] = None
        listed = (record.get("DATE OF LISTING") or "").strip()
        if listed:
            try:
                facts["listed_on"] = to_iso(parse_date(listed))
            except ValueError:
                facts["listed_on"] = None
        try:
            facts["lot_size"] = float(record.get("MARKET LOT") or "") or None
        except ValueError:
            facts["lot_size"] = None
        return {key: value for key, value in facts.items() if value not in (None, "")}


def _parse_csv(text: str) -> list[dict[str, str]]:
    clean = text.replace("\x00", "").lstrip("")
    reader = csv.DictReader(io.StringIO(clean))
    fields = [(field or "").strip() for field in (reader.fieldnames or [])]
    if not fields:
        return []
    out: list[dict[str, str]] = []
    for raw in reader:
        row = {key.strip(): (value or "").strip() for key, value in raw.items() if key is not None}
        if any(row.values()):
            out.append(row)
    return out


def _pick(record: Mapping[str, str], *candidates: str) -> str | None:
    lowered = {key.lower(): value for key, value in record.items()}
    for candidate in candidates:
        value = lowered.get(candidate.lower())
        if value:
            return value
    return None


__all__ = ["NseArchiveProvider", "NSE_INDEX_FILES"]
