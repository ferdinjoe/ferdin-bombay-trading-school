"""One HTTP client for the whole platform: per-host rate limit, bounded retries, honest errors.

Providers never call a library directly. That is what makes the rate limits configurable, the
retry budget visible in the logs, and the raw payload storable for reproducibility.
"""
from __future__ import annotations

import json
import random
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Mapping

from app.core.errors import ProviderUnavailable
from app.core.logs import get_logger

log = get_logger("http")

try:  # curl_cffi impersonates a real browser, which the exchange archive hosts expect.
    from curl_cffi import requests as _curl

    _HAS_CURL = True
except ImportError:  # pragma: no cover - depends on the machine
    _curl = None
    _HAS_CURL = False

BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}


@dataclass
class HttpResult:
    url: str
    status: int
    body: bytes
    elapsed_ms: int
    attempts: int
    headers: Mapping[str, str] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    def text(self, encoding: str = "utf-8") -> str:
        return self.body.decode(encoding, errors="replace")

    def json(self) -> Any:
        return json.loads(self.text())


class HostLimiter:
    """Minimum spacing plus a rolling per-minute ceiling, per host, shared across threads."""

    def __init__(self, min_interval_s: float, per_minute: int) -> None:
        self.min_interval_s = max(0.0, float(min_interval_s))
        self.per_minute = max(1, int(per_minute))
        self._lock = threading.Lock()
        self._last = 0.0
        self._stamps: list[float] = []

    def acquire(self) -> None:
        while True:
            with self._lock:
                now = time.monotonic()
                self._stamps = [stamp for stamp in self._stamps if now - stamp < 60.0]
                spacing = self.min_interval_s - (now - self._last)
                if spacing > 0:
                    sleep_for = spacing
                elif len(self._stamps) >= self.per_minute:
                    sleep_for = 60.0 - (now - self._stamps[0])
                else:
                    self._last = now
                    self._stamps.append(now)
                    return
            time.sleep(min(max(sleep_for, 0.01), 5.0))


class HttpClient:
    """Fetch with a budget. Retries only the failures a retry can fix (timeouts, 429, 5xx)."""

    def __init__(
        self,
        *,
        timeout_s: float = 20.0,
        max_attempts: int = 3,
        backoff_s: float = 0.8,
        min_interval_s: float = 0.25,
        per_minute: int = 60,
        impersonate: str | None = "chrome",
    ) -> None:
        self.timeout_s = timeout_s
        self.max_attempts = max(1, int(max_attempts))
        self.backoff_s = backoff_s
        self.min_interval_s = min_interval_s
        self.per_minute = per_minute
        self.impersonate = impersonate
        self._limiters: dict[str, HostLimiter] = {}
        self._session = _curl.Session(impersonate=impersonate) if _HAS_CURL and impersonate else None
        self._session_lock = threading.Lock()

    @property
    def transport(self) -> str:
        return "curl_cffi" if self._session is not None else "urllib"

    def _limiter(self, host: str) -> HostLimiter:
        with self._session_lock:
            limiter = self._limiters.get(host)
            if limiter is None:
                limiter = self._limiters[host] = HostLimiter(self.min_interval_s, self.per_minute)
            return limiter

    def get(
        self,
        url: str,
        *,
        params: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        provider: str = "http",
        retry_statuses: tuple[int, ...] = (408, 425, 429, 500, 502, 503, 504),
    ) -> HttpResult:
        target = self._with_params(url, params)
        host = urllib.parse.urlsplit(target).netloc
        merged = {**BROWSER_HEADERS, **(headers or {})}
        started = time.monotonic()
        last_error: str | None = None

        for attempt in range(1, self.max_attempts + 1):
            self._limiter(host).acquire()
            try:
                result = self._once(target, merged)
            except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
                last_error = f"{type(exc).__name__}: {exc}"
            except Exception as exc:  # curl_cffi raises its own families; all are transport-level here
                last_error = f"{type(exc).__name__}: {exc}"
            else:
                if result.status in retry_statuses and attempt < self.max_attempts:
                    last_error = f"HTTP {result.status}"
                    self._sleep_before_retry(attempt, provider, host, result)
                    continue
                elapsed = int((time.monotonic() - started) * 1000)
                log.debug(
                    "GET %s -> %s",
                    host,
                    result.status,
                    extra={"fields": {"provider": provider, "url": target, "status": result.status,
                                      "ms": elapsed, "attempts": attempt}},
                )
                return HttpResult(target, result.status, result.body, elapsed, attempt, result.headers)

            if attempt < self.max_attempts:
                self._sleep_before_retry(attempt, provider, host, None, last_error)

        raise ProviderUnavailable(
            provider,
            f"{self.transport} could not complete {host} after {self.max_attempts} attempts ({last_error})",
            url=target,
        )

    def _sleep_before_retry(
        self, attempt: int, provider: str, host: str, result: "HttpResult | None", error: str | None = None
    ) -> None:
        delay = self.backoff_s * (2 ** (attempt - 1)) * (1.0 + random.random() * 0.25)
        header = (result.headers.get("Retry-After") if result else None) or ""
        if header.isdigit():
            delay = max(delay, float(header))
        log.warning(
            "retry %s/%s %s in %.2fs (%s)",
            attempt,
            self.max_attempts,
            host,
            delay,
            (f"HTTP {result.status}" if result else error or "error"),
            extra={"fields": {"provider": provider, "host": host, "attempt": attempt}},
        )
        time.sleep(min(delay, 30.0))

    def _once(self, url: str, headers: Mapping[str, str]) -> HttpResult:
        if self._session is not None:
            response = self._session.get(url, timeout=self.timeout_s, headers=headers, allow_redirects=True)
            return HttpResult(url, int(response.status_code), response.content, 0, 1, dict(response.headers))
        request = urllib.request.Request(url, headers=dict(headers))  # noqa: S310 - urls come from config
        with urllib.request.urlopen(request, timeout=self.timeout_s) as raw:  # noqa: S310
            return HttpResult(url, int(raw.status), raw.read(), 0, 1, dict(raw.headers))

    @staticmethod
    def _with_params(url: str, params: Mapping[str, Any] | None) -> str:
        if not params:
            return url
        query = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None}, doseq=True)
        joiner = "&" if "?" in url else "?"
        return f"{url}{joiner}{query}"
