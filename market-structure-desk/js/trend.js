/* Structure Desk — Trends: the candle read over rolling windows of 3…10 daily bars, one row per
   holding.

   Why this tab does not reuse the Desk's swing engine: scoreStructure() needs two close-backed
   swings on each side before it will name a trend, and a 3-bar window can never contain them —
   every short window would print "insufficient". So each window here is judged on its own candles:
   displacement, path efficiency, body direction, close position and range, all scaled by the tape's
   own daily ATR. A 1% day on a quiet large-cap and a 6% day on a small-cap then mean the same thing,
   because each is measured against the movement that name makes by itself.

   Nothing is invented: a name with no tape says "no tape", a tape shorter than the window says
   "too few bars", and a stale tape with no range at all says "flat tape" instead of "neutral". */
SD.Trend = (function () {
  'use strict';

  const U = SD.U;
  const $ = U.$, $$ = U.$$;
  const POOL = 2;                        // relay budget: two daily tapes at a time, same as Screen
  const NLO = 3, NHI = 10;               // the windows the class asks for: 3, 4, 5 … 10 days

  /* Every threshold is in units of the tape's own noise, not in percent.
     A daily bar's close-to-close step is roughly 0.65 × ATR, so a random walk of n bars drifts about
     0.65·√n·ATR and covers a high-low range of about 1.0·√n·ATR. `drift` and `rn` below are those
     two quantities divided by √n·ATR, so 1.0 on either column is ordinary chance.
       dir      — displacement alone that counts as a trend (≈1.4 standard deviations of a walk of
                  this length — about the level a trader calls a move rather than a drift).
       dirMid   — a smaller move still counts, but only along with a straight path (cleanEr): a
                  textbook stair whose total is modest is a trend, a wandering one is not.
       cleanEr  — the efficiency a mid-sized window needs to be believed.
       er       — at or above this the path is called clean; below it the same net arrived churned.
       wide     — 1.5× the footprint of range with nowhere to show for it: both sides took liquidity.
       tight    — 0.62× the footprint: the window is contracting, energy building.
       rev1/rev2 — each leg of a reversal, measured against its own √steps·ATR.
       dirSwing  — the minimum net when the window's own swing sequence (higher highs and higher
                   lows) is what carries the conviction. */
  const TUNE = { dir: 0.9, dirMid: 0.55, cleanEr: 0.6, er: 0.45, dirSwing: 0.45, rev1: 0.5, rev2: 0.7, wide: 1.5, tight: 0.62 };

  const CLASSES = {
    up:         { code: 'UP',    label: 'Up',             tone: 'bull', dir: 1,
      say: 'the window closed above where it opened, and the path mostly went that way' },
    up_churn:   { code: 'UP~',   label: 'Up, churned',    tone: 'bull', dir: 1,
      say: 'netted higher, but most of the path was back-and-forth — the move is real, the route is not clean' },
    rev_up:     { code: 'REVUP', label: 'Reversal up',    tone: 'bull', dir: 1,
      say: 'sold off in the first half of the window and bought back harder in the second' },
    down:       { code: 'DOWN',  label: 'Down',           tone: 'bear', dir: -1,
      say: 'closed lower, with the path mostly going that way' },
    down_churn: { code: 'DOWN~', label: 'Down, churned',  tone: 'bear', dir: -1,
      say: 'netted lower, but through a round-trip path rather than a clean slide' },
    rev_down:   { code: 'REVDN', label: 'Reversal down',  tone: 'bear', dir: -1,
      say: 'rallied in the first half and was sold into harder in the second' },
    range:      { code: 'RNG',   label: 'Range',          tone: 'flat', dir: 0,
      say: 'no displacement beyond its own noise and a normal width — nowhere to call a trend' },
    expanding:  { code: 'EXP',   label: 'Expanding',      tone: 'flat', dir: 0,
      say: 'wide as a book but netted nowhere: both extremes took liquidity and neither held' },
    coiled:     { code: 'COIL',  label: 'Coiled',         tone: 'flat', dir: 0,
      say: 'much narrower than its own noise — the window is contracting, not trending' },
    flat:       { code: 'NO RNG', label: 'Flat tape',     tone: 'none', dir: null,
      say: 'every bar on this tape is the same price, so no candle read exists' },
    short:      { code: '—',     label: 'Too few bars',   tone: 'none', dir: null,
      say: 'the tape is shorter than this window' },
    none:       { code: '—',     label: 'No tape',        tone: 'none', dir: null,
      say: 'no daily tape was read for this name' }
  };

  const U_CUR = { INR: '₹', USD: '$', GBP: '£', EUR: '€', JPY: '¥', SGD: 'S$', AUD: 'A$', MYR: 'RM', THB: '฿' };

  const COLS = [
    { k: 'sym', label: 'Symbol', num: false },
    { k: 'last', label: 'Last', num: true }
  ].concat(
    range(NLO, NHI).map(n => ({ k: 'n' + n, label: n + 'd', num: true, win: n }))
  ).concat([
    { k: 'agree', label: 'Term structure', num: true },
    { k: 'why', label: 'Longest clean read', num: false }
  ]);

  function range(lo, hi) { const o = []; for (let i = lo; i <= hi; i++) o.push(i); return o; }

  let api = null;
  const st = { range: '3mo', atrPeriod: 14, sort: 'agree', dir: -1, show: 'all' };
  let tapes = {};                        // key -> { series, model, spec, from, error }
  let results = [];                      // one row per name, rebuilt after every arrival
  let busy = false, stopFlag = false, ranAt = 0, autoRead = false;
  const open = {};

  /* Printed whenever a read failed while the desk's own relay route was answering 404: the page is
     being served by a server process older than the relay, so every name in the book is spending the
     shared public quota. Restating it in the status line is the point — a reader who only sees
     "no relay returned data" has no way to know the fix is one command. */
  const DESK_HINT = ' · no /proxy relay on this server (it predates the fix): run node tools/serve.js' +
    ' again and the feed chip reads "desk".';

  /* ------------------------------------------------------------------ the classifier, pure
     Takes bars and returns one record per window. No DOM, no network, no clock — the harness
     proves every class against hand-built ladders with these functions alone. */

  function meanTR(bars) {
    let s = 0, c = 0;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const tr = i === 0 ? (b.h - b.l)
        : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c));
      if (isFinite(tr)) { s += tr; c++; }
    }
    return c ? s / c : NaN;
  }

  function classify(rec, seg) {
    const n = rec.n, ad = Math.abs(rec.drift), dir = rec.net > 0 ? 1 : rec.net < 0 ? -1 : 0;

    /* A reversal is a window whose two halves disagree, so it is tested before the displacement
       gate: the net of a V is small by definition, and a gate on the total would hide the exact
       shape the class spends a lecture on. Each leg is measured against its own √steps·ATR. */
    const mid = Math.floor(n / 2);
    const sc1 = rec.atr * Math.sqrt(mid), sc2 = rec.atr * Math.sqrt(n - 1 - mid);
    if (dir !== 0 && sc1 > 0 && sc2 > 0) {
      const l1 = (seg[mid].c - seg[0].c) / sc1, l2 = (seg[n - 1].c - seg[mid].c) / sc2;
      if (dir > 0 && l1 <= -TUNE.rev1 && l2 >= TUNE.rev2 && rec.pos >= 0.6) return 'rev_up';
      if (dir < 0 && l1 >= TUNE.rev1 && l2 <= -TUNE.rev2 && rec.pos <= 0.4) return 'rev_down';
    }

    const far = ad >= TUNE.dir;
    const straight = ad >= TUNE.dirMid && rec.er >= TUNE.cleanEr;
    /* The engine's own swing sequence, computed on this window's slice. A zigzag whose every pair of
       closes makes a higher high and a higher low is the course's definition of an uptrend even when
       the path is inefficient, so the structure is allowed to carry the direction — but only with a
       net that agrees and is not trivial. Below seven bars a pivot cannot exist at the default width,
       so the short windows honestly rest on candles alone. */
    const swingOk = rec.swingDir === dir && ad >= TUNE.dirSwing;
    if (far || straight || swingOk) {
      if (rec.er >= TUNE.er) return dir > 0 ? 'up' : 'down';
      return dir > 0 ? 'up_churn' : 'down_churn';
    }
    if (rec.rn >= TUNE.wide) return 'expanding';
    if (rec.rn <= TUNE.tight) return 'coiled';
    return 'range';
  }

  /* The swing side of one window, read by the same engine the Desk uses — findPivots for the
     swings, scoreStructure for the state machine over the last two confirmed highs and lows.
     The width is tightened to what the slice can actually carry: at the Desk's default of 3 a
     10-bar window cannot hold two confirmed swings on a side, so every short window would report
     "insufficient" and the structure half of the read would be dead weight. */
  function swingWidth(n, wanted) {
    return Math.max(1, Math.min(wanted || 1, Math.floor((n - 1) / 5)));
  }

  function swingOf(seg, segAtr, cfg) {
    const out = { state: 'insufficient', dir: 0, bull: NaN, highs: 0, lows: 0 };
    const pw = swingWidth(seg.length, cfg.pivotWidth);
    if (seg.length < 2 * pw + 1) return out;   // no pivot can be confirmed inside the slice
    const wcfg = { pivotWidth: pw, closeWeight: cfg.closeWeight };
    const pv = SD.Analysis.findPivots(seg, wcfg, segAtr);
    const ch = pv.highs.filter(p => p.closeBacked && !p.forming);
    const cl = pv.lows.filter(p => p.closeBacked && !p.forming);
    out.highs = ch.length; out.lows = cl.length;
    out.width = pw;
    const st = SD.Analysis.scoreStructure(seg, segAtr[seg.length - 1], ch, cl, null, null, 0.25);
    out.state = st.state;
    out.bull = st.bullScore;
    out.dir = st.state === 'uptrend' ? 1 : st.state === 'downtrend' ? -1 : 0;
    return out;
  }

  /* One window: the last n bars of the tape. Everything the class rests on is kept on the record,
     so the table can print the number behind the label instead of asking for trust. */
  function windowStat(bars, atrArr, n, cfg) {
    const rec = { n: n, cls: 'none', t0: null, t1: null, net: NaN, netPct: NaN, atr: NaN, scale: NaN,
      drift: NaN, er: NaN, path: 0, upShare: NaN, dnShare: NaN, cq: NaN, hi: NaN, lo: NaN, rng: NaN,
      rn: NaN, pos: NaN, vol: NaN, volRef: NaN, volR: NaN, forming: false, bars: 0,
      swing: 'insufficient', swingDir: 0, bull: NaN, swHighs: 0, swLows: 0 };
    const tot = Array.isArray(bars) ? bars.length : 0;
    rec.bars = tot;
    /* An empty array is not a short tape — it is no tape at all, and the row has to say which. */
    if (!tot) { rec.cls = 'none'; return rec; }
    if (tot < n) { rec.cls = 'short'; return rec; }
    const seg = bars.slice(tot - n);
    rec.t0 = seg[0].t; rec.t1 = seg[n - 1].t;
    rec.forming = seg[n - 1].closed === false;

    /* A tape shorter than the ATR period has no Wilder value yet — and a name that has only just
       listed must not read "no range" when it plainly has one. Fall back to the mean true range on
       hand rather than calling a readable window unreadable. */
    const a = atrArr[tot - 1];
    const atrv = isFinite(a) && a > 0 ? a : meanTR(bars);
    if (!(atrv > 0)) { rec.cls = 'flat'; return rec; }
    rec.atr = atrv;

    const first = seg[0], last = seg[n - 1];
    rec.net = last.c - first.c;
    rec.netPct = first.c > 0 ? 100 * rec.net / first.c : NaN;
    rec.scale = atrv * Math.sqrt(n);
    rec.drift = rec.net / rec.scale;

    let path = 0, up = 0, dn = 0, cq = 0, hi = -Infinity, lo = Infinity, vol = 0, vn = 0;
    for (let i = 0; i < n; i++) {
      const b = seg[i];
      if (i > 0 && isFinite(b.c) && isFinite(seg[i - 1].c)) path += Math.abs(b.c - seg[i - 1].c);
      if (b.c > b.o) up++; else if (b.c < b.o) dn++;
      cq += SD.Analysis.closeQuality(b);
      if (isFinite(b.h)) hi = Math.max(hi, b.h);
      if (isFinite(b.l)) lo = Math.min(lo, b.l);
      if (isFinite(b.v)) { vol += b.v; vn++; }
    }
    rec.path = path;
    rec.upShare = up / n; rec.dnShare = dn / n; rec.cq = cq / n;
    rec.hi = hi; rec.lo = lo; rec.rng = hi - lo;
    rec.pos = rec.rng > 0 ? U.clamp((last.c - lo) / rec.rng, 0, 1) : 0.5;
    rec.rn = rec.scale > 0 ? rec.rng / rec.scale : NaN;
    rec.er = path > 0 ? Math.min(1, Math.abs(rec.net) / path) : 0;
    rec.vol = vn ? vol / vn : NaN;
    const prior = bars.slice(Math.max(0, tot - n - 20), tot - n);
    const pv = prior.filter(b => isFinite(b.v)).map(b => b.v);
    rec.volRef = pv.length ? pv.reduce((x, y) => x + y, 0) / pv.length : NaN;
    rec.volR = isFinite(rec.vol) && isFinite(rec.volRef) && rec.volRef > 0 ? rec.vol / rec.volRef : NaN;

    const sw = swingOf(seg, atrArr.slice(tot - n), cfg);
    rec.swing = sw.state; rec.swingDir = sw.dir; rec.bull = sw.bull;
    rec.swHighs = sw.highs; rec.swLows = sw.lows; rec.swWidth = sw.width || cfg.pivotWidth;

    rec.cls = classify(rec, seg);
    return rec;
  }

  function windows(bars, o) {
    o = o || {};
    const from = o.from || NLO, to = o.to || NHI;
    const cfg = Object.assign({ pivotWidth: 3, closeWeight: 0.75 }, o.cfg || {});
    const period = cfg.atrPeriod || o.atrPeriod || st.atrPeriod;
    const atrArr = Array.isArray(bars) && bars.length ? SD.Analysis.atr(bars, period) : [];
    const out = [];
    for (let n = from; n <= to; n++) out.push(windowStat(bars, atrArr, n, cfg));
    return out;
  }

  /* The headline: do the windows agree? A name that reads Up on 3, 4 and 5 days and Down on 8, 9
     and 10 is not "mixed" — it is a short-term turn inside a longer trend, and that is a different
     trade. So the early half is compared against the long end before the word "mixed" is allowed. */
  function read(recs) {
    const res = { txt: 'no read', tone: 'none', ups: 0, dns: 0, flats: 0, judged: 0, score: NaN };
    const list = (recs || []).filter(r => CLASSES[r.cls]);
    const usable = list.filter(r => CLASSES[r.cls].dir !== null);
    res.judged = usable.length;
    if (!usable.length) {
      /* Nothing here was readable, and the reason has to be named: no tape, a tape too short, or a
         tape with no range. All three read as a blank row to a trader, and only the first two are
         the desk's fault to fix. */
      const kinds = {};
      list.forEach(r => { kinds[r.cls] = (kinds[r.cls] || 0) + 1; });
      res.txt = !list.length || kinds.none === list.length ? 'no tape'
        : kinds.short === list.length ? 'tape too short'
          : kinds.flat === list.length ? 'flat tape — no range to read'
            : 'nothing readable on this tape';
      res.tone = 'none';
      return res;
    }
    const dirs = usable.map(r => CLASSES[r.cls].dir);
    res.ups = dirs.filter(d => d > 0).length;
    res.dns = dirs.filter(d => d < 0).length;
    res.flats = usable.length - res.ups - res.dns;
    res.score = (res.ups - res.dns) / usable.length;

    if (res.ups === usable.length) { res.txt = 'all ' + usable.length + ' windows up — persistent'; res.tone = 'bull'; return res; }
    if (res.dns === usable.length) { res.txt = 'all ' + usable.length + ' windows down — persistent'; res.tone = 'bear'; return res; }

    const early = usable.filter(r => r.n <= 5), late = usable.filter(r => r.n >= 8);
    if (early.length >= 2 && late.length >= 2) {
      const e = early.reduce((s, r) => s + CLASSES[r.cls].dir, 0) / early.length;
      const l = late.reduce((s, r) => s + CLASSES[r.cls].dir, 0) / late.length;
      if (e >= 0.5 && l <= -0.5) { res.txt = 'turning up: 3–5d up inside an 8–10d down'; res.tone = 'watch'; return res; }
      if (e <= -0.5 && l >= 0.5) { res.txt = 'turning down: 3–5d down inside an 8–10d up'; res.tone = 'watch'; return res; }
    }
    if (res.ups + res.dns === 0) { res.txt = 'no direction in any window'; res.tone = 'flat'; return res; }
    res.txt = res.ups + ' up · ' + res.dns + ' down · ' + res.flats + ' without direction';
    res.tone = res.ups > res.dns ? 'bull' : res.dns > res.ups ? 'bear' : 'flat';
    return res;
  }

  /* Two decimals, always two: a column of reads where "1" sits beside "0.74" reads as a different
     quantity rather than the same one at the end of its scale. A unit only rides along with a number. */
  function f2(v, suf) { return isFinite(v) ? v.toFixed(2) + (suf || '') : '—'; }

  /* The sentence behind a chip. Written from the record only, so the harness can assert on it and a
     tooltip cannot drift from the number in the detail row. Every figure in it is one the row's own
     table prints; nothing here is a second opinion about what to do. */
  function sentence(rec) {
    const c = CLASSES[rec.cls] || CLASSES.none;
    if (rec.cls === 'none') return 'No daily tape has been read for this name.';
    if (rec.cls === 'short') return 'The tape holds ' + rec.bars + ' bar(s) — a ' + rec.n + '-day window needs more.';
    if (rec.cls === 'flat') return c.label + ' — ' + c.say + '.';
    return rec.n + ' days: ' + U.fmtPct(rec.netPct) + ' close-to-close, which is ' + f2(rec.drift, '×') +
      ' the drift this name produces by chance over the same number of bars (ATR·√n = ' + f2(rec.scale) +
      ' in price). ' + c.label + ' — ' + c.say + '. Path efficiency ' + f2(rec.er) + ', ' +
      Math.round(rec.upShare * rec.n) + ' of ' + rec.n + ' candles bullish, its close sits ' +
      Math.round(rec.pos * 100) + '% of the way up the window’s own range' +
      (isFinite(rec.volR) ? ', volume ' + f2(rec.volR, '×') + ' the 20 bars before it' : '') +
      (rec.swing === 'insufficient' ? '' : ', swings inside the window read ' + rec.swing +
        ' on ' + rec.swHighs + ' confirmed high(s) and ' + rec.swLows + ' low(s)') +
      (rec.forming ? '. Newest bar is still open — this leg is not finished' : '') + '.';
  }

  /* ------------------------------------------------------------------ the call
     The second line of every cell: what the pattern above it is worth doing.
     No level is invented. A bullish window's trigger is that window's own high — the price the last
     leg has not yet cleared — and a bearish window's is its own low; the stop sits one of the name's
     own ATR steps behind the trigger, the same 1R the simulator's "1R · 2R" button arms. Because a
     window's high always contains its last close, the trigger is always a future break rather than
     a stale instruction that already fired. A window with no direction has no side to take, so it
     says Hold and names the two extremes that would settle it instead of a price out of thin air. */
  const CALL_NOTE = {
    up: 'clean up-leg — take the long only on a daily close above the window high',
    up_churn: 'the net is real but the route churned, so the same trigger has to hold on the close after it',
    rev_up: 'the window high is the supply that started the fall; a close beyond it confirms the V',
    down: 'clean down-leg — take the short only on a daily close under the window low',
    down_churn: 'the net is real but the route churned, so the same trigger has to hold on the close after it',
    rev_down: 'the window low is the demand that started the rally; a close under it confirms the inverted V'
  };

  function call(rec) {
    const c = CLASSES[rec.cls] || CLASSES.none;
    const o = { act: 'hold', word: 'Hold', trig: NaN, stop: NaN, note: '', hi: NaN, lo: NaN, cls: rec.cls };
    if (rec.cls === 'none' || rec.cls === 'short' || rec.cls === 'flat') {
      o.act = 'none'; o.word = '—'; o.note = c.say;
      return o;
    }
    o.hi = rec.hi; o.lo = rec.lo;
    const d = c.dir;
    if (d > 0 || d < 0) {
      o.act = d > 0 ? 'buy' : 'sell';
      o.word = d > 0 ? 'Buy' : 'Sell';
      o.trig = d > 0 ? rec.hi : rec.lo;
      o.stop = isFinite(o.trig) && isFinite(rec.atr) ? o.trig - d * rec.atr : NaN;
      o.note = CALL_NOTE[rec.cls] || (d > 0 ? 'a daily close above the window high is the long' : 'a daily close under the window low is the short');
      return o;
    }
    o.note = rec.cls === 'expanding'
      ? 'both extremes took liquidity and neither held — width is not a direction'
      : rec.cls === 'coiled'
        ? 'contracting inside its own noise; the break of either extreme picks the side, guessing it does not'
        : 'no side displaced beyond its own noise — a close beyond either extreme settles it';
    return o;
  }

  /* Six significant figures and no separators: a cell has to fit a currency, a word and a price in
     the width of a chip, and 25,012.34 costs four characters the reader does not need. The detail
     ledger underneath the row still prints U.fmtPrice's full spacing. */
  function compact(v) { return isFinite(v) ? String(+v.toPrecision(6)) : ''; }

  /* The pill's own tooltip: the action, the level it waits for, the stop and where both numbers came
     from. It signs itself as observation — the tape supplies the level, the reader supplies the size. */
  function callSentence(rec, cur, dec) {
    const o = call(rec);
    const p = v => isFinite(v) ? cur + U.fmtPrice(v, dec) : '—';
    if (o.act === 'none') return rec.n + 'd: ' + o.note + '.';
    if (o.act === 'hold') {
      return 'Hold — ' + o.note + '. This window’s extremes are ' + p(o.hi) + ' above and ' + p(o.lo) +
        ' below, and neither is a signal until a daily close clears it with volume. Observation only: the desk names levels, never a size.';
    }
    const word = o.act === 'buy' ? 'close above' : 'close below';
    const step = isFinite(rec.atr) ? Math.abs(rec.atr) : NaN;
    return o.word + ' — ' + o.note + '. Trigger: a daily ' + word + ' ' + p(o.trig) + ' (this window’s own ' +
      (o.act === 'buy' ? 'high' : 'low') + '). Stop: ' + p(o.stop) + ', one ATR (' + p(step) + ') behind the trigger' +
      (isFinite(o.trig) && o.trig > 0 && isFinite(step) ? ', i.e. ' + (100 * step / o.trig).toFixed(2) + '% of the level' : '') +
      (rec.forming ? '. Newest bar is still open, so this extreme can still move' : '') +
      '. Observation only: the desk names levels, never a size.';
  }

  /* One table row per name. `tape` may be null (never requested) or carry an error (requested, no
     answer) — both must stay visible, because a silent gap in a holdings read looks like a flat book. */
  function rowOf(item, tape) {
    const series = tape && tape.series ? tape.series : null;
    const bars = series ? series.bars : [];
    const recs = windows(bars, { cfg: api && api.cfg ? api.cfg() : null });
    return { key: item.key, name: item.name, tape: tape || null, series: series,
      model: tape && tape.model ? tape.model : null, error: tape ? (tape.error || '') : 'not read',
      notRead: !tape, recs: recs, read: read(recs) };
  }

  /* The longest window that produced a clean (not churned) directional class — the one row of prose
     the ledger can print without the reader opening the detail. */
  function longestClean(recs) {
    let hit = null;
    (recs || []).forEach(r => {
      if (r.cls === 'up' || r.cls === 'down') hit = r;
    });
    return hit;
  }

  /* ------------------------------------------------------------------ the queue */
  function want() { return '1d|' + st.range; }

  /* Trading days behind each window the desk can ask for, so a tape held for another tab is only
     adopted when it actually contains the range this tab asked for. A 3-month daily tape adopted for
     a 6-month read would print the label "6mo" over a tape that stops short — the ATR and the
     prior-volume reference would quietly be measured on less history than the row claims. */
  const RANGE_DAYS = { '1d': 1, '5d': 5, '1mo': 22, '3mo': 64, '6mo': 128, '1y': 256, '5y': 1280 };

  function covers(spec) {
    const parts = String(spec || '').split('|');
    const held = RANGE_DAYS[parts[1]];
    return parts[0] === '1d' && held !== undefined && held >= (RANGE_DAYS[st.range] || 0);
  }

  /* A daily tape this desk already holds is the same tape, provided it reaches as far back as this
     tab asked for — so a run over an already-read book spends no relay budget at all. */
  function warm(key) {
    const t = tapes[key];
    if (t && t.spec === want()) return t;
    let hit = null;
    const book = SD.Holdings && SD.Holdings.tapes ? SD.Holdings.tapes[key] : null;
    if (book && book.series && covers(book.spec)) hit = { series: book.series, model: book.model, spec: want(), from: 'Holdings tape', error: book.error || '' };
    if (!hit) SD.Watch.lists().forEach(l => l.rows.forEach(r => {
      if (hit || r.key !== key || !r.series || !covers(r.spec)) return;
      hit = { series: r.series, model: r.model, spec: want(), from: 'watch list', error: '' };
    }));
    if (hit) tapes[key] = hit;
    return hit;
  }

  function universe() {
    const out = [];
    (SD.Holdings ? SD.Holdings.book() : []).forEach(q => {
      if (out.filter(x => x.key === q.sym).length) return;
      out.push({ key: q.sym, name: SD.Tickers.nameOf(q.sym) });
    });
    return Promise.resolve(out);
  }

  /* How many paths of a failed read died because of the relay (throttled, timed out, 5xx, no route)
     rather than because this symbol has no tape. Two of them means the chain itself is down: the next
     name walks the same seven dead paths for another 22 seconds and prints the same wall of text, so
     the queue stops and says plainly which names were never asked for. */
  function relayFaults(e) {
    const att = Array.isArray(e && e.relayAttempts) ? e.relayAttempts : [];
    return att.filter(a => /429|too many|rate.?limit|timeout|abort|Failed to fetch|NetworkError|ECONN|ENOTFOUND|EAI_AGAIN|HTTP 5/i.test(a)).length;
  }

  async function read1(key) {
    try {
      const series = await SD.Data.fetchSeries({ symbol: key, interval: '1d', range: st.range, prePost: api.cfg().prePost }, api.fetchCfg());
      return { series: series, model: SD.Analysis.run(series, api.cfg()), spec: want(), from: 'relays', error: '', faults: 0 };
    } catch (e) {
      return { series: null, model: null, spec: want(), from: '', error: String(e && e.message || e).slice(0, 160), faults: relayFaults(e) };
    }
  }

  function collect(list) {
    results = list.map(item => rowOf(item, tapes[item.key] || warm(item.key)));
  }

  async function run(force) {
    if (busy) { setStatus('A read is already running — press Stop to end it.'); return; }
    const list = await universe();
    if (!list.length) {
      setStatus(SD.Holdings && !SD.Holdings.positions.length
        ? 'Your Holdings book is empty — add a position on the Holdings tab first; this tab reads the book, not the market.'
        : 'The book has no readable symbol in it.');
      return;
    }
    if (force) list.forEach(x => { delete tapes[x.key]; });
    const todo = list.filter(x => !warm(x.key));
    busy = true; stopFlag = false; ranAt = Date.now();
    setBtn(true);
    collect(list); paint();
    let done = 0, chainDead = false;
    setStatus('reading ' + list.length + ' holding(s) · 1d bars · ' + st.range + ' window · ' +
      (todo.length ? todo.length + ' to request, ' + (list.length - todo.length) + ' already on this desk' : 'every tape already here') +
      ' · two at a time');
    const i = { n: 0 };
    const workers = [];
    for (let k = 0; k < Math.min(POOL, todo.length || 1); k++) workers.push((async () => {
      while (!stopFlag) {
        const item = todo[i.n++];
        if (!item) return;
        tapes[item.key] = await read1(item.key);
        done++;
        if (tapes[item.key].faults >= 2) { chainDead = true; stopFlag = true; }
        setStatus(done + ' of ' + list.length + ' daily tapes read · ' + item.key + (stopFlag ? ' · stopping' : ''));
        collect(list);
        paint();
      }
    })());
    await Promise.all(workers);
    busy = false;
    setBtn(false);
    collect(list);
    paint();
    const n = results.filter(r => r.series).length, fails = results.filter(r => r.error && r.error !== 'not read').length;
    const never = list.length - done;
    let tail = '';
    if (chainDead) tail = ' · relays throttled after ' + done + ' read(s), ' + never + ' name(s) never requested — wait ~90 s and press Read again';
    else if (stopFlag) tail = ' · stopped, ' + never + ' never requested';
    setStatus(n + ' of ' + list.length + ' names read · ' + U.fmtClock(Date.now(), 'UTC') + 'Z · 1d bars · ' + st.range + ' window' +
      (fails && !chainDead ? ' · ' + fails + ' returned no tape (Read again re-requests them)' : '') + tail +
      (SD.Data.deskRouteMissing ? DESK_HINT : ''));
  }

  function setBtn(on) {
    ['#trRun', '#trAgain'].forEach(s => { const b = $(s); if (b) b.disabled = on; });
    const s = $('#trStop'); if (s) s.disabled = !on;
  }

  /* ------------------------------------------------------------------ painting */
  function valueOf(row, k) {
    if (k === 'sym') return String(row.key).toLowerCase();
    if (k === 'last') return row.model ? row.model.last.c : -Infinity;
    if (k === 'agree') return isFinite(row.read.score) ? row.read.score : -2;
    if (/^n\d+$/.test(k)) {
      const rec = row.recs.filter(r => r.n === +k.slice(1))[0];
      return rec && isFinite(rec.drift) ? rec.drift : -99;
    }
    if (k === 'why') { const c = longestClean(row.recs); return c ? c.n : 0; }
    return String(row.key).toLowerCase();
  }

  function visibleRows() {
    const rows = results.filter(r => st.show === 'all' || r.read.tone === 'bull' || r.read.tone === 'bear' || r.error || r.notRead);
    rows.sort((a, b) => {
      const va = valueOf(a, st.sort), vb = valueOf(b, st.sort);
      if (va === vb) return String(a.key).localeCompare(String(b.key));
      return va > vb ? st.dir : -st.dir;
    });
    return rows;
  }

  function paint() {
    const body = $('#trBody');
    if (!body) return;
    const rows = visibleRows();
    $$('#trHead th').forEach(th => {
      const on = th.dataset.sk === st.sort;
      th.classList.toggle('is-sort', on);
      th.setAttribute('aria-sort', on ? (st.dir < 0 ? 'descending' : 'ascending') : 'none');
    });
    if (!rows.length) {
      body.innerHTML = '<tr class="sr-none"><td colspan="' + COLS.length + '">' +
        (results.length ? 'Nothing in this show filter — switch it to “Every name read”.'
          : 'Nothing read yet — press Read the book.') + '</td></tr>';
    } else {
      const html = [];
      rows.forEach(r => { html.push(rowHtml(r)); if (open[r.key]) html.push(detHtml(r)); });
      body.innerHTML = html.join('');
    }
    const readN = results.filter(r => r.series).length;
    const trending = results.filter(r => r.read.tone === 'bull' || r.read.tone === 'bear').length;
    $('#trCount').textContent = readN + ' of ' + results.length + ' names read · ' + trending + ' with a trend in at least one window';
    const badge = $('#trendsTabCount');
    if (badge) badge.textContent = trending;
    if (badge) badge.parentNode.title = trending + ' of the ' + results.length + ' names in your book show a direction in at least one 3–10 day window';
  }

  function num(v, dec) { return isFinite(v) ? U.fmtPrice(v, dec) : '—'; }

  /* The "longest clean read" cell. A function of its own because the honest answer for a flat name is
     the hardest one to write: it must not repeat the term-structure column beside it, and it must not
     imply a direction the windows do not carry. */
  function whyOf(row) {
    if (row.notRead) return '<span class="muted">not requested</span>';
    if (row.error) return '<span class="sc-err">' + U.escapeHtml(row.error) + '</span>';
    const c = longestClean(row.recs);
    if (c) return '<span class="' + (c.net > 0 ? 'pos' : 'neg') + '">' + c.n + 'd ' + U.fmtPct(c.netPct) +
      ' · ' + U.escapeHtml((CLASSES[c.cls] || {}).label || '') + '</span>';
    const churned = row.recs.filter(r => Math.abs(r.drift) >= TUNE.dir)[0];
    if (churned) return '<span class="muted">only churned windows: ' + churned.n + 'd ' + U.fmtPct(churned.netPct) + '</span>';
    // Nothing reached the noise floor. Naming the biggest mover instead of the term-structure sentence
    // is what tells a flat book apart from a choppy one.
    const scal = row.recs.filter(r => isFinite(r.drift));
    if (!scal.length) return '<span class="muted">nothing to scale against</span>';
    const big = scal.reduce((a, b) => (Math.abs(b.drift) > Math.abs(a.drift) ? b : a));
    return '<span class="muted">no window at trend scale · biggest is ' + big.n + 'd at ' +
      Math.abs(big.drift).toFixed(2) + '× noise (' + U.fmtPct(big.netPct) + ')</span>';
  }

  /* A cell is two lines: the pattern the window printed, then what that pattern is worth doing.
     The call line carries only a word and a level — the arithmetic lives in the tooltip and in the
     ledger a row tap opens, so the eight columns still fit a phone. */
  /* The word and the shape say the same thing, so the pair is written once: a Buy is an up-arrow, a
     Sell a down-arrow, a Hold a flat line. The word stays in the cell either way — the glyph is a
     faster read across eight columns, never the only label. If the library has no such glyph the cell
     prints the word alone rather than a dot that means nothing. */
  const ACT_IC = { buy: 'buy', sell: 'sell', hold: 'hold' };
  function glyph(act) {
    const n = ACT_IC[act];
    return n && SD.Icons && SD.Icons.has(n) ? SD.Icons.svg(n) : '';
  }

  function callCell(rec, cur, dec) {
    const o = call(rec);
    const tip = U.escapeHtml(callSentence(rec, cur, dec));
    if (o.act === 'none') return '<span class="tr-call tr-call-none" title="' + tip + '">—</span>';
    const lvl = isFinite(o.trig) ? '<b>' + cur + compact(o.trig) + '</b>' : '';
    return '<span class="tr-call tr-call-' + o.act + '" title="' + tip + '">' + glyph(o.act) + o.word + lvl +
      (rec.forming ? '<i>*</i>' : '') + '</span>';
  }

  function rowHtml(row) {
    const m = row.model;
    const cur = row.series && row.series.currency && U_CUR[row.series.currency] ? U_CUR[row.series.currency] : '';
    const dec = m ? m.dec : 2;
    const hb = SD.Holdings ? SD.Holdings.badge(row.key, row.series && row.series.currency, row.tape) : '';
    /* The chip prints the class's words, not its code: "Reversal down" is the pattern observed, and a
       reader should not have to hover eight columns to learn what the cell is claiming. The code stays
       in the legend, which pairs the two. Measured in a 1440 px table: the longest label, "Reversal
       down", sets its chip to 85 px inside a 96 px cell and clips nothing. */
    const cells = row.recs.map(r => {
      const c = CLASSES[r.cls] || CLASSES.none;
      return '<td class="tr-cell"><span class="tr-chip tr-' + r.cls + ' ' + 'tone-' + c.tone +
        '" title="' + U.escapeHtml(sentence(r)) + '">' + c.label +
        (r.forming ? '*' : '') + '</span>' + callCell(r, cur, dec) + '</td>';
    }).join('');
    const whyTxt = whyOf(row);
    return '<tr class="sr-row tr-row' + (open[row.key] ? ' is-open' : '') + (hb ? ' is-held' : '') +
      '" data-key="' + U.escapeHtml(row.key) + '" tabindex="0">' +
      '<td class="sr-sym"><button class="sr-desk" type="button" title="Open ' + U.escapeHtml(row.key) + ' on the Desk tab">' + U.escapeHtml(row.key) + '</button>' +
      (row.name ? '<span class="sc-name">' + U.escapeHtml(row.name) + '</span>' : '') + hb + '</td>' +
      '<td class="num">' + (m ? cur + num(m.last.c, dec) : '—') + '</td>' +
      cells +
      '<td><span class="pill ' + tonePill(row.read.tone) + '">' + U.escapeHtml(row.read.txt) + '</span></td>' +
      '<td class="sc-why">' + whyTxt + '</td></tr>';
  }

  function tonePill(t) { return t === 'bull' || t === 'up' ? 'up' : t === 'bear' || t === 'down' ? 'down' : t === 'watch' ? 'flat' : 'flat'; }

  /* The recommendation column of the detail ledger: the same word as the cell, with both levels
     spelled out in full and the window's extremes named beside them, so a reader can check the
     trigger against the bars rather than taking the pill on trust. */
  function detCall(rec, cur, dec) {
    const o = call(rec);
    const p = v => isFinite(v) ? cur + U.fmtPrice(v, dec) : '—';
    if (o.act === 'none') return '<span class="muted">' + U.escapeHtml(o.note) + '</span>';
    if (o.act === 'hold') {
      return '<span class="tr-call tr-call-hold">' + glyph(o.act) + 'Hold</span> ' + U.escapeHtml(o.note) +
        ' · window low ' + p(o.lo) + ' / high ' + p(o.hi);
    }
    return '<span class="tr-call tr-call-' + o.act + '">' + glyph(o.act) + o.word + '</span> on a daily close ' +
      (o.act === 'buy' ? 'above' : 'below') + ' <b>' + p(o.trig) + '</b> (window ' + (o.act === 'buy' ? 'high' : 'low') + ')' +
      ' · stop ' + p(o.stop) + ' = 1 ATR (' + p(rec.atr) + ') behind' +
      (rec.forming ? ' · <span class="muted">newest bar still open</span>' : '');
  }

  function detHtml(row) {
    if (row.notRead) return '<tr class="sc-det"><td colspan="' + COLS.length + '"><span class="muted">not requested — press Read the book.</span></td></tr>';
    if (!row.series) return '<tr class="sc-det"><td colspan="' + COLS.length + '"><span class="sc-err">' +
      U.escapeHtml(row.error || 'no tape') + '</span></td></tr>';
    const tz = row.series.timezone, iv = '1d';
    const dec = (row.model || {}).dec || 2;
    const cur = row.series.currency && U_CUR[row.series.currency] ? U_CUR[row.series.currency] : '';
    const head = '<div class="sr-dbar"><b>' + U.escapeHtml(row.key) + '</b>' +
      (row.series.symbol && row.series.symbol !== row.key ? ' · ' + U.escapeHtml(row.series.symbol) : '') +
      ' · ' + row.series.bars.length + ' daily bars · read from the ' +
      U.escapeHtml((row.tape || {}).from || 'desk') + ' · ' + U.escapeHtml(row.read.txt) + '</div>';
    const body = row.recs.map(r => {
      const c = CLASSES[r.cls] || CLASSES.none;
      return '<tr>' +
        '<td class="num">' + r.n + 'd</td>' +
        '<td>' + (r.t0 === null ? '—' : U.fmtBarTime(r.t0, iv, tz) + ' → ' + U.fmtBarTime(r.t1, iv, tz)) + '</td>' +
        '<td class="num"><span class="' + (r.netPct > 0 ? 'pos' : r.netPct < 0 ? 'neg' : '') + '">' + (isFinite(r.netPct) ? U.fmtPct(r.netPct) : '—') + '</span></td>' +
        '<td class="num">' + f2(r.drift, '×') + '</td>' +
        '<td class="num">' + f2(r.er) + '</td>' +
        '<td class="num">' + (isFinite(r.upShare) ? Math.round(r.upShare * r.n) + '/' + r.n : '—') + '</td>' +
        '<td class="num">' + f2(r.cq) + '</td>' +
        '<td class="num">' + (isFinite(r.pos) ? Math.round(r.pos * 100) + '%' : '—') + '</td>' +
        '<td class="num">' + f2(r.rn, '×') + '</td>' +
        '<td class="num">' + f2(r.volR, '×') + '</td>' +
        '<td class="num">' + (isFinite(r.atr) ? U.fmtPrice(r.atr, (row.model || {}).dec || 2) : '—') + '</td>' +
        '<td>' + (r.swing === 'insufficient' ? '<span class="muted">too few swings</span>' : U.escapeHtml(r.swing)) + '</td>' +
        '<td><span class="tr-chip tr-' + r.cls + ' tone-' + c.tone + '">' + c.label + '</span>' + (r.forming ? '<span class="muted"> *open bar</span>' : '') + '</td>' +
        '<td class="tr-dcall">' + detCall(r, cur, dec) + '</td>' +
        '</tr>';
    }).join('');
    const cols = '<tr class="tr-dh"><td>window</td><td>bars</td><td class="num">net %</td><td class="num">drift ×ATR·√n</td>' +
      '<td class="num">efficiency</td><td class="num">bullish</td><td class="num">close qual.</td><td class="num">close in range</td>' +
      '<td class="num">range ×noise</td><td class="num">volume vs prior</td><td class="num">ATR</td><td>swings</td><td>class</td><td>recommendation</td></tr>';
    return '<tr class="sc-det"><td colspan="' + COLS.length + '">' + head +
      '<div class="tr-dwrap"><table class="tr-det-table">' + cols + body + '</table></div>' +
      '<div class="tr-dnote">Drift is the window’s close-to-close move against ATR·√n — the displacement the same ' +
      'name produces by chance, so 1.0 is ordinary noise and ' + TUNE.dir + ' is what this desk calls a trend. ' +
      'Efficiency is the share of the path that went the one way; under ' + TUNE.er + ' a net gain arrived through churn. ' +
      'Range ×noise is the window’s high-low width against the same footprint. Close qual. is each candle’s close ' +
      'inside its own range (1 = closed on the extreme) averaged over the window.<br>' +
      'The recommendation is a level, not a trade: a Buy waits for a daily close above the window’s own high and a Sell ' +
      'for a close below its own low, each with a stop one ATR behind the trigger. A Hold names both extremes and takes ' +
      'neither — the class rule is that a window which did not displace has no direction to trade. Nothing here knows ' +
      'your position size, your costs or your venue.</div></td></tr>';
  }

  /* A window's full arithmetic goes to the file, not only its label: an exported "UP" is not
     re-checkable next week without the drift and the efficiency that produced it. Every row is built
     with the same keys in the same order, so toCsv's header from row one is the whole table. */
  function exportCsv() {
    if (!results.length) { setStatus('Nothing to export — read the book first.'); return; }
    const rows = results.map(r => {
      const o = { symbol: r.key, name: r.name || '', last: r.model ? U.round(r.model.last.c, r.model.dec) : '',
        daily_bars: r.series ? r.series.bars.length : '', term_structure: r.read.txt };
      rowKeys().forEach(n => {
        const rec = r.recs.filter(x => x.n === n)[0];
        o['d' + n + '_class'] = rec ? (CLASSES[rec.cls] || {}).label || rec.cls : '';
        o['d' + n + '_net_pct'] = rec && isFinite(rec.netPct) ? U.round(rec.netPct, 2) : '';
        o['d' + n + '_drift_atr_sqrt_n'] = rec && isFinite(rec.drift) ? U.round(rec.drift, 3) : '';
        o['d' + n + '_path_efficiency'] = rec && isFinite(rec.er) ? U.round(rec.er, 3) : '';
        o['d' + n + '_close_in_range_pct'] = rec && isFinite(rec.pos) ? U.round(rec.pos * 100, 1) : '';
        o['d' + n + '_swings'] = rec ? rec.swing : '';
        if (rec) {
          const o2 = call(rec);
          o['d' + n + '_action'] = o2.act === 'none' ? '' : o2.word;
          o['d' + n + '_trigger'] = isFinite(o2.trig) ? U.round(o2.trig, 4) : '';
          o['d' + n + '_stop'] = isFinite(o2.stop) ? U.round(o2.stop, 4) : '';
          o['d' + n + '_window_low'] = isFinite(o2.lo) ? U.round(o2.lo, 4) : '';
          o['d' + n + '_window_high'] = isFinite(o2.hi) ? U.round(o2.hi, 4) : '';
          o['d' + n + '_call_note'] = o2.note;
        }
      });
      return o;
    });
    U.download('structure-desk-trends-' + U.isoDate(Date.now()) + '.csv', U.toCsv(rows), 'text/csv');
    setStatus(rows.length + ' rows written to the download folder.');
  }

  function rowKeys() { const o = []; for (let n = NLO; n <= NHI; n++) o.push(n); return o; }

  function setStatus(txt) { const el = $('#trStatus'); if (el) el.textContent = txt; }

  /* ------------------------------------------------------------------ wiring */
  function init(bridge) {
    api = bridge;
    const saved = U.store.get('trends', null);
    if (saved) {
      if (saved.sort) st.sort = saved.sort;
      st.dir = saved.dir === 1 ? 1 : -1;
      if (saved.show === 'all' || saved.show === 'trend') st.show = saved.show;
      if (saved.range === '6mo') st.range = '6mo';
    }
    bind();
    paintLegend();
    paint();
  }

  function save() { U.store.set('trends', { sort: st.sort, dir: st.dir, show: st.show, range: st.range }); }

  function bind() {
    U.on($('#trRun'), 'click', () => run(false));
    U.on($('#trAgain'), 'click', () => run(true));
    U.on($('#trStop'), 'click', () => { stopFlag = true; setStatus('Stopping after the tapes already in flight…'); });
    U.on($('#trExport'), 'click', exportCsv);
    U.on($('#trShow'), 'change', e => { st.show = e.target.value === 'all' ? 'all' : 'trend'; save(); paint(); });
    U.on($('#trRange'), 'change', e => {
      st.range = e.target.value === '6mo' ? '6mo' : '3mo';
      tapes = {};
      save(); render();
      setStatus(st.range === '6mo'
        ? 'Windows are still 3–10 days; the longer tape only gives the ATR and the prior-volume reference more history to scale against.'
        : 'Back to a 3-month daily tape — enough for the 14-bar ATR and the 20-bar volume reference.');
    });
    U.on($('#trHead'), 'click', e => {
      const th = e.target.closest && e.target.closest('th[data-sk]');
      if (!th) return;
      const k = th.dataset.sk;
      if (st.sort === k) st.dir = -st.dir; else { st.sort = k; st.dir = (COLS.filter(c => c.k === k)[0] || {}).num ? -1 : 1; }
      save(); paint();
    });
    // Rows are rebuilt on every paint, so one delegated listener owns all of them.
    U.on($('#trBody'), 'click', e => {
      const tr = e.target.closest && e.target.closest('tr.tr-row');
      if (!tr) return;
      if (e.target.closest('button.sr-desk')) { openSymbol(tr.dataset.key); return; }
      open[tr.dataset.key] = !open[tr.dataset.key];
      paint();
    });
    U.on($('#trBody'), 'keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest && e.target.closest('tr.tr-row');
      if (!tr) return;
      e.preventDefault();
      open[tr.dataset.key] = !open[tr.dataset.key];
      paint();
    });
  }

  function openSymbol(key) {
    if (api && api.openSymbol) api.openSymbol(key);
  }

  function paintLegend() {
    const el = $('#trLegend');
    if (!el) return;
    el.innerHTML = Object.keys(CLASSES).filter(k => k !== 'none').map(k =>
      '<span class="tr-chip tr-' + k + ' tone-' + CLASSES[k].tone + '">' + CLASSES[k].code + '</span>' +
      '<span class="tr-lg">' + U.escapeHtml(CLASSES[k].label) + '</span>').join('') +
      '<span class="muted tr-lg">* newest bar still open · each column is the last 3 to 10 daily bars of that holding</span>' +
      '<span class="tr-lg">Under every chip: <span class="tr-call tr-call-buy">Buy</span> waits for a daily close above that window’s high, ' +
      '<span class="tr-call tr-call-sell">Sell</span> for a close below its low, each with a stop one ATR behind the trigger; ' +
      '<span class="tr-call tr-call-hold">Hold</span> means the window gave no side. Levels only — the desk never sizes a trade.</span>';
  }

  function render() {
    const list = SD.Holdings ? SD.Holdings.book().map(q => ({ key: q.sym, name: SD.Tickers.nameOf(q.sym) })) : [];
    const uniq = [];
    list.forEach(x => { if (!uniq.filter(y => y.key === x.key).length) uniq.push(x); });
    collect(uniq);
    paint();
  }

  /* ------------------------------------------------------------------ tab lifecycle */
  function activate() {
    if ($('#trRange')) $('#trRange').value = st.range;
    if ($('#trShow')) $('#trShow').value = st.show;
    render();
    if (!ranAt && !results.length) setStatus(SD.Holdings.positions.length
      ? 'Idle — press Read the book. Every window is 3 to 10 daily bars, judged on the name’s own ATR; a daily tape the desk already holds is reused instead of re-requested.'
      : 'Idle — this tab reads your Holdings book, and the book has no positions yet. Add one on the Holdings tab.');
    /* A tab that opens onto a wall of "no tape" reads as a broken feed rather than as a tab waiting to
       be pressed, so the first opening after a page load queues the book by itself — one request per
       holding, and any daily tape another tab already holds is adopted without asking. Later openings
       keep what is in memory; Read again is still the only thing that re-requests. The queue skips names
       already warm, so a book half-filled from the Desk costs the requests that are actually missing. */
    if (!autoRead && !busy && SD.Holdings.positions.length) {
      autoRead = true;
      run(false);
    }
  }
  function deactivate() { stopFlag = true; ranAt = 0; }
  function reload() { if ($('#trendView') && !$('#trendView').hidden) render(); }

  /* Engine settings live on the Desk. A change moves the read of the same bars, so re-run the
     analysis locally rather than asking the relays for bars that are already here. */
  function refresh() {
    Object.keys(tapes).forEach(k => { const t = tapes[k]; if (t.series) t.model = SD.Analysis.run(t.series, api.cfg()); });
    render();
  }

  return {
    windows: windows, windowStat: windowStat, read: read, sentence: sentence, classify: classify,
    call: call, callSentence: callSentence, callCell: callCell, compact: compact,
    rowOf: rowOf, longestClean: longestClean, whyOf: whyOf, TUNE: TUNE, CLASSES: CLASSES, COLS: COLS, NLO: NLO, NHI: NHI,
    init: init, activate: activate, deactivate: deactivate, reload: reload, refresh: refresh, run: run,
    get tapes() { return tapes; }, get results() { return results; }, get state() { return st; }
  };
})();
