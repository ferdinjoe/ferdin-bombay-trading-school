"""Alpha Vantage adapter: a second opinion, and the only provider here that needs a key.

Status on this machine, measured 2026-11-17: the host answers, `OVERVIEW` works with the public
demo key (recorded in tests/fixtures/av_overview_captured.json), and the time-series endpoints
reply with a notice instead of data unless a real key is present. So this adapter is implemented
and parse-tested, and it refuses loudly rather than quietly returning nothing when the key is
absent.

Set ALPHAVANTAGE_API_KEY in .env to enable it. The free tier is 25 requests a day, which is why
this provider declares its own request budget instead of inheriting the default one.
"""
from __future__ import annotations

import os
from datetime import date, datetime, timezone
from typing import Any, Mapping, Sequence

from app.core.errors import ProviderUnavailable, SymbolNotFound
from app.core.http import HttpClient
from app.core.timeutils import to_iso, utc_now
from ingestion.models import Bar, BarBatch, CorporateAction, FundamentalFact, Instrument, ProviderStatus
from ingestion.providers.base import Capability, MarketDataProvider

OVERVIEW_METRICS = {
    "MarketCapitalization": ("market_cap", "native"),
    "PERatio": ("pe_trailing", "ratio"),
    "ForwardPE": ("pe_forward", "ratio"),
    "PriceToBookRatio": ("price_to_book", "ratio"),
    "PriceToSalesRatioTTM": ("price_to_sales", "ratio"),
    "ReturnOnEquityTTM": ("roe", "fraction"),
    "ReturnOnAssetsTTM": ("roa", "fraction"),
    "DebtToEquity": ("debt_to_equity", "fraction"),
    "DividendYield": ("dividend_yield", "fraction"),
    "RevenueTTM": ("revenue_ttm", "native"),
    "GrossProfitTTM": ("gross_profit_ttm", "native"),
    "NetIncomeTTM": ("net_income_ttm", "native"),
    "EBITDA": ("ebitda", "native"),
    "FreeCashFlowTTM": ("free_cashflow_ttm", "native"),
    "OperatingCashFlowTTM": ("operating_cashflow_ttm", "native"),
    "TotalCurrentAssets": ("current_assets", "native"),
    "TotalCurrentLiabilities": ("current_liabilities", "native"),
    "BookValue": ("book_value_per_share", "native"),
    "EPS": ("eps_trailing", "native"),
    "DILUTEDEPS": ("eps_diluted", "native"),
    "52WeekHigh": ("high_52w", "native"),
    "52WeekLow": ("low_52w", "native"),
    "Beta": ("beta", "ratio"),
    "SharesOutstanding": ("shares_outstanding", "shares"),
    "ProfitMargin": ("net_margin", "fraction"),
    "OperatingMarginTTM": ("operating_margin", "fraction"),
}
NOTICE_KEYS = ("Information", "Note", "Error Message")


class AlphaVantageProvider(MarketDataProvider):
    """Keyed provider for daily bars, FX daily rates and company overview facts."""

    name = "alpha_vantage"
    capabilities = frozenset({Capability.BARS, Capability.CORPORATE_ACTIONS, Capability.FUNDAMENTALS,
                              Capability.FX})
    exchanges = frozenset()               # symbol mapping is per request, so no venue is excluded a priori
    requires_key = True

    def __init__(self, settings: Any, http: HttpClient | None = None, raw_root: Any = None,
                 on_raw: Any = None) -> None:
        if http is None:
            http = HttpClient(
                timeout_s=settings.http.timeout_s,
                max_attempts=settings.http.max_attempts,
                backoff_s=max(settings.http.backoff_s, 2.5),
                min_interval_s=2.5,
                per_minute=5,
                impersonate=settings.http.impersonate,
            )
        super().__init__(settings, http, raw_root, on_raw)

    def _api_key(self) -> str:
        configured = self.settings.providers.alpha_vantage_api_key or os.environ.get("ALPHAVANTAGE_API_KEY", "")
        return configured.strip()

    @property
    def base(self) -> str:
        return self.settings.providers.alpha_vantage_base_url

    def probe(self) -> ProviderStatus:
        key = self._api_key()
        if not key:
            return self.status(False, "ALPHAVANTAGE_API_KEY is not set; adapter ready, feed not licensed")
        try:
            payload, record = self._call("TIME_SERIES_DAILY", {"symbol": "IBM", "outputsize": "compact"})
        except Exception as exc:
            return self.status(False, f"{type(exc).__name__}: {exc}")
        rows = payload.get("Time Series (Daily)") or {}
        return self.status(bool(rows), f"time series answered with {len(rows)} sessions",
                           {"symbol": "IBM", "raw_id": record.raw_id})

    # --- requests -------------------------------------------------------------------

    def _call(self, function: str, params: Mapping[str, Any]) -> tuple[dict[str, Any], Any]:
        key = self._api_key()
        if not key:
            raise ProviderUnavailable(self.name, "no API key configured (set ALPHAVANTAGE_API_KEY)")
        payload, record = self.get(
            self.base,
            params={"function": function, "outputsize": "full", **params, "apikey": key},
        )
        if not isinstance(payload, Mapping):
            raise ProviderUnavailable(self.name, "unexpected response shape")
        for notice in NOTICE_KEYS:
            text = payload.get(notice)
            if isinstance(text, str):
                raise ProviderUnavailable(self.name, text.replace("**", "")[:220])
        return dict(payload), record

    # --- data -----------------------------------------------------------------------

    def fetch_bars(self, instrument: Instrument, *, interval: str = "1d",
                   start: date | None = None, end: date | None = None) -> BarBatch:
        if interval not in ("1d", "daily"):
            raise ProviderUnavailable(self.name, f"{interval} is not offered; this adapter is daily only")
        is_fx = instrument.market == "FX"
        if is_fx:
            base_ccy, quote_ccy = fx_pair(instrument)
            params: Mapping[str, Any] = {"function": "FX_DAILY", "from_symbol": base_ccy, "to_symbol": quote_ccy}
        else:
            params = {"function": "TIME_SERIES_DAILY_ADJUSTED",
                      "symbol": instrument.provider_symbol or instrument.symbol}
        function = str(params["function"])
        payload, record = self._call(function, {k: v for k, v in params.items() if k != "function"})
        series = payload.get("Time Series (Daily)") or {}
        if not series:
            raise SymbolNotFound(f"{instrument.id}: Alpha Vantage returned no sessions")

        batch = BarBatch(instrument=instrument, provider=self.name, interval="1d", raw_id=record.raw_id)
        for session, values in sorted(series.items()):
            day = _day(session)
            if day is None or (start and day < start) or (end and day > end):
                continue
            bar = parse_daily_row(instrument.id, values, day, self.name, record.raw_id,
                                  instrument.currency, fx=is_fx)
            if bar is None:
                continue
            batch.bars.append(bar)
            if not is_fx:
                batch.actions.extend(actions_from_daily_row(instrument.id, values, day, self.name,
                                                            record.raw_id))
        batch.meta = {
            "function": function,
            "last_refreshed": (payload.get("Meta Data") or {}).get("3. Last Refreshed"),
            "window": (to_iso(batch.bars[0].session_date), to_iso(batch.bars[-1].session_date)) if batch.bars else None,
        }
        return batch

    def fetch_fundamentals(self, instrument: Instrument) -> Sequence[FundamentalFact]:
        if instrument.market == "FX":
            return ()
        payload, record = self._call(
            "OVERVIEW", {"symbol": instrument.provider_symbol or instrument.symbol}
        )
        return facts_from_overview(instrument.id, payload, self.name, record.raw_id)


def fx_pair(instrument: Instrument) -> tuple[str, str]:
    """USDINR, USDINR=X and INR-quote instruments all mean base=USD quote=INR."""
    text = instrument.symbol.upper().replace("=X", "").replace("/", "")
    quote = (instrument.currency or text[-3:]).upper()
    base = text[: len(text) - len(quote)] if text.endswith(quote) and len(text) > 6 else text[:3]
    if len(base) != 3 or len(quote) != 3:
        raise ProviderUnavailable("alpha_vantage", f"cannot read a currency pair out of {instrument.symbol!r}")
    return base, quote


def parse_daily_row(instrument_pk: str, values: Mapping[str, Any], session: date, provider: str,
                    raw_id: str | None, currency: str, fx: bool = False) -> Bar | None:
    """Map one daily row. Non-numeric or non-positive close is refused, never coerced to zero."""
    close = _num(values.get("1. price") if fx else values.get("4. close"))
    if close is None or close <= 0:
        return None
    if fx:
        return Bar(instrument_pk, "1d", session, close, open=_num(values.get("2. previous day")),
                   high=close, low=close, adj_close=close, volume=None, currency=currency,
                   provider=provider, raw_id=raw_id)
    return Bar(
        instrument_pk,
        "1d",
        session,
        close,
        open=_num(values.get("1. open")),
        high=_num(values.get("2. high")),
        low=_num(values.get("3. low")),
        adj_close=_num(values.get("5. adjusted close")),
        volume=_num(values.get("6. volume")),
        currency=currency,
        provider=provider,
        raw_id=raw_id,
    )


def actions_from_daily_row(instrument_pk: str, values: Mapping[str, Any], session: date,
                           provider: str, raw_id: str | None) -> list[CorporateAction]:
    """Alpha Vantage reports a dividend amount or a split coefficient on the day it goes ex."""
    actions: list[CorporateAction] = []
    dividend = _num(values.get("7. dividend amount"))
    if dividend:
        actions.append(CorporateAction(instrument_pk, "dividend", session, dividend, provider=provider,
                                       raw_id=raw_id))
    split = _num(values.get("8. split coefficient"))
    if split and split != 1.0:
        actions.append(CorporateAction(instrument_pk, "split", session, None, split, 1.0,
                                       provider=provider, raw_id=raw_id))
    return actions


def facts_from_overview(instrument_pk: str, payload: Mapping[str, Any], provider: str,
                        raw_id: str | None, seen_at: datetime | None = None) -> list[FundamentalFact]:
    """Only the keys the provider sent, and only when they parse as numbers.

    Text fields land as unit-carrying facts with a NULL value: a sector is a fact, and the
    schema holds it in the same narrow table rather than in a column that would not exist next
    quarter.
    """
    as_of = _fiscal_as_of(payload)
    now = seen_at or utc_now()
    facts: list[FundamentalFact] = []
    for key, (metric, unit) in OVERVIEW_METRICS.items():
        value = _num(payload.get(key))
        if value is None:
            continue
        facts.append(FundamentalFact(instrument_pk, metric, as_of, value, now, unit, provider, raw_id))
    for key, metric in (("Sector", "sector"), ("Industry", "industry"), ("Exchange", "listing_exchange"),
                        ("Name", "legal_name"), ("Description", "description")):
        text = payload.get(key)
        if isinstance(text, str) and text.strip():
            facts.append(FundamentalFact(instrument_pk, metric, as_of, None, now, text.strip(),
                                         provider, raw_id))
    return facts


def _fiscal_as_of(payload: Mapping[str, Any]) -> date:
    raw = payload.get("FiscalYearEnd")
    if isinstance(raw, str) and raw.isdigit() and len(raw) == 4:
        return date(int(raw), 12, 31)
    return utc_now().date()


def _day(text: str) -> date | None:
    try:
        return date.fromisoformat(str(text)[:10])
    except ValueError:
        return None


def _num(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "")
    if not text or text in ("N/A", "-", "None"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


__all__ = ["AlphaVantageProvider", "facts_from_overview", "fx_pair", "parse_daily_row"]
