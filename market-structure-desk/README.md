# Structure Desk

A zero-build web app for reading market structure the way it is taught: swing structure (higher
highs / higher lows versus lower highs / lower lows), close-weighted pivots, and volume confirmation
as a gate rather than a decoration. One page, three markets (India, United States, Singapore), plus
the major world indices, driven by live quotes.

It is used as a live class demo, so it is designed to be started by double-clicking a file, to open as
an ordinary browser tab, and to say plainly when a number is not available instead of inventing one.

---

## What it does

### Desk tab — one instrument at a time
- Canvas chart: candles, hollow candles, OHLC bars, Heikin Ashi, area, line, candles + line.
- Swing labelling on the tape: filled triangle = close-backed swing (this is what drives the trend
  label), hollow marker = wick-only probe (a level, never a trend leg), filled arrow =
  volume-confirmed acceptance, outline + `?` = unconfirmed break.
- Toggle overlays: volume, structure labels, doji markers, hammer markers, swing levels, trendlines,
  Fib retracement, log scale, close-weighted pivots.
- Studies (`js/indicators.js`): SMA 20/50, EMA 9/200, Bollinger, ATR band as overlays; RSI 14,
  MACD 12/26/9, Stochastics as panes. Two panes is the cap on this canvas. Studies are descriptive —
  an oscillator never overrides the structure gate, and warm-up bars stay blank rather than faked.
- Verdict card: one-line read, a score out of 100, and Buy / Hold / Sell with the weighted evidence
  behind it. Signals list, event log, "unconfirmed / not tradeable" list, structure ladder, levels and
  readouts, and a data-quality panel that says which relay answered and how fresh the tape is.
- Bar replay: step backwards and forwards through history, re-running the whole engine on the truncated
  tape, so a signal can be shown exactly as it looked when it printed.
- Alerts: price above/below, or structure breakout/breakdown. Up to 20 armed at once, in-app toasts
  plus optional desktop notifications.
- Snapshot PNG, event-log CSV.
- Manual override: paste `date,open,high,low,close,volume` lines or load a CSV file, or press
  **Demo series** for a deterministic synthetic tape.

### Watchlist tab — many instruments at once
Three seeded lists — United States (8 names), India (7), Singapore (6) — each row a mini chart plus
price, change, RVOL, verdict pill, score and signals. Type tickers (comma or space separated) to add
rows, reorder or delete them, reload a single row or the whole list, and turn auto-refresh off while
talking. Rows are read by the same engine as the Desk.

### Scan tab — the same engine across every list
Ranks every name on all three watchlists by a weighted score out of ten: structure 3, trendline 2.5,
volume-confirmed break 2, reward-risk 1.5, flow 1. RSI and MACD are context and filters, never part of
the score. Filters by list, by action, by technical condition, by doji state and by hammer state; a
starred Hold means the evidence is missing, not that the tape is neutral. Each row carries that name's
live doji plan and its hammer plan — buy above / sell below / stop, which side the stop belongs to, and
whether the level is still armed or already resolved.
Click any row for the full evidence ledger and the projection over the next N bars.

### Doji levels — the three numbers per stock
A doji is a bar whose body is a rounding error against its own range: both sides pushed and neither
held. That is indecision, not a signal, so every print gets a trend label and three actionable
numbers.

- Detection: `|close − open| ≤ dojiBody × the bar's own range` (default 12%, Settings → Doji
  detection), and the range must be at least `dojiRange × ATR` (default 0.35×) — a doji inside a
  bar that never travelled is quiet tape, and it is counted separately as "N quiet". Bars still
  inside the ATR and pivot warm-up are left out rather than read.
- Shape from shadow geometry: dragonfly (long lower shadow), gravestone (long upper shadow),
  long-legged (both shadows over a full ATR bar), cross otherwise.
- Trend label uses `scoreStructure` on the tape **as it stood at that bar**, with only the swings
  that had already confirmed by then (`pivot.i + pivotWidth ≤ bar`). So an uptrend doji and a
  downtrend doji can never be handed the same plan, and no future bar leaks into the label.
- The numbers: **buy above** = doji high + `breakMargin × ATR`, **sell below** = doji low −
  `breakMargin × ATR` (same margin every level break in this app is judged on), and a **stop** at
  the nearer of the doji's own extreme or the closest confirmed swing on that side — with the same
  two distance rules as the trade plan: a level hugging the entry widens to 1.5× ATR. A doji in an
  uptrend is a long plan (stop below the buy trigger); a doji in a downtrend is a short plan (stop
  above the sell trigger); a doji in no trend prints both and leans on neither.
- Resolution: a later *close* beyond the trigger is the first half of a signal, `sustainBars`
  consecutive closes the second, and volume the third. Until all three, the level is either **armed**
  (still unset — the only state with a live plan, drawn with dashed rails out to the axis) or an
  observation ("accepted above, quietly").
- Where it shows: the Scan column `Doji · buy / sell / stop` with a filter for
  `Has a doji / Armed — level unset / Uptrend doji / Downtrend doji / No doji`, the Desk rail card,
  the **Doji levels** ledger (CSV + Copy), the `levels & readouts` panel when a doji is armed, and
  diamond markers on the chart tinted by trend.

### Hammer prints — the reversal book
A hammer is the opposite observation to a doji: one side pushed hard and the other side gave it all
back, so the bar's body is small but its shadow is not. The shape alone is not a signal — a long lower
shadow in a decline is capitulation, the same shape in a rise is a warning — so **the trend at that bar
names it**, and the name picks the side.

- Shape test: body ≤ `hammerBody` × the bar's own range (default 34%, Settings → Hammer detection),
  the dominant shadow ≥ `hammerShadow` × the body (default 2×), the far shadow no larger than the body,
  and the range ≥ `hammerRange` × ATR (default 0.70×) so a thimble bar cannot qualify. A bar with no
  body at all stays in the doji book: the two gates are `body ≤ dojiBody × range` and
  `dojiBody × range < body ≤ hammerBody × range`, which is why no bar is ever priced twice.
- Names: lower shadow in a downtrend is a **Hammer** (long), the same bar in an uptrend is a
  **Hanging man** (short); upper shadow in a downtrend is an **Inverted hammer** (long), in an uptrend
  a **Shooting star** (short). Outside a trend the print is kept and called `Hammer-shaped bar` /
  `Star-shaped bar` with `no trend to reverse`, because a shape with nothing to reverse is not a trade.
- Levels, stops and targets use the same arithmetic as the doji book, so the three numbers are
  comparable across the two. The shadow itself is graded: `atEdge` says whether it reached a confirmed
  swing (a test of support) or landed mid-range (a wick into empty space).
- Verdict, kept for every print rather than only the winners: **reversed** when a later close breaks the
  level on the side the print implied — volume-accepted when RVOL clears the threshold, otherwise a
  quiet close-through; **failed** when the first break goes the other way; **unsettled** while neither
  extreme is taken, which is the armed state. Follow-through is the Dow-theory half: a bullish print
  needs a confirmed *higher low* after it, a bearish one a *lower high*, and the column says "not yet"
  rather than inventing a swing.
- Where it shows: the Scan column `Hammer · buy / sell / stop` with a filter for `Has a print / Armed /
  Bullish / Bearish / Reversal confirmed / Failed / No print`, each cell carrying the window's hit rate
  (`N held / M failed`), the Desk rail card, the **Hammer prints** ledger (CSV + Copy), the
  `levels & readouts` panel for the armed print and the last confirmed reversal, and chart markers on the
  shadow side — filled when the reversal held, outlined while armed, crossed with an × when it failed.
- **Every pattern suggestion names its candle.** The engine stamps `date`, `hit.date`, `follow.date` and
  `book.follow.date` on each print, formatted in the tape's own granularity and timezone (`29 Jan 2026` on
  a daily series, `30 Oct 14:04` on an intraday one), so a row can be lined up against the chart instead of
  only reading "N bars ago" — which stays true of a stale tape until the moment the tape grows. Scan cells
  and ledgers, the Desk rail cards, both ledgers' status columns, the CSV exports (`bar_date`,
  `status_bar_date`, `book_next_candle_date`) and the Holdings class-book line all quote that one date.

### Trends tab — a 3…10 day candle read on every name in the book
One row per holding, eight chips per row: the last 3, 4, 5, 6, 7, 8, 9 and 10 **daily** bars of that
name, each classified on its own. It answers "what is the short-term trend of everything I own" without
opening the Desk eight times, and it is the one tab that reads the tape as candles rather than as
swing structure — the engine's own swing state on the same slice is used as corroboration, not as the
verdict.

- **The scale is the name's own noise.** A window's footprint is `ATR(14) × √n` — the displacement the
  same instrument produces by chance over n bars, since a random walk's spread grows with the root of
  its steps. `drift = (close_n − close_1) / (ATR·√n)` is therefore dimensionless and comparable across
  ₹1,180 and $204 names, and `drift ≈ 0.9` is "this is more than a coin toss could have arranged".
- **Path efficiency** `er = |net| / Σ|Δclose|` separates the destination from the route: 1.00 is a window
  that never stepped back, 0.30 is the same net arrived at through churn. A chip says which one it was.
- **Classes** (code, and what the chip is coloured by): `UP` / `UP~` up-but-churned / `REVUP` reversal
  up, and their `DOWN` / `DOWN~` / `REVDN` mirrors; `RNG` range, `EXP` expanding (wide as a book, netted
  nowhere — both extremes took liquidity and neither held), `COIL` coiled (contracting, energy building).
  Unreadables are classes too, never a blank or a neutral: `NO RNG` flat tape (every bar the same price),
  `—` too few bars, and a bare `—` when no daily tape has been read for the name at all.
- **Thresholds** (`TUNE` in `js/trend.js`): `dir 0.9` and `dirMid 0.55 + cleanEr 0.6` carry a direction,
  `dirSwing 0.45` lets the window's own higher-highs/higher-lows sequence carry it when the drift alone is
  modest, `er 0.45` decides whether the route was clean, `rev1 0.5 / rev2 0.7` measure the two legs of a
  reversal against their own `√steps·ATR`, `wide 1.5` and `tight 0.62` compare the window's width to its
  footprint. They are all stated in units of the random-walk footprint (per-step σ ≈ 0.65·ATR), which is
  why one number can serve every instrument on the tab.
- **Term structure** counts the eight windows instead of averaging them — `2 up · 5 down · 1 without
  direction`, or `turning down: 3–5d up inside an 8–10d decline` when the short windows have gone against
  the long ones. **Longest clean read** names the widest window that reached a direction without churn;
  when no window does, the cell reports the biggest mover and how far under the noise floor it sits
  ("no window at trend scale · biggest is 3d at 0.34× noise"), because that is what separates a flat book
  from a choppy one — and it is deliberately not a second copy of the term-structure sentence.
- **Relay discipline.** Opening the tab reads the book by itself — one request per holding, two at a
  time — so it never presents a wall of "no tape" that looks like a dead feed. `Read again` is the only
  thing that re-requests, `Stop` finishes the tapes already in flight. A daily tape another tab already
  holds is adopted instead of fetched — but only when it actually covers the range this tab asked for
  (`covers()` compares trading days behind `1d|5d` … `1d|5y`), so a 5-day tape can never be labelled a
  3-month one. The status line says how many names were read, at what clock, on what window.
- **Every chip is checkable.** Its tooltip is the arithmetic in words; a row click opens the ledger —
  window, bar dates, net %, drift against the footprint, efficiency, bullish candles, close quality,
  close inside the range, width against the footprint, volume versus the prior 20 bars, ATR, the swing
  state and the class. `Export CSV` writes all of it (53 columns) so an exported "Up" can be re-checked
  next week without trusting the label. Sort by any column, filter to names with at least one direction.
- A window whose newest bar is still open is marked `*` and its sentence says the leg is not finished.

Measured at 1280x800 / 390x844: 12 cells in a row against 9 (a phone keeps the symbol and all eight
window chips and drops Last, term structure and longest clean read — the ledger a row tap opens reprints
them), 34px chips at 9.5px type against full-width 8px, 34px rows, and `scrollWidth === clientWidth` at
both widths.

### Books tab — fundamentals
Load statements for a whole watch list (one request per company, cached for a week), read sales and
profit, quarterly sales, ratios, and the peers on your own basket. A screener takes plain-language
queries such as `roe > 15 and debt to equity < 1 and avg roce 5years > 12`, can explain itself, save
presets, and export CSV. Private analysis notes and manual entries live on this machine.

### Ticker input — how a name becomes a chart
- Suggestions drop down as you type, from the vendored NSE listing file, everything this machine has
  already quoted, and the major indices.
- Exchange words work: `NSE:RELIANCE`, `BSE:CROPSTER`, `reliance.nse`, `^NSEI`, `500325`.
- A bare name is tried across NSE, BSE and the plain symbol, and the match that answered is remembered,
  so the second load costs one request.
- Indices answer to the names used out loud — `NIFTY`, `SENSEX`, `BANKNIFTY`, `NIFTY IT`, `SPX`,
  `NASDAQ`, `DOW JONES`, `NIKKEI`, `HANG SENG`, `STI` — and reach their own series before any scrip
  guess is tried. Names that a listed company actually owns (`DOW`, `AUTO`, `CNX`) are deliberately not
  treated as indices.
- The Market row under the toolbar loads an index tape in one click; the lit chip tracks the tape on
  screen, not the text in the box.

---

## Setup

Nothing to install, no build step, no package.json, no API key.

**Requirement:** any modern browser. Node.js is optional (only for the bundled static server and the
helper scripts).

### Option 1 — double-click the launcher (Windows)
```
market-structure-desk\Start Structure Desk.bat
```
It starts `tools/serve.js` on port 8931 and opens `http://127.0.0.1:8931/`. Leave the minimized
"Structure Desk server" window open while you use the desk; closing it stops the feed and the desk's own
quote relay, and reads fall back to the public relays. A second
double-click is harmless — the server exits quietly if the port is taken and the browser just opens the
instance that is running. If Node is not on `PATH` the launcher falls back to opening `index.html` from
disk.

To use a different port:
```
set SD_PORT=8941
Start Structure Desk.bat
```

### Option 2 — run the server by hand
```
cd market-structure-desk
node tools/serve.js 8931
```
Open `http://127.0.0.1:8931/`. `node tools/serve.js [port] [rootDir]` — passing the repository root as
`rootDir` serves the lecture decks too.

The same process is the desk's first-choice quote relay (`GET /proxy?url=…`, Yahoo quote hosts only,
loopback only). **A copy that has been running since before the relay existed does not have the route** —
close its window, run the command again, and the `feed:` chip changes from a public relay name to `desk`.

### Option 3 — open the file directly
Double-click `index.html`. The chart tools, the offline listing file and pasted OHLCV all work; live
quotes first try the desk relay at `http://127.0.0.1:8931/proxy` — if that server is running, `file://`
reads behave exactly like a served page — and otherwise fall back to the public CORS relays, which
behave better from an `http://` origin.

### Optional — refresh the Indian listing universe
The suggestion dropdown is seeded from `data/nse-listed.csv`, which ships inside the app:
```
node tools/refresh-tickers.js
```
It pulls NSE's own equity file and validates it before replacing the copy on disk. US and Singapore
universes are learned from the search endpoint at run time instead; there is no bulk file for them
without a crumb.

---

## How to use it

1. Start the desk, then pick an instrument in the ticker box. `AAPL`, `RELIANCE`, `NIFTY`, `TATACHEM`,
   `D05.SI` all work; the dropdown fills in the exchange suffix so you do not have to know it.
2. Pick a window from the timeline bar — **Intraday** (1m to 90m), **Swing** (1h · 3M up to 1D · 6M),
   **Position** (1Y, 5W, 10M, Max) — or use the **Session window** group: `Today 1h`, `Yest 1h`, `3d 1h`,
   `5d 1h`, `10d 1h` load hourly candles over that run of days in one click, and the two date boxes under
   them are the same window typed by hand. One date is that day alone (leave the end blank — the label
   says so); two are a continuous run, and a reversed pair is swapped rather than refused. **Context**
   prepends whole days *before* the first date, because the swing, doji and hammer labels need a trend
   behind the opening candle — a Friday on its own is seven bars and the engine has nothing to compare
   them with. **Back to live** returns to the auto-refreshing tape, and a chosen window survives a reload
   so an afternoon of candles is not lost by refreshing.
3. Two things can come back empty and they are reported differently. A window the venue never traded
   says which one it was: a Sunday prints `no bars returned for 2026-11-01 (a Sunday) — the venue traded
   nothing in it`, and the advice points at the two date boxes, not at the relay. `Today`/`Yest` step back
   over a weekend on their own and toast the date they actually loaded. There is no holiday list on this
   machine, so a holiday is reported as an empty window rather than guessed at. A date older than the
   interval's memory is refused before it is asked for — measured against this feed, 1m holds 30 days,
   5m–30m and 90m hold 60, hourly holds 730, and daily/weekly/monthly reach year 2000. So January 2024
   at `1 hour` prints `hourly candles reach back only to 2024-11-04 (730 days on this feed) … Read those
   dates as 1d, 1wk, 1mo`, and the same dates at `1 day` load straight away. The date boxes carry that
   floor as a minimum, the line under **Session window** names it for the interval you picked, and a run
   that only *starts* too early is clipped to the part the feed still has, with the window label reading
   `· tape starts 2024-11-04`. A refusal never loads the demo tape — a date you can fix is not a reason
   to paint synthetic candles.
4. Read the right-hand rail: the verdict and its score, the confirmed signals, the event log, and the
   unconfirmed list. Hover the chart for a crosshair and bar readout; click a bar to focus it.
5. For a class point, press **Replay** and step bar by bar, or use the Market chips to put NIFTY beside
   the scrip being discussed. Replay needs 45 bars, so an hourly window of one session cannot start it —
   add Context above, or replay a 10-day or longer tape.
6. Add the names you follow on the Watchlist tab, then press **Scan every list** on the Scan tab when
   you want them ranked. Use **Refresh all** on the Watchlist to refill the tape first.
7. Put what you actually own on the Holdings tab — quantity, cost, market. Costs can be filled from a
   live quote, and a foreign leg converts to INR only at a real `CURINR=X` rate or one you type. Then
   open **Trends** and press **Read the book** for the 3…10 day candle class of every name in it.
8. On the Books tab choose a scope and press **Load books**. Load a list once and read it all day —
   each company is one request, cached for a week.
9. **Settings** (top right) exposes the engine dials: pivot width, close weight, swing lookback, ATR
   period, RVOL threshold, sustained bars, minimum break margin as a multiple of ATR, and the switch
   that refuses to emit a signal without volume confirmation. Feed settings cover poll and tick
   intervals, the quote base URL, the CORS proxy template and the failover chain, and there are buttons
   to forget remembered ticker matches and to reset defaults.

Every setting, list, note and alert is saved in this browser's `localStorage` under the `sd:` prefix and
stays on the machine. Nothing is uploaded.

---

## Layout

```
index.html                     the whole page
css/app.css                    one stylesheet
js/util.js                     storage, formatting, DOM helpers, toasts
js/data.js                     symbols, venues, index aliases, relay chain, chart parsing
js/tickers.js                  ticker directory, suggestion ranking, dropdown
js/analysis.js                 swing detection, structure labels, signals, scoring
js/indicators.js               SMA / EMA / RSI / MACD / Bollinger / Stoch / ATR / Fibonacci
js/chart.js                    canvas renderer, panes, replay drawing
js/draw.js                     drawing tools: geometry in data space, hit-testing, serialisation
js/sim.js                      trade simulator over a replayed tape
js/watchlist.js                multi-name lists and mini charts
js/scanner.js                  cross-list ranking and evidence ledger
js/screen.js                   Chartink-style condition screener: parse, evaluate, queue, ledger
js/fundamentals.js             statements, ratios, screener query engine, exports
js/books.js                    Books view
js/holdings.js                 the holdings book: multi-currency positions, FX, cost, engine reads
js/trend.js                    the 3…10 day window classifier, its queue and its table
js/ui.js                       wiring, timeline, live polling, alerts, settings
data/nse-listed.csv            2,618 NSE listings, vendored (offline universe for suggestions)
tools/serve.js                 optional local static server, and the desk's first-choice quote relay
tools/refresh-tickers.js       re-download the NSE listing file
test/                          headless harnesses, see below
```

Globals are hung off `window.SD` — `SD.U`, `SD.Data`, `SD.Tickers`, `SD.Analysis`, `SD.Ind`,
`SD.Chart`, `SD.Draw`, `SD.Sim`, `SD.Watch`, `SD.Scan`, `SD.Screen`, `SD.Fund`, `SD.Books`,
`SD.Holdings`, `SD.Trend` — loaded as plain scripts, in that order.

### Fitting more on one screen

The desk is built to be read while you talk over it, so the chrome is measured, not estimated. Two
rules the CSS now depends on:

- **A grid `auto` track is sized to the *max-content* of anything spanning it.** The status chip and
  the quote strip used to be two header cells of their own; their combined 1,400px inflated the brand
  and tab columns until the ticker box was pinned at its minimum. They now share one `.hdr-line`
  flex wrapper that spans the whole row, so the topbar holds at 94px on a 1,280px desktop and 190px
  on a 390px phone.
- **The `1fr` body row has to belong to the scrolling view, not the footer.** Every tab except the
  Desk is a single `<main>` between header and disclaimer, so the default row template is
  `auto 1fr auto auto` and only `body[data-view="desk"]` asks for five rows. When Holdings landed in
  an `auto` row, the `1fr` went to the disclaimer band, which grew from 26px to 117px and covered the
  bottom of the book.

Toolbars put their label inline to the left of the control (`.watch-fld` is a row, at every width)
and selects/buttons keep 27px of height so they stay tappable. Long explanatory prose — the score
weights on Scan, the relay budget on Screen, the bulk-paste box and the currency legs on Holdings —
is a `<details>` fold whose summary line states every figure the body explains; nothing is hidden
that the summary does not name. Values that must truncate (the instrument name, the session line)
carry the full string on a `title` tooltip.

Measured at 1280x800 / 390x844: topbar 94 / 190, Desk timeline 78, Watch bar 77, Scan bar 146 once
a run has reported (it grows by ~20px when the status line wraps and by ~65px with the score note
open), Screen bar 160, Books bar 49, Holdings entry 146, Trends bar 143, footer 26 / 62, and the Holdings
ledger shows 6 rows on a desktop against 11 on a phone. `scrollWidth === clientWidth` on every tab at both
widths.

---

## Data, and what is deliberately not claimed

- Quotes come from Yahoo's public chart and search endpoints. A browser cannot call them directly (no
  `Access-Control-Allow-Origin`), so every request walks a failover chain — and the first path on that
  chain is **this machine's own server**. `tools/serve.js` answers `GET /proxy?url=<yahoo endpoint>` for
  the two Yahoo quote hosts and nothing else, listens on `127.0.0.1` only, gives two tabs that ask for
  the same tape in the same instant one upstream call, and cuts a stuck fetch at 9 s. Serve the page
  from it (launcher or `node tools/serve.js 8931`) and the `feed:` chip reads **desk**. A server started
  before this existed has no `/proxy` route. A `404` on the route is ambiguous — it is either the missing
  route or Yahoo failing one symbol through a working route — so the desk settles it by asking its own
  server for `/proxy` with no `url`: `400` means the relay is there (that symbol simply does not exist,
  and the route is not rested), `404` or no answer at all means it is not, and the report then names the
  restart.
- Public relays are the fallback — for a desk opened straight from `file://`, or a server that is not
  running. They share one quota between everyone on the internet, so a path that returns `429` rests for
  90 s and a path that times out or refuses rests for 25 s; a 30-name scan stops re-paying for a noisy
  neighbour instead of failing on every name. If every path is resting the chain is walked anyway rather
  than reporting no data, and a relay that answers HTML for JSON is treated as a venue miss, not a dead
  relay, so it stays in rotation. Keep the price tick at 5 seconds and avoid scanning while a tick is
  due. The status line and the data-quality card say which path answered and how old the tape is.
  The base URL and proxy template stay editable in Settings — a hand-typed proxy is put *behind* the
  desk's own route, not in front of it.
- Each path gets its own share of the 22 s request budget rather than the full timeout, so one relay that
  hangs cannot starve the five behind it. A failure report says how many paths were walked, which are
  resting, and which ran out of budget.
- If every relay fails, the Desk falls back to a synthetic tape and says so — the label reads **Demo
  tape**, and the status bar and toast both announce it. A demo tape is never presented as a quote.
- Statement lines the free feed does not carry — promoter holding, pledges, face value where missing —
  ship **empty**, with "hide empty rows" on by default. Cross-currency P/E, P/BV, EV and dividend yield
  are withheld rather than computed from mixed-currency inputs.
- A company name is only printed where this machine has actually seen one. An empty label is honest; an
  invented one ends up in a lecture.

---

## Tests

Headless, no dependencies, no network:

```
node test/ticker-harness.js        # directory, suggestion ranking, aliases, hygiene    (86)
node test/symbol-harness.js        # symbol shapes, candidate chain, venue labelling     (73)
node test/engine-harness.js        # swings, signals, scoring, doji + hammer books     (298)
node test/indicator-harness.js     # indicator maths against hand-computed values        (41)
node test/fund-harness.js          # statements, ratios, screener parser                (109)
node test/draw-harness.js          # drawing geometry, hit-tests, anchors, serialising  (149)
node test/sim-harness.js           # replay accounting, brackets, scaling, fees         (192)
node test/screen-harness.js        # condition parsing, precedence, warm-up, crosses    (196)
node test/holdings-harness.js      # book arithmetic, FX legs, cost autofill            (121)
node test/trend-harness.js         # every class the 3…10 day window can print          (124)
node test/relay-harness.js         # chain order, rested relays, budget split, desk probe, session windows, interval reach (109)
node test/icons-harness.js         # every glyph asked for exists; panels, slots, ids and the date-box floor agree (98)
```

1,600 assertions, all expected to pass. The icons file also holds the three rules that live verification
taught: a glyph button rewrites its words through `.ic-txt` or `aria-label`, never through its own
`textContent` (that deleted the play button's `<svg>`), `swapIc()` accepts either the slot or the button
that owns it (that left the chart-type lead frozen on candles), and a Trends chip breaks its phrase on a
phone rather than clipping "Rever…". The holdings, trend and relay
files hold the failure-wording rules: a chip on another tab prices itself from the tape that tab is
really holding, a Trends read stops the queue when the relays throttle instead of printing the same fault
on all six holdings, and the status line accuses the desk of having no `/proxy` relay only after a
no-argument `GET /proxy` proves it absent — a `404` for one symbol Yahoo does not list travels through the
same working route and must not bench it (that misread pushed all six holdings onto the shared public
relays and printed a restart command beside a clean 6-of-6 read). The relay file fixes the reach rules the
same way: the reason in a `422` body is read instead of discarded, a feed that speaks about the request
stops the chain after the path that answered, a window wholly older than the interval's memory is refused
without spending a request, a run that only *starts* too early is clipped and labelled with the date the
tape really begins, and the floor keeps one day of margin because `period1` exactly 730 days back is
refused while 729 answers. `node test/feed-smoke.js [SYMBOL...]` is the
optional network smoke test — it reaches the live feed, so run it only when you want to prove routing.

Canvas layers cannot be asserted from Node, so two geometry proofs are opened in a browser tab:
`test/doji-geometry-proof.html` and `test/hammer-geometry-proof.html`. Each builds a synthetic tape (no
network, no live repaint), renders it with its layer on and then off, diffs the two frames, and checks
every stray pixel against the renderer's own `xFor/yFor` — so a marker is proven to sit on its own bar
at its own price, the draw window is proven to hide the older prints, a reversal is proven to be drawn
filled and an armed print only outlined, a failed print's × is proven to reach corners a triangle
cannot, and the armed bracket's dashed rails are proven to run out to the axis.

For layout work the app is rendered inside a 390 px iframe and the DOM is measured, because the phone
checks cannot be made by resizing the browser window.

---

## Troubleshooting

| Symptom | What it means |
| --- | --- |
| `no relay returned data (N of 7 paths failed…)` | Nothing on the chain answered. The report names what failed, what is resting after a `429` or a timeout, and what ran out of budget. The desk only calls its own relay missing when `/proxy` with no `url` answers `404` or nothing at all — a `404` for one symbol means Yahoo does not list it, and the route keeps its place in the chain. If `feed:` is not **desk**, restart `tools/serve.js`. |
| `429` in the console, tape goes stale | A public relay is rate limiting. That path now rests for 90 s instead of being retried on every name; serve the desk from `tools/serve.js` so quotes do not depend on a shared quota. |
| `feed:` reads **desk** | Quotes are coming from this machine's own relay (`tools/serve.js`), which has no shared quota. Nothing to do. |
| Status reads `Demo tape` | No relay answered. Structure tools still work; the prices are synthetic. |
| A ticker will not load | Try it with its venue: `CROPSTER.BO`, `RELIANCE.NS`, `^NSEI`. Settings → *Forget remembered ticker matches* clears a wrong match the desk cached. |
| `hourly candles reach back only to …, so 2024-01-02 → 2024-01-31 … is older than the tape exists` | Not a fault. This feed keeps 1m for 30 days, 5m–30m and 90m for 60 days, hourly for 730 days, and daily/weekly/monthly back to year 2000 — measured through the relay, 2026-11-03. Switch the interval in the Session window to `1 day`; the refusal always names an interval that can serve the dates. The line under **Session window** prints this floor for whichever interval is selected, so the boxes refuse an unreachable date before it is asked for. A long window that merely *starts* too early is not refused: the desk clips the head, loads what exists, and the window label reads `· tape starts <date>`. |
| `no bars returned for 2026-11-01 (a Sunday) — the venue traded nothing in it` | The symbol and the feed are fine; that span has no session. Weekends and exchange holidays print no tape, and there is no holiday list on this machine to step over, so the desk names the window instead of guessing a trading day. |
| Port 8931 already in use | Another copy is running — open `http://127.0.0.1:8931/`, or `set SD_PORT=8941` and relaunch. |
| Lists, notes or settings need clearing | Delete the `sd:*` keys in the browser's `localStorage` for this origin. `file://` and `http://127.0.0.1:8931` are different origins and keep separate copies. |
| Live quotes fail from `file://` | Use the launcher or `node tools/serve.js` so the page runs on an `http://` origin. |
