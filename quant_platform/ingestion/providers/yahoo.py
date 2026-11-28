"""Yahoo chart provider: the one feed this machine can reach for all four venues.

Measured from this host on 2026-11-17:
  * www.nseindia.com/api -> 403 / 503 (Akamai), api.bseindia.com -> anti-bot HTML.
  * nsearchives.nseindia.com/content/* -> 200 (see the nse_archive provider).
  * query1.finance.yahoo.com/v8/finance/chart -> 200 for NSE (.NS), BSE (.BO), US (bare),
    SGX (.SI), indices (^NSEI, ^BSESN, ^GSPC, ^IXIC, ^STI) and FX (USDINR=X).

Quote data from this route is licensed for personal research only, which is what this platform
is. It is not a redistribution source, and the raw archive keeps the receipt for every number.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any, Mapping, Sequence

from app.config.markets import EXCHANGES, get_exchange
from app.core.errors import HistoryBeyondReach, NormalizationError, SymbolNotFound
from app.core.ids import normalise_symbol
from app.core.timeutils import EPOCH, epoch_to_dt, to_iso, utc_now
from ingestion.models import (
    Bar,
    BarBatch,
    CorporateAction,
    FundamentalFact,
    FxRate,
    Instrument,
    InstrumentType,
)
from ingestion.providers.base import Capability, MarketDataProvider, window_params

INTERVAL_SECONDS = {
    "1m": 60, "2m": 120, "5m": 300, "15m": 900, "30m": 1800, "60m": 3600, "90m": 5400,
    "1h": 3600, "1d": 86400, "5d": 432000, "1wk": 604800, "1mo": 2592000, "3mo": 7776000,
}
# Reach the provider itself refuses beyond, learned from the tape rather than assumed.
INTERVAL_REACH_DAYS = {"1m": 7, "2m": 30, "5m": 60, "15m": 60, "30m": 60, "60m": 730, "1h": 730, "1d": 20000}


class YahooChartProvider(MarketDataProvider):
    """Daily and intraday OHLCV plus dividends and splits, for every supported venue."""

    name = "yahoo"
    capabilities = frozenset({Capability.BARS, Capability.CORPORATE_ACTIONS, Capability.FX,
                              Capability.INDICES, Capability.FUNDAMENTALS})
    exchanges = frozenset(EXCHANGES)

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._fundamentals_module: Any = None

    @property
    def base_url(self) -> str:
        return self.settings.providers.yahoo_base_url

    def probe(self) -> "ProviderStatus":
        try:
            payload, record = self.get(self.base_url + "AAPL", params={"range": "1d", "interval": "1d"})
            meta = payload["chart"]["result"][0]["meta"]
            return self.status(True, f"chart endpoint answered ({meta.get('fullExchangeName')})",
                               {"symbol": meta.get("symbol"), "price": meta.get("regularMarketPrice"),
                                "raw_id": record.raw_id})
        except Exception as exc:  # any refusal is still an honest answer
            return self.status(False, f"{type(exc).__name__}: {exc}")

    # --- bars -----------------------------------------------------------------------

    def fetch_bars(self, instrument: Instrument, *, interval: str = "1d",
                   start: date | None = None, end: date | None = None) -> BarBatch:
        symbol = instrument.provider_symbol or self.provider_symbol(instrument)
        reach = INTERVAL_REACH_DAYS.get(interval)
        if reach and start is not None:
            oldest_allowed = _days_back(utc_now().date(), reach)
            if start < oldest_allowed and end is not None and end < oldest_allowed:
                raise HistoryBeyondReach(
                    f"{interval} history stops about {reach} days back; {to_iso(start)} is older than that",
                    interval=interval, oldest_accepted=to_iso(oldest_allowed),
                )
        params: dict[str, Any] = {**window_params(start, end, interval),
                                  "events": "div,split", "includeAdjustedClose": "true"}
        url = self.base_url + symbol.replace("^", "%5E")
        try:
            payload, record = self.get(url, params=params)
        except Exception as exc:
            message = str(exc)
            if "HTTP 404" in message or "Not Found" in message:
                raise SymbolNotFound(f"no {instrument.exchange} series for {symbol}") from exc
            raise

        batch = BarBatch(instrument=instrument, provider=self.name, interval=interval, raw_id=record.raw_id)
        result = _chart_result(payload, symbol, batch.notes)
        if result is None:
            return batch
        meta = result.get("meta") or {}
        bars, actions, parsed_meta = parse_chart_payload(result, instrument, interval, self.name, record.raw_id)
        batch.bars = bars
        batch.actions = actions
        batch.meta = parsed_meta
        first_trade = parsed_meta.get("first_trade_date")
        if start is not None and first_trade is not None and start < first_trade:
            batch.notes.append(
                f"asked from {to_iso(start)} but the series starts {to_iso(first_trade)}; "
                f"{len(bars)} bars returned, none invented"
            )
        return batch

    def fetch_corporate_actions(self, instrument: Instrument, *, start: date | None = None,
                                end: date | None = None) -> Sequence[CorporateAction]:
        return self.fetch_bars(instrument, interval="1d", start=start, end=end).actions

    def fetch_fx(self, base: str, quote: str, *, start: date | None = None,
                 end: date | None = None) -> list[FxRate]:
        symbol = f"{normalise_symbol(base)}{normalise_symbol(quote)}=X"
        instrument = Instrument(market="FX", exchange="FX", symbol=symbol, provider_symbol=symbol,
                                currency=quote.upper(), instrument_type=InstrumentType.CURRENCY,
                                name=f"{base} to {quote}", timezone="UTC")
        batch = self.fetch_bars(instrument, interval="1d", start=start, end=end)
        rates = [FxRate(base.upper(), quote.upper(), bar.session_date, bar.close, self.name, bar.raw_id)
                 for bar in batch.bars if bar.close is not None]
        return rates

    @staticmethod
    def provider_symbol(instrument: Instrument) -> str:
        exchange = get_exchange(instrument.exchange)
        return exchange.provider_symbol(instrument.symbol, "yahoo")

    # --- fundamentals ---------------------------------------------------------------

    def fetch_fundamentals(self, instrument: Instrument) -> Sequence[FundamentalFact]:
        """Company facts through the Yahoo library, when it is importable and answers.

        The chart endpoint carries no statements and the crumb-protected quoteSummary endpoint
        refuses this host, so the library is the only honest route. When it declines, this
        returns nothing and says so in the run manifest instead of guessing.
        """
        if not self.settings.providers.yahoo_fundamentals_enabled:
            self.log.info("fundamentals disabled by config")
            return ()
        module = _load_yfinance()
        if module is None:
            self.log.warning("fundamentals unavailable: the yfinance library is not importable")
            return ()
        symbol = self.provider_symbol(instrument)
        try:
            info = module.Ticker(symbol).info or {}
        except Exception as exc:
            self.log.warning("fundamentals refused for %s: %s", symbol, exc)
            return ()
        return facts_from_yahoo_info(instrument.id, info, self.name)


FUNDAMENTAL_METRICS: dict[str, tuple[str, str]] = {
    # provider key -> (metric name, unit). Only numeric, provider-supplied keys belong here.
    "marketCap": ("market_cap", "native"),
    "trailingPE": ("pe_trailing", "ratio"),
    "forwardPE": ("pe_forward", "ratio"),
    "priceToBook": ("price_to_book", "ratio"),
    "priceToSalesTrailing12Months": ("price_to_sales", "ratio"),
    "returnOnEquity": ("roe", "fraction"),
    "returnOnAssets": ("roa", "fraction"),
    "debtToEquity": ("debt_to_equity", "percent"),
    "currentRatio": ("current_ratio", "ratio"),
    "quickRatio": ("quick_ratio", "ratio"),
    "profitMargins": ("net_margin", "fraction"),
    "operatingMargins": ("operating_margin", "fraction"),
    "grossMargins": ("gross_margin", "fraction"),
    "revenueGrowth": ("revenue_growth", "fraction"),
    "earningsGrowth": ("earnings_growth", "fraction"),
    "earningsQuarterlyGrowth": ("earnings_growth_quarterly", "fraction"),
    "trailingEps": ("eps_trailing", "native"),
    "bookValue": ("book_value_per_share", "native"),
    "totalRevenue": ("revenue_ttm", "native"),
    "totalCash": ("cash", "native"),
    "totalDebt": ("total_debt", "native"),
    "freeCashflow": ("free_cashflow", "native"),
    "dividendYield": ("dividend_yield", "fraction"),
    "beta": ("beta", "ratio"),
    "fiftyTwoWeekHigh": ("high_52w", "native"),
    "fiftyTwoWeekLow": ("low_52w", "native"),
    "averageDailyVolume10Day": ("avg_volume_10d", "shares"),
    "sharesOutstanding": ("shares_outstanding", "shares"),
}


def facts_from_yahoo_info(instrument_pk: str, info: Mapping[str, Any], provider: str,
                          seen_at: datetime | None = None) -> list[FundamentalFact]:
    """Map only the keys the provider actually sent. A missing metric stays missing."""
    now = seen_at or utc_now()
    as_of = _period_end(info)
    facts: list[FundamentalFact] = []
    for key, (metric, unit) in FUNDAMENTAL_METRICS.items():
        value = info.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        facts.append(FundamentalFact(instrument_pk, metric, as_of, float(value), now, unit, provider))
    return facts


def _period_end(info: Mapping[str, Any]) -> date:
    for key in ("mostRecentQuarter", "lastFiscalYearEnd", "maxAge"):
        raw = info.get(key)
        if isinstance(raw, (int, float)) and raw > 1_000_000_000:
            return (EPOCH + timedelta(seconds=int(raw))).date()
        if isinstance(raw, str):
            try:
                return date.fromisoformat(raw[:10])
            except ValueError:
                continue
    return utc_now().date()


def _load_yfinance() -> Any:
    try:
        import yfinance  # noqa: PLC0415 - optional at runtime, present on this machine

        return yfinance
    except Exception:
        return None


def _trade_date(raw: Any) -> date | None:
    """firstTradeDate is displayed, never computed on, so an unusable one is recorded as missing.

    Old names carry pre-1970 dates: 3M's is 1962-01-02, which is what used to raise on Windows.
    """
    if not isinstance(raw, (int, float)) or isinstance(raw, bool):
        return None
    try:
        return (EPOCH + timedelta(seconds=int(raw))).date()
    except (OverflowError, ValueError):
        return None


def parse_chart_payload(payload: Mapping[str, Any], instrument: Instrument, interval: str,
                        provider: str, raw_id: str | None) -> tuple[list[Bar], list[CorporateAction], dict[str, Any]]:
    """Turn one chart response into canonical bars and actions. Pure function, fixture-tested.

    Accepts a whole response or a bare `result` object so a recorded payload can be replayed
    directly in tests.
    """
    result: Any = payload.get("chart", payload) if isinstance(payload, Mapping) else payload
    if isinstance(result, Mapping) and "result" in result:
        results = result.get("result") or []
        if not results:
            error = (result.get("error") or {}) if isinstance(result.get("error"), Mapping) else {}
            if error:
                raise SymbolNotFound(f"{error.get('code')}: {error.get('description')}")
            raise NormalizationError("chart payload carries no result block")
        result = results[0]

    meta: Mapping[str, Any] = result.get("meta") or {}
    tz_name = str(meta.get("exchangeTimezoneName") or "UTC")
    timestamps = result.get("timestamp") or []
    quote = _first_series(result, "quote")
    adj = _first_series(result, "adjclose")
    if quote is None:
        raise NormalizationError("chart payload has no quote indicator")

    bars: list[Bar] = []
    for index, stamp in enumerate(timestamps):
        values = {key: _at(quote, key, index) for key in ("open", "high", "low", "close", "volume")}
        close = values["close"]
        if close is None:
            continue  # an empty session on the exchange calendar, not a zero
        when = epoch_to_dt(int(stamp), tz_name)
        bars.append(
            Bar(
                instrument_id=instrument.id,
                interval=interval,
                session_date=when.date(),
                session_start=when,
                open=values["open"],
                high=values["high"],
                low=values["low"],
                close=float(close),
                adj_close=_at(adj, "adjclose", index),
                volume=values["volume"],
                currency=str(meta.get("currency") or instrument.currency),
                provider=provider,
                raw_id=raw_id,
            )
        )

    actions = _actions(result, instrument, tz_name, provider, raw_id)
    parsed_meta = {
        "provider_symbol": meta.get("symbol"),
        "currency": meta.get("currency"),
        "venue": meta.get("fullExchangeName") or meta.get("exchangeName"),
        "exchange_code": meta.get("exchangeName"),
        "timezone": tz_name,
        "instrument_type": meta.get("instrumentType"),
        "name": meta.get("longName") or meta.get("shortName"),
        "first_trade_date": _trade_date(meta.get("firstTradeDate")),
        "price_hint": meta.get("priceHint"),
        "granularity": meta.get("dataGranularity"),
        "bar_count": len(bars),
        "valid_intervals": (),
    }
    if bars:
        parsed_meta["window"] = (to_iso(bars[0].session_date), to_iso(bars[-1].session_date))
    return bars, actions, parsed_meta


def _actions(result: Mapping[str, Any], instrument: Instrument, tz_name: str, provider: str,
             raw_id: str | None) -> list[CorporateAction]:
    events = result.get("events") or {}
    actions: list[CorporateAction] = []
    for entry in (events.get("dividends") or {}).values():
        stamp = entry.get("date", entry.get("unixDate"))
        amount = entry.get("amount")
        if stamp is None or amount is None:
            continue
        actions.append(CorporateAction(instrument.id, "dividend", epoch_to_dt(int(stamp), tz_name).date(),
                                       float(amount), currency=None, provider=provider, raw_id=raw_id))
    for entry in (events.get("splits") or {}).values():
        stamp = entry.get("date", entry.get("unixDate"))
        numerator, denominator = entry.get("numerator"), entry.get("denominator")
        if stamp is None or not numerator or not denominator:
            continue
        actions.append(CorporateAction(instrument.id, "split", epoch_to_dt(int(stamp), tz_name).date(),
                                       None, float(numerator), float(denominator),
                                       provider=provider, raw_id=raw_id))
    return actions


def _first_series(result: Mapping[str, Any], kind: str) -> Mapping[str, Any] | None:
    series = (result.get("indicators") or {}).get(kind)
    if isinstance(series, list) and series:
        return series[0]
    return series if isinstance(series, Mapping) else None


def _at(series: Mapping[str, Any] | None, key: str, index: int) -> float | None:
    if not series:
        return None
    values = series.get(key)
    if not isinstance(values, list) or index >= len(values):
        return None
    value = values[index]
    return None if value is None else float(value)


def _chart_result(payload: Mapping[str, Any], symbol: str, notes: list[str]) -> Mapping[str, Any] | None:
    chart = payload.get("chart") or {}
    if not chart.get("result"):
        error = chart.get("error") or {}
        notes.append(f"{symbol}: provider error {error.get('code')} {error.get('description') or ''}".strip())
        if error.get("code") in ("Not Found", "Bad Request"):
            raise SymbolNotFound(f"{symbol}: {error.get('description') or error.get('code')}")
        return None
    return chart["result"][0]


def _days_back(reference: date, days: int) -> date:
    return reference - timedelta(days=days)
