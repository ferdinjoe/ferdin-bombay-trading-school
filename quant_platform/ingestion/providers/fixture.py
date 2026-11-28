"""Offline provider: recorded payloads and hand-editable sample bars.

Two jobs. In tests it replaces the network so a parser change cannot pass by re-fetching. In the
application it is the sample-data mode the specification asks for: the same code path, the same
schema, and a CSV anyone can edit to see how the pipeline reacts to their own numbers.
"""
from __future__ import annotations

import csv
import json
from datetime import date
from pathlib import Path
from typing import Any, Iterable, Mapping

from app.core.errors import ProviderUnavailable, SymbolNotFound
from app.core.http import HttpClient
from app.core.timeutils import parse_date
from ingestion.models import Bar, BarBatch, FundamentalFact, Instrument, InstrumentType, ProviderStatus
from ingestion.providers.base import Capability, MarketDataProvider
from ingestion.providers.yahoo import facts_from_yahoo_info, parse_chart_payload

# What each recorded payload is, keyed by the provider symbol it was captured for.
YAHOO_RECORDINGS: dict[str, str] = {
    "RELIANCE.NS": "yahoo_reliance_5y.json",
    "TCS.BO": "yahoo_tcs_bse.json",
    "AAPL": "yahoo_aapl.json",
    "^NSEI": "yahoo_nsei.json",
    "D05.SI": "yahoo_dbs.json",
    "USDINR=X": "yahoo_usdinr.json",
    "500325.BO": "yahoo_unknown_bse_code.json",
    # Not a capture: a five-session tape with three planted violations, so the live validation path
    # has a dirty series to judge offline. "SYNBSE" is not a listing anywhere.
    "SYNBSE.BO": "yahoo_synth_dirty_bse.json",
}
AV_OVERVIEW_RECORDINGS: dict[str, str] = {"IBM": "av_overview_captured.json"}


class FixtureProvider(MarketDataProvider):
    """Serves the recorded tape. Never touches the network, so it is always available."""

    name = "fixture"
    capabilities = frozenset({Capability.BARS, Capability.CORPORATE_ACTIONS, Capability.FUNDAMENTALS,
                              Capability.FX, Capability.INDICES})
    exchanges = frozenset()
    directory: Path = Path("tests/fixtures")
    sample_bars_file: str = "sample_bars.csv"

    def __init__(self, settings: Any, http: HttpClient | None = None, raw_root: Any = None,
                 on_raw: Any = None, directory: Path | None = None) -> None:
        super().__init__(settings, http or HttpClient(max_attempts=1, min_interval_s=0.0), raw_root, on_raw)
        candidate = directory or (Path(settings.paths.root) / settings.providers.fixture_dir)
        self.directory = Path(candidate)

    def probe(self) -> ProviderStatus:
        tapes = sorted(self._recorded_symbols())
        if not self.directory.exists():
            return self.status(False, f"{self.directory} does not exist")
        return self.status(True, f"{len(tapes)} recorded tapes", {"symbols": tapes,
                                                                  "sample_bars": self._sample_file().exists()})

    def _recorded_symbols(self) -> Iterable[str]:
        return (symbol for symbol, name in YAHOO_RECORDINGS.items() if (self.directory / name).exists())

    def _sample_file(self) -> Path:
        return self.directory / self.sample_bars_file

    def fetch_bars(self, instrument: Instrument, *, interval: str = "1d",
                   start: date | None = None, end: date | None = None) -> BarBatch:
        from ingestion.providers.yahoo import YahooChartProvider  # noqa: PLC0415 - avoids a circular import

        symbol = YahooChartProvider.provider_symbol(instrument)
        batch = BarBatch(instrument=instrument, provider=self.name, interval=interval)
        name = YAHOO_RECORDINGS.get(symbol)
        recorded = self.directory / name if name else None
        if recorded is None or not recorded.exists():
            # A tape that was never recorded is an absent feed, not an absent symbol: the venue may
            # well list the instrument, and saying SymbolNotFound here would misreport the venue.
            raise ProviderUnavailable(self.name, f"no recorded tape for {symbol}")
        payload = json.loads(recorded.read_text(encoding="utf-8"))
        chart = payload.get("chart") or {}
        if not chart.get("result"):
            error = chart.get("error") or {}
            raise SymbolNotFound(f"{symbol}: {error.get('code')} {error.get('description') or ''}".strip())
        bars, actions, meta = parse_chart_payload(chart["result"][0], instrument, interval, self.name, None)
        batch.bars = [bar for bar in bars if _in_window(bar.session_date, start, end)]
        batch.actions = actions
        batch.meta = {**meta, "recorded_payload": recorded.name}
        batch.notes.append(f"served from {recorded.name}; nothing was fetched")
        return batch

    def fetch_fundamentals(self, instrument: Instrument) -> list[FundamentalFact]:
        name = AV_OVERVIEW_RECORDINGS.get(instrument.symbol.upper())
        if name and (self.directory / name).exists():
            from ingestion.providers.alpha_vantage import facts_from_overview  # noqa: PLC0415

            payload = json.loads((self.directory / name).read_text(encoding="utf-8"))
            return list(facts_from_overview(instrument.id, payload, self.name, None))
        info_file = self.directory / f"yahoo_info_{instrument.symbol.upper().replace('.', '_')}.json"
        if info_file.exists():
            return list(facts_from_yahoo_info(instrument.id, json.loads(info_file.read_text(encoding="utf-8")),
                                              self.name))
        return []

    def load_sample_bars(self, path: Path | None = None, universe: str = "SAMPLE") -> list[tuple[Instrument, BarBatch]]:
        """Read the editable CSV of `date,market,exchange,symbol,open,high,low,close,volume,currency`."""
        target = Path(path) if path is not None else self._sample_file()
        if not target.exists():
            return []
        out: list[tuple[Instrument, BarBatch]] = []
        grouped: dict[str, tuple[Instrument, BarBatch]] = {}
        with target.open("r", encoding="utf-8-sig", newline="") as handle:
            for row in csv.DictReader(handle):
                key = f"{row.get('market', '').upper()}:{row.get('exchange', '').upper()}:{row.get('symbol', '').upper()}"
                if key not in grouped:
                    instrument = Instrument(
                        market=row["market"].upper(),
                        exchange=row["exchange"].upper(),
                        symbol=row["symbol"].upper(),
                        provider_symbol=row["symbol"].upper(),
                        currency=(row.get("currency") or "USD").upper(),
                        instrument_type=InstrumentType.parse(row.get("instrument_type")),
                        name=row.get("name") or row["symbol"].upper(),
                        universe_code=universe,
                    )
                    grouped[key] = (instrument, BarBatch(instrument=instrument, provider=self.name,
                                                         interval="1d"))
                    out.append(grouped[key])
                instrument, batch = grouped[key]
                batch.bars.append(
                    Bar(
                        instrument_id=instrument.id,
                        interval="1d",
                        session_date=parse_date(row["date"]),
                        open=_float(row.get("open")),
                        high=_float(row.get("high")),
                        low=_float(row.get("low")),
                        close=_float(row.get("close")),
                        adj_close=_float(row.get("adj_close")),
                        volume=_float(row.get("volume")),
                        currency=instrument.currency,
                        provider=self.name,
                    )
                )
        return out


def _in_window(day: date, start: date | None, end: date | None) -> bool:
    return not ((start and day < start) or (end and day > end))


def _float(value: str | None) -> float | None:
    text = (value or "").strip()
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        return None


__all__ = ["FixtureProvider", "YAHOO_RECORDINGS"]
