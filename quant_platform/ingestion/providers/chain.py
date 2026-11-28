"""The fallback chain. See ingestion/providers/__init__.py for the registry."""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from typing import Iterable, Mapping, Sequence

from app.core.errors import ProviderError, ProviderUnavailable, SymbolNotFound
from app.core.logs import get_logger
from ingestion.models import BarBatch, FundamentalFact, Instrument, ProviderStatus
from ingestion.providers.base import Capability, MarketDataProvider

log = get_logger("chain")


@dataclass
class ChainOutcome:
    """What happened when the chain was asked for one instrument."""

    provider: str | None = None
    bars: BarBatch | None = None
    facts: Sequence[FundamentalFact] = ()
    attempts: list[dict[str, str]] = field(default_factory=list)

    @property
    def answered(self) -> bool:
        return self.provider is not None


class ProviderChain:
    """Tries providers in order for a capability and reports what was actually ruled out."""

    def __init__(self, providers: Iterable[MarketDataProvider], prefer: Sequence[str] | None = None) -> None:
        self.providers: list[MarketDataProvider] = [p for p in providers]
        if prefer:
            order = {name: index for index, name in enumerate(prefer)}
            self.providers.sort(key=lambda p: order.get(p.name, len(order)))

    def names(self) -> list[str]:
        return [provider.name for provider in self.providers]

    def for_capability(self, capability: Capability, instrument: Instrument | None = None) -> list[MarketDataProvider]:
        return [p for p in self.providers if p.supports(capability, instrument)]

    def fetch_bars(self, instrument: Instrument, *, interval: str = "1d", start: date | None = None,
                   end: date | None = None) -> ChainOutcome:
        outcome = ChainOutcome()
        for provider in self.for_capability(Capability.BARS, instrument):
            try:
                batch = provider.fetch_bars(instrument, interval=interval, start=start, end=end)
            except SymbolNotFound as exc:
                # The venue has no such series: say so and stop, another vendor for the same venue
                # would answer the same way, and a wrong venue is not a retryable condition.
                outcome.attempts.append({"provider": provider.name, "result": f"no series: {exc}"})
                raise
            except (ProviderError, ProviderUnavailable) as exc:
                outcome.attempts.append({"provider": provider.name, "result": f"{type(exc).__name__}: {exc}"})
                continue
            if not batch.bars:
                outcome.attempts.append({"provider": provider.name, "result": "answered with no bars in window"})
                continue
            outcome.provider = provider.name
            outcome.bars = batch
            batch.meta["attempts"] = list(outcome.attempts)
            return outcome
        detail = "; ".join(f"{a['provider']}: {a['result']}" for a in outcome.attempts) or "no provider supports this"
        raise ProviderUnavailable("chain", f"no feed produced bars for {instrument.id} ({detail})")

    def fetch_fundamentals(self, instrument: Instrument) -> ChainOutcome:
        outcome = ChainOutcome()
        for provider in self.for_capability(Capability.FUNDAMENTALS, instrument):
            try:
                facts = provider.fetch_fundamentals(instrument)
            except (ProviderError, ProviderUnavailable) as exc:
                outcome.attempts.append({"provider": provider.name, "result": f"{type(exc).__name__}: {exc}"})
                continue
            if not facts:
                outcome.attempts.append({"provider": provider.name, "result": "no facts returned"})
                continue
            outcome.provider = provider.name
            outcome.facts = facts
            return outcome
        return outcome

    def statuses(self) -> list[ProviderStatus]:
        statuses: list[ProviderStatus] = []
        for provider in self.providers:
            try:
                statuses.append(provider.probe())
            except Exception as exc:  # a probe must never take the CLI down
                statuses.append(ProviderStatus(provider.name, False, f"{type(exc).__name__}: {exc}"))
        return statuses


__all__ = ["ChainOutcome", "ProviderChain"]
