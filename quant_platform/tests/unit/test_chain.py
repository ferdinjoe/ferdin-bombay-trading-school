"""The fallback chain is the platform's degradation policy, so it is tested as policy, not code.

Two rules decide whether a research number can be trusted later: which feed answers when several
could, and what counts as an answer. A provider that returns an empty batch has not answered, and a
symbol the venue does not list must stop the chain instead of being retried until something else
claims it. Both are asserted here with fakes, so a change to either rule fails a test rather than
silently changing which tape ends up in the database.
"""
from __future__ import annotations

import os
import unittest
from datetime import date, datetime, timedelta, timezone
from unittest import mock

from app.config.settings import Settings
from app.core.errors import ProviderError, ProviderUnavailable, SymbolNotFound
from ingestion.models import Bar, BarBatch, Instrument, InstrumentType, ProviderStatus
from ingestion.providers import PROVIDERS, build_provider
from ingestion.providers.base import Capability, MarketDataProvider, range_for, window_params
from ingestion.providers.chain import ProviderChain
from ingestion.providers.fixture import YAHOO_RECORDINGS, FixtureProvider

SETTINGS = Settings.load()
SESSIONS = [date(2026, 11, 10), date(2026, 11, 11), date(2026, 11, 12)]


def make_instrument(symbol: str = "RELIANCE", exchange: str = "NSE", market: str = "IN",
                    **kw) -> Instrument:
    fields = dict(market=market, exchange=exchange, symbol=symbol,
                  provider_symbol=f"{symbol}.NS", currency="INR", name=symbol,
                  instrument_type=InstrumentType.EQUITY)
    fields.update(kw)
    return Instrument(**fields)


def make_batch(provider: str, instrument: Instrument, days=SESSIONS) -> BarBatch:
    bars = [Bar(instrument_id=instrument.id, interval="1d", session_date=day, close=100.0 + index,
                open=100.0 + index, high=101.0 + index, low=99.0 + index, volume=1000.0,
                currency=instrument.currency, provider=provider)
            for index, day in enumerate(days)]
    return BarBatch(instrument=instrument, provider=provider, interval="1d", bars=bars)


class Fake(MarketDataProvider):
    """A chain participant with no HTTP plumbing: the test wires the behaviour, the chain sees a provider.

    ``MarketDataProvider.__init__`` builds an ``HttpClient``, which is plumbing this file is not
    testing, so the few attributes the chain reads are set directly.
    """

    def __init__(self, name: str, *, bars=None, error: Exception | None = None,
                 caps=(Capability.BARS,), exchanges=(), facts=(), fact_error: Exception | None = None,
                 probe_error: Exception | None = None) -> None:
        self.name = name
        self.capabilities = frozenset(caps)
        self.exchanges = frozenset(exchanges)
        self._bars = bars
        self._error = error
        self._facts = list(facts)
        self._fact_error = fact_error
        self._probe_error = probe_error
        self.bar_calls: list[Instrument] = []
        self.fact_calls: list[Instrument] = []

    def probe(self) -> ProviderStatus:
        if self._probe_error is not None:
            raise self._probe_error
        return self.status(True, "fake")

    def fetch_bars(self, instrument, *, interval="1d", start=None, end=None) -> BarBatch:
        self.bar_calls.append(instrument)
        if self._error is not None:
            raise self._error
        if isinstance(self._bars, Exception):
            raise self._bars
        batch = self._bars or BarBatch(instrument=instrument, provider=self.name, interval=interval)
        batch.meta["asked"] = {"interval": interval, "start": start, "end": end}
        return batch

    def fetch_fundamentals(self, instrument):
        self.fact_calls.append(instrument)
        if self._fact_error is not None:
            raise self._fact_error
        return list(self._facts)


class ChainOrderingTests(unittest.TestCase):
    def setUp(self):
        self.instrument = make_instrument()

    def test_the_first_feed_with_bars_answers_and_the_rest_are_not_called(self):
        first = Fake("first", bars=make_batch("first", self.instrument))
        second = Fake("second", bars=make_batch("second", self.instrument))
        outcome = ProviderChain([first, second]).fetch_bars(self.instrument)
        self.assertEqual(outcome.provider, "first")
        self.assertEqual(len(outcome.bars.bars), 3)
        self.assertEqual(second.bar_calls, [])

    def test_a_refusal_falls_through_and_stays_on_the_record(self):
        first = Fake("first", error=ProviderUnavailable("first", "HTTP 503"))
        second = Fake("second", bars=make_batch("second", self.instrument))
        outcome = ProviderChain([first, second]).fetch_bars(self.instrument)
        self.assertEqual(outcome.provider, "second")
        self.assertEqual(outcome.attempts[0]["provider"], "first")
        self.assertIn("HTTP 503", outcome.attempts[0]["result"])

    def test_an_empty_batch_is_not_an_answer(self):
        empty = Fake("empty", bars=BarBatch(instrument=self.instrument, provider="empty", interval="1d"))
        backup = Fake("backup", bars=make_batch("backup", self.instrument))
        outcome = ProviderChain([empty, backup]).fetch_bars(self.instrument)
        self.assertEqual(outcome.provider, "backup")
        self.assertIn("no bars in window", outcome.attempts[0]["result"])

    def test_a_symbol_the_venue_does_not_list_stops_the_chain(self):
        # Another vendor for the same venue would say the same thing, and a wrong exchange is not a
        # retryable condition: retrying is how a typo ends up stored as a different company's tape.
        listed = Fake("listed", error=SymbolNotFound("IN:NSE:NEWTYPE: Not found"))
        other = Fake("other", bars=make_batch("other", self.instrument))
        with self.assertRaises(SymbolNotFound):
            ProviderChain([listed, other]).fetch_bars(self.instrument)
        self.assertEqual(other.bar_calls, [])
        self.assertEqual(listed.bar_calls, [self.instrument])

    def test_exhaustion_names_every_refusal(self):
        chain = ProviderChain([Fake("a", error=ProviderUnavailable("a", "rate limited")),
                               Fake("b", error=ProviderError("unparsable payload"))])
        with self.assertRaises(ProviderUnavailable) as caught:
            chain.fetch_bars(self.instrument)
        text = str(caught.exception)
        for fragment in ("a: rate limited", "b: ProviderError: unparsable payload", self.instrument.id):
            self.assertIn(fragment, text)

    def test_the_attempt_log_travels_with_the_batch(self):
        first = Fake("first", error=ProviderUnavailable("first", "Yahoo returned 429"))
        second = Fake("second", bars=make_batch("second", self.instrument))
        outcome = ProviderChain([first, second]).fetch_bars(self.instrument)
        # provenance.meta_json carries these attempts, so a later reader sees which feeds were ruled
        # out and why, rather than only the name of the one that answered.
        self.assertEqual(outcome.bars.meta["attempts"], outcome.attempts)
        self.assertEqual(outcome.bars.meta["attempts"][0]["provider"], "first")

    def test_the_window_is_passed_to_every_provider_untouched(self):
        provider = Fake("only", bars=make_batch("only", self.instrument))
        start, end = date(2026, 1, 5), date(2026, 2, 5)
        outcome = ProviderChain([provider]).fetch_bars(self.instrument, interval="1wk",
                                                       start=start, end=end)
        self.assertEqual(outcome.bars.meta["asked"], {"interval": "1wk", "start": start, "end": end})


class CapabilityRoutingTests(unittest.TestCase):
    def setUp(self):
        self.instrument = make_instrument()

    def test_a_provider_without_the_capability_is_never_asked(self):
        facts_only = Fake("facts_only", caps=(Capability.FUNDAMENTALS,))
        with self.assertRaises(ProviderUnavailable) as caught:
            ProviderChain([facts_only]).fetch_bars(self.instrument)
        self.assertIn("no provider supports this", str(caught.exception))
        self.assertEqual(facts_only.bar_calls, [])

    def test_a_provider_scoped_to_another_exchange_is_skipped(self):
        nse_only = Fake("nse_only", bars=make_batch("nse_only", self.instrument), exchanges=("NSE",))
        bse = make_instrument(exchange="BSE")
        self.assertTrue(nse_only.supports(Capability.BARS, make_instrument()))
        self.assertFalse(nse_only.supports(Capability.BARS, bse))
        # with no instrument the venue cannot be checked, so the provider stays in the pool.
        self.assertTrue(nse_only.supports(Capability.BARS))
        with self.assertRaises(ProviderUnavailable):
            ProviderChain([nse_only]).fetch_bars(bse)
        self.assertEqual(nse_only.bar_calls, [])

    def test_prefer_reorders_without_dropping_a_feed(self):
        chain = ProviderChain([Fake("a"), Fake("b"), Fake("c")], prefer=["c", "a"])
        self.assertEqual(chain.names(), ["c", "a", "b"])
        self.assertEqual([p.name for p in chain.for_capability(Capability.BARS)], ["c", "a", "b"])

    def test_fundamentals_degrade_to_an_unanswered_outcome_instead_of_raising(self):
        instrument = make_instrument("TCS", "NSE")
        chain = ProviderChain([Fake("broken", caps=(Capability.FUNDAMENTALS,),
                                   fact_error=ProviderUnavailable("broken", "no key configured")),
                               Fake("silent", caps=(Capability.FUNDAMENTALS,))])
        outcome = chain.fetch_fundamentals(instrument)
        self.assertFalse(outcome.answered)
        self.assertEqual(tuple(outcome.facts), ())
        self.assertEqual([a["provider"] for a in outcome.attempts], ["broken", "silent"])

    def test_fundamentals_answered_by_the_first_able_feed(self):
        from ingestion.models import FundamentalFact

        fact = FundamentalFact(instrument_id=self.instrument.id, metric="market_cap",
                               as_of_date=date(2026, 9, 30), value=1.0e12, unit="INR",
                               available_at=datetime(2026, 10, 15, tzinfo=timezone.utc),
                               provider="first")
        first = Fake("first", caps=(Capability.FUNDAMENTALS,), facts=(fact,))
        second = Fake("second", caps=(Capability.FUNDAMENTALS,))
        outcome = ProviderChain([first, second]).fetch_fundamentals(self.instrument)
        self.assertEqual(outcome.provider, "first")
        self.assertEqual(second.fact_calls, [])


class ProbeSafetyTests(unittest.TestCase):
    def test_a_probe_that_exposes_a_traceback_is_reported_as_unavailable(self):
        broken = Fake("broken", probe_error=RuntimeError("socket died"))
        status = ProviderChain([broken, Fake("fine")]).statuses()
        self.assertEqual([s.provider for s in status], ["broken", "fine"])
        self.assertFalse(status[0].available)
        self.assertIn("RuntimeError", status[0].detail)
        self.assertTrue(status[1].available)


class WindowTests(unittest.TestCase):
    def test_range_for_picks_the_smallest_label_that_covers_the_ask(self):
        end = date(2026, 11, 17)
        # Both sides of every boundary: a label one step short silently truncates history, and one
        # step long spends the request budget on sessions nobody asked for.
        cases = {0: "1mo", 10: "1mo", 11: "2mo", 40: "2mo", 41: "3mo", 75: "3mo", 76: "6mo",
                 190: "6mo", 191: "1y", 420: "1y", 421: "2y", 800: "2y", 801: "5y", 1900: "5y",
                 1901: "10y", 3800: "10y", 3801: "max"}
        for span, label in cases.items():
            self.assertEqual(range_for(end - timedelta(days=span), end), label, msg=f"{span} days")
        self.assertEqual(range_for(None, end), "1y")

    def test_an_explicit_period_is_sent_as_epoch_bounds_not_a_range(self):
        params = window_params(date(2026, 1, 5), date(2026, 2, 5), "1d")
        self.assertEqual(params["interval"], "1d")
        self.assertEqual(params["period1"], 1767571200)
        self.assertEqual(params["period2"], 1770249600)
        self.assertNotIn("range", params)
        self.assertEqual(window_params(None, None, "1d"), {"interval": "1d", "range": "1y"})


class FixtureProviderTests(unittest.TestCase):
    """The offline mode the specification asks for: same code path, same schema, no network."""

    @classmethod
    def setUpClass(cls):
        cls.provider = FixtureProvider(SETTINGS)
        cls.root = cls.provider.directory

    def test_every_declared_recording_is_present(self):
        missing = [name for name in YAHOO_RECORDINGS.values() if not (self.root / name).exists()]
        self.assertEqual(missing, [], "a recording was renamed or deleted without updating the map")

    def test_the_recorded_tape_answers_and_says_nothing_was_fetched(self):
        batch = self.provider.fetch_bars(make_instrument())
        self.assertEqual(batch.provider, "fixture")
        self.assertGreater(len(batch.bars), 20)
        self.assertTrue(all(note.startswith("served from") for note in batch.notes))
        self.assertEqual(batch.meta["recorded_payload"], "yahoo_reliance_5y.json")

    def test_a_window_clips_the_recorded_tape(self):
        start, end = date(2026, 1, 1), date(2026, 3, 31)
        batch = self.provider.fetch_bars(make_instrument(), start=start, end=end)
        self.assertTrue(batch.bars)
        self.assertGreaterEqual(batch.dates()[0], start)
        self.assertLessEqual(batch.dates()[-1], end)

    def test_an_error_recording_is_reported_as_a_missing_series(self):
        with self.assertRaises(SymbolNotFound) as caught:
            self.provider.fetch_bars(make_instrument("500325", "BSE", provider_symbol="500325.BO"))
        self.assertIn("500325.BO", str(caught.exception))

    def test_an_unrecorded_symbol_is_an_absent_feed_not_an_absent_company(self):
        # The venue may well list this name; what is missing is the recording, so the chain must be
        # allowed to fall through to another provider instead of the run claiming the symbol is bad.
        with self.assertRaises(ProviderUnavailable) as caught:
            self.provider.fetch_bars(make_instrument(symbol="NOPE"))
        self.assertIn("no recorded tape", str(caught.exception))
        self.assertNotIsInstance(caught.exception, SymbolNotFound)

    def test_probe_counts_the_tapes_without_asking_the_network(self):
        status = self.provider.probe()
        self.assertTrue(status.available)
        expected = sum(1 for name in YAHOO_RECORDINGS.values() if (self.root / name).exists())
        self.assertEqual(len(status.sample["symbols"]), expected)
        self.assertTrue(status.sample["sample_bars"])

    def test_the_editable_csv_groups_bars_under_the_instrument_they_name(self):
        pairs = self.provider.load_sample_bars()
        self.assertTrue(pairs)
        for instrument, batch in pairs:
            self.assertTrue(batch.bars, f"{instrument.id} has a header row and no bars")
            self.assertTrue(all(bar.instrument_id == instrument.id for bar in batch.bars))
            self.assertEqual(batch.provider, "fixture")
            self.assertTrue(all(bar.currency == instrument.currency for bar in batch.bars))
        ids = {instrument.id for instrument, _ in pairs}
        self.assertGreaterEqual(len(ids), 2, "the sample tape should cover more than one venue")


class CredentialTests(unittest.TestCase):
    """Keys come from the environment only, and their absence is a stated condition, not a crash."""

    def test_alpha_vantage_is_ready_but_unlicensed_without_a_key(self):
        with mock.patch.dict(os.environ, {"ALPHAVANTAGE_API_KEY": ""}):
            provider = build_provider("alpha_vantage", SETTINGS)
            self.assertFalse(provider.available())
            status = provider.probe()
            self.assertFalse(status.available)
            self.assertIn("ALPHAVANTAGE_API_KEY", status.detail)
            with self.assertRaises(ProviderUnavailable) as caught:
                provider.fetch_bars(make_instrument("IBM", "NASDAQ", "US"))
            self.assertIn("ALPHAVANTAGE_API_KEY", str(caught.exception))

    def test_a_key_from_the_environment_makes_the_adapter_available(self):
        with mock.patch.dict(os.environ, {"ALPHAVANTAGE_API_KEY": "from-test-env-only"}):
            provider = build_provider("alpha_vantage", SETTINGS)
            self.assertTrue(provider.available())
            self.assertEqual(provider._api_key(), "from-test-env-only")

    def test_no_provider_class_carries_a_literal_key(self):
        from pathlib import Path
        import re

        offenders = []
        for path in sorted((Path(__file__).resolve().parents[2] / "ingestion" / "providers").glob("*.py")):
            for line in path.read_text(encoding="utf-8").splitlines():
                if re.search(r"(?i)(api_?key|token|secret)\s*[:=]\s*[\"'][A-Za-z0-9]{12,}[\"']", line):
                    offenders.append(f"{path.name}: {line.strip()}")
        self.assertEqual(offenders, [])


class RegistryTests(unittest.TestCase):
    def test_an_unknown_provider_names_the_ones_that_exist(self):
        with self.assertRaises(ProviderUnavailable) as caught:
            build_provider("bloomberg", SETTINGS)
        for name in PROVIDERS:
            self.assertIn(name, str(caught.exception))

    def test_every_registered_provider_declares_what_it_can_answer_for(self):
        for name, cls in PROVIDERS.items():
            self.assertTrue(cls.capabilities, f"{name} declares no capability")
            self.assertTrue(cls.name == name, f"{name} is registered under the wrong key")


if __name__ == "__main__":
    unittest.main()
