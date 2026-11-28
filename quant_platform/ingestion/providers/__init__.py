"""Provider registry.

A provider either declares a capability or it does not answer for it. This module is the only
place that knows which classes exist; adding a licensed feed later is one file plus one line here.
"""
from __future__ import annotations

from typing import Any, Callable

from app.core.errors import ProviderUnavailable
from ingestion.providers.alpha_vantage import AlphaVantageProvider
from ingestion.providers.base import Capability, MarketDataProvider
from ingestion.providers.chain import ChainOutcome, ProviderChain
from ingestion.providers.fixture import FixtureProvider
from ingestion.providers.nse_archive import NseArchiveProvider
from ingestion.providers.yahoo import YahooChartProvider

PROVIDERS: dict[str, type[MarketDataProvider]] = {
    YahooChartProvider.name: YahooChartProvider,
    NseArchiveProvider.name: NseArchiveProvider,
    AlphaVantageProvider.name: AlphaVantageProvider,
    FixtureProvider.name: FixtureProvider,
}


def build_provider(name: str, settings: Any, http: Any = None, raw_root: Any = None,
                   on_raw: Callable[[Any], None] | None = None) -> MarketDataProvider:
    try:
        factory = PROVIDERS[name]
    except KeyError:
        raise ProviderUnavailable(
            name, f"no such provider; known: {', '.join(sorted(PROVIDERS))}"
        ) from None
    return factory(settings, http=http, raw_root=raw_root, on_raw=on_raw)


__all__ = ["Capability", "ChainOutcome", "PROVIDERS", "ProviderChain", "build_provider"]
