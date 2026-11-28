/* Structure Desk — the screener.
   Chartink's whole idea is that a scan is a *sentence* about the tape, written by the person who has to
   trade it: "close above the 200-day average, and RSI under 35, and volume twice the twenty-day mean".
   That sentence is parsed here into bar-aligned series, so a condition can say anything the chart can
   show — including this desk's own reads (structure score, confirmed swing sequence, the doji and hammer
   prints) that no generic screener has.

   Every value is a series the length of the tape, aligned index-for-index with `model.bars`, and a
   condition is a series of 1/0. The verdict is the last bar, which is what a scan means: *today*, does
   this name pass? Nothing is cached across names, so a stale tape can never pass a scan it used to pass.
   No build, no dependencies, no server-side scan — this machine reads the tape and answers. */
SD.Screen = (function () {
  'use strict';

  const U = SD.U;
  const Ind = SD.Ind;

  /* ------------------------------------------------------------------ tokenizer
     A scan is typed by hand, so the lexer's job is to fail with a message that points at the words the
     trader wrote, not at a token index. */
  const TWO = ['>=', '<=', '==', '!=', '&&', '||'];
  const CMP_OPS = ['>', '>=', '<', '<=', '==', '!='];

  function lex(src) {
    const out = [];
    const s = String(src === undefined || src === null ? '' : src);
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue; }
      if (ch >= '0' && ch <= '9' || ch === '.') {
        let j = i;
        while (j < s.length && /[0-9.eE_]/.test(s[j]) && !(s[j] === '.' && s[j + 1] === '.')) j++;
        /* A signed exponent is still one number: "1e-9" is how a tolerance gets typed, and stopping at
           the “e” would hand back a token that is not a number and blame the trader for the gap. */
        if (j > i && /[eE]/.test(s[j - 1]) && /[+-]/.test(s[j]) && /[0-9]/.test(s[j + 1] || '')) {
          j += 2;
          while (j < s.length && /[0-9_]/.test(s[j])) j++;
        }
        const txt = s.slice(i, j).replace(/_/g, '');
        const v = Number(txt);
        if (!isFinite(v)) return { err: '“' + txt + '” is not a number' };
        out.push({ t: 'num', v: v, at: i });
        i = j;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i;
        while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++;
        const w = s.slice(i, j).toLowerCase();
        /* “and”, “or” and “not” are words a trader types instead of &&, || and !, so they have to leave
           the lexer as operators. Left as identifiers the parser sees a bare field name between two
           comparisons and reports the sentence as garbage. */
        if (w === 'and' || w === 'or' || w === 'not') { out.push({ t: 'op', v: w, at: i }); i = j; continue; }
        out.push({ t: 'id', v: w, at: i });
        i = j;
        continue;
      }
      const two = s.slice(i, i + 2);
      if (TWO.indexOf(two) >= 0) { out.push({ t: 'op', v: two === '&&' ? 'and' : two === '||' ? 'or' : two, at: i }); i += 2; continue; }
      if ('+-*/(),><!'.indexOf(ch) >= 0) {
        if (ch === '!') { out.push({ t: 'op', v: 'not', at: i }); i++; continue; }
        out.push({ t: 'op', v: ch, at: i }); i++; continue;
      }
      return { err: 'nothing here can be read: “' + ch + '” (column ' + (i + 1) + ')' };
    }
    return { tokens: out };
  }

  /* ------------------------------------------------------------------ parser
     Lowest binding first: or → and → not → comparison → sum → product → unary → primary.
     A comparison is deliberately not chainable: `a > b > c` reads like English and means nothing, so
     the parser refuses the second one rather than silently picking a side. */
  function parser(tokens) {
    let p = 0;
    const peek = () => tokens[p];
    const next = () => tokens[p++];
    const isOp = (v) => { const t = peek(); return !!t && t.t === 'op' && t.v === v; };
    function expect(v) {
      if (!isOp(v)) return { err: 'expected “' + v + '”' };
      next();
      return null;
    }

    /* Every sub-parser hands back a node, not a wrapper — so the group/argument sites below can drop
       the node straight into the tree without unwrapping it. Errors are the only other shape, and they
       carry .err. */
    function or_() {
      let a = and_();
      if (a.err) return a;
      while (isOp('or')) { next(); const b = and_(); if (b.err) return b; a = { t: 'or', a: a, b: b }; }
      return a;
    }
    function and_() {
      let a = not_();
      if (a.err) return a;
      while (isOp('and')) { next(); const b = not_(); if (b.err) return b; a = { t: 'and', a: a, b: b }; }
      return a;
    }
    function not_() {
      if (isOp('not')) { next(); const a = not_(); return a.err ? a : { t: 'not', a: a }; }
      return cmp();
    }
    function cmp() {
      const a = sum();
      if (a.err) return a;
      const t = peek();
      if (t && t.t === 'op' && CMP_OPS.indexOf(t.v) >= 0) {
        next();
        const b = sum();
        if (b.err) return b;
        if (peek() && peek().t === 'op' && CMP_OPS.indexOf(peek().v) >= 0) return { err: 'a comparison cannot be chained — use “and”' };
        return { t: 'cmp', op: t.v, a: a, b: b };
      }
      return a;
    }
    function sum() {
      let a = product();
      if (a.err) return a;
      while (isOp('+') || isOp('-')) {
        const op = next().v;
        const b = product();
        if (b.err) return b;
        a = { t: 'bin', op: op, a: a, b: b };
      }
      return a;
    }
    function product() {
      let a = unary();
      if (a.err) return a;
      while (isOp('*') || isOp('/')) {
        const op = next().v;
        const b = unary();
        if (b.err) return b;
        a = { t: 'bin', op: op, a: a, b: b };
      }
      return a;
    }
    function unary() {
      if (isOp('-')) { next(); const a = unary(); return a.err ? a : { t: 'neg', a: a }; }
      if (isOp('+')) { next(); return unary(); }
      return primary();
    }
    function primary() {
      const t = peek();
      if (!t) return { err: 'the condition stops early' };
      if (t.t === 'num') { next(); return { t: 'num', v: t.v }; }
      if (isOp('(')) {
        next();
        const a = or_();
        if (a.err) return a;
        const e = expect(')');
        if (e) return e;
        return { t: 'group', a: a };
      }
      if (t.t === 'id') {
        next();
        if (isOp('(')) {
          next();
          const args = [];
          if (!isOp(')')) {
            for (;;) {
              const a = or_();
              if (a.err) return a;
              args.push(a);
              if (isOp(',')) { next(); continue; }
              break;
            }
          }
          const e = expect(')');
          if (e) return e;
          return { t: 'call', name: t.v, args: args, at: t.at };
        }
        return { t: 'id', name: t.v, at: t.at };
      }
      return { err: '“' + t.v + '” cannot start a condition' };
    }

    const ast = or_();
    if (ast.err) return ast;
    if (p < tokens.length) return { err: '“' + tokens[p].v + '” is left over (column ' + (tokens[p].at + 1) + ')' };
    return { n: ast };
  }

  /* ------------------------------------------------------------------ series maths
     A scalar is broadcast to the length of the tape at evaluation time, so `close > 100` and
     `close > prev(close,5)` run through exactly the same elementwise code. */
  function fill(v, n) {
    const a = new Array(n);
    for (let i = 0; i < n; i++) a[i] = v;
    return a;
  }
  function pair(a, b, f) {
    const n = Math.max(a.length, b.length);
    const o = new Array(n);
    for (let i = 0; i < n; i++) o[i] = f(i < a.length ? a[i] : NaN, i < b.length ? b[i] : NaN);
    return o;
  }
  function one(a, f) {
    const o = new Array(a.length);
    for (let i = 0; i < a.length; i++) o[i] = f(a[i]);
    return o;
  }
  const last = a => (a && a.length ? a[a.length - 1] : NaN);
  const truthy = a => (last(a) > 0 ? 1 : 0);

  function cmpArr(op, a, b) {
    return pair(a, b, (x, y) => {
      if (!isFinite(x) || !isFinite(y)) return 0;
      return op === '>' ? (x > y ? 1 : 0) : op === '>=' ? (x >= y ? 1 : 0) :
        op === '<' ? (x < y ? 1 : 0) : op === '<=' ? (x <= y ? 1 : 0) :
          op === '==' ? (x === y ? 1 : 0) : (x !== y ? 1 : 0);
    });
  }

  /* ------------------------------------------------------------------ context
     One object per tape. Fields are built on demand and memoised, because a condition usually reads
     three of them and a scan runs over a hundred names. */
  function ctxOf(model) {
    if (!model || !model.bars || !model.bars.length) return null;
    const bars = model.bars;
    const n = bars.length;
    const c = {
      model: model, bars: bars, n: n, fields: {}, terms: [], refs: {},
      /* One result per AST node, for this tape only. A function's readable label needs its arguments
         evaluated too, and without this a comparison inside a call would push its evidence line twice. */
      cache: new WeakMap(),
      at: i => (i >= 0 && i < n ? bars[i] : null)
    };
    c.idx = {};
    for (let i = 0; i < n; i++) c.idx[bars[i].t] = i;
    return c;
  }

  function wilderAtr(bars, len) {
    const L = Math.max(1, Math.round(len || 14));
    const out = fill(NaN, bars.length);
    let prev = NaN;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const tr = isFinite(prev) ? Math.max(b.h - b.l, Math.abs(b.h - prev), Math.abs(b.l - prev)) : b.h - b.l;
      out[i] = i === 0 ? tr : (out[i - 1] * (L - 1) + tr) / L;
      prev = b.c;
    }
    for (let i = 0; i < Math.min(L - 1, bars.length); i++) out[i] = NaN;
    return out;
  }

  /* A flag series: 1 on the bars where something printed, 0 everywhere else. */
  function flagSeries(n, idxs) {
    const a = new Array(n);
    for (let i = 0; i < n; i++) a[i] = 0;
    idxs.forEach(i => { if (i >= 0 && i < n) a[i] = 1; });
    return a;
  }
  /* How far back to the most recent print. A name with no print has nothing to report, so it is NaN
     rather than a huge number — `bars_since_doji < 5` must not pass on a tape that never printed one. */
  function sinceSeries(n, idxs) {
    const a = new Array(n);
    let seen = -1;
    for (let i = 0; i < n; i++) {
      if (idxs.indexOf(i) >= 0) seen = i;
      a[i] = seen < 0 ? NaN : i - seen;
    }
    return a;
  }

  function patternIdx(list, pick) {
    const out = [];
    (list || []).forEach(d => { if (!pick || pick(d)) out.push(d.i); });
    return out;
  }

  /* The two books' prints, in one stream, each with its Week 2 plan attached. A bar cannot be in both
     books by construction — a bodyless bar is left to the doji scan — so no index is written twice. */
  function bookList(c) {
    const out = [];
    [c.model.dojis, c.model.hammers].forEach(bk => {
      (bk && bk.list ? bk.list : []).forEach(d => { if (d.book) out.push({ i: d.i, kind: d.book.kind, b: d.book }); });
    });
    return out;
  }
  function bookIdx(c, pred) { return bookList(c).filter(x => pred(x.b, x.kind)).map(x => x.i); }
  /* A per-pattern series: NaN on every bar that did not print, so `book_run_in < -10` cannot pass on a
     bare candle and quietly call it a reversal. */
  function bookSeries(c, f) {
    const a = fill(NaN, c.n);
    bookList(c).forEach(x => { const v = f(x.b, x.kind); if (isFinite(v)) a[x.i] = v; });
    return a;
  }
  /* The plan the class would act on today: the newest print that clears every gate and whose level has
     not been taken yet. Broadcast as a scalar because a scanner asks "is there a plan, and at what
     number", not "what did the tape do on bar 61". */
  function takeOf(c) {
    const a = c.model.dojis ? c.model.dojis.take : null, b = c.model.hammers ? c.model.hammers.take : null;
    return a && b ? (a.i > b.i ? a : b) : (a || b || null);
  }

  /* ------------------------------------------------------------------ fields
     Each entry says how to build the series and what to print in the evidence line. Scalars from the
     engine's own read are broadcast, so they can be compared against prices the same way. */
  const FIELDS = {
    open: { txt: 'open', get: c => one(c.bars, b => b.o) },
    high: { txt: 'high', get: c => one(c.bars, b => b.h) },
    low: { txt: 'low', get: c => one(c.bars, b => b.l) },
    close: { txt: 'close', get: c => one(c.bars, b => b.c) },
    volume: { txt: 'volume', get: c => one(c.bars, b => b.v) },
    vol: { txt: 'volume', get: c => FIELDS.volume.get(c) },
    hl2: { txt: '(high+low)/2', get: c => one(c.bars, b => (b.h + b.l) / 2) },
    hlc3: { txt: '(high+low+close)/3', get: c => one(c.bars, b => (b.h + b.l + b.c) / 3) },
    typical: { txt: '(high+low+close)/3', get: c => FIELDS.hlc3.get(c) },
    range: { txt: 'bar range', get: c => one(c.bars, b => b.h - b.l) },
    body: { txt: 'bar body', get: c => one(c.bars, b => Math.abs(b.c - b.o)) },
    up_shadow: { txt: 'upper shadow', get: c => one(c.bars, b => b.h - Math.max(b.o, b.c)) },
    dn_shadow: { txt: 'lower shadow', get: c => one(c.bars, b => Math.min(b.o, b.c) - b.l) },
    is_up: { txt: 'bar direction', get: c => one(c.bars, b => (b.c >= b.o ? 1 : 0)) },
    is_down: { txt: 'bar direction', get: c => one(c.bars, b => (b.c < b.o ? 1 : 0)) },
    closed: { txt: 'bar closed', get: c => one(c.bars, b => (b.closed === false ? 0 : 1)) },
    atr: { txt: 'ATR 14', get: c => (c.model.atr && c.model.atr.length === c.n ? c.model.atr.slice() : wilderAtr(c.bars, 14)) },
    vwap: { txt: 'session VWAP', get: c => (c.model.vwap ? c.model.vwap.slice() : fill(NaN, c.n)) },
    obv: { txt: 'OBV', get: c => (c.model.obv ? c.model.obv.slice() : fill(NaN, c.n)) },
    rvol: { txt: 'RVOL', get: c => fill(c.model.volume ? c.model.volume.rvol : NaN, c.n) },
    score: { txt: 'structure score', get: c => fill(c.read().score, c.n) },
    confidence: { txt: 'read confidence', get: c => fill(c.read().confidence, c.n) },
    trend_dir: { txt: 'trend direction', get: c => fill(c.read().trendDir, c.n) },
    bull_seq: { txt: 'HH/HL sequence', get: c => fill(c.model.structure ? c.model.structure.bullScore : NaN, c.n) },
    pos_in_range: { txt: 'position in range', get: c => fill(c.model.posInRange, c.n) },
    /* The two levels the engine says actually bind, and how far the last close sits from each in
       percent. "Within 1.5% of resistance" is the single most-used Chartink clause, and here it is
       measured against a close-backed swing rather than a rolling high. */
    range_lo: { txt: 'range low', get: c => fill(c.model.rangeLo, c.n) },
    range_hi: { txt: 'range high', get: c => fill(c.model.rangeHi, c.n) },
    dist_res: { txt: '% to resistance', get: c => fill(c.model.structure ? c.model.structure.distRes : NaN, c.n) },
    dist_sup: { txt: '% to support', get: c => fill(c.model.structure ? c.model.structure.distSup : NaN, c.n) },
    atr_pct: { txt: 'ATR as % of price', get: c => { const a = c.model.lastAtr, p = c.model.last ? c.model.last.c : NaN;
      return fill(a > 0 && isFinite(p) && p > 0 ? 100 * a / p : NaN, c.n); } },
    bar_count: { txt: 'bars on the tape', get: c => fill(c.n, c.n) },
    ago: { txt: 'bars from the last', get: c => { const a = new Array(c.n); for (let i = 0; i < c.n; i++) a[i] = c.n - 1 - i; return a; } },
    doji: { txt: 'doji printed', get: c => flagSeries(c.n, patternIdx(c.model.dojis ? c.model.dojis.list : null)) },
    doji_up: { txt: 'doji in an uptrend', get: c => flagSeries(c.n, patternIdx(c.model.dojis ? c.model.dojis.list : null, d => d.trendLabel === 'uptrend')) },
    doji_dn: { txt: 'doji in a downtrend', get: c => flagSeries(c.n, patternIdx(c.model.dojis ? c.model.dojis.list : null, d => d.trendLabel === 'downtrend')) },
    bars_since_doji: { txt: 'bars since a doji', get: c => sinceSeries(c.n, patternIdx(c.model.dojis ? c.model.dojis.list : null)) },
    hammer: { txt: 'hammer-family print', get: c => flagSeries(c.n, patternIdx(c.model.hammers ? c.model.hammers.list : null)) },
    hammer_bull: { txt: 'bullish hammer', get: c => flagSeries(c.n, patternIdx(c.model.hammers ? c.model.hammers.list : null, d => d.impl === 'bull')) },
    hammer_bear: { txt: 'bearish hammer', get: c => flagSeries(c.n, patternIdx(c.model.hammers ? c.model.hammers.list : null, d => d.impl === 'bear')) },
    hammer_rev: { txt: 'hammer reversal held', get: c => flagSeries(c.n, patternIdx(c.model.hammers ? c.model.hammers.list : null, d => d.outcome === 'reversed')) },
    bars_since_hammer: { txt: 'bars since a hammer', get: c => sinceSeries(c.n, patternIdx(c.model.hammers ? c.model.hammers.list : null)) },
    break_up: { txt: 'accepted break up', get: c => flagSeries(c.n, (c.model.signals || []).filter(s => s.dir === 'up').map(s => s.i)) },
    break_dn: { txt: 'accepted break down', get: c => flagSeries(c.n, (c.model.signals || []).filter(s => s.dir === 'down').map(s => s.i)) },
    /* Week 2's plan book. These are the class's own Chartink clauses, read off this desk's engine:
       the run that ran into the bar, what the pattern's raw extremes cost, and whether every gate
       clears. A per-pattern series is NaN on a bar that never printed, so a scanner cannot pass on a
       bare candle; the `take_` scalars are the one plan the class would act on today. */
    take_live: { txt: 'a class plan is armed', get: c => fill(takeOf(c) ? 1 : 0, c.n) },
    take_count: { txt: 'prints clearing the class book', get: c => fill((c.model.dojis ? c.model.dojis.trades : 0) + (c.model.hammers ? c.model.hammers.trades : 0), c.n) },
    take_side: { txt: 'class plan side (long 1 / short -1)', get: c => { const t = takeOf(c); return fill(t ? (t.book.side === 'long' ? 1 : -1) : NaN, c.n); } },
    take_entry: { txt: 'class plan level', get: c => { const t = takeOf(c); return fill(t ? t.book.entry : NaN, c.n); } },
    take_stop: { txt: 'class plan stop', get: c => { const t = takeOf(c); return fill(t ? t.book.stop : NaN, c.n); } },
    take_target: { txt: 'class plan target', get: c => { const t = takeOf(c); return fill(t ? t.book.target : NaN, c.n); } },
    take_cost_pct: { txt: 'class plan stop cost %', get: c => { const t = takeOf(c); return fill(t ? t.book.cost : NaN, c.n); } },
    take_gain_pct: { txt: 'class plan target gain %', get: c => { const t = takeOf(c); return fill(t ? t.book.gainPct : NaN, c.n); } },
    take_run_in_pct: { txt: '% that ran into the armed plan', get: c => { const t = takeOf(c); return fill(t ? t.book.runIn : NaN, c.n); } },
    bars_since_take: { txt: 'bars since the armed plan', get: c => { const t = takeOf(c); return fill(t ? c.n - 1 - t.i : NaN, c.n); } },
    book_take: { txt: 'this bar clears the class book', get: c => flagSeries(c.n, bookIdx(c, b => b.tradeable)) },
    book_run_in_pct: { txt: '% that ran into the pattern bar', get: c => bookSeries(c, b => b.runIn) },
    book_cost_pct: { txt: 'pattern stop cost %', get: c => bookSeries(c, b => b.cost) },
    book_gain_pct: { txt: 'pattern target gain %', get: c => bookSeries(c, b => b.gainPct) },
    book_side: { txt: 'pattern plan side (long 1 / short -1)', get: c => bookSeries(c, b => (b.side === 'long' ? 1 : b.side === 'short' ? -1 : NaN)) }
  };

  /* The structure read is the engine's own verdict, so it is asked for once per tape and only if the
     condition actually names it. */
  function readOf(c) {
    if (!c._read) {
      let call = null;
      try { call = SD.Analysis.call(c.model, { horizon: 5 }); } catch (e) { call = null; }
      const t = call && call.trend;
      c._read = {
        score: call && isFinite(call.score) ? call.score : NaN,
        confidence: call && isFinite(call.confidence) ? call.confidence : NaN,
        trendDir: t === 'Higher' ? 1 : t === 'Lower' ? -1 : t === 'Sideways' || t === 'range' ? 0 : NaN
      };
    }
    return c._read;
  }

  /* ------------------------------------------------------------------ functions
     Arity is checked against the parse, so `sma(close)` says what is missing instead of inventing a
     period. The period argument is read off the *last* value of its series — a constant, in practice. */
  function periodOf(node, c, dflt) {
    if (!node) return dflt;
    const v = last(ev(node, c).arr);
    return isFinite(v) && v > 0 ? Math.round(v) : dflt;
  }
  function scalarOf(node, c, dflt) {
    if (!node) return dflt;
    const v = last(ev(node, c).arr);
    return isFinite(v) ? v : dflt;
  }

  const FUNCS = {
    prev: { min: 1, max: 2,
      run: (args, c) => { const s = ev(args[0], c).arr; const k = periodOf(args[1], c, 1); const o = fill(NaN, c.n); for (let i = k; i < c.n; i++) o[i] = s[i - k]; return o; } },
    shift: { min: 1, max: 2, run: (args, c) => FUNCS.prev.run(args, c) },

    sma: { min: 1, max: 2, run: (args, c) => Ind.sma(ev(args[0], c).arr, periodOf(args[1], c, 20)) },
    ema: { min: 1, max: 2, run: (args, c) => Ind.ema(ev(args[0], c).arr, periodOf(args[1], c, 20)) },
    rsi: { min: 1, max: 2, run: (args, c) => Ind.rsi(ev(args[0], c).arr, periodOf(args[1], c, 14)) },
    atr: { min: 0, max: 1, run: (args, c) => wilderAtr(c.bars, periodOf(args[0], c, 14)) },
    macd: { min: 0, max: 3, run: (args, c) => Ind.macd(closed(c), scalarOf(args[0], c, 12), scalarOf(args[1], c, 26), scalarOf(args[2], c, 9)).line },
    macd_line: { min: 0, max: 3, run: (args, c) => FUNCS.macd.run(args, c) },
    macd_signal: { min: 0, max: 3, run: (args, c) => Ind.macd(closed(c), scalarOf(args[0], c, 12), scalarOf(args[1], c, 26), scalarOf(args[2], c, 9)).signal },
    macd_hist: { min: 0, max: 3, run: (args, c) => Ind.macd(closed(c), scalarOf(args[0], c, 12), scalarOf(args[1], c, 26), scalarOf(args[2], c, 9)).hist },
    bb_mid: { min: 0, max: 2, run: (args, c) => Ind.bbands(closed(c), periodOf(args[0], c, 20), scalarOf(args[1], c, 2)).mid },
    bb_upper: { min: 0, max: 2, run: (args, c) => Ind.bbands(closed(c), periodOf(args[0], c, 20), scalarOf(args[1], c, 2)).upper },
    bb_lower: { min: 0, max: 2, run: (args, c) => Ind.bbands(closed(c), periodOf(args[0], c, 20), scalarOf(args[1], c, 2)).lower },
    stoch_k: { min: 0, max: 1, run: (args, c) => Ind.stoch(c.bars, periodOf(args[0], c, 14), 3).k },
    stoch_d: { min: 0, max: 2, run: (args, c) => Ind.stoch(c.bars, periodOf(args[0], c, 14), periodOf(args[1], c, 3)).d },
    change: { min: 1, max: 2, run: (args, c) => { const s = ev(args[0], c).arr; const k = periodOf(args[1], c, 1); const o = fill(NaN, c.n); for (let i = k; i < c.n; i++) o[i] = s[i] - s[i - k]; return o; } },
    pct_change: { min: 1, max: 2, run: (args, c) => { const s = ev(args[0], c).arr; const k = periodOf(args[1], c, 1); const o = fill(NaN, c.n); for (let i = k; i < c.n; i++) o[i] = s[i - k] !== 0 ? 100 * (s[i] - s[i - k]) / Math.abs(s[i - k]) : NaN; return o; } },
    abs: { min: 1, max: 1, run: (args, c) => one(ev(args[0], c).arr, Math.abs) },
    min: { min: 2, max: 2, run: (args, c) => pair(ev(args[0], c).arr, ev(args[1], c).arr, (x, y) => (isFinite(x) && isFinite(y) ? Math.min(x, y) : isFinite(x) ? x : y)) },
    max: { min: 2, max: 2, run: (args, c) => pair(ev(args[0], c).arr, ev(args[1], c).arr, (x, y) => (isFinite(x) && isFinite(y) ? Math.max(x, y) : isFinite(x) ? x : y)) },
    round: { min: 1, max: 1, run: (args, c) => one(ev(args[0], c).arr, v => (isFinite(v) ? Math.round(v) : NaN)) },

    crossover: { min: 2, max: 2, run: (args, c) => cross(c, ev(args[0], c), ev(args[1], c), true) },
    crossunder: { min: 2, max: 2, run: (args, c) => cross(c, ev(args[0], c), ev(args[1], c), false) },
    cross_above: { min: 2, max: 2, run: (args, c) => FUNCS.crossover.run(args, c) },
    cross_below: { min: 2, max: 2, run: (args, c) => FUNCS.crossunder.run(args, c) },
    in_range: { min: 3, max: 3, run: (args, c) => { const x = ev(args[0], c).arr, lo = ev(args[1], c).arr, hi = ev(args[2], c).arr; return pair(x, pair(lo, hi, (a, b) => [a, b]), (v, lb) => (isFinite(v) && v >= lb[0] && v <= lb[1] ? 1 : 0)); } },
    every: { min: 2, max: 2, run: (args, c) => windowAll(ev(args[0], c).arr, periodOf(args[1], c, 1), c.n) },
    some: { min: 2, max: 2, run: (args, c) => windowAny(ev(args[0], c).arr, periodOf(args[1], c, 1), c.n) },
    count_if: { min: 2, max: 2, run: (args, c) => windowCount(ev(args[0], c).arr, periodOf(args[1], c, 1), c.n) },
    highest: { min: 1, max: 2, run: (args, c) => rolling(ev(args[0], c).arr, periodOf(args[1], c, 20), c.n, (a, b) => Math.max(a, b), -Infinity) },
    lowest: { min: 1, max: 2, run: (args, c) => rolling(ev(args[0], c).arr, periodOf(args[1], c, 20), c.n, (a, b) => Math.min(a, b), Infinity) },
    sum: { min: 1, max: 2, run: (args, c) => rolling(ev(args[0], c).arr, periodOf(args[1], c, 20), c.n, (a, b) => a + b, 0) }
  };

  function closed(c) { return FIELDS.close.get(c); }

  function rolling(arr, len, n, f, seed) {
    const L = Math.max(1, len);
    const o = fill(NaN, n);
    for (let i = L - 1; i < n; i++) {
      let acc = seed, seen = false;
      for (let j = i - L + 1; j <= i; j++) if (isFinite(arr[j])) { acc = f(acc, arr[j]); seen = true; }
      o[i] = seen ? acc : NaN;
    }
    return o;
  }
  function windowAll(cond, len, n) {
    const L = Math.max(1, len);
    const o = fill(0, n);
    for (let i = L - 1; i < n; i++) {
      let ok = true;
      for (let j = i - L + 1; j <= i; j++) if (!(cond[j] > 0)) { ok = false; break; }
      o[i] = ok ? 1 : 0;
    }
    return o;
  }
  function windowAny(cond, len, n) {
    const L = Math.max(1, len);
    const o = fill(0, n);
    for (let i = L - 1; i < n; i++) {
      let ok = false;
      for (let j = i - L + 1; j <= i; j++) if (cond[j] > 0) { ok = true; break; }
      o[i] = ok ? 1 : 0;
    }
    return o;
  }
  function windowCount(cond, len, n) {
    const L = Math.max(1, len);
    const o = fill(NaN, n);
    for (let i = L - 1; i < n; i++) {
      let k = 0;
      for (let j = i - L + 1; j <= i; j++) if (cond[j] > 0) k++;
      o[i] = k;
    }
    return o;
  }

  /* A cross is a one-bar event: true on the bar that landed on the far side, and only when both sides
     were readable on the bar before it. Recorded as a term so the ledger can name what crossed. */
  function cross(c, A, B, up) {
    const o = fill(0, c.n);
    for (let i = 1; i < c.n; i++) {
      const a0 = A.arr[i - 1], a1 = A.arr[i], b0 = B.arr[i - 1], b1 = B.arr[i];
      if (!isFinite(a0) || !isFinite(a1) || !isFinite(b0) || !isFinite(b1)) continue;
      if (up ? (a1 > b1 && a0 <= b0) : (a1 < b1 && a0 >= b0)) o[i] = 1;
    }
    c.terms.push({ kind: up ? 'crossover' : 'crossunder', a: A.txt, b: B.txt,
      av: last(A.arr), bv: last(B.arr), at: lastIndexOf(o, 1), ok: last(o) > 0 });
    return o;
  }
  function lastIndexOf(arr, want) {
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] === want) return i;
    return -1;
  }

  /* ------------------------------------------------------------------ evaluation
     Returns {arr, txt}: the series plus the words that produced it, which is what makes the result
     table readable — "close 1,164.90" is the trader's own sentence coming back with numbers in it. */
  function ev(node, c) {
    if (c && c.cache) { const hit = c.cache.get(node); if (hit) return hit; }
    const r = evalNode(node, c);
    if (c && c.cache) c.cache.set(node, r);
    return r;
  }
  function evalNode(node, c) {
    const n = c ? c.n : 1;
    switch (node.t) {
      case 'num': return { arr: fill(node.v, n), txt: String(node.v) };
      case 'id': {
        const f = FIELDS[node.name];
        if (!f) throw new Error('no field or study called “' + node.name + '”');
        if (!c.fields[node.name]) c.fields[node.name] = { arr: f.get(c), txt: f.txt };
        return { arr: c.fields[node.name].arr, txt: f.txt };
      }
      case 'group': return ev(node.a, c);
      case 'neg': { const a = ev(node.a, c); return { arr: one(a.arr, v => -v), txt: '-' + a.txt }; }
      /* The parser keeps a comparison as its own node so the chained-comparison check can see it, but
         the maths is the same elementwise pair — the branch below picks the behaviour from the operator. */
      case 'cmp':
      case 'bin': {
        const a = ev(node.a, c), b = ev(node.b, c);
        if (CMP_OPS.indexOf(node.op) >= 0) {
          const arr = cmpArr(node.op, a.arr, b.arr);
          if (c) c.terms.push({ kind: 'cmp', op: node.op, a: a.txt, b: b.txt, av: last(a.arr), bv: last(b.arr), ok: last(arr) > 0 });
          return { arr: arr, txt: a.txt + ' ' + node.op + ' ' + b.txt };
        }
        return { arr: pair(a.arr, b.arr, (x, y) => (node.op === '+' ? x + y : node.op === '-' ? x - y : node.op === '*' ? x * y : x / y)),
          txt: a.txt + ' ' + node.op + ' ' + b.txt };
      }
      case 'and': { const a = ev(node.a, c), b = ev(node.b, c); return { arr: pair(a.arr, b.arr, (x, y) => (x > 0 && y > 0 ? 1 : 0)), txt: a.txt + ' and ' + b.txt }; }
      case 'or': { const a = ev(node.a, c), b = ev(node.b, c); return { arr: pair(a.arr, b.arr, (x, y) => (x > 0 || y > 0 ? 1 : 0)), txt: a.txt + ' or ' + b.txt }; }
      case 'not': { const a = ev(node.a, c); return { arr: one(a.arr, v => (v > 0 ? 0 : 1)), txt: 'not ' + a.txt }; }
      case 'call': {
        const fn = FUNCS[node.name];
        if (!fn) throw new Error('no function called “' + node.name + '”');
        const got = node.args.length;
        if (got < fn.min || got > fn.max) {
          throw new Error(fnName(node.name) + ' takes ' + (fn.min === fn.max ? fn.min : fn.min + ' to ' + fn.max) +
            ' argument' + (fn.max === 1 ? '' : 's') + ', this gave ' + got);
        }
        const arr = fn.run(node.args, c);
        const txt = (fn.txt || (x => fnName(node.name) + '(' + x + ')'))(node.args.map(a => ev(a, c).txt).join(', '));
        return { arr: arr, txt: txt };
      }
      default: throw new Error('cannot evaluate that');
    }
  }
  function fnName(n) { return n; }

  /* A bare field used as a condition — `doji_up`, `hammer_bear` — is a claim about the last bar, so it
     earns a term line too. Without this the ledger would say "passed" and show nothing. */
  function noteTruth(node, c, arr, txt) {
    if (node.t === 'cmp' || node.t === 'and' || node.t === 'or' || node.t === 'not' || node.t === 'group') return;
    c.terms.push({ kind: 'truth', op: 'is true', a: txt, b: '', av: last(arr), bv: NaN, ok: last(arr) > 0 });
  }

  /* ------------------------------------------------------------------ one condition, one tape */
  function run(src, model) {
    const out = { ok: false, pass: false, err: '', terms: [], refs: '', expr: String(src || '').trim() };
    const expr = out.expr;
    if (!expr) { out.err = 'nothing to evaluate — the condition is empty'; return out; }
    const lx = lex(expr);
    if (lx.err) { out.err = lx.err; return out; }
    const ps = parser(lx.tokens);
    if (ps.err) { out.err = ps.err; return out; }
    const c = ctxOf(model);
    if (!c) { out.err = 'no tape for this name'; return out; }
    c.read = () => readOf(c);
    try {
      const r = ev(ps.n, c);
      noteTruth(ps.n, c, r.arr, r.txt);
      out.ok = true;
      out.pass = truthy(r.arr) === 1;
      out.terms = c.terms;
      out.txt = r.txt;
      out.series = r.arr;
    } catch (e) {
      out.err = String(e && e.message || e);
    }
    return out;
  }

  /* Every name the condition mentions, with the number the tape actually shows for it. This is the
     strip under a result row: the trader sees the inputs, not just the verdict. */
  function values(src, model) {
    const lx = lex(src);
    if (lx.err) return [];
    const ps = parser(lx.tokens);
    if (ps.err) return [];
    const c = ctxOf(model);
    if (!c) return [];
    c.read = () => readOf(c);
    const seen = {};
    const out = [];
    const walk = node => {
      if (!node) return;
      if (node.t === 'id' && FIELDS[node.name]) {
        if (seen[node.name]) return;
        seen[node.name] = 1;
        const v = last(ev(node, c).arr);
        out.push({ k: FIELDS[node.name].txt, v: v });
        return;
      }
      if (node.t === 'call' && FUNCS[node.name] && !node.args.length && lastOfName(node.name)) {
        const v = last(ev(node, c).arr);
        out.push({ k: node.name + '()', v: v });
        return;
      }
      ['a', 'b'].forEach(k => walk(node[k]));
      (node.args || []).forEach(walk);
    };
    walk(ps.n);
    return out;
  }
  function lastOfName(n) { return FIELDS[n] ? null : FUNCS[n]; }

  /* ------------------------------------------------------------------ the Screen tab
     Everything above is pure maths and never touches the page. This section is the view: a universe
     picker, the sentences the trader types into them, and a queue that reads two tapes at a time
     because the free relays are shared with every other tab on this desk. Nothing here decides a
     verdict — it calls the engine above, so the harness and the tab can never disagree. */
  const $ = U.$, $$ = U.$$;
  const POOL = 2;                    // same budget the Watch list uses; parallel relays throttle harder
  const CUR_SYM = { INR: '₹', USD: '$', GBP: '£', EUR: '€', JPY: '¥', CHF: 'CHF', SGD: 'S$', AUD: 'A$', MYR: 'RM' };

  /* Presets are written with the same words a hand-typed condition uses — they are starting points the
     user can read and edit, not opaque recipes. `range` is part of a preset because a 200-day average
     cannot exist on a six-month window, and a scan that quietly returns nothing is worse than one that
     asks for the bars it needs. */
  const PRESETS = [
    { id: 'golden', name: 'Golden cross — 50 above 200', range: '1y',
      conds: ['sma(close, 50) > sma(close, 200)', 'close > sma(close, 50)', 'trend_dir > 0'] },
    { id: 'breakout', name: '20-day breakout on volume',
      conds: ['close > highest(prev(high), 20)', 'volume > 1.5 * sma(volume, 20)', 'rvol > 1.3'] },
    { id: 'oversold', name: 'RSI oversold, first up bar',
      conds: ['rsi(close, 14) < 35', 'close > prev(close)'] },
    { id: 'nr7', name: 'NR7 — narrowest bar in seven',
      conds: ['range <= lowest(range, 7)', 'pos_in_range > 0.5'] },
    { id: 'hammer', name: 'Bullish hammer near support',
      conds: ['hammer_bull == 1', 'dist_sup < 3'] },
    { id: 'doji', name: 'Doji armed in an uptrend',
      conds: ['doji_up == 1', 'bars_since_doji <= 1', 'score > 5'] },
    /* The two scanners the class actually ran on Chartink, rebuilt from this engine's own books. They
       read on the last bar because that is what a scanner is for — "what can I trade tomorrow morning"
       — and each clause is one of the lesson's sentences, so the preset can be argued with line by line. */
    { id: 'w2hammer', name: 'Week 2 · hammer after a fall, heavier volume',
      conds: ['hammer_bull == 1', 'dn_shadow > 2 * body', 'up_shadow < 0.15 * body', 'volume > prev(volume)', 'book_run_in_pct < -10'] },
    { id: 'w2doji', name: 'Week 2 · doji after a 10-12% move',
      conds: ['doji == 1', 'abs(book_run_in_pct) >= 10'] },
    { id: 'w2plan', name: 'Week 2 · a class plan is armed and affordable',
      conds: ['take_live == 1', 'take_cost_pct <= 3', 'bars_since_take <= 12'] },
    { id: 'top', name: 'Closing the range at its top', conds: ['pos_in_range > 0.9', 'trend_dir > 0'] },
    { id: 'breakdown', name: 'Confirmed breakdown', conds: ['break_dn == 1', 'trend_dir < 0'] },
    { id: 'structure', name: 'Structure buy, volume confirmed',
      conds: ['score > 6', 'rvol > 1.3', 'confidence > 50'] },
    { id: 'above200', name: 'Above the 200-day average', range: '1y',
      conds: ['close > ema(close, 200)', 'bull_seq > 50'] }
  ];

  const COLS = [
    { k: 'sym', label: 'Symbol', num: false },
    { k: 'last', label: 'Last', num: true },
    { k: 'chg', label: 'Chg', num: true },
    { k: 'rvol', label: 'RVOL', num: true },
    { k: 'score', label: 'Score /10', num: true },
    { k: 'hits', label: 'Passing', num: true },
    { k: 'verdict', label: 'Verdict', num: false },
    { k: 'why', label: 'Why', num: false }
  ];

  let api = null;
  let st = { conds: [{ id: 1, text: 'close > sma(close, 50)' }], join: 'all', universe: 'holdings',
    cap: 40, interval: '1d', range: '6mo', show: 'pass', sort: 'score', dir: -1, bookOnly: true };
  let seqId = 2;
  let tapes = {};                    // key -> { series, model, spec, error, from }
  let results = [];                  // one row per name read in the last run
  let lastList = [];                 // the universe the last run was pointed at, so an edit can re-score without refetching
  let open = {};                     // key -> true while its evidence row is expanded
  let busy = false, stopFlag = false;
  /* collect() fills results with the warm-tape preview too, so an empty array cannot mean "no scan
     has run". Without a separate flag the idle line printed once per session and then a re-entered
     tab left the static HTML default standing next to rows on the screen. */
  let ranAt = 0;

  function init(bridge) {
    api = bridge;
    const saved = U.store.get('screen', null);
    if (saved) {
      if (Array.isArray(saved.conds) && saved.conds.length) {
        st.conds = saved.conds.map(c => ({ id: seqId++, text: String(c.text || c || '') }));
      }
      if (saved.join === 'all' || saved.join === 'any') st.join = saved.join;
      if (saved.universe) st.universe = saved.universe;
      if (Number(saved.cap) > 0) st.cap = U.clamp(Math.round(+saved.cap), 1, 200);
      if (saved.show === 'all' || saved.show === 'pass') st.show = saved.show;
      if (saved.sort) st.sort = saved.sort;
      st.dir = saved.dir === 1 ? 1 : -1;
      // Absent from an older save means the default: a screen over the book, not over names nobody owns.
      if (saved.bookOnly !== undefined) st.bookOnly = !!saved.bookOnly;
    }
    bind();
    paintPresets();
    paintConds();
    paintSaved();
    paintRef();
    render();
  }

  function save() {
    U.store.set('screen', { conds: st.conds.map(c => ({ id: c.id, text: c.text })), join: st.join,
      universe: st.universe, cap: st.cap, show: st.show, sort: st.sort, dir: st.dir, bookOnly: st.bookOnly });
  }
  function activeConds() { return st.conds.filter(c => String(c.text || '').trim()); }

  function bind() {
    U.on($('#screenRun'), 'click', () => runScan(false));
    U.on($('#screenAgain'), 'click', () => runScan(true));
    U.on($('#screenStop'), 'click', () => { stopFlag = true; setStatus('Stopping after the tapes already in flight…'); });
    U.on($('#screenExport'), 'click', exportCsv);
    U.on($('#screenUniverse'), 'change', e => {
      st.universe = e.target.value;
      $('#screenPaste').hidden = st.universe !== 'paste';
      save(); render();
    });
    /* Book-only filters what is already on screen; a run re-reads the scoped universe. Keeping them
       separate means toggling this never spends a relay request. */
    U.on($('#screenBook'), 'change', e => {
      st.bookOnly = e.target.checked; save();
      lastList = bookFilter(lastList);
      render();
      setStatus(st.bookOnly
        ? 'Book only — names you do not hold are hidden from this screen. Press Run scan to read the scoped universe.'
        : 'Book only off — every name the universe offers is in play again.');
    });
    U.on($('#screenCap'), 'change', e => { st.cap = U.clamp(Math.round(Number(e.target.value) || 40), 1, 200); e.target.value = st.cap; save(); render(); });
    U.on($('#screenMatch'), 'change', e => { st.join = e.target.value === 'any' ? 'any' : 'all'; save(); render(); });
    U.on($('#screenShow'), 'change', e => { st.show = e.target.value; save(); paint(); });
    U.on($('#screenPaste'), 'input', () => render());
    const specChange = () => {
      const changed = SD.Watch.setSpec({ interval: $('#screenInterval').value, range: $('#screenRange').value });
      st.interval = SD.Watch.spec().interval; st.range = SD.Watch.spec().range;
      $('#screenInterval').value = st.interval; $('#screenRange').value = st.range;
      /* The Watch list owns the tape cache. Changing the bar size invalidates it for everyone, so the
         rows this tab already read have to be re-read rather than quietly re-ranked on old bars. */
      if (changed) { tapes = {}; if (SD.Holdings) SD.Holdings.syncSpec(); SD.Scan.reload(); }
      render();
    };
    U.on($('#screenInterval'), 'change', specChange);
    U.on($('#screenRange'), 'change', specChange);
    U.on($('#screenAdd'), 'click', () => { st.conds.push({ id: seqId++, text: '' }); paintConds(); focusLast(); });
    U.on($('#screenPreset'), 'change', e => {
      const p = PRESETS.filter(x => x.id === e.target.value)[0];
      if (!p) return;
      st.conds = p.conds.map(t => ({ id: seqId++, text: t }));
      if (p.range) {
        const changed = SD.Watch.setSpec({ interval: st.interval, range: p.range });
        st.range = SD.Watch.spec().range; st.interval = SD.Watch.spec().interval;
        $('#screenRange').value = st.range; $('#screenInterval').value = st.interval;
        if (changed) { tapes = {}; if (SD.Holdings) SD.Holdings.syncSpec(); SD.Scan.reload(); }
      }
      paintConds(); save(); render();
      setStatus(p.name + ' loaded — ' + (p.range ? 'needs the ' + p.range + ' window, ' : '') +
        'press Run scan to read the names.');
      e.target.value = '';
    });
    U.on($('#screenSave'), 'click', saveScan);
    U.on($('#screenUseSaved'), 'change', e => {
      const s = scans()[Number(e.target.value)];
      if (!s) { paintSaved(); return; }
      st.conds = s.conds.map(t => ({ id: seqId++, text: t }));
      st.join = s.join === 'any' ? 'any' : 'all';
      if (s.universe) st.universe = s.universe;
      if (Number(s.cap) > 0) st.cap = U.clamp(Math.round(+s.cap), 1, 200);
      if (s.range) {
        SD.Watch.setSpec({ interval: s.interval || st.interval, range: s.range });
        st.range = SD.Watch.spec().range; st.interval = SD.Watch.spec().interval;
      }
      $('#screenUniverse').value = st.universe; $('#screenCap').value = st.cap;
      $('#screenMatch').value = st.join; $('#screenRange').value = st.range; $('#screenInterval').value = st.interval;
      $('#screenPaste').hidden = st.universe !== 'paste';
      tapes = {};
      paintConds(); save(); render();
    });
    U.on($('#screenDropSaved'), 'click', () => {
      const i = Number($('#screenUseSaved').value);
      const all = scans();
      if (!isFinite(i) || !all[i]) return;
      all.splice(i, 1);
      U.store.set('screen.scans', all);
      paintSaved();
    });
    U.on($('#screenHead'), 'click', e => {
      const th = e.target.closest && e.target.closest('th[data-sk]');
      if (!th) return;
      const k = th.dataset.sk;
      if (st.sort === k) st.dir = -st.dir; else { st.sort = k; st.dir = (COLS.filter(c => c.k === k)[0] || {}).num ? -1 : 1; }
      save(); paint();
    });
    // One delegated handler: rows are rebuilt on every paint, so per-row listeners leak.
    U.on($('#screenBody'), 'click', e => {
      const tr = e.target.closest && e.target.closest('tr.sr-row');
      if (!tr) return;
      const key = tr.dataset.key;
      if (e.target.closest('button.sr-desk')) { openSymbol(key); return; }
      open[key] = !open[key];
      paint();
    });
    U.on($('#screenBody'), 'keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest && e.target.closest('tr.sr-row');
      if (!tr) return;
      e.preventDefault();
      open[tr.dataset.key] = !open[tr.dataset.key];
      paint();
    });
    // Typed sentences are edited in place; the table only re-runs on a change, not on every keystroke.
    U.on($('#screenConds'), 'input', e => {
      const inp = e.target.closest && e.target.closest('input[data-ci]');
      if (!inp) return;
      const c = st.conds[Number(inp.dataset.ci)];
      if (c) c.text = inp.value;
    });
    U.on($('#screenConds'), 'change', e => {
      /* A new sentence changes the verdict, not just the layout, so it re-scores the tapes already in
         hand — lastList is kept for exactly this, and no name is re-requested. */
      if (e.target.closest && e.target.closest('input[data-ci]')) { save(); render(); }
    });
    U.on($('#screenConds'), 'click', e => {
      const rm = e.target.closest && e.target.closest('button.sr-rm');
      if (!rm) return;
      st.conds.splice(Number(rm.dataset.ci), 1);
      if (!st.conds.length) st.conds.push({ id: seqId++, text: '' });
      paintConds(); save(); render();
    });
    U.on($('#screenConds'), 'keydown', e => {
      if (e.key === 'Enter' && e.target.closest && e.target.closest('input[data-ci]')) { e.preventDefault(); runScan(false); }
    });
  }

  function openSymbol(key) {
    if (api && api.openSymbol) api.openSymbol(key);
  }
  function focusLast() {
    const rows = $$('#screenConds input[data-ci]');
    if (rows.length) rows[rows.length - 1].focus();
  }

  /* ------------------------------------------------------------------ condition rows */
  /* The preset menu is built from PRESETS, not typed into the page — a second list of the same scans
     is a second thing to keep in sync, and it would drift. */
  function paintPresets() {
    const sel = $('#screenPreset');
    if (!sel) return;
    sel.innerHTML = '<option value="">— pick a rule set —</option>' + PRESETS.map(p =>
      '<option value="' + p.id + '">' + U.escapeHtml(p.name) + (p.range ? ' · needs ' + p.range : '') + '</option>').join('');
  }

  function paintConds() {
    const host = $('#screenConds');
    host.innerHTML = st.conds.map((c, i) =>
      '<div class="sr-line"><span class="sr-n">' + (i + 1) + '</span>' +
      '<input class="sr-in" data-ci="' + i + '" value="' + U.escapeHtml(c.text) + '" spellcheck="false" ' +
      'placeholder="e.g. close > highest(prev(high), 20) and volume > 1.5 * sma(volume, 20)" ' +
      'aria-label="Condition ' + (i + 1) + '"><button class="sr-rm ghost-btn" data-ci="' + i + '" type="button" title="Remove this condition">×</button></div>').join('');
  }

  /* The vocabulary is printed from the engine's own tables — a list typed out by hand would drift away
     from what the parser actually accepts. */
  function paintRef() {
    const host = $('#screenRef');
    if (!host) return;
    const fields = Object.keys(FIELDS).sort().map(k => '<code>' + k + '</code> — ' + U.escapeHtml(FIELDS[k].txt));
    const fns = Object.keys(FUNCS).sort().map(k => {
      const f = FUNCS[k];
      return '<code>' + k + '(' + (f.min === 0 ? '[' : '') + 'n' + (f.max > 1 ? (f.min === 0 ? ', n' : ', …') : '') + ']' +
        ')</code> — ' + U.escapeHtml(fnHint(k));
    });
    host.innerHTML = '<div class="sr-refgrid"><div><h4>Fields</h4><p>' + fields.join('<br>') + '</p></div>' +
      '<div><h4>Functions</h4><p>' + fns.join('<br>') + '</p></div>' +
      '<div><h4>Words</h4><p><code>&gt; &gt;= &lt; &lt;= == !=</code> compare two series bar by bar<br>' +
      '<code>and</code> / <code>&amp;&amp;</code>, <code>or</code> / <code>||</code>, <code>not</code> / <code>!</code> join sentences<br>' +
      '<code>+ - * /</code> and brackets, plus numbers like <code>1_000</code>, <code>2e3</code>, <code>1.5</code><br>' +
      'The verdict is the <b>last bar</b> on the tape, which is what “today” means in a scan.</p></div></div>';
  }
  function fnHint(k) {
    return ({
      prev: 'the value n bars earlier (n defaults to 1)', shift: 'same as prev',
      sma: 'simple average of the last n', ema: 'exponential average of the last n',
      rsi: 'Wilder RSI over n bars', atr: 'Wilder ATR over n bars',
      macd: 'MACD line', macd_line: 'MACD line', macd_signal: 'MACD signal line', macd_hist: 'MACD histogram',
      bb_mid: 'Bollinger middle band', bb_upper: 'Bollinger upper band', bb_lower: 'Bollinger lower band',
      stoch_k: 'stochastic %K', stoch_d: 'stochastic %D',
      change: 'difference from n bars ago', pct_change: 'percent change from n bars ago',
      abs: 'absolute value', min: 'smaller of two series', max: 'larger of two series', round: 'nearest whole',
      crossover: '1 on the bar the first series lands above the second', crossunder: '1 on the bar it lands below',
      cross_above: 'same as crossover', cross_below: 'same as crossunder',
      in_range: '1 while the value sits between the two bounds',
      every: '1 while the condition held for the last n bars', some: '1 if it held on any of the last n',
      count_if: 'how many of the last n bars it held',
      highest: 'the highest value in the last n bars', lowest: 'the lowest value in the last n bars',
      sum: 'the total of the last n bars'
    })[k] || '';
  }

  /* ------------------------------------------------------------------ universe */
  /* "Book only" narrows whichever universe is picked to the names this desk carries money in. The two
     switches stay separate on purpose: a universe says where names come from, this says whether the
     ones you do not own are worth showing. An empty book scopes nothing — it would screen the world
     down to silence, so every universe stays visible until there is a position to scope to. */
  function up(s) { return String(s || '').trim().toUpperCase(); }
  function heldKeys() {
    const set = {};
    (SD.Holdings ? SD.Holdings.book() : []).forEach(q => {
      set[up(q.sym)] = 1;
      const i = up(q.sym).lastIndexOf('.');
      if (i > 0) set[up(q.sym).slice(0, i)] = 1;
    });
    return set;
  }
  function bookFilter(out) {
    if (!st.bookOnly) return out;
    const set = heldKeys();
    if (!Object.keys(set).length) return out;
    return out.filter(x => set[up(x.key)] || set[up(x.key).replace(/\.[A-Z]+$/, '')]);
  }

  function universe() {
    const out = [];
    if (st.universe === 'holdings') {
      (SD.Holdings ? SD.Holdings.book() : []).forEach(q => out.push({ key: q.sym, name: SD.Tickers.nameOf(q.sym) }));
      return Promise.resolve(capped(out));
    }
    if (st.universe === 'paste') {
      const raw = String(($('#screenPaste') || {}).value || '');
      raw.split(/[\s,;]+/).forEach(t => {
        const d = SD.Data.describeSymbol(t, api.fetchCfg());
        if (d.symbol) out.push({ key: d.symbol, name: SD.Tickers.nameOf(d.symbol) });
      });
      return Promise.resolve(capped(bookFilter(out)));
    }
    if (st.universe.indexOf('watch') === 0) {
      /* The basket id is whatever follows "watch-", so measure the prefix instead of counting it:
         a hard-coded offset here silently made every single-list universe empty. */
      const only = st.universe.slice('watch-'.length);
      SD.Watch.lists().forEach(l => {
        if (st.universe !== 'watch-ALL' && only !== l.id) return;
        l.rows.forEach(r => out.push({ key: r.key, name: SD.Tickers.nameOf(r.key), basket: l.id }));
      });
      return Promise.resolve(capped(bookFilter(out)));
    }
    // NSE equities: the vendored listing, sampled evenly rather than truncated, so the first hundred
    // names are not simply the alphabet.
    return SD.Tickers.loadSeed().then(rows => {
      /* The parser labels the sheet kind (“equity”) and carries the exchange's own SERIES column
         separately; EQ is the tradeable common stock the course scans, and a blank series in some
         future drop must not silently empty the universe the way a strict equality test did.
         Renamed to the row shape every other branch uses before it is scoped: bookFilter reads
         `key`, and the listing file spells it `s`. */
      const listed = rows.filter(r => r.kind === 'equity' && String(r.series || 'EQ') === 'EQ')
        .map(r => ({ key: r.s, name: r.name }));
      /* Scoped first, then sampled: a 40-name slice of two thousand is unlikely to contain the six
         names you actually hold, and an empty table would look like the book was empty. */
      return capped(sample(bookFilter(listed), st.cap));
    });
  }
  function capped(list) {
    const seen = {}, out = [];
    list.forEach(x => { if (!seen[x.key]) { seen[x.key] = 1; out.push(x); } });
    return out.slice(0, st.cap);
  }
  function sample(arr, n) {
    if (arr.length <= n) return arr.slice();
    const out = [], step = arr.length / n;
    for (let i = 0; i < n; i++) out.push(arr[Math.floor(i * step)]);
    return out;
  }

  /* ------------------------------------------------------------------ the queue */
  function want() { return st.interval + '|' + st.range; }

  /* A tape the Watch list already holds at this exact bar size is the same tape — reading it again
     would spend the relay budget to get the same numbers back. */
  function warm(key) {
    const spec = want();
    const t = tapes[key];
    if (t && t.spec === spec) return t;
    let hit = null;
    SD.Watch.lists().forEach(l => l.rows.forEach(r => {
      if (r.key === key && r.model && r.spec === spec) hit = { series: r.series, model: r.model, spec: spec, from: 'watch list' };
    }));
    if (hit) tapes[key] = hit;
    return hit;
  }

  async function runScan(force) {
    if (busy) { setStatus('A scan is already running — press Stop to end it.'); return; }
    const conds = activeConds();
    if (!conds.length) { setStatus('Nothing to run — type a condition first.'); return; }
    const bad = conds.filter(c => !parses(c.text));
    if (bad.length) { setStatus('Condition ' + (st.conds.indexOf(bad[0]) + 1) + ' cannot be read: ' + errOf(bad[0].text)); return; }
    const list = await universe();
    /* "My Holdings book" is the default universe, so an empty book has to read as an empty book —
       not as a screener that found nothing. */
    if (!list.length) {
      setStatus(st.universe === 'paste' ? 'The pasted list has no readable symbol in it.' :
        st.universe === 'holdings' && !SD.Holdings.book().length
          ? 'Your Holdings book is empty — add a position on the Holdings tab, or pick another universe above.'
          : st.universe.indexOf('watch') === 0 ? 'That watch list has no names on it.' : 'That universe is empty.');
      return;
    }
    if (force) list.forEach(x => { delete tapes[x.key]; });
    const todo = list.filter(x => !warm(x.key));
    busy = true; stopFlag = false; ranAt = Date.now();
    $('#screenRun').disabled = true; $('#screenAgain').disabled = true; $('#screenStop').disabled = false;
    results = [];
    let done = 0;
    setStatus('reading ' + list.length + ' name(s) · ' + st.interval + ' bars · ' + st.range +
      ' window · ' + (todo.length ? todo.length + ' to request, ' + (list.length - todo.length) + ' already on this desk' : 'every tape already here') +
      ' · two at a time');
    const i = { n: 0 };
    const workers = [];
    for (let k = 0; k < Math.min(POOL, todo.length || 1); k++) workers.push(worker(todo, list, i, x => {
      done++;
      setStatus(done + ' of ' + list.length + ' names read · ' + x + (stopFlag ? ' · stopping' : ''));
      collect(list);
      paint();
    }));
    await Promise.all(workers);
    busy = false;
    $('#screenRun').disabled = false; $('#screenAgain').disabled = false; $('#screenStop').disabled = true;
    collect(list);
    paint();
    const n = readRows().length, fails = failRows().length;
    setStatus(n + ' of ' + list.length + ' names read · ' + U.fmtClock(Date.now(), 'UTC') + 'Z · ' +
      st.interval + ' bars · ' + st.range + ' window' +
      (fails ? ' · ' + fails + ' returned no tape (press Read again to retry just those)' : '') +
      (stopFlag ? ' · stopped, ' + (list.length - n) + ' never requested' : ''));
  }

  async function worker(queue, list, ctr, onOne) {
    while (!stopFlag) {
      const item = queue[ctr.n++];
      if (!item) return;
      const t = await read(item.key);
      tapes[item.key] = t;
      onOne(item.key);
    }
  }

  async function read(key) {
    const spec = want();
    try {
      const series = await SD.Data.fetchSeries({ symbol: key, interval: st.interval, range: st.range, prePost: api.cfg().prePost }, api.fetchCfg());
      return { series: series, model: SD.Analysis.run(series, api.cfg()), spec: spec, from: 'relays', error: '' };
    } catch (e) {
      return { series: null, model: null, spec: spec, from: '', error: String(e && e.message || e).slice(0, 160) };
    }
  }

  /* Score every name from the tapes on hand. Cheap enough to redo after each arrival, which is what
     keeps the table honest while the queue is still running. */
  function collect(list) {
    lastList = list;
    const conds = activeConds();
    const out = [];
    list.forEach(item => {
      const t = tapes[item.key] || warm(item.key);
      const row = { key: item.key, name: item.name, series: t && t.series, model: t && t.model,
        error: t ? t.error : 'not read', res: null, pass: false, hits: 0, chg: NaN, call: null };
      if (row.model) {
        row.chg = pctChange(row.model);
        try { row.call = SD.Analysis.call(row.model, { horizon: 5 }); } catch (e) { row.call = null; }
        row.res = conds.map(c => {
          const r = run(c.text, row.model);
          return { text: c.text, ok: r.ok, pass: r.pass, err: r.err, terms: r.terms };
        });
        const good = row.res.filter(r => r.ok);
        const errs = row.res.filter(r => !r.ok);
        row.hits = good.filter(r => r.pass).length;
        row.pass = errs.length === 0 && row.res.length > 0 &&
          (st.join === 'any' ? row.hits > 0 : row.hits === row.res.length);
        row.errTxt = errs.map(e => e.err).join(' · ');
      }
      out.push(row);
    });
    results = out;
  }

  /* results carries a row for every name in the universe — including the ones a Stop left unread —
     so "how many were read" is a count, not the array's length. Printing the length claimed a
     finished scan for a run that was halted with four names still in the queue. */
  function readRows() { return results.filter(r => r.error !== 'not read'); }
  function failRows() { return readRows().filter(r => r.error); }

  function tallyTxt() {
    const n = readRows().length, f = failRows().length;
    return n + ' read · ' + results.filter(r => r.pass).length + ' passing' +
      (f ? ' · ' + f + ' with no tape' : '') +
      (n < results.length ? ' · ' + (results.length - n) + ' not requested' : '');
  }

  function pctChange(m) {
    const n = m.bars.length;
    if (n < 2) return NaN;
    const first = m.bars[Math.max(0, n - 20)].c;
    return first > 0 ? 100 * (m.last.c - first) / first : NaN;
  }

  function parses(src) { const lx = lex(src); if (lx.err) return false; return !parser(lx.tokens).err; }
  function errOf(src) {
    const lx = lex(src);
    if (lx.err) return lx.err;
    const ps = parser(lx.tokens);
    return ps.err || '';
  }

  /* ------------------------------------------------------------------ painting */
  function valueOf(row, k) {
    switch (k) {
      case 'sym': return String(row.key).toLowerCase();
      case 'last': return row.model ? row.model.last.c : -Infinity;
      case 'chg': return isFinite(row.chg) ? row.chg : -Infinity;
      case 'rvol': return row.model && isFinite(row.model.volume.rvol) ? row.model.volume.rvol : -Infinity;
      case 'score': return row.call && isFinite(row.call.score) ? row.call.score : -Infinity;
      case 'hits': return row.hits;
      case 'verdict': return row.pass ? 1 : 0;
      default: return String(row.key).toLowerCase();
    }
  }

  function paint() {
    const body = $('#screenBody');
    if (!body) return;
    const rows = results.filter(r => st.show === 'all' || r.pass || r.error);
    rows.sort((a, b) => {
      const va = valueOf(a, st.sort), vb = valueOf(b, st.sort);
      if (va === vb) return String(a.key).localeCompare(String(b.key));
      return va > vb ? st.dir : -st.dir;
    });
    $$('#screenHead th').forEach(th => {
      const on = th.dataset.sk === st.sort;
      th.classList.toggle('is-sort', on);
      th.setAttribute('aria-sort', on ? (st.dir < 0 ? 'descending' : 'ascending') : 'none');
    });
    const total = activeConds().length;
    if (!rows.length) {
      body.innerHTML = '<tr class="sr-none"><td colspan="' + COLS.length + '">' +
        (results.length ? 'No name on this universe passes. Widen it, change the window, or list the ' +
          results.length + ' names under “Every name read”.' : 'Nothing read yet — pick a universe and press Run scan.') +
        '</td></tr>';
    } else {
      const html = [];
      rows.forEach(r => { html.push(rowHtml(r, total)); if (open[r.key]) html.push(detHtml(r, total)); });
      body.innerHTML = html.join('');
    }
    const passN = results.filter(r => r.pass).length;
    $('#screenCount').textContent = tallyTxt();
    $('#screenTally').textContent = passN + ' of ' + readRows().length + ' read pass ' +
      (st.join === 'any' ? 'any' : 'all') + ' of ' + total + ' condition(s)';
    const badge = $('#screenTabCount');
    if (badge) badge.textContent = passN;
  }

  function num(v, dec) { return isFinite(v) ? U.fmtPrice(v, dec) : '—'; }

  function rowHtml(row, total) {
    const m = row.model;
    const cur = row.series && CUR_SYM[row.series.currency] ? CUR_SYM[row.series.currency] : '';
    const dec = m ? m.dec : 2;
    const name = row.name || SD.Tickers.nameOf(row.key);
    const why = row.error === 'not read' ? '<span class="muted">not requested</span>'
      : row.error ? '<span class="sc-err">' + U.escapeHtml(row.error) + '</span>'
        : row.errTxt ? '<span class="sc-err">sentence error — ' + U.escapeHtml(row.errTxt) + '</span>'
          : evSum(row);
    const hb = SD.Holdings ? SD.Holdings.badge(row.key, row.series && row.series.currency) : '';
    return '<tr class="sr-row' + (open[row.key] ? ' is-open' : '') + (hb ? ' is-held' : '') + '" data-key="' + U.escapeHtml(row.key) + '" tabindex="0">' +
      '<td class="sr-sym"><button class="sr-desk" type="button" title="Open ' + U.escapeHtml(row.key) + ' on the Desk tab">' + U.escapeHtml(row.key) + '</button>' +
      (name ? '<span class="sc-name">' + U.escapeHtml(name) + '</span>' : '') +
      (row.series && row.series.symbol && row.series.symbol !== row.key ? '<span class="muted sc-venue">' + U.escapeHtml(row.series.symbol) + '</span>' : '') +
      hb + '</td>' +
      '<td class="num">' + (m ? cur + num(m.last.c, dec) : '—') + '</td>' +
      '<td class="num">' + (m && isFinite(row.chg) ? '<span class="' + (row.chg >= 0 ? 'pos' : 'neg') + '">' + U.fmtPct(row.chg) + '</span>' : '—') + '</td>' +
      '<td class="num">' + (m && isFinite(m.volume.rvol) ? U.round(m.volume.rvol, 2) + '×' : '<span class="muted">no vol</span>') + '</td>' +
      '<td class="sc-score">' + (row.call && isFinite(row.call.score)
        ? '<span class="sc-num ' + scoreClass(row.call.score) + '">' + row.call.score.toFixed(1) + '</span>'
        : '<span class="muted">no read</span>') + '</td>' +
      '<td class="num">' + (m ? row.hits + '/' + total : '—') + '</td>' +
      '<td>' + (m ? '<span class="pill ' + (row.pass ? 'up' : 'flat') + '">' + (row.pass ? 'PASS' : 'fail') + '</span>' : '<span class="pill flat">no tape</span>') + '</td>' +
      '<td class="sc-why">' + why + '</td></tr>';
  }

  /* The one-line summary of the sentence, with the numbers the comparison actually used. A scan that
     only says "yes" cannot be checked, and a trader cannot fix a rule they cannot see. */
  function evSum(row) {
    if (!row.res) return '';
    /* A PASS has to be explained by the clause that earned it. Taking the first parsable sentence put a
       failing comparison next to a PASS pill under the ANY joiner, which reads like the verdict was
       invented rather than derived. */
    const okTerms = row.res.filter(r => r.ok && r.terms.length);
    const first = okTerms.filter(r => r.pass)[0] || okTerms[0];
    if (!first) return '<span class="muted">no comparison to show</span>';
    return first.terms.slice(0, 2).map(t =>
      '<span class="' + (t.ok ? 'pos' : 'neg') + '">' + U.escapeHtml(t.a) + ' ' + (t.op || '') + ' ' +
      U.escapeHtml(t.b || '') + ' — ' + num(t.av, row.model.dec) + (isFinite(t.bv) ? ' vs ' + num(t.bv, row.model.dec) : '') + '</span>').join('<br>');
  }

  function detHtml(row, total) {
    const m = row.model;
    if (!m) return '<tr class="sc-det"><td colspan="' + COLS.length + '"><span class="muted">' +
      U.escapeHtml(row.error || 'nothing read yet') + '</span></td></tr>';
    const parts = [];
    parts.push('<div class="sr-dbar"><b>' + U.escapeHtml(row.key) + '</b>' +
      (row.series.symbol && row.series.symbol !== row.key ? ' · ' + U.escapeHtml(row.series.symbol) : '') +
      ' · ' + st.interval + ' bars · ' + st.range + ' window · ' + m.bars.length + ' bars on the tape · read from the ' +
      U.escapeHtml((tapes[row.key] || {}).from || 'watch list') + '</div>');
    (row.res || []).forEach((r, i) => {
      parts.push('<div class="sr-dcond"><span class="sr-dnum">' + (i + 1) + '</span>' +
        '<code>' + U.escapeHtml(r.text) + '</code>' +
        '<span class="pill ' + (r.ok ? (r.pass ? 'up' : 'flat') : 'down') + '">' + (r.ok ? (r.pass ? 'passes' : 'fails') : 'error') + '</span>' +
        (r.ok ? '' : '<span class="sc-err">' + U.escapeHtml(r.err) + '</span>')) ;
      if (r.terms && r.terms.length) {
        parts.push('<ul class="sr-dterms">' + r.terms.map(t => '<li>' + U.escapeHtml(t.a) + ' <b>' + U.escapeHtml(t.op || 'is true') + '</b> ' +
          U.escapeHtml(t.b || '') + ' → ' + num(t.av, m.dec) + (isFinite(t.bv) ? ' vs ' + num(t.bv, m.dec) : '') +
          ' <span class="' + (t.ok ? 'pos' : 'neg') + '">' + (t.ok ? 'yes' : 'no') + '</span></li>').join('') + '</ul>');
      }
    });
    if (row.call && isFinite(row.call.score)) {
      /* call().summary already carries the trend, the score, the action and the confidence — printing
         them again made the ledger read like a stutter. */
      parts.push('<div class="sr-dcall">Structure read: ' + U.escapeHtml(row.call.summary || '') + '</div>');
    }
    const vals = SC_valuesOf(row);
    if (vals.length) parts.push('<div class="sr-dvals">' + vals.map(v =>
      '<span>' + U.escapeHtml(v.k) + ' <b>' + num(v.v, m.dec) + '</b></span>').join(' · ') + '</div>');
    return '<tr class="sc-det"><td colspan="' + COLS.length + '">' + parts.join('') + '</td></tr>';
  }

  function SC_valuesOf(row) {
    const seen = {}, out = [];
    (row.res || []).forEach(r => {
      if (!r.ok) return;
      values(r.text, row.model).forEach(v => { if (!seen[v.k]) { seen[v.k] = 1; out.push(v); } });
    });
    return out;
  }

  function scoreClass(s) { return s >= 6.5 ? 'pos' : s <= 3.5 ? 'neg' : 'mid'; }

  function render() {
    /* The warm-tape preview is a preview of the universe this tab is scoped to, not of every tape on
       the desk: an unheld name printed under "Holdings only" reads as a bug in the scope. */
    if (lastList.length) collect(lastList);
    else collect(bookFilter(Object.keys(tapes).map(k => ({ key: k, name: SD.Tickers.nameOf(k) }))));
    paint();
  }

  /* ------------------------------------------------------------------ saved scans */
  function scans() { const s = U.store.get('screen.scans', []); return Array.isArray(s) ? s : []; }
  function saveScan() {
    const name = String(($('#screenScanName') || {}).value || '').trim();
    const conds = activeConds().map(c => c.text);
    if (!name || !conds.length) { setStatus('Give the scan a name and at least one condition before saving it.'); return; }
    const all = scans();
    all.push({ name: name, conds: conds, join: st.join, universe: st.universe, cap: st.cap, interval: st.interval, range: st.range });
    U.store.set('screen.scans', all.slice(-20));
    if ($('#screenScanName')) $('#screenScanName').value = '';
    paintSaved();
    setStatus('Saved “' + name + '” on this machine (' + conds.length + ' condition' + (conds.length > 1 ? 's' : '') + ').');
  }
  function paintSaved() {
    const use = $('#screenUseSaved');
    if (!use) return;
    const all = scans();
    use.innerHTML = all.length
      ? '<option value="">' + all.length + ' saved — pick one</option>' +
        all.map((s, i) => '<option value="' + i + '">' + U.escapeHtml(s.name) + ' · ' + s.conds.length + ' condition' + (s.conds.length === 1 ? '' : 's') + '</option>').join('')
      : '<option value="">nothing saved yet</option>';
  }

  /* toCsv takes an array of objects, so the header row is the first record. The condition text is
     printed as the column name — a CSV of "PASS/FAIL" columns labelled c1, c2 is not re-checkable
     next week, which is the only reason to export a scan at all. */
  function exportCsv() {
    if (!results.length) { setStatus('Nothing to export — run a scan first.'); return; }
    const conds = activeConds().map(c => c.text);
    const keyOf = i => 'condition ' + (i + 1) + ': ' + conds[i];
    const head = { symbol: 'symbol', name: 'name', held_qty: 'held_qty', held_avg_cost: 'held_avg_cost',
      held_pnl_pct: 'held_pnl_pct', held_value_inr: 'held_value_inr', last: 'last', chg_pct: 'chg_pct', rvol: 'rvol',
      score: 'score', verdict: 'verdict', passing: 'passing' };
    conds.forEach((t, i) => { head[keyOf(i)] = keyOf(i); });
    const rows = [head].concat(results.map(r => {
      /* The holding columns are blank for a name nobody owns: a screen export feeds a spreadsheet,
         and a zero in a P&L column reads as a loss rather than as "not yours". */
      const q = SD.Holdings ? SD.Holdings.position(r.key, r.series && r.series.currency) : null;
      const o = { symbol: r.key, name: r.name || '', held_qty: q ? q.qty : '', held_avg_cost: q ? q.cost : '',
        held_pnl_pct: q && isFinite(q.pnlPct) ? U.round(q.pnlPct, 2) : '',
        held_value_inr: q && isFinite(q.valueInr) ? U.round(q.valueInr, 2) : '',
        last: r.model ? U.round(r.model.last.c, r.model.dec) : '',
        chg_pct: isFinite(r.chg) ? U.round(r.chg, 2) : '', rvol: r.model && isFinite(r.model.volume.rvol) ? U.round(r.model.volume.rvol, 2) : '',
        score: r.call && isFinite(r.call.score) ? r.call.score : '',
        verdict: r.pass ? 'PASS' : (r.error || 'fail'), passing: r.hits + '/' + conds.length };
      conds.forEach((t, i) => { const x = (r.res || [])[i]; o[keyOf(i)] = !x ? '' : (!x.ok ? 'ERROR: ' + x.err : (x.pass ? 'PASS' : 'fail')); });
      return o;
    }));
    U.download('structure-desk-scan-' + U.isoDate(Date.now()) + '.csv', U.toCsv(rows), 'text/csv');
    setStatus(rows.length - 1 + ' rows written to the download folder.');
  }

  function setStatus(txt) { const el = $('#screenStatus'); if (el) el.textContent = txt; }

  /* ------------------------------------------------------------------ tab lifecycle */
  function activate() {
    const spec = SD.Watch.spec();
    st.interval = spec.interval; st.range = spec.range;
    if ($('#screenInterval')) $('#screenInterval').value = st.interval;
    if ($('#screenRange')) $('#screenRange').value = st.range;
    if ($('#screenUniverse')) $('#screenUniverse').value = st.universe;
    if ($('#screenCap')) $('#screenCap').value = st.cap;
    if ($('#screenMatch')) $('#screenMatch').value = st.join;
    if ($('#screenShow')) $('#screenShow').value = st.show;
    if ($('#screenBook')) $('#screenBook').checked = st.bookOnly;
    $('#screenPaste').hidden = st.universe !== 'paste';
    // Warm tapes from the Watch list are re-scored instantly; nothing is requested until Run is pressed.
    SD.Watch.lists().forEach(l => l.rows.forEach(r => { if (r.model && r.spec === want()) tapes[r.key] = { series: r.series, model: r.model, spec: r.spec, from: 'watch list', error: '' }; }));
    render();
    if (!ranAt) setStatus(st.universe === 'holdings' && !(SD.Holdings ? SD.Holdings.book().length : 0)
      ? 'Idle — the Holdings book is empty, so this universe has nothing to screen. Add positions on the Holdings tab, or pick another universe.'
      : 'Idle — pick a universe, write the sentence, then Run scan. This tab reads two names at a time; the free relays are shared with the Desk.');
  }
  /* Leaving the tab stops the queue, so the run that produced the last tally is over. Re-entering has
     to say so instead of standing silent beside a status line from a scan that no longer runs. */
  function deactivate() { stopFlag = true; ranAt = 0; }
  function reload() { if ($('#screenView') && !$('#screenView').hidden) render(); }

  /* The engine settings live on the Desk. When they change, the tapes this tab holds are the same
     bars — only the read of them moves — so the analysis is re-run locally rather than the names
     re-requested: a re-read would spend the relay budget fetching bars that are already here. */
  function refresh() {
    Object.keys(tapes).forEach(k => {
      const t = tapes[k];
      if (t.series) t.model = SD.Analysis.run(t.series, api.cfg());
    });
    render();
  }

  return {
    lex: lex, parser: parser, run: run, values: values, ctxOf: ctxOf, ev: ev,
    FIELDS: FIELDS, FUNCS: FUNCS, CMP_OPS: CMP_OPS, wilderAtr: wilderAtr,
    truthy: truthy, last: last,
    init: init, activate: activate, deactivate: deactivate, reload: reload, refresh: refresh,
    universe: universe, heldKeys: heldKeys, bookFilter: bookFilter,
    PRESETS: PRESETS, get state() { return st; }, get tapes() { return tapes; }, get results() { return results; }
  };
})();
