# Multi-Market Quantitative Research Platform — Phase 1: Data Foundation

Research-to-decision platform for **India (NSE + BSE)**, **US (NYSE + NASDAQ)** and **Singapore (SGX)**,
reporting in INR with a configurable base currency. This repository is Phase 1 of the eight-phase plan:
the data layer only. Backtesting, ML, portfolio optimisation, risk and paper trading do not exist here yet,
and nothing in this file claims they do.

**Status: Phase 1 gate met.** 322 automated tests, all offline, all green. The data layer has two
surfaces - a console (`main.py`) and a browser tab served from loopback (`main.py serve`) - and both
call the same tested functions. Either one takes a position you declare and marks it from the stored tape:
symbol resolution, the newest session at or before the as-of date, rate conversion from published `fx_rate`
rows, and an honest exclusion for anything it cannot price.

```bash
python main.py selftest        # ~28s, no network
python main.py serve           # the desk in a browser tab at http://127.0.0.1:8961/
```

---

## 1. Environment

| | |
|---|---|
| Python | 3.12.8 (3.11+ required for `tomllib`) |
| OS | Built and verified on Windows 11; POSIX paths handled by `pathlib` throughout |
| Package installation | **Blocked by policy on this host.** Phase 1 adds zero dependencies. |

Already installed and used: `pandas 3.1.1`, `numpy 2.5.4`, `pydantic 2.13.5`, `requests 2.34.2`,
`curl_cffi 0.17.0`, `lxml 6.1.3`, `scikit-learn 1.9.1`, `scipy 1.18.1`, `yfinance 1.8.0`,
`matplotlib 3.11.2`. `requirements.txt` records the floors but is not a list of things to install —
the code runs on what is present.

Not installed and therefore **not** used in Phase 1: `streamlit`, `plotly`, `pytest`, `statsmodels`.
Tests are `unittest` (`python -m unittest discover -s tests -t .`), which is why `selftest` needs no
third-party runner. `requirements.txt` names what each later phase will want (`duckdb`, `sqlalchemy`,
`fastapi`, `lightgbm`, `cvxpy`, `mlflow`) and the stdlib substitute it falls back to when installation
is unavailable.

## 2. Quick start

```bash
cd quant_platform

python main.py status                    # environment, provider availability, what is stored
python main.py migrate                   # create/upgrade data/quant.sqlite3
python main.py ingest --symbol NSE:RELIANCE --days 40     # one live tape, both Indian venues
python main.py ingest --fixture --universe INDICES --days 90   # offline, no network at all
python main.py manual --file tests/fixtures/sample_bars.csv    # ingest an editable CSV tape
python main.py validate                  # re-run validators over stored bars, no fetching
python main.py quality                   # freshness + issue loadout per instrument
python main.py holdings --set NSE:RELIANCE --qty 25 --cost 1240.50   # declare one position you hold
python main.py holdings                  # the declared book, marked from stored tapes, totalled in INR
python main.py holdings --import data/seed/positions_template.csv    # apply a positions file
python main.py selftest                  # the test suite
python main.py serve                     # the same layer as a browser tab, on loopback
```

`ingest` exit codes: `0` clean, `2` partial (some instruments failed), `1` nothing stored.
`holdings` exit codes: `0` the book was read or written as asked, `1` the declaration was refused (unknown
name, ambiguous bare name, `--set` without `--qty`), `2` an import where some rows landed and some were
named by line.

### The browser desk

`python main.py serve` starts a stdlib `ThreadingHTTPServer` on `127.0.0.1:8961` and opens one tab in
your existing browser (`--no-browser` suppresses that; `--host`/`--port` override the config). Seven tabs:
**Desk** (counts, coverage, latest run), **Tape** (canvas candles with the quality labels drawn on the
bar and a per-session verdict table), **Book** (the positions you declare, marked from stored tapes),
**Quality**, **Runs**, **Ledger** (the persisted issue rows), **Actions** (the jobs below). Two rules
make it safe to leave open:

- a page load never fetches. Every default read is a query against `data/quant.sqlite3`; the only route
  that asks a vendor is `GET /api/probe`, and the only way to start a network job is to press a button
  on the Actions tab. Offline work uses **Replay the recorded tapes**, which asks the fixture provider
  which symbols it actually holds instead of reading a universe that has ten names with no recordings;
- a job runs the same pipeline entry point as the console. `POST /api/action` accepts only the ten
  names in `web/api.py:ACTIONS`, one at a time behind a lock, and returns the manifest the CLI prints,
  so a tape stored from the tab carries the same verdicts and receipts as one stored from a prompt.

A second `serve` (or a second double-click) is a no-op: the port is already answering, so the launcher
says so and the tab opens the desk that is already running.

To work without touching the real database, relocate the whole tree:

```bash
QP__PATHS__ROOT=/tmp/scratch python main.py ingest --universe NIFTY50 --limit 10
```

`QP__PATHS__ROOT` moves the database, raw archive, processed manifests, features, models and logs
together. This is how the test suite keeps its writes out of `data/`.

### Double-click launch

`Start Quant Platform.bat` is the Windows launcher, and **`Quant Platform.lnk`** on the Desktop points at
it. Double-clicking opens the desk **as a tab in your existing browser**: it asks the app what port it
configured instead of assuming one, probes that port, and only starts a minimized `main.py serve` window
if nothing is answering. If the port is already serving, it opens the tab and starts nothing. It then
waits at the console menu (`b` reopens the tab, `1`-`9` are the commands above, `9` ingests inside
`%TEMP%\quant-scratch` so the real `data/quant.sqlite3` stays untouched). It resolves the interpreter in
order - PATH, `D:\Python312`, your AppData Python, `C:\Windows\py.exe` - and if none exists it says so
plainly instead of looking like an authentication failure. If the desk window starts but the port never
answers, it says so within about ten seconds and points at `data\logs`, rather than opening a tab on a
dead URL. Closing the minimized window is what stops the server. Both branches were run: the cold start is
what put the `python main.py serve --no-browser` window on this machine that answers `127.0.0.1:8961` today,
and the already-serving branch prints `the desk answered on port 8961, opening a tab`, opens one tab in the
existing browser and starts no second server.

## 3. Layout

```
quant_platform/
  main.py                    CLI: 9 commands, each a thin wrapper over a package function
  config/settings.toml       every tunable value; anything but a secret is env-overridable
  .env.example               secret names only — never values
  app/
    config/markets.py        the exchange registry: 5 venues, symbol suffixes, session tz
    config/settings.py       pydantic Settings, QP__SECTION__FIELD overrides, fingerprint
    core/                    ids, time, fs, http client + per-host token bucket, logging, errors
  database/
    schema.sql               13 tables
    db.py                    connect + migrate (WAL, foreign keys, idempotent migrations)
    repository.py            all SQL; no other module writes
  ingestion/
    models.py                Instrument, Bar, BarBatch, Position, UniverseRow, FundamentalFact, enums
    universes.py             seed CSV loading, point-in-time membership
    normalizers.py           provider payload -> Bar
    validators.py            rule engine; labels, never repairs
    holdings.py              the owner's declared book: resolve, parse, mark, total
    providers/               base (capability enum), yahoo, nse_archive, alpha_vantage,
                             fixture, chain (fallback policy), __init__ (registry)
    pipelines/ingest.py      run orchestration, calendar pass, manifests
  web/
    api.py                   one function per route, built on the same pipeline entry points
    server.py                stdlib ThreadingHTTPServer, route table, status-code mapping
    static/index.html        the seven tabs
    static/app.js            fetch + render, hand-drawn canvas candles, no build step
    static/style.css         the desk's own stylesheet, no CDN
  data/
    raw/<provider>/YYYY/MM/DD/<sha24>.json.gz    content-addressed responses
    processed/               one JSON manifest per run
    logs/                    one JSONL per command, named for the command and its start time
    backup/                  a snapshot taken before a repair or a schema migration
    seed/universe.csv        11,483 rows, venues stamped by the SEC
    seed/positions_template.csv  the positions header plus two placeholder names
    quant.sqlite3
  tests/
    unit/                    11 files, 262 tests
    integration/             2 files, 60 tests
    fixtures/                8 recorded vendor payloads + sample_bars.csv
  scripts/build_seed_universes.py   regenerates data/seed/universe.csv from exchange and regulator listings
  scripts/repair_test_writes.py     lists, and on --apply removes, rows a test wrote into the real database
```

51 Python files. `grep -rn --include=*.py "TODO\|placeholder\|NotImplementedError\|FIXME" app database ingestion web main.py scripts`
returns nothing.

`data/` except `data/seed/` is git-ignored, along with every `*.sqlite3*`: the research database carries
vendor bars under their own licences and, from migration 2, the positions their owner declared. Neither
belongs on a remote. `data/seed/` is the part that does — it is reproducible input, not market data.

## 4. Architecture decisions

**Exchange is part of identity, not a column on a security.**
`instrument_id = MARKET:EXCHANGE:SYMBOL` (`IN:NSE:RELIANCE`, `IN:BSE:RELIANCE`, `US:NASDAQ:AAPL`).
A dual-listed company is two instruments with two tapes and one `company_key`, so a quote from one venue
can never silently stand in for the other. `expand_india` emits both rows for a name, interleaved so
`--limit 6` buys three whole companies on both exchanges rather than three half-companies.

**A venue is a fact from an authority, never a default the builder picked.** Because the exchange is inside the
id, guessing it does not produce a missing field but a wrong key that every later join trusts. So the seed
takes an American venue only from the SEC's registrant file, takes the NSE venue from the archive file that is
published per exchange, and leaves a name it cannot place out of the seed by count and by name in the run log.
§8 records what the previous default cost: 343 companies filed under an exchange that does not list them.

**Capability-routed provider chain.** Providers declare `BARS`, `CORPORATE_ACTIONS`, `FUNDAMENTALS`,
`UNIVERSE`, `FX`, `INDICES`; the chain sorts by the configured `provider_order` and asks only the ones that
declare the capability. Three policies are deliberate and tested:
- an empty batch is *not* an answer — the chain moves to the next provider;
- `SymbolNotFound` stops the chain — a wrong venue is not a retryable condition, and asking Alpha Vantage
  about a BSE local code would just be a slower way to be wrong;
- fundamentals degrade to an unanswered outcome, bars raise. A missing P/E must not abort a data run;
  a missing tape must, because "no data" and "zero rows" look identical downstream.

Every refusal is recorded in `ChainOutcome.attempts` and copied into the batch's `meta`, so a run manifest
says who was ruled out and why, not only who answered.

**Validation labels instead of repairing.** A bar that breaks a rule is stored with `quality` = 0 clean /
1 warning / 2 error plus `quality_codes`, and the numbers the user or vendor wrote are preserved untouched.
Silent repair makes a corrupted series indistinguishable from a real one; a flagged row is honest about
itself and stays queryable. Issues are also persisted per run into `data_quality_issue`, so "which sessions
were abnormal and at what severity" is a SQL question, not a grep over logs.

**The trading calendar is learned, not asserted.** `observed_session` counts distinct instruments seen per
exchange-session. A tape going silent is only a gap when ≥3 peers on the same exchange traded that day
(`PEER_MIN = 3`), which yields `MISSING_SESSION`; with fewer peers the platform reports
`UNVERIFIED_CALENDAR` and refuses to declare a holiday it cannot prove. This is the "never fabricate
missing market data" rule applied to calendar inference, where the fabrication would be a *date*, not a price.

**Point-in-time membership.** `universe_member` carries `effective_from`/`effective_to`; removal closes the
row instead of deleting it, and facts carry `available_at`. A Phase 2 backtest can therefore ask who was in
NIFTY50 on a 2023 date and get the 2023 answer, which is the survivorship-bias defence; `available_at` is the
look-ahead defence. Both are schema guarantees now so that later phases cannot forget them.

**Content-addressed raw archive.** Every vendor payload is gzipped under
`data/raw/<provider>/YYYY/MM/DD/<sha[:24]>.json.gz` with a `raw_response` receipt. Re-running an ingest hits
the cache, and any stored bar can be traced back to the exact bytes that produced it. `.env` and secrets are
never archived or logged.

**SQLite + WAL, stdlib driver.** No new dependency, single-file database, concurrent readers during a long
ingest. `database/repository.py` is the only module that touches SQL, which is what makes swapping in
DuckDB/Postgres a Phase-2-local change rather than a rewrite.

**One data layer, two surfaces.** `web/api.py` contains no SQL of its own except the handful of
`COUNT`/`GROUP BY` queries a dashboard needs, and every job it can start is one of the seven names in
`ACTIONS` mapped to the same `ingestion.pipelines.ingest` entry points the CLI calls. `revalidate` and
`rows_for_symbols` were moved *into* the pipeline for exactly that reason: the console and the tab must
not be allowed to disagree about a verdict, so they do not each own a copy. Three consequences are
tested rather than asserted in prose: a fresh machine gets a structured first-run payload instead of a
`StorageError`, an unknown action or a `?days=abc` is a 400 with the message the code raised, and a path
typed into the manual-CSV form is refused if it resolves outside the project root. The server binds
`127.0.0.1` by default and serves the page plus its own JS/CSS from `web/static` - no CDN, no bundler,
no build step - because a research desk that needs an internet package to draw a candle is a Phase 2
problem, not a Phase 1 one.

**Config.** `tomllib` + pydantic with `extra="forbid"` — a typo'd key is an error at startup, not a silently
defaulted value. Env overrides are `QP__<SECTION>__<FIELD>` (and `QP__<FIELD>` at top level). Secrets come
from the environment only and are excluded from `config_fingerprint`, so rotating a key does not look like a
config change in the run ledger. The `[web]` section (`host`, `port`, `open_browser`, `recent_limit`) is
excluded from the fingerprint too, for the same reason: where the desk is served from says nothing about the
data in front of it. Verified — `python main.py status` prints `desk tab : http://127.0.0.1:8961/ answering`
and `fingerprint 68f4696a490c7a13`, and re-running it with `QP__WEB__PORT=9999` changes the URL and nothing
else. `status` also says `not running; python main.py serve` when the port is dead, so the shortcut cannot
open a tab on a server that failed to start without someone noticing.

## 5. Schema

`instrument`, `universe`, `universe_member`, `raw_response`, `bar`, `corporate_action`, `fx_rate`,
`fundamental_fact`, `observed_session`, `ingest_run`, `data_quality_issue`, `holding`, `schema_migration`.

`bar` is keyed on `(instrument_id, interval, session_date)` and holds `quality` + `quality_codes`;
the upsert dedupes within a batch, so the run manifest reports rows that survived, not rows handed in —
a manifest nobody can reconcile against the table is worse than no manifest.

`holding` is keyed on `(instrument_id, account)` and is the only table the platform lets the owner write
into. It carries what they declare — units, average cost, the day it was opened, a note — and nothing the
platform could infer: no position is ever created from a stored tape, and no mark is ever stored beside it.
Migration 2 adds it, so a database built before the book exists is a state the desk reports
(`this database was made before the book existed: press Migrate schema`) rather than a page that 500s,
and a GET never upgrades a file another surface may be holding open.

**How a position is priced** (`ingestion/holdings.py`, and the same numbers on both surfaces):

- the mark is the newest stored **daily close** on or before the as-at day, printed with the provider that
  published it and the verdict the bar carries — a flagged mark shows its rule codes on the row;
- no tape means the row prints `no tape`, contributes nothing to a total, and is named in `excluded`. It is
  never marked at cost, at the last lot, or at another venue's price;
- a base-currency figure needs a stored `fx_rate`: same-currency is 1.0 by definition, otherwise the newest
  pair on or before the mark's session is used, a pair stored only the other way is labelled `inverse`, and
  no pair at all means no base figure and a named exclusion;
- an empty `average_cost` is stored as NULL — "unknown", not "unchanged" — so an import states the position
  as it stands instead of appending a history. Lot-level cost basis is Phase 7's job.

## 6. Providers and credentials

| Provider | Route | Credential | Default |
|---|---|---|---|
| `yahoo` | chart JSON via `curl_cffi(impersonate="chrome")` | none | yes |
| `nse_archive` | NSE/BSE public archive files | none | yes |
| `alpha_vantage` | quotes, overview, FX | `ALPHAVANTAGE_API_KEY` | only if set |
| `fixture` | 8 recorded payloads in `tests/fixtures/` | none | yes (last) |

No key is required for Phase 1. `ALPHAVANTAGE_API_KEY` is read from the environment only, never from
`settings.toml`, and `tests/unit/test_chain.py` scans `ingestion/providers/*.py` for a literal key so the
rule is enforced by a test rather than by promise. `OPENROUTER_API_KEY`/`OPENAI_API_KEY`/`ANTHROPIC_API_KEY`
are declared in `.env.example` now so Phase 5 cannot invent a secret-handling path later.

Rate limits: per-host token bucket, `min_interval_s = 0.25`, `max_attempts = 3`, `backoff_s = 0.8`,
`per_minute = 60`, timeout 20s. `max_instruments = 60` bounds a default run because a free feed survives
60 calls, not 5,000.

Licensing: the exchange archives and vendor chart endpoints are for personal research use. The raw archive
keeps whatever the vendor returned and nothing is redistributed; commercial redistribution rights must be
settled before this data leaves this machine. `python main.py status` prints the unlicensed probe text for
any provider that refuses, rather than paraphrasing it.

## 7. Sample data

- `data/seed/universe.csv` — 11,483 rows built by `scripts/build_seed_universes.py`: IN/NSE 3,199,
  US/NASDAQ 4,613, US/NYSE 3,603, IN/BSE 31, SG/SGX 31, FX 6, tagged by universe (US_LISTED 7,608,
  NSE_LISTED 2,632, SP500 502, NIFTY200 200, NASDAQ100 101, NIFTY100 100, NIFTY50 50, SENSEX 30, STI 30,
  INDICES 10, plus nine sectoral Nifties). **The venue column is the SEC's, not a guess**: the regulator's
  `company_tickers_exchange.json` is the only source that states which US exchange names a ticker, and a
  name it does not place on the NYSE or Nasdaq is left out of the seed by name in the run log (one S&P 500
  constituent, CBOE, is). The previous seed defaulted the whole index to Nasdaq — see §8.
  The full listing is vendored so a later phase can sample *outside* the indices; `ingest` still bounds
  itself with `max_instruments = 60`, and a free relay does not survive 7,608 quote calls.
- `tests/fixtures/yahoo_*.json` — recorded vendor payloads, including a deliberately dirty synthetic tape
  (`yahoo_synth_dirty_bse.json`, three planted rule violations, labelled `synthetic_fixture` in its own meta)
  so the live validation path has an unclean series to judge offline.
- `tests/fixtures/sample_bars.csv` — the editable hand-written tape for `manual`. It contains two pasted
  duplicate sessions and OHLC breaks on purpose. `python main.py manual --file tests/fixtures/sample_bars.csv`
  reports `bars_stored: 36`, `clean_bars: 33`, `flagged_bars: 3`, `issues: 6` — 38 rows in the file, two
  duplicates deduped on the way in, and every flagged session keeps the numbers exactly as written.

Fixture payloads carry `"synthetic_fixture"` in their meta where they are not captures, and the distinction is
printed, not implied.

- `data/seed/positions_template.csv` — the positions-file header and two rows whose instruments are
  deliberately placeholders (`REPLACE-WITH-A-NAME-THE-DESK-HAS`). Importing it unedited stores nothing and
  prints both refusals by line, so the sample teaches the format without smuggling a fake holding into the
  book. `python main.py holdings --import data/seed/positions_template.csv` exits 2 for exactly that reason.

## 8. Tests

```bash
python -m unittest discover -s tests -t .     # 322 tests
python main.py selftest                       # the same suite, ~28s, no network
```

| File | Tests | What it pins down |
|---|---|---|
| `unit/test_core.py` | 27 | symbol normalisation, exchange routing for a session date, secret never enters the fingerprint, `QP__PATHS__ROOT` relocates the tree |
| `unit/test_yahoo_parse.py` | 15 | payload → `Bar`, timezone shift, epoch bounds including the pre-1970 one Windows refuses to convert |
| `unit/test_validators.py` | 32 | every rule, both sides of each threshold |
| `unit/test_universes.py` | 16 | seed load, point-in-time membership |
| `unit/test_repository.py` | 34 | upserts, dedupe, orphan-run reaping, raw receipts land under the configured root, and a migration stamp check that reads only the newest stamp |
| `unit/test_chain.py` | 27 | empty-batch fallthrough, `SymbolNotFound` stop, attempts travel in `meta`, capability routing, probe safety, credentials |
| `unit/test_cli.py` | 30 | command→handler mapping, symbol resolution (`NSE:RELIANCE` constrains, bare `RELIANCE` expands, unknown bare symbol raises), exit codes, `validate` doesn't spend the equity volume rule on a currency, `status` names the desk tab and whether it answers, and the `holdings` command's printed book, refusals and exit codes |
| `unit/test_web_api.py` | 27 | first-run payloads instead of faults, the action whitelist and its refusals, CSV path confinement to the project root, per-route counts reconciled against SQL, and `assertEqual(web verdict, pipeline verdict)` |
| `unit/test_repair_script.py` | 11 | the only code allowed to delete research rows: a live quote stamped on the repair date survives, an older fixture row survives, an instrument goes only with its last candidate bar, the backup is queryable and a second one is refused |
| `unit/test_holdings.py` | 31 | the book's own rules: name→venue resolution, every refusal code, identity / inverse / no-rate FX, a zero-cost book that returns None rather than infinity, an `as_of` window that leaves a position visible but unpriced, and an import that names each bad row by line |
| `unit/test_seed_builder.py` | 12 | the rule that no US row carries a venue the regulator does not state: canned SEC payloads, a CIK that disagrees, the share-class spelling, and a build that refuses to write the seed when the venue file is silent |
| `integration/test_ingest_offline.py` | 24 | end-to-end ingest on recordings, degradation, the learned calendar pass, live validation, manual CSV, `--limit` whole-company interleaving |
| `integration/test_web_server.py` | 36 | a real socket on an ephemeral port: the page and its assets, `../` traversal refused, oversized and malformed bodies, status-code mapping, an offline ingest through `POST /api/action`, the book's read route and its three write actions, a pre-migration database answered as a state rather than a fault, and a canary that fails loudly if some *other* desk answers the port |

Twenty-six defects were found building this layer: thirteen in the pipeline and the script that undoes its
writes, five in the book, three in the US listing, two in the configuration layer, three more by opening
the served page. Every one is fixed in code, not papered over
in fixtures. The thirteen:
the run manifest overstating stored bars, validation verdicts not persisted for live runs, `validate`
dropping instrument type and reporting a false `VOLUME_SPARSE` on a currency pair, `insert_bars` trusting the
batch it was handed, a stale same-process reaper test, and `QP__PATHS__ROOT` being silently re-stamped back to
the install directory — which had been writing test ingests into the real database. The four web-layer ones
are the reason the suite now has a canary: `make_server(host, 0)` read port `0` as "not given" and fell back
to the configured `8961`, so a test joined a desk that was already listening there and wrote its fixtures
into `data/quant.sqlite3`; a failed migration left its connection open and kept the file locked on Windows;
a POST to a GET-only route hung up before reading the declared body, which reaches the browser as a dead
desk rather than the 404 it is; and `?days=abc` came back 404 because `ValueError` was lumped in with
`LookupError`. The repair script that undoes the first of them carried two more: `main()` opened the database
and never closed the handle — `with conn` in `sqlite3` commits, it does not close — and the plan counted
orphan instruments before deleting their bars, so it reported 0 orphans where one was about to be created.
Both are the Windows lock bug again, and both are now tests.

The book added five, and the first of them is the one this platform exists to prevent: `select_holdings`
put the `as_of` bound in the `WHERE` clause, which turned the mark's `LEFT JOIN` into an inner join and
quietly dropped every unpriceable position from the book - a total that omits a holding without naming it.
The bound now sits inside the `MAX()` subquery, and a test asserts the row survives with `no tape` on its
face. Then: a venue-qualified name (`NSE:RELIANCE`) fell through to the bare-symbol search and matched both
Indian venues, so the qualification the owner typed was discarded; the console printed `None` in the source
column of a row it could not price; a test helper named `run` shadowed `unittest.TestCase.run`, so
`setUp` never ran and eleven tests failed with `AttributeError` instead of testing anything; and `migrate`
compared `schema.sql` against *every* stamp, so applying migration 2 - which changes that file by design -
made the drift warning fire on every run for the rest of the database's life. A signal that always fires is
not a signal: the check now reads the newest stamp only, and `unit/test_repository.py` proves both halves by
editing a stamp and demanding the warning name it.

The US listing rebuild found three more, and the first was storing the wrong fact about 343 companies. The
Wikipedia S&P 500 table has no exchange column — it never had one in the revision this builder read — so
`exchange = "NYSE" if pick(record, "Exchange") == "NYSE" else "NASDAQ"` fell through to its default for every
row, and the seed held `US:NASDAQ:MMM` and `US:NASDAQ:BRK-B` for names the New York exchange lists. A guess in
the venue column is worse than a missing one, because it mints an instrument id and everything downstream keys
on it. The SEC's own `company_tickers_exchange.json` is now the only thing that decides an American venue, a
name it does not place on NYSE or Nasdaq is left out and counted in the run log (one constituent: CBOE), and a
CIK that disagrees between the table and the regulator refuses the row rather than inheriting an entity it is
not. Two more came out of the same feed: the index rows spelled share classes `BRK.B`, which the feed 404s
while answering `BRK-B` at $577.78, so the canonical US symbol now carries the vendor's dash and one id per
company instead of two; and 3M's `firstTradeDate` of `-252322200` — 1962-01-02, ordinary
for an old NYSE name — raised `OSError: [Errno 22]` inside `datetime.fromtimestamp` on Windows and killed the
live ingest at the first American row. `from_epoch` now does that arithmetic against the epoch itself, so the
same tape parses on both platforms, and `unit/test_core.py` pins 1962-01-02 while
`unit/test_yahoo_parse.py` pins the same value arriving through the parser and `None` for an unusable one.
Verified end to end against the live feed in a scratch root: `US:NYSE:MMM`, `US:NYSE:BRK-B` and
`US:NASDAQ:AAPL`, 7 sessions each, 21 clean bars, 0 flagged, provenance carrying `"first_trade_date":
"1962-01-02"` — the row that used to crash, written.

The configuration layer had two of its own, and they only bite the operator who trusts the documentation:
`ingest --symbol` advertised space-separated values on an `action="append"` flag, so the exact command its own
help text taught exited with `unrecognized arguments`; and `.env.example` shipped `QP__INGEST__LIMIT=10`, a
field that does not exist, which `Settings.load()` forwarded to a model that forbids extras — so copying the
sample file to `.env` made the platform refuse to start with a pydantic error that never names the key that
was wrong. The override map now refuses an unknown field of a real section by name and lists the fields it
does have, which is what its own docstring always promised, and both example lines are corrected.

Opening the tab found three more, none of them visible from a unit test: a tile that rendered `…` forever
because it read a key the payload never had, the 20-second refresh resetting the instrument the reader had
selected, and 186px of horizontal overflow at 390px width. All three are fixed; the layout is now measured at
zero page overflow on every tab at both 390px and 1280px, with the Book table deliberately scrolling inside
its own card at phone width (835px of columns in a 325px card) rather than widening the page.

## 9. Known limitations

- **Phase 1 is the data layer only.** No features, no ML, no backtester, no portfolio optimiser, no risk
  engine, no paper trading. `app/features`, `research`, `backtest`, `portfolio`, `risk`, `paper` do not
  exist yet. The `web/` package is a *data* desk: it shows what is stored and how sound it is, and prints
  on its header that nothing there is a backtest, a model or an order.
- **The desk is single-user, unauthenticated and loopback-only by design.** It binds `127.0.0.1`, has no
  login, and the Actions tab can start an ingest, so pointing `--host` at a routable address would hand
  write access to whoever can reach it. There is no session, no CSRF token and no queue: jobs are serialised
  behind one lock, and a second browser tab pressing the same button waits rather than interleaving.
  Refresh is a 20-second poll, not a stream, and nothing in the tab ticks like a live quote — a session's
  price is as fresh as the last ingest, which is stated in the tape header.
- **The chart draws intervals it has.** Daily candles only, because daily is what is stored; the canvas is
  hand-drawn so there is no plotting dependency, which also means no zoom/pan/crosshair yet.
- **SG coverage is thin in the seed: 31 rows, and that is the whole list.** SGX publishes its membership
  behind a page that this machine cannot name a stable CSV for, so the builder takes the STI 30 from the
  index table and nothing else. US is 8,216 rows now — the whole NYSE/Nasdaq registrant listing plus the
  index members, every venue stated by the SEC — which makes SG the only market in the seed that is
  index-shaped rather than a listing.
- **The seed builder sends the SEC's default User-Agent, which carries no contact.** SEC fair access asks for
  a company name and an admin contact; set `QP__PROVIDERS__SEC_USER_AGENT` before rebuilding the seed if this
  runs anywhere but this laptop. It is only ever sent by `scripts/build_seed_universes.py`, never by a quote.
- **Hourly history reaches ~730 days.** `lookback_days = 730` is set to that ceiling; asking for 2024 daily
  works, asking for 2024 hourly does not. A feed 422 is refused by name, never blamed on the relay or
  substituted with the demo tape.
- **Corporate actions and fundamentals are best-effort.** Adapters exist and degrade to an unanswered
  outcome; a missing P/E is recorded as missing, never filled by a model.
- **`data/quant.sqlite3` carries rows written before the accounting fixes above, and rows written by a
  test that should never have reached it.** Measured now: 1,029 bars (656 `yahoo`, 373 `fixture`), 34 flagged
  — 25 of them `FUTURE_SESSION` printed from the pre-shift sample CSV, the rest planted defects. Of those
  bars, 1,024 were ingested on 2026-11-17 and 5 (the synthetic BSE tape) on 2026-11-18 by the port-`0` defect
  described in §8. `data_quality_issue` held 0 rows until that run and now holds 22, and `fx_rate` (5 rows)
  and 6 of the 8 `corporate_action` rows came from the same traffic; `ingest_run` went from 5 to 10. Everything
  in that group is reproducible offline from `tests/fixtures` in one click of **Replay the recorded tapes**, and
  none of it is a vendor quote. The `fixture` rows including 271 `IN:NSE:RELIANCE` bars are older damage from
  when `QP__PATHS__ROOT` was being ignored; `python main.py validate` re-labels the bars against the current
  rules and any run from here writes the ledger too. Use a scratch root for clean work.
  `python scripts/repair_test_writes.py` names that 2026-11-18 traffic exactly — 5 bars, 5 FX rows, 6
  corporate actions, 5 runs, the 22 verdicts they wrote and the `IN:BSE:SYNBSE` instrument left behind, 44
  rows, every one of them `provider = 'fixture'` — and changes nothing until `--apply`, which snapshots the
  database with the SQLite backup API first and refuses to run if that snapshot already exists. The dry run
  has been executed here; `--apply` has not, because deleting from the research database is blocked on this
  machine until you run it yourself. Widen `--since` to 2026-11-17 only if you also want the 368 older
  fixture rows and their 5 runs gone, and note that 2 `observed_session` rows are deliberately left in place
  by every run: they assert a market was open, they carry no price, and those dates were real BSE sessions.
  The four manifests that traffic left on disk — `data/processed/run_*-20261118T1557*.json` — are named by
  the same run ids but live in files, so the script reports nothing about them and removes nothing.
- **Scratch artifacts from this session were not deleted** because the cleanup command was refused as
  destructive. They are git-ignored now (`*.sqlite3`, `quant_platform/raw_test/`), so none of them can be
  committed by accident — but they still take disk until removed. Remove by hand: `raw_test/` (one 7-byte gzip from the pre-fix repository test),
  `data/scratch_interleave.sqlite3`, `data/scratch_phase1.sqlite3*`, `data/scratch_manual.sqlite3`, and
  `data/processed/run_ingest-20261117T170321Z-ed039c.json`.
- **No streaming/real-time data.** Daily and intraday snapshots from archives only.
- **The book is a declaration, not a portfolio engine.** One row per `(instrument, account)`: an import or
  a `--set` states the position as it stands and does not append a history. There are no lots, no fees, no
  taxes, no dividend reinvestment, no realised P&L, no order or target-weight machinery, and nothing here
  sizes a position or checks a limit — that is Phase 7's job, and a `holding` row is the input it will want.
  What Phase 1 can verify is units, a declared average cost, the newest stored close, and the verdict that
  bar carries; those four are printed with their sources and nothing else is inferred from them.
- **The real `data/quant.sqlite3` carries the book now.** It was stamped with migration 1 only, so it had no
  `holding` table; `python main.py migrate` applied migration 2 on 2026-11-18 after a snapshot written with
  the SQLite backup API to `data/backup/quant-pre-migration2-20261118T170116Z.sqlite3`. Measured on that
  database: `schema_migration` = `[1, 2]`, 13 tables including `holding` (0 rows), and nothing else moved —
  18 instruments, 1,029 bars, 10 runs, 22 issues, 5 `fx_rate`, 8 `corporate_action`. A read still never
  upgrades a file another surface may be holding open: the desk's `GET /api/holdings` reports the pre-book
  state and the Migrate button (or any console command) writes it. The snapshot is not a habit to keep —
  it exists because a schema change and a data repair were approved in the same breath.
- Currency handling stores rates (`fx_rate`), and the book converts at reporting time from those rows only:
  same-currency is 1.0, a pair held the other way is labelled `inverse`, and with no pair the position is
  excluded from the base-currency total and named. Storage stays unconverted; a rate nobody has published is
  never manufactured, which is what Phase 3's fuller reporting layer will have to keep true.

## 10. Remaining tasks before Phase 2 can start cleanly

1. US is rebuilt: `data/seed/universe.csv` carries 8,216 American rows with the SEC stating every venue, and
   `unit/test_seed_builder.py` refuses a build that guesses. Two things are still open here. SG/SGX needs a
   listing source — the builder has only the STI table, so 31 rows is the whole market. And the research
   database has not seen the new names: `universe_member` still holds what the last ingest touched, because
   a listing is not a quote and 7,608 symbols must not be fired at a free relay to make a table look full.
   A bounded `python main.py ingest --universe US_LISTED --limit 60` (or any slice the next phase actually
   needs) is the honest way to fill it.
2. Corporate-action coverage for BSE — the adapter is written, the archive route for it is unverified.
3. ~~Decide the base-currency conversion point~~ — decided: storage keeps the quote in its own currency and
   conversion happens at reporting time from `fx_rate` rows only (§5, §9). What remains is the same rule for
   the rest of the desk: `web/api.py`'s tape and overview still print store-currency figures, so a book in
   INR and a SGD tape are not yet additive on one screen. Phase 3's job.
4. Feature engineering on the validated `bar` table; the `quality` column is the filter that keeps
   mis-measured features out of Phase 2.
5. Declare the positions. `data/quant.sqlite3` now has a `holding` table and zero rows: the platform will
   mark, convert, exclude and name whatever it is told, and will never invent a single row to look useful.
   Either `python main.py holdings --set NSE:RELIANCE --qty 25 --cost 1240.50`, or the Book tab's form, or
   edit `data/seed/positions_template.csv`'s placeholder rows into real ones and press **Import positions**.
6. Run `python scripts/repair_test_writes.py` and then the same line with `--apply` (§9). The candidates are
   listed, bounded to `provider = 'fixture'`, backed up and covered by `unit/test_repair_script.py`; the
   removal itself restores Phase 1's numbers and is reversible from the snapshot it writes first.
7. The served desk covers Phase 1's surface only: no authentication, no per-user view, no intraday tape.
   The Book tab is the desk's first write path that is about the owner rather than the feed, and it stays a
   declaration: one row per `(instrument, account)`, average cost, no lots, no fees, no realised P&L. Phase 7
   has to widen the table (a `lot` child keyed by `holding_id`, opening a `holding` row per purchase session)
   before any tax or FIFO statement can be honest; Phase 2's backtest tab should call the same `web/api.py`
   shape rather than invent a second one.
8. A desk started before the web fixes is still listening on `127.0.0.1:8961` (this machine could not stop
   it), so the tab is serving the pre-fix pages — and those pages have no Book tab at all. Close the
   minimized "Quant Platform desk" window and double-click `Start Quant Platform.bat` again — or the port
   will keep answering from the old process, because Windows lets a second bind succeed on an already-used
   port (§8).

---

Config reference: `config/settings.toml` is commented and every key is env-overridable.
Secrets: `.env` (git-ignored) is loaded by `Settings.load()`; environment variables win.
