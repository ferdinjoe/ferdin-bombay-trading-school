"""Exception hierarchy. Every failure the platform reports names the layer that saw it."""
from __future__ import annotations


class QuantPlatformError(Exception):
    """Base class for every error raised by this platform."""

    def __init__(self, message: str, **context: object) -> None:
        super().__init__(message)
        self.context = context

    def as_dict(self) -> dict[str, object]:
        return {"error": type(self).__name__, "message": str(self), **self.context}


class ConfigError(QuantPlatformError):
    """Configuration is missing, unreadable or self-contradictory."""


class ProviderError(QuantPlatformError):
    """A data provider answered, and the answer was unusable."""


class ProviderUnavailable(ProviderError):
    """A data provider could not be reached at all (network, block, or no credentials)."""

    def __init__(self, provider: str, reason: str, **context: object) -> None:
        super().__init__(f"{provider}: {reason}", provider=provider, **context)
        self.provider = provider
        self.reason = reason


class SymbolNotFound(ProviderError):
    """The venue has no such series. Never treated as 'no data yet'."""


class HistoryBeyondReach(ProviderError):
    """The series exists but the requested window is older than the provider carries."""


class NormalizationError(QuantPlatformError):
    """A payload could not be mapped onto the canonical schema."""


class ValidationError(QuantPlatformError):
    """Raised only when a caller asks for strict mode; batch runs collect issues instead."""


class StorageError(QuantPlatformError):
    """The local database rejected a write or could not be opened."""
