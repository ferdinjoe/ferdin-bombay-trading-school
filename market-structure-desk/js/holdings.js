/* Structure Desk — Holdings: the book you actually own, read by the same engine as the Scan tab.
   Two rules govern the money arithmetic and neither is negotiable:
     1. A price is never invented. No tape means no value, and the row says so.
     2. A foreign-currency position is converted only at a rate this desk actually read — a live
        CURINR=X pair or a rate the user typed in by hand. With no rate, the INR cell stays blank and
        the summary says which part of the book it could not convert. Guessing 1:1 would be a lie.
   The structure numbers — score out of ten, action, support, the class book — are not recomputed here:
   every position gets SD.Analysis.run + SD.Analysis.call on its own tape, exactly as a Scan row does. */
SD.Holdings = (function () {
  'use strict';

  const U = SD.U;
  const $ = U.$, $$ = U.$$;
  const CUR_SYM = { INR: '₹', USD: '$', GBP: '£', EUR: '€', JPY: '¥', CHF: 'CHF', SGD: 'S$', AUD: 'A$', MYR: 'RM', THB: '฿', HKD: 'HK$', KRW: '₩', CNY: '¥', IDR: 'Rp', CAD: 'C$', NZD: 'NZ$' };
  const CURS = ['INR', 'USD', 'SGD', 'THB', 'MYR', 'GBP', 'EUR', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD', 'HKD', 'KRW', 'CNY', 'IDR'];
  const POOL = 2;                       // relay budget: two tapes at a time, same as the Screen tab
  const MAX_POSITIONS = 60;             // a book is tens of names, not a listing file

  const COLS = [
    { k: 'sym', label: 'Symbol', num: false },
    { k: 'qty', label: 'Qty', num: true },
    { k: 'cost', label: 'Avg cost', num: true },
    { k: 'last', label: 'Last', num: true },
    { k: 'chg', label: 'Day %', num: true },
    { k: 'value', label: 'Value', num: true },
    { k: 'inr', label: 'Value ₹', num: true },
    { k: 'pnl', label: 'P&L', num: true },
    { k: 'pnlPct', label: 'P&L %', num: true },
    { k: 'wt', label: 'Wt %', num: true },
    { k: 'room', label: 'Room to stop', num: true },
    { k: 'score', label: 'Score /10', num: true },
    { k: 'action', label: 'Action', num: false },
    { k: 'why', label: 'Why', num: false }
  ];
  const ACT_RANK = { BUY: 0, HOLD: 1, SELL: 2, 'NO READ': 3 };

  let api = null;
  let positions = [];                    // { id, sym, cur, qty, cost, costAuto, note }
  let seqId = 1;
  let fx = { rates: {}, manual: {} };    // rates: CUR -> { rate, t, from }; manual: CUR -> number
  const st = { interval: '1d', range: '6mo', horizon: 5, sort: 'inr', dir: -1, filter: 'ALL', action: 'ALL' };
  let tapes = {};                        // sym -> { series, model, spec, from, error }
  let results = [];                      // one computed row per position
  let summary = null;
  let busy = false, stopFlag = false, fxBusy = false, fxStop = false, editing = null, open = {}, costReq = 0;
  const quotePending = {};

  /* ------------------------------------------------------------------ the money, pure functions
     These take their quotes and rates as arguments so the harness can prove the arithmetic without a
     network: a missing rate is withheld, never defaulted. */
  function pairOf(cur) { return cur === 'INR' ? null : cur + 'INR=X'; }

  function normaliseRow(o) {
    const raw = String(o.sym || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!raw) return { error: 'no symbol' };
    const cur = String(o.cur || '').trim().toUpperCase();
    if (CURS.indexOf(cur) < 0) return { error: raw + ': currency "' + (o.cur || '') + '" is not one this book can price to INR' };
    const qty = Number(o.qty), cost = Number(o.cost);
    if (!isFinite(qty) || qty <= 0) return { error: raw + ': quantity must be a positive number' };
    if (o.cost === '' || o.cost === undefined || !isFinite(cost) || cost < 0) return { error: raw + ': average cost must be zero or more' };
    return { sym: raw, cur: cur, qty: qty, cost: cost, costAuto: !!o.costAuto, note: String(o.note || '').trim() };
  }

  /* Comma, semicolon, tab or plain spaces; a trailing note keeps its own words. Currency may be
     omitted, and then the exchange the desk already knows decides it (RELIANCE.NS → INR). */
  function parse(text) {
    const out = [];
    String(text || '').split(/\r?\n/).forEach(line => {
      const s = line.trim();
      if (!s || /^#/.test(s)) return;
      const f = s.split(/[,\t;]/).map(x => x.trim());
      if (f.length >= 3 && /[,\t;]/.test(s)) {
        const curFirst = CURS.indexOf((f[1] || '').toUpperCase()) >= 0;
        out.push({ sym: f[0], cur: curFirst ? f[1] : '', qty: f[curFirst ? 2 : 1], cost: f[curFirst ? 3 : 2],
          note: f.slice(curFirst ? 4 : 3).join(', ') });
      } else {
        const w = s.split(/\s+/);
        out.push({ sym: w[0], cur: '', qty: w[1], cost: w[2], note: w.slice(3).join(' ') });
      }
    });
    return out;
  }

  function rateOf(cur, book) {
    if (cur === 'INR') return { rate: 1, from: 'definitional', t: null };
    const b = book || fx;
    const m = b.manual[cur];
    if (isFinite(m) && m > 0) return { rate: m, from: 'typed in', t: null };
    const r = b.rates[cur];
    if (r && isFinite(r.rate) && r.rate > 0) return { rate: r.rate, from: r.from || 'relays', t: r.t || null };
    return { rate: null, from: 'none', t: null };
  }

  function positionMath(p, q, rate) {
    const value = q && isFinite(q.last) && q.last > 0 ? p.qty * q.last : NaN;
    const basis = p.qty * p.cost;
    const pnl = isFinite(value) ? value - basis : NaN;
    const r = rate && isFinite(rate.rate) && rate.rate > 0 ? rate.rate : null;
    return {
      basis: basis, value: value, pnl: pnl,
      pnlPct: basis > 0 && isFinite(pnl) ? 100 * pnl / basis : NaN,
      chg: q && isFinite(q.chg) ? q.chg : NaN,
      rate: r, valueInr: isFinite(value) && r !== null ? value * r : NaN,
      basisInr: r !== null ? basis * r : NaN,
      pnlInr: isFinite(pnl) && r !== null ? pnl * r : NaN
    };
  }

  /* The summary is only as honest as its parts. Totals cover the positions that converted, the
     unconverted part is named by currency, and weights are shares of the converted value — printed
     with the coverage note next to them so a half-read book never looks like a whole one. */
  function totals(list) {
    const t = { count: list.length, priced: 0, converted: 0, unconverted: 0, valueInr: 0, basisInr: 0,
      pnlInr: 0, pnlPct: NaN, weights: {}, byCur: {}, noQuote: [], noFx: [] };
    list.forEach(en => {
      const p = en.p, m = en.money;
      if (!isFinite(m.value)) { t.noQuote.push(p.sym); return; }
      t.priced++;
      if (!isFinite(m.valueInr)) { t.unconverted++; t.noFx.push(p.sym + ' (' + p.cur + ')'); }
    });
    list.forEach(en => {
      const p = en.p, m = en.money;
      const c = t.byCur[p.cur] || (t.byCur[p.cur] = { cur: p.cur, count: 0, value: 0, basis: 0, valueInr: 0,
        converted: 0, unconverted: 0, rate: m.rate });
      c.count++; c.value += isFinite(m.value) ? m.value : 0; c.basis += m.basis;
      if (isFinite(m.valueInr)) {
        c.converted++; c.valueInr += m.valueInr;
        t.converted++; t.valueInr += m.valueInr; t.basisInr += m.basisInr; t.pnlInr += m.pnlInr;
      } else if (isFinite(m.value)) c.unconverted++;
    });
    if (t.basisInr > 0) t.pnlPct = 100 * t.pnlInr / t.basisInr;
    list.forEach(en => { if (isFinite(en.money.valueInr) && t.valueInr > 0) t.weights[en.p.id] = 100 * en.money.valueInr / t.valueInr; });
    return t;
  }

  /* ------------------------------------------------------------------ store */
  function save() {
    U.store.set('holdings', { rows: positions, seq: seqId });
    U.store.set('holdingsView', { interval: st.interval, range: st.range, horizon: st.horizon, sort: st.sort,
      dir: st.dir, filter: st.filter, action: st.action });
  }
  function saveFx() { U.store.set('holdingsFx', fx); }

  function load() {
    const b = U.store.get('holdings', null);
    if (b && Array.isArray(b.rows)) {
      positions = b.rows.filter(r => r && r.sym && isFinite(Number(r.qty))).map(r => ({
        id: r.id || 'p' + (seqId++), sym: String(r.sym).toUpperCase(), cur: CURS.indexOf(r.cur) >= 0 ? r.cur : guessCur(r.sym),
        qty: Number(r.qty), cost: Number(r.cost) || 0, costAuto: !!r.costAuto, note: String(r.note || '') }));
      seqId = Math.max(Number(b.seq) || 1, seqId);
    }
    const v = U.store.get('holdingsView', {});
    ['interval', 'range', 'horizon', 'sort', 'dir', 'filter', 'action'].forEach(k => { if (v[k] !== undefined) st[k] = v[k]; });
    fx = U.store.get('holdingsFx', { rates: {}, manual: {} });
    if (!fx.rates) fx.rates = {}; if (!fx.manual) fx.manual = {};
  }

  /* The exchange suffix is the only currency evidence worth trusting. A bare name resolves to a US
     quote by default in the data layer, and a Thai or Malaysian holding has to be told by hand — so
     the field stays editable, and this guess is never treated as proof. */
  function guessCur(sym) {
    const v = SD.Data.describeSymbol(sym);
    return v && v.venue && v.venue.cur ? v.venue.cur : 'USD';
  }

  function add(row) {
    const r = normaliseRow(row);
    if (r.error) return r;
    const same = positions.filter(p => p.sym === r.sym && p.cur === r.cur)[0];
    if (same) { U.toast(r.sym + ' is already in the book — edit that row instead of doubling the position.', 'warn'); return { error: 'duplicate' }; }
    if (positions.length >= MAX_POSITIONS) return { error: 'this book holds up to ' + MAX_POSITIONS + ' positions; export or remove one before adding another' };
    const p = Object.assign({ id: 'p' + (seqId++) }, r);
    positions.push(p);
    save(); build(); paint();
    return { ok: p };
  }

  /* ------------------------------------------------------------------ tapes and the engine */
  function want() { return st.interval + '|' + st.range; }

  /* A tape the Watch list already holds at this bar size is the same tape; re-requesting it spends
     relay budget to get identical numbers back. The watch row is keyed by what was typed in and the
     book by the listing, so the resolved symbol counts as well as the key — otherwise the row prints
     a live price while the chip beside it says the position has no tape. Currency has to agree: an
     NSE "AAPL" tape is not the US leg in the book. */
  function warm(sym) {
    const spec = want();
    const t = tapes[sym];
    if (t && t.spec === spec) return t;
    const k = keyOf(sym);
    const p = positions.filter(x => keyOf(x.sym) === k)[0];
    let hit = null;
    if (SD.Watch && SD.Watch.lists) SD.Watch.lists().forEach(l => l.rows.forEach(r => {
      if (hit || !r.model || r.spec !== spec) return;
      if (keyOf(r.key) !== k && keyOf(r.series && r.series.symbol) !== k) return;
      if (p && r.series && r.series.currency && r.series.currency !== p.cur) return;
      hit = { series: r.series, model: r.model, spec: spec, from: 'watch list' };
    }));
    if (hit) tapes[sym] = hit;
    return hit;
  }

  async function read(sym) {
    const spec = want();
    try {
      const series = await SD.Data.fetchSeries({ symbol: sym, interval: st.interval, range: st.range, prePost: api.cfg().prePost }, api.fetchCfg());
      return { series: series, model: SD.Analysis.run(series, api.cfg()), spec: spec, from: 'relays', error: '' };
    } catch (e) {
      return { series: null, model: null, spec: spec, from: '', error: String(e && e.message || e).slice(0, 160) };
    }
  }

  async function quoteCost(sym) {
    if (quotePending[sym]) return quotePending[sym];
    quotePending[sym] = (async () => {
      let t = warm(sym);
      if (!t || !t.model) t = await read(sym);
      if (!t || !t.model || !(isFinite(t.model.last.c) && t.model.last.c > 0)) {
        throw new Error(t && t.error ? t.error : 'no latest quote returned');
      }
      tapes[sym] = t;
      return t.model.last.c;
    })();
    try { return await quotePending[sym]; }
    finally { delete quotePending[sym]; }
  }

  function chgOf(t) {
    if (!t || !t.series) return NaN;
    const s = t.series, m = t.model;
    const prev = isFinite(s.prevClose) && s.prevClose > 0 ? s.prevClose
      : m && m.bars.length > 1 ? m.bars[m.bars.length - 2].c : NaN;
    const last = m ? m.last.c : s.lastPrice;
    return isFinite(prev) && prev > 0 && isFinite(last) ? 100 * (last - prev) / prev : NaN;
  }

  /* One computed row per position. Rebuilt after every arrival so a half-read book is honest about
     which half it has read, and engine settings changed on the Desk take effect without a re-fetch. */
  function build() {
    results = positions.map(p => {
      const t = tapes[p.sym] || warm(p.sym);
      const en = { p: p, tape: t || null, model: t && t.model, call: null, money: null, room: NaN, stop: null, res: null };
      en.money = positionMath(p, t && t.model ? { last: t.model.last.c, chg: chgOf(t) } : null, rateOf(p.cur));
      if (en.model) {
        try { en.call = SD.Analysis.call(en.model, { horizon: st.horizon }); }
        catch (e) { en.call = null; en.fail = String(e && e.message || e); }
        const stt = en.model.structure;
        if (stt && stt.support && isFinite(stt.support.price)) {
          en.stop = stt.support;
          en.room = 100 * (en.model.last.c - stt.support.price) / en.model.last.c;
        }
        if (stt && stt.resistance && isFinite(stt.resistance.price)) en.res = stt.resistance;
      }
      return en;
    });
    summary = totals(results);
  }

  /* ------------------------------------------------------------------ the queue */
  /* `onlySyms` lets another tab ask for the handful of positions it is missing without spending the
     relay budget re-reading a book that is already priced. */
  async function run(force, onlySyms) {
    if (busy) { setStatus('A read is already running — press Stop to end it.'); return; }
    if (!positions.length) { setStatus('The book is empty — add a position first.'); return; }
    let list = [];
    positions.forEach(p => { if (list.indexOf(p.sym) < 0) list.push(p.sym); });
    if (onlySyms) list = list.filter(s => onlySyms.indexOf(s) >= 0);
    if (!list.length) return;
    if (force) list.forEach(s => { delete tapes[s]; });
    const todo = list.filter(s => !warm(s));
    busy = true; stopFlag = false;
    $('#hldRun').disabled = true; $('#hldAgain').disabled = true; $('#hldStop').disabled = false;
    let done = 0;
    setStatus('reading ' + list.length + ' position(s) · ' + st.interval + ' bars · ' + st.range +
      ' window · ' + (todo.length ? todo.length + ' to request, ' + (list.length - todo.length) + ' already on this desk' : 'every tape already here') +
      ' · two at a time');
    const i = { n: 0 };
    const workers = [];
    for (let k = 0; k < Math.min(POOL, todo.length || 1); k++) workers.push((async () => {
      while (!stopFlag) {
        const sym = todo[i.n++];
        if (!sym) return;
        const t = await read(sym);
        tapes[sym] = t;
        done++;
        setStatus(done + ' of ' + list.length + ' tapes read · ' + sym + (stopFlag ? ' · stopping' : ''));
        build(); paint();
      }
    })());
    await Promise.all(workers);
    busy = false;
    $('#hldRun').disabled = false; $('#hldAgain').disabled = false; $('#hldStop').disabled = true;
    build(); paint();
    const mine = results.filter(en => list.indexOf(en.p.sym) >= 0);
    const readN = mine.filter(r => r.tape).length, fails = mine.filter(r => r.tape && r.tape.error).length;
    setStatus(readN + ' of ' + list.length + ' position(s) read · ' + U.fmtClock(Date.now(), 'UTC') + 'Z · ' +
      st.interval + ' bars · ' + st.range + ' window' +
      (fails ? ' · ' + fails + ' returned no tape; Read again re-requests the book' : '') +
      (stopFlag ? ' · stopped, ' + (list.length - readN) + ' never requested' : ''));
  }

  /* FX is a market price like any other, so it is fetched, not typed into the code. The manual
     column is the manual override the desk keeps everywhere else: it wins over the relay when set. */
  async function readFx(force) {
    const curs = [];
    positions.forEach(p => { if (p.cur !== 'INR' && curs.indexOf(p.cur) < 0) curs.push(p.cur); });
    if (!curs.length) { setStatus('Every position is in INR — no rate needed.'); return; }
    if (fxBusy) { setStatus('Currency rates are already being read.'); return; }
    fxBusy = true; fxStop = false;
    $('#hldFx').disabled = true;
    let ok = 0;
    try {
      for (const cur of curs) {
        if (!force && rateOf(cur).rate !== null) { ok++; continue; }
        if (fxStop) break;
        try {
          const series = await SD.Data.fetchSeries({ symbol: pairOf(cur), interval: '1d', range: '5d' }, api.fetchCfg());
          const last = series && isFinite(series.lastPrice) && series.lastPrice > 0 ? series.lastPrice
            : series && series.bars && series.bars.length ? series.bars[series.bars.length - 1].c : NaN;
          if (!(isFinite(last) && last > 0)) throw new Error('the pair returned no close');
          fx.rates[cur] = { rate: last, t: series.regularMarketTime || Date.now(), from: 'relays' };
          ok++;
        } catch (e) {
          U.toast(cur + '/INR could not be read — ' + String(e && e.message || e).slice(0, 90) + '. The ' + cur +
            ' positions stay in their own currency; type the rate if you have one.', 'warn', 7000);
        }
        build(); paint();
      }
      saveFx();
      setStatus(ok + ' of ' + curs.length + ' currency rate(s) to INR read · ' + U.fmtClock(Date.now(), 'UTC') + 'Z' +
        (ok < curs.length ? ' · the rest are withheld, never estimated' : '') + (fxStop ? ' · stopped' : ''));
    } finally { fxBusy = false; $('#hldFx').disabled = false; build(); paint(); }
  }

  /* ------------------------------------------------------------------ painting */
  function setStatus(t) { $('#hldStatus').textContent = t; }
  function isVisible() { const v = $('#holdingsView'); return !!v && !v.hidden; }
  function esc(s) { return U.escapeHtml(String(s === undefined || s === null ? '' : s)); }
  function money(x, cur) {
    if (!isFinite(x)) return '—';
    const a = Math.abs(x), dec = a >= 1000 ? 0 : a >= 1 ? 2 : 4;
    return (x < 0 ? '−' : '') + (CUR_SYM[cur] || (cur ? cur + ' ' : '')) + U.fmtNum(a, dec);
  }
  function pct(x, dec) { return isFinite(x) ? (x > 0 ? '+' : '') + U.round(x, dec === undefined ? 2 : dec) + '%' : '—'; }
  function plain(x, dec) { return isFinite(x) ? U.fmtNum(x, dec === undefined ? 2 : dec) : '—'; }
  function signed(x) { return x > 0 ? 'pos' : x < 0 ? 'neg' : 'muted'; }
  function cls(en) { return en.p.cur + '|' + en.p.sym; }

  function valueOf(en, k) {
    const m = en.model, c = en.call, p = en.p, mo = en.money;
    switch (k) {
      case 'sym': return p.sym.toLowerCase();
      case 'qty': return p.qty;
      case 'cost': return p.cost;
      case 'last': return m ? m.last.c : -Infinity;
      case 'chg': return isFinite(mo.chg) ? mo.chg : -Infinity;
      case 'value': return isFinite(mo.value) ? mo.value : -Infinity;
      case 'inr': return isFinite(mo.valueInr) ? mo.valueInr : -Infinity;
      case 'pnl': return isFinite(mo.pnlInr) ? mo.pnlInr : (isFinite(mo.pnl) ? mo.pnl : -Infinity);
      case 'pnlPct': return isFinite(mo.pnlPct) ? mo.pnlPct : -Infinity;
      case 'wt': return summary && isFinite(summary.weights[p.id]) ? summary.weights[p.id] : -Infinity;
      case 'room': return isFinite(en.room) ? en.room : -Infinity;
      case 'score': return c && isFinite(c.score) ? c.score : -Infinity;
      case 'action': return c ? (ACT_RANK[c.action] === undefined ? 9 : ACT_RANK[c.action]) : 9;
      default: return c ? String(c.summary || '') : (en.tape && en.tape.error) || 'not read';
    }
  }

  function bookLine(m) {
    if (!m) return '<span class="muted">no tape, so no class book</span>';
    const take = [m.dojis && m.dojis.take, m.hammers && m.hammers.take].filter(Boolean).sort((a, b) => b.i - a.i)[0];
    if (take) {
      const b = take.book;
      return '<span class="muted sc-sub"><b class="pos">class book: ' + esc(b.verdict) + '</b> ' +
        esc('armed on ' + take.date + ' · ' + b.side + ' ' + U.fmtPrice(b.entry) + ' · stop ' + U.fmtPrice(b.stop) + ' (' + U.round(b.cost, 2) + '%) · target ' +
          U.fmtPrice(b.target) + (b.side === 'short' ? ' — needs F&O, you cannot sell a cash holding short' : '')) + '</span>';
    }
    const d = m.dojis && m.dojis.list.length ? m.dojis.list[m.dojis.list.length - 1] : null;
    const h = m.hammers && m.hammers.list.length ? m.hammers.list[m.hammers.list.length - 1] : null;
    const newest = [d, h].filter(Boolean).sort((a, b) => b.i - a.i)[0];
    if (!newest) return '<span class="muted sc-sub">no doji or hammer print in this window, so no class plan either</span>';
    const b = newest.book;
    return '<span class="muted sc-sub"><b class="' + (b.tradeable ? 'pos' : 'neg') + '">class book: ' + esc(b.verdict) + '</b> ' +
      esc(newest.label.toLowerCase() + ' on ' + newest.date + ' — ' +
        (b.reasons[0] || 'no rule fired') + (b.reasons.length > 1 ? ' (+' + (b.reasons.length - 1) + ' more)' : '')) + '</span>';
  }

  function rowHtml(en) {
    const p = en.p, m = en.model, c = en.call, mo = en.money;
    const wt = summary && isFinite(summary.weights[p.id]) ? U.round(summary.weights[p.id], 1) + '%' : '—';
    const act = c ? c.action : 'NO READ';
    const actCls = act === 'BUY' ? 'pos' : act === 'SELL' ? 'neg' : 'muted';
    const why = c ? esc(c.summary || '') : esc((en.tape && en.tape.error) || 'not read yet');
    const plan = [m && m.dojis && m.dojis.take, m && m.hammers && m.hammers.take].filter(Boolean)[0];
    return '<tr class="sc-row hld-row" data-id="' + p.id + '" tabindex="0">' +
      '<td><b>' + esc(p.sym) + '</b><span class="muted sc-sub">' + esc(SD.Tickers.nameOf(p.sym) || p.cur) +
        ' · ' + esc(p.cur) + '</span></td>' +
      '<td class="num">' + plain(p.qty, p.qty % 1 ? 2 : 0) + '</td>' +
      '<td class="num" title="' + (p.costAuto ? 'Latest-quote cost, not your broker purchase average — edit it for true P&amp;L' : 'Typed purchase average') + '">' +
        (p.costAuto ? '≈' : '') + plain(p.cost) + '</td>' +
      '<td class="num">' + (m ? U.fmtPrice(m.last.c) : '—') + '</td>' +
      '<td class="num ' + signed(mo.chg) + '">' + pct(mo.chg) + '</td>' +
      '<td class="num">' + money(mo.value, p.cur) + '</td>' +
      '<td class="num" title="' + (isFinite(mo.valueInr) ? 'converted at ' + U.round(mo.rate, 4) + ' ₹/' + p.cur : 'no rate to INR — withheld, not estimated') + '">' +
        (isFinite(mo.valueInr) ? money(mo.valueInr, 'INR') : '<span class="muted">no rate</span>') + '</td>' +
      '<td class="num ' + signed(mo.pnl) + '">' + money(mo.pnl, p.cur) + '</td>' +
      '<td class="num ' + signed(mo.pnlPct) + '">' + pct(mo.pnlPct) + '</td>' +
      '<td class="num">' + wt + '</td>' +
      '<td class="num" title="' + (en.stop ? 'structure support ' + U.fmtPrice(en.stop.price) : 'no confirmed support on this tape') + '">' +
        (isFinite(en.room) ? U.round(en.room, 1) + '%' : '—') + '</td>' +
      '<td class="num">' + (c && isFinite(c.score) ? U.round(c.score, 1) : '—') + '</td>' +
      '<td><span class="pill ' + actCls + '">' + esc(act) + (c && c.gated ? ' · gated' : '') + '</span>' +
        (plan ? '<span class="muted sc-sub">class plan armed · ' + plan.date + '</span>' : '') + '</td>' +
      '<td class="sc-why">' + why + bookLine(m) + '</td>' +
      '</tr>' + (open[p.id] ? ledgerHtml(en) : '');
  }

  function ledgerHtml(en) {
    const p = en.p, m = en.model, c = en.call, mo = en.money, r = rateOf(p.cur);
    const cells = [];
    cells.push('<div class="hld-lcell"><span class="muted">Cost basis</span><b>' + money(mo.basis, p.cur) + '</b>' +
      '<span class="muted">' + (isFinite(mo.basisInr) ? money(mo.basisInr, 'INR') : 'no rate to INR') + '</span>' +
      (p.costAuto ? '<span class="muted">≈ latest-quote cost, not broker purchase average</span>' : '') + '</div>');
    cells.push('<div class="hld-lcell"><span class="muted">Unrealised P&L</span><b class="' + signed(mo.pnl) + '">' + money(mo.pnl, p.cur) +
      '</b><span class="muted">' + (isFinite(mo.pnlInr) ? money(mo.pnlInr, 'INR') : '—') + '</span></div>');
    cells.push('<div class="hld-lcell"><span class="muted">FX ' + p.cur + '/INR</span><b>' +
      (r.rate === null ? 'no rate — withheld' : U.round(r.rate, 4)) + '</b><span class="muted">' + esc(r.from) +
      (r.t ? ' · ' + U.fmtClock(r.t, 'UTC') + 'Z' : '') + '</span></div>');
    if (en.stop && m) {
      const loss = p.qty * (m.last.c - en.stop.price);
      cells.push('<div class="hld-lcell"><span class="muted">If the structure support breaks</span><b class="neg">−' +
        money(Math.abs(loss), p.cur) + '</b><span class="muted">support ' + U.fmtPrice(en.stop.price) + ' · ' + U.round(en.room, 1) +
        '% of price below last' + (en.res ? ' · resistance ' + U.fmtPrice(en.res.price) : '') + '</span></div>');
    }
    const blockers = c && c.blockers && c.blockers.length
      ? '<ul class="sc-blockers">' + c.blockers.map(b => '<li class="sc-b">' + esc(b) + '</li>').join('') + '</ul>'
      : '<p class="muted">No gate blocked this name — the action above is taken on the score alone.</p>';
    const notes = c && c.notes && c.notes.length ? c.notes.map(n => '<div class="dj-line muted">' + esc(n) + '</div>').join('') : '';
    const plan = [m && m.dojis && m.dojis.take, m && m.hammers && m.hammers.take].filter(Boolean)[0];
    const gates = plan ? plan.book.gates.map(g => '<div class="dj-line book-g g-' + g.res + '">' + esc(g.k + ' — ' + g.txt) + '</div>').join('') : '';
    const tape = en.tape;
    return '<tr class="sc-open hld-open"><td colspan="' + COLS.length + '"><div class="sc-ledger">' +
      '<div class="hld-lgrid">' + cells.join('') + '</div>' +
      '<div class="sc-block">' + blockers + '</div>' +
      (notes ? '<div class="sc-block">' + notes + '</div>' : '') +
      (gates ? '<div class="sc-block">' + gates + '</div>' : '') +
      '<div class="sc-block muted">' + esc(tape ? (tape.from === 'watch list' ? 'tape reused from the Watchlist tab'
        : tape.series ? (tape.series.exchange || '') + ' · ' + (tape.series.currency || '') + ' · ' +
          (tape.series.marketState || '') : tape.error) : 'not read yet') +
        (p.note ? ' · note: ' + esc(p.note) : '') + '</div>' +
      '<div class="hld-lbtns"><button class="ghost-btn hld-desk" data-id="' + p.id + '" type="button">Open on the Desk</button>' +
      '<button class="ghost-btn hld-edit" data-id="' + p.id + '" type="button">Edit position</button>' +
      '<button class="ghost-btn hld-rm" data-id="' + p.id + '" type="button">Remove</button></div>' +
      '</div></td></tr>';
  }

  /* One line per card: label left, figure right. The sentences that used to sit under a figure are on
     the card's tooltip now — they are commentary, not numbers, and stacked they cost the ledger two
     rows of positions. */
  function card(label, fig, tip) {
    return '<div class="hld-card"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' +
      '<span class="muted">' + esc(label) + '</span>' + fig + '</div>';
  }

  function summaryHtml() {
    if (!positions.length) return '<div class="hld-card muted">Nothing to total yet. Positions persist in this browser — ' +
      'export CSV if you want a copy outside it.</div>';
    const t = summary;
    const conv = t.converted + ' of ' + t.count + ' positions have a rate to INR and enter these totals';
    const cards = [];
    cards.push(card('Invested', '<b>' + money(t.basisInr, 'INR') + '</b>',
      'Converted cost basis. ' + conv + '.'));
    cards.push(card('Value now', '<b>' + money(t.valueInr, 'INR') + '</b>',
      'Latest quoted value, converted. ' + conv + '.'));
    cards.push(card('Unrealised', '<b class="' + signed(t.pnlInr) + '">' + money(t.pnlInr, 'INR') + '</b>' +
      '<b class="' + signed(t.pnlPct) + '">' + pct(t.pnlPct) + '</b>',
      'Value now less converted cost, in ₹.'));
    const best = results.filter(r => isFinite(r.money.pnlPct)).sort((a, b) => b.money.pnlPct - a.money.pnlPct)[0];
    const worst = results.filter(r => isFinite(r.money.pnlPct)).sort((a, b) => a.money.pnlPct - b.money.pnlPct)[0];
    if (best) cards.push(card('Best / worst', '<b class="' + signed(best.money.pnlPct) + '">' +
      esc(best.p.sym) + ' ' + pct(best.money.pnlPct) + '</b><b class="' + signed(worst.money.pnlPct) + '">' + esc(worst.p.sym) + ' ' +
      pct(worst.money.pnlPct) + '</b>', 'P&L percentage, best and worst leg in the book.'));
    const top = results.filter(r => isFinite(t.weights[r.p.id])).sort((a, b) => t.weights[b.p.id] - t.weights[a.p.id])[0];
    if (top) cards.push(card('Largest', '<b>' + esc(top.p.sym) + ' · ' + U.round(t.weights[top.p.id], 1) + '%</b>' +
      '<b>' + money(top.money.valueInr, 'INR') + '</b>',
      'Share of converted value, with that position\'s converted value.'));
    const sells = results.filter(r => r.call && r.call.action === 'SELL').length;
    const noRead = results.filter(r => !r.call || !isFinite(r.call.score)).length;
    cards.push(card('Desk stance', '<b>' + sells + ' sell · ' + noRead + ' no read</b>',
      'A no read means the evidence is missing for that position, not that the tape is neutral.'));
    const notes = [];
    if (t.noQuote.length) notes.push(t.noQuote.length + ' position(s) have no tape, so no value at all: ' + t.noQuote.join(', '));
    if (t.noFx.length) notes.push(t.noFx.length + ' position(s) have no rate to INR, so they are left out of the totals and the weights: ' + t.noFx.join(', '));
    if (t.unconverted) notes.push('A rate can be typed by hand in the currency legs below — it is never guessed.');
    return cards.join('') + (notes.length ? '<div class="hld-card hld-note">' + notes.map(esc).join('<br>') + '</div>' : '');
  }

  function byCurHtml() {
    if (!positions.length) return '';
    const keys = Object.keys(summary.byCur);
    const rows = keys.map(k => {
      const c = summary.byCur[k], r = rateOf(k);
      const manual = isFinite(fx.manual[k]) && fx.manual[k] > 0 ? fx.manual[k] : '';
      return '<div class="hld-fxrow"><b>' + k + '</b><span class="muted">' + c.count + ' position(s) · ' + money(c.value, k) + '</span>' +
        '<span>' + (k === 'INR' ? 'base currency' : 'rate ' + (r.rate === null ? '<b class="neg">withheld</b>' : '<b>' + U.round(r.rate, 4) + '</b>') +
          ' <span class="muted">' + esc(r.from) + (r.t ? ' · ' + U.fmtClock(r.t, 'UTC') + 'Z' : '') + '</span>') + '</span>' +
        (k === 'INR' ? '<span class="muted">no override needed</span>'
          : '<label class="hld-fxmanual">₹/' + k + ' <input class="hld-in hld-num" data-fx="' + k + '" type="number" min="0" step="any" value="' +
            manual + '" placeholder="type to override" aria-label="Manual ' + k + ' to INR rate"></label>') +
        '<span class="muted">' + (c.unconverted ? c.unconverted + ' position(s) stay out of the ₹ totals' : 'in the ₹ totals at this rate') + '</span></div>';
    });
    /* The folded line has to say what the panel says: which rates the book used, and loudly when one is
       missing. Nothing is folded away that this line does not name. */
    const priced = keys.filter(k => k !== 'INR' && rateOf(k).rate !== null)
      .map(k => k + ' ' + U.round(rateOf(k).rate, 4));
    const lacking = keys.filter(k => k !== 'INR' && rateOf(k).rate === null);
    const line = 'Currency legs — ' + (keys.length - 1) + ' foreign rate(s): ' +
      (priced.length ? esc(priced.join(' · ')) : 'none') +
      (lacking.length ? ' · <b class="neg">' + lacking.length + ' withheld, open to type ' +
        esc(lacking.join(', ')) + '</b>' : '');
    return '<summary class="hld-sum">' + line + '</summary>' +
      '<div class="hld-fxbody"><div class="hld-fxhead">Live rates are read from the same relays, a typed rate wins, ' +
      'a missing rate is never estimated.</div>' + rows.join('') + '</div>';
  }

  function paint() {
    if (!isVisible()) return;
    build();
    const rows = results.filter(en => {
      if (st.filter !== 'ALL' && en.p.cur !== st.filter) return false;
      const a = en.call ? en.call.action : 'NO READ';
      if (st.action !== 'ALL' && a !== st.action) return false;
      return true;
    });
    const col = COLS.filter(c => c.k === st.sort)[0] || COLS[0];
    rows.sort((a, b) => {
      const x = valueOf(a, col.k), y = valueOf(b, col.k);
      if (typeof x === 'string' || typeof y === 'string') return st.dir * String(x).localeCompare(String(y));
      return st.dir * (x - y);
    });
    $('#hldBody').innerHTML = rows.map(rowHtml).join('');
    $$('#hldHead th').forEach(th => {
      th.classList.toggle('is-sort', th.dataset.sk === st.sort);
      th.dataset.dir = th.dataset.sk === st.sort ? (st.dir === 1 ? 'asc' : 'desc') : '';
      th.setAttribute('aria-sort', th.dataset.sk === st.sort ? (st.dir === 1 ? 'ascending' : 'descending') : 'none');
    });
    $('#hldSummary').innerHTML = summaryHtml();
    $('#hldFxRows').innerHTML = byCurHtml();
    $('#holdingsTabCount').textContent = positions.length;
    $('#hldCount').textContent = positions.length ? ' · ' + rows.length + ' of ' + positions.length + ' position(s) · ' +
      st.interval + ' bars · ' + st.range + ' window · weights and totals are in INR over the converted part only' : '';
    $$('#hldFilter option:not([value="ALL"])').forEach(o => o.remove());
    const curs = [];
    positions.forEach(p => { if (curs.indexOf(p.cur) < 0) curs.push(p.cur); });
    const sel = $('#hldFilter');
    curs.sort().forEach(c => { const o = document.createElement('option'); o.value = c; o.textContent = c + ' positions'; sel.appendChild(o); });
    sel.value = st.filter;
  }

  /* ------------------------------------------------------------------ editing */
  function fillForm(p) {
    costReq++;
    $('#hldSymbol').value = p ? p.sym : '';
    $('#hldCur').value = p ? p.cur : 'INR';
    $('#hldQty').value = p ? p.qty : '';
    $('#hldCost').value = p ? p.cost : '';
    $('#hldCost').dataset.auto = p && p.costAuto ? '1' : '';
    $('#hldNote').value = p ? p.note : '';
    $('#hldAdd').textContent = p ? 'Save position' : 'Add position';
    editing = p ? p.id : null;
  }

  async function ensureCost(row) {
    if (row.cost !== '' && row.cost !== undefined) return row;
    const check = normaliseRow(Object.assign({}, row, { cost: 0 }));
    if (check.error) throw new Error(check.error);
    const price = await quoteCost(check.sym);
    return Object.assign({}, row, { sym: check.sym, cost: price, costAuto: true });
  }

  async function prefillCost() {
    const input = $('#hldCost');
    const sym = String($('#hldSymbol').value || '').trim().toUpperCase().replace(/\s+/g, '');
    const token = ++costReq;
    if (!sym || input.value.trim() !== '') return;
    setStatus('Reading the latest ' + sym + ' quote for its cost…');
    try {
      const price = await quoteCost(sym);
      const stillSame = String($('#hldSymbol').value || '').trim().toUpperCase().replace(/\s+/g, '') === sym;
      if (token !== costReq || !stillSame || input.value.trim() !== '') return;
      input.value = String(price);
      input.dataset.auto = '1';
      paint();
      setStatus(sym + ' cost filled from the latest quote ' + U.fmtPrice(price) + ' — replace it with your actual purchase average if different.');
    } catch (e) {
      if (token === costReq) setStatus(sym + ' quote could not be read, so cost stays blank — type it or retry. ' + String(e && e.message || e).slice(0, 100));
    }
  }

  async function submitForm() {
    const editId = editing;
    let row = { sym: $('#hldSymbol').value, cur: $('#hldCur').value, qty: $('#hldQty').value, cost: $('#hldCost').value,
      costAuto: $('#hldCost').dataset.auto === '1', note: $('#hldNote').value };
    costReq++;
    if (row.cost === '') {
      const valid = normaliseRow(Object.assign({}, row, { cost: 0 }));
      if (valid.error) { setStatus((editId ? 'Not saved — ' : 'Not added — ') + valid.error); return; }
      $('#hldAdd').disabled = true;
      setStatus('Reading the latest ' + valid.sym + ' quote for its cost…');
      try { row = await ensureCost(row); }
      catch (e) {
        setStatus('Not ' + (editId ? 'saved' : 'added') + ' — no real quote for automatic cost: ' + String(e && e.message || e).slice(0, 110) + '. Type the average cost instead.');
        return;
      } finally { $('#hldAdd').disabled = false; }
      if (editId !== editing) { setStatus('The form changed while the quote was arriving — review it and save again.'); return; }
      $('#hldCost').value = String(row.cost);
      $('#hldCost').dataset.auto = '1';
    }
    if (editId) {
      const p = positions.filter(x => x.id === editId)[0];
      const r = normaliseRow(row);
      if (r.error) { setStatus('Not saved — ' + r.error); return; }
      const clash = positions.filter(x => x.id !== editId && x.sym === r.sym && x.cur === r.cur)[0];
      if (clash) { setStatus('Not saved — ' + r.sym + ' is already in the book as another position.'); return; }
      Object.assign(p, r);
      fillForm(null); save(); build(); paint();
      setStatus(p.sym + ' saved' + (p.costAuto ? ' — cost is based on the latest quote, not your broker average.' : '.'));
      return;
    }
    const res = add(row);
    if (res.error) { if (res.error !== 'duplicate') setStatus('Not added — ' + res.error); return; }
    fillForm(null);
    setStatus(res.ok.sym + ' added — ' + (res.ok.costAuto ? 'cost retrieved from the latest quote; replace it with your actual purchase average if different.'
      : positions.length === 1 ? 'press Read the book to price it.' : positions.length + ' positions in the book.'));
  }

  async function pasteRows() {
    const raw = parse($('#hldPaste').value);
    if (!raw.length) { setStatus('Nothing to add — one position per line: symbol, currency, qty, avg cost (blank for latest quote), note.'); return; }
    const prepared = raw.map(r => Object.assign({}, r, { cur: r.cur || guessCur(r.sym) }));
    const errors = new Array(prepared.length), blanks = prepared.filter(r => r.cost === '' || r.cost === undefined).length;
    $('#hldPasteAdd').disabled = true;
    if (blanks) setStatus('Retrieving latest quotes for ' + blanks + ' blank cost(s), two at a time…');
    const ctr = { n: 0 }, workers = [];
    for (let k = 0; k < Math.min(POOL, blanks || 1); k++) workers.push((async () => {
      while (true) {
        const i = ctr.n++;
        if (i >= prepared.length) return;
        if (prepared[i].cost !== '' && prepared[i].cost !== undefined) continue;
        try { prepared[i] = await ensureCost(prepared[i]); }
        catch (e) { errors[i] = prepared[i].sym + ': no quote for automatic cost (' + String(e && e.message || e).slice(0, 70) + ')'; }
      }
    })());
    await Promise.all(workers);
    let good = 0, auto = 0;
    const bad = errors.filter(Boolean);
    prepared.forEach((r, i) => {
      if (errors[i]) return;
      const res = add(r);
      if (res.ok) { good++; if (res.ok.costAuto) auto++; } else bad.push(res.error);
    });
    $('#hldPasteAdd').disabled = false;
    $('#hldPaste').value = '';
    paint();
    setStatus(good + ' position(s) added from the paste' + (auto ? ' · ' + auto + ' cost(s) retrieved from latest quotes — replace with actual purchase averages for true P&L' : '') +
      (bad.length ? ' · ' + bad.length + ' refused: ' + bad.slice(0, 3).join(' | ') : ''));
  }

  const EXAMPLE = [
    { sym: 'RELIANCE.NS', cur: 'INR', qty: 40, cost: 1180, note: 'example — core India lot' },
    { sym: 'TCS.NS', cur: 'INR', qty: 25, cost: 2350, note: 'example — doji plan armed and stopped in class' },
    { sym: 'INFY.NS', cur: 'INR', qty: 60, cost: 1420, note: 'example' },
    { sym: 'AAPL', cur: 'USD', qty: 12, cost: 178.5, note: 'example — US leg, needs USD/INR to value' },
    { sym: 'NVDA', cur: 'USD', qty: 6, cost: 412, note: 'example' },
    { sym: 'D05.SI', cur: 'SGD', qty: 200, cost: 42.1, note: 'example — Singapore leg' }
  ];
  function example() {
    let good = 0;
    EXAMPLE.forEach(r => { if (add(r).ok) good++; });
    build(); paint();
    setStatus('Example book loaded — ' + good + ' made-up positions for trying the tab. They are not your money: ' +
      'clear the book and type your own.');
    U.toast('The example book is demo input, not your holdings. Every price and rate on it is still read live.', '', 6500);
  }

  function exportCsv() {
    const rows = results.map(en => ({
      symbol: en.p.sym, currency: en.p.cur, qty: en.p.qty, avg_cost: en.p.cost,
      cost_source: en.p.costAuto ? 'latest quote — not broker purchase average' : 'typed in', note: en.p.note,
      last: en.model ? en.model.last.c : '', value_native: isFinite(en.money.value) ? U.round(en.money.value, 4) : '',
      fx_to_inr: en.money.rate === null ? '' : en.money.rate, value_inr: isFinite(en.money.valueInr) ? U.round(en.money.valueInr, 2) : '',
      pnl_native: isFinite(en.money.pnl) ? U.round(en.money.pnl, 4) : '', pnl_pct: isFinite(en.money.pnlPct) ? U.round(en.money.pnlPct, 2) : '',
      score_out_of_10: en.call && isFinite(en.call.score) ? en.call.score : '', action: en.call ? en.call.action : 'NO READ',
      structure_stop: en.stop ? en.stop.price : '', room_to_stop_pct: isFinite(en.room) ? U.round(en.room, 2) : ''
    }));
    if (!rows.length) { setStatus('Nothing to export yet.'); return; }
    U.download('structure-desk-holdings.csv', U.toCsv(rows), 'text/csv');
  }

  /* ------------------------------------------------------------------ binding */
  function bind() {
    $('#hldCur').innerHTML = CURS.map(c => '<option value="' + c + '"' + (c === 'INR' ? ' selected' : '') + '>' + c +
      (CUR_SYM[c] ? ' · ' + CUR_SYM[c] : '') + '</option>').join('');
    U.on($('#hldAdd'), 'click', submitForm);
    ['hldQty', 'hldCost', 'hldNote'].forEach(id => U.on($('#' + id), 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submitForm(); } }));
    U.on($('#hldCost'), 'input', () => { costReq++; $('#hldCost').dataset.auto = ''; });
    U.on($('#hldSymbol'), 'change', () => {
      const sym = $('#hldSymbol').value.trim();
      if (sym) $('#hldCur').value = guessCur(sym);
      prefillCost();
    });
    SD.Tickers.attach($('#hldSymbol'), { cfg: api.fetchCfg, onPick: it => {
      $('#hldSymbol').value = it.symbol;
      $('#hldCur').value = guessCur(it.symbol);
      $('#hldQty').focus();
      prefillCost();
    } });
    U.on($('#hldPasteAdd'), 'click', pasteRows);
    U.on($('#hldRun'), 'click', () => run(false));
    U.on($('#hldAgain'), 'click', () => run(true));
    U.on($('#hldStop'), 'click', () => { stopFlag = true; setStatus('Stopping after the tapes already in flight…'); });
    U.on($('#hldFx'), 'click', () => readFx(true));
    U.on($('#hldExample'), 'click', example);
    U.on($('#hldCsv'), 'click', exportCsv);
    U.on($('#hldClear'), 'click', () => {
      if (!positions.length) return;
      positions = []; tapes = {}; results = []; open = {}; editing = null;
      save(); build(); paint();
      setStatus('Book cleared. The tapes stay warm in the Watch lists; nothing on the relays was touched.');
    });
    const specChange = () => {
      const changed = SD.Watch.setSpec({ interval: $('#hldInterval').value, range: $('#hldRange').value });
      st.interval = SD.Watch.spec().interval; st.range = SD.Watch.spec().range;
      $('#hldInterval').value = st.interval; $('#hldRange').value = st.range;
      tapes = {}; save(); build(); paint();
      if (changed && positions.length) run(false);
    };
    U.on($('#hldInterval'), 'change', specChange);
    U.on($('#hldRange'), 'change', specChange);
    U.on($('#hldHorizon'), 'change', e => { st.horizon = Number(e.target.value) || 5; save(); build(); paint(); });
    U.on($('#hldFilter'), 'change', e => { st.filter = e.target.value; save(); paint(); });
    U.on($('#hldAction'), 'change', e => { st.action = e.target.value; save(); paint(); });
    U.on($('#hldHead'), 'click', e => {
      const th = e.target.closest && e.target.closest('th[data-sk]');
      if (!th) return;
      const k = th.dataset.sk;
      if (st.sort === k) st.dir = -st.dir; else { st.sort = k; st.dir = (COLS.filter(c => c.k === k)[0] || {}).num ? -1 : 1; }
      save(); paint();
    });
    U.on($('#hldBody'), 'click', e => {
      const btn = e.target.closest && e.target.closest('button');
      if (btn) {
        const id = btn.dataset.id, en = results.filter(x => x.p.id === id)[0];
        if (!en) return;
        if (btn.classList.contains('hld-desk')) { api.openSymbol(en.p.sym); return; }
        if (btn.classList.contains('hld-edit')) { fillForm(en.p); $('#hldSymbol').focus(); return; }
        if (btn.classList.contains('hld-rm')) {
          positions = positions.filter(x => x.id !== id); delete open[id];
          if (editing === id) fillForm(null);
          save(); build(); paint(); setStatus(en.p.sym + ' removed from the book.');
          return;
        }
        return;
      }
      const tr = e.target.closest && e.target.closest('tr.hld-row');
      if (!tr) return;
      open[tr.dataset.id] = !open[tr.dataset.id];
      paint();
    });
    U.on($('#hldBody'), 'keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest && e.target.closest('tr.hld-row');
      if (!tr) return;
      e.preventDefault(); open[tr.dataset.id] = !open[tr.dataset.id]; paint();
    });
    /* A typed rate is a manual override, the same escape hatch the Desk keeps for a dead feed. */
    U.on($('#hldFxRows'), 'change', e => {
      const inp = e.target.closest && e.target.closest('input[data-fx]');
      if (!inp) return;
      const cur = inp.dataset.fx, v = Number(inp.value);
      if (inp.value === '' || !isFinite(v) || v <= 0) delete fx.manual[cur];
      else fx.manual[cur] = v;
      saveFx(); build(); paint();
      setStatus(cur + '/INR is now ' + (fx.manual[cur] ? fx.manual[cur] + ' (typed in — live readings will not replace it)' : 'live again') + '.');
    });
  }

  function init(bridge) {
    api = bridge;
    load();
    /* The other tabs ask this module who is in the book from the first paint, so the rows exist
       before this tab is ever opened. */
    build();
    bind();
    $('#holdingsTabCount').textContent = positions.length;
  }

  function activate() {
    const spec = SD.Watch.spec();
    st.interval = spec.interval; st.range = spec.range;
    $('#hldInterval').value = st.interval;
    $('#hldRange').value = st.range;
    $('#hldHorizon').value = st.horizon;
    $('#hldAction').value = st.action;
    build(); paint();
    if (!positions.length) setStatus('No positions yet — type one above, paste rows below, or load the example book.');
    else {
      const ready = results.filter(r => r.tape).length;
      if (ready < positions.length) run(false);
      else setStatus(ready + ' of ' + positions.length + ' position(s) priced from tapes already on this desk · ' +
        st.interval + ' bars · ' + st.range + ' window · press Refresh FX if a rate is missing');
    }
  }
  function deactivate() { stopFlag = true; fxStop = true; }

  /* Desk settings changed: the Watch module rebuilt its models, so re-read and repaint rather than
     re-requesting anything. */
  function reload() { if (isVisible()) { build(); paint(); } }

  /* ------------------------------------------------------------------ the book as the other tabs read it
     Watchlist, Scan, Screen and Books all ask the same two questions about a name: do I own it, and
     what does the position look like? They ask here instead of keeping a second copy of the
     arithmetic, so a ₹ value or a P&L percentage cannot disagree between tabs.

     Suffix matching is deliberately strict. RELIANCE on the India list is the same company as
     RELIANCE.NS in the book, but a naked "TATA" printed on a Thai tape must not borrow an Indian TATA
     position, so a short-form match is only accepted when the currencies agree. */
  function keyOf(s) { return String(s || '').trim().toUpperCase().replace(/\s+/g, ''); }
  function naked(k) { const i = k.lastIndexOf('.'); return i > 0 ? k.slice(0, i) : k; }

  /* Another tab can open before this one ever has, and a position needs its row either way. A book
     that is already priced stays as it is; a position that was missing a tape picks one up the moment
     the Watch list reads it, so a chip never says "no tape yet" beside a row printing a live price. */
  function ensureBook() {
    if (results.length !== positions.length || results.some(en => !en.tape && warm(en.p.sym))) build();
  }

  function snap(en) {
    if (!en) return null;
    const m = en.money, w = summary && summary.weights ? summary.weights[en.p.id] : undefined;
    return {
      id: en.p.id, sym: en.p.sym, cur: en.p.cur, qty: en.p.qty, cost: en.p.cost, costAuto: en.p.costAuto,
      note: en.p.note, model: en.model, call: en.call, series: en.tape ? en.tape.series : null,
      last: en.model ? en.model.last.c : NaN, chg: chgOf(en.tape),
      value: m.value, valueInr: m.valueInr, pnl: m.pnl, pnlPct: m.pnlPct, basis: m.basis, fx: m.rate,
      fxFrom: rateOf(en.p.cur).from,
      weight: isFinite(w) ? w : NaN, room: en.room, stop: en.stop ? en.stop.price : NaN
    };
  }

  function position(sym, currency) {
    ensureBook();
    const k = keyOf(sym);
    if (!k) return null;
    const n = naked(k), cur = keyOf(currency) || guessCur(k);
    let exact = null, short = null;
    results.forEach(en => {
      const p = en.p;
      const tape = keyOf(en.tape && en.tape.series && en.tape.series.symbol);
      if (!exact && (p.sym === k || tape === k)) exact = en;
      else if (!short && p.cur === cur && (naked(p.sym) === n || naked(tape) === n)) short = en;
    });
    return snap(exact || short);
  }

  function book() { ensureBook(); return results.map(snap); }

  /* One chip for rows the other tabs already paint: held, at what cost, and what it is worth now.
     An unpriced position says so rather than showing a zero, and a quote-derived cost keeps its ≈ so
     nobody reads an estimated P&L as a broker statement.

     `alt` is a tape the calling tab already holds for this name — Trends reads the whole book daily
     without ever opening Holdings. When this tab has no tape of its own the chip prices the row from
     that real quote instead of printing "no tape yet" beside a live last price, but only for the same
     currency, and the tooltip names which tape did the pricing. Nothing is fetched here and nothing is
     invented: an unknown FX rate still leaves the rupee value unconverted. */
  function badge(sym, currency, alt) {
    const q = position(sym, currency);
    if (!q) return '';
    const cs = CUR_SYM[q.cur] || (q.cur + ' ');
    let txt = 'held ' + U.fmtNum(q.qty, 0) + ' @ ' + cs + (q.costAuto ? '≈' : '') + U.fmtPrice(q.cost, 2);
    const altLast = alt && alt.model && alt.series
      && keyOf(alt.series.currency) === q.cur ? alt.model.last.c : NaN;
    const fromAlt = !(isFinite(q.pnlPct) && q.last > 0) && isFinite(altLast) && altLast > 0;
    const last = fromAlt ? altLast : q.last;
    const pnlPct = isFinite(q.pnlPct) ? q.pnlPct
      : (isFinite(last) && last > 0 && q.cost > 0 ? 100 * (last / q.cost - 1) : NaN);
    let tone = 'flat';
    if (isFinite(pnlPct)) { txt += ' · ' + U.fmtPct(pnlPct); tone = pnlPct >= 0 ? 'up' : 'down'; }
    else if (!(isFinite(last) && last > 0)) txt += ' · no tape in ' + q.cur + ' yet';
    else txt += ' · no cost typed';
    const val = isFinite(last) && last > 0 ? q.qty * last : q.value;
    const why = q.sym + ' is in your Holdings book · ' + U.fmtNum(val, 2) + ' ' + q.cur +
      (isFinite(q.fx) && q.fx > 0 ? ' = ₹' + U.fmtNum(val * q.fx, 2) + ' at ' + q.fx : ' · not converted to INR') +
      (q.costAuto ? ' · cost taken from the latest quote, not your broker average' : '') +
      (fromAlt ? ' · priced from the ' + ((alt && alt.from) || 'desk') + ' tape on this tab; the Holdings tab has no tape of its own yet' : '');
    return '<span class="hld-tag ' + tone + '" title="' + U.escapeHtml(why) + '">' + U.escapeHtml(txt) + '</span>';
  }

  /* Another tab is about to rank these names, so the book is priced off the bar size the rest of the
     desk is reading. Adopting the shared spec is not a courtesy: a 5m tape and a 1d tape are
     different books, and a Scan row that borrowed the other one would print a stale number. */
  function syncSpec() {
    if (!SD.Watch || !SD.Watch.spec) return false;
    const spec = SD.Watch.spec();
    if (spec.interval === st.interval && spec.range === st.range) return false;
    st.interval = spec.interval; st.range = spec.range;
    tapes = {};
    save(); build();
    return true;
  }

  return { init, activate, deactivate, reload, run, readFx, add, parse, normaliseRow, positionMath, totals, rateOf, pairOf, guessCur,
    position, book, badge, syncSpec,
    get positions() { return positions; }, get tapes() { return tapes; }, get results() { return results; },
    get summary() { return summary; }, get fx() { return fx; }, get state() { return st; } };
})();
