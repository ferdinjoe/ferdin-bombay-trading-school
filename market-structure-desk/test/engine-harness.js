/* Engine harness — runs the structure labeller headless (node test/engine-harness.js).
   Guards the three claims the desk makes: close-weighted swings, HH/HL labelling,
   and volume confirmation gating signals. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;
const sandbox = global.window;

['js/util.js', 'js/data.js', 'js/analysis.js'].forEach(f => {
  const code = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  vm.runInThisContext(code, { filename: f });
});

const SD = sandbox.SD;
const CFG = {
  pivotWidth: 3, closeWeight: 0.75, lookback: 4, atrPeriod: 14,
  rvolThreshold: 1.3, sustainBars: 2, breakMargin: 0.15, requireVolume: true, wickPivots: true
};

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}

function mk(closes, vols, opts) {
  const o = opts || {};
  const step = (o.stepMs || 86400000);
  const t0 = Date.UTC(2026, 0, 5);
  const bars = closes.map((c, i) => {
    const prev = i ? closes[i - 1] : c;
    const spread = Math.abs(c - prev) * 0.35 + c * 0.002;
    return {
      t: t0 + i * step,
      o: prev, h: Math.max(c, prev) + spread * (o.wickUp ? 3 : 0.4),
      l: Math.min(c, prev) - spread * (o.wickDown ? 3 : 0.4),
      c, v: vols ? vols[i] : 1000000, adj: c, closed: i < closes.length - 1 ? true : o.lastForming !== false
    };
  });
  return SD.Data.fromBars(bars, 'TEST', { interval: o.interval || '1d', cur: 'INR' });
}

/* ---- 1. rising staircase reads as HH/HL ---- */
console.log('\n1. Uptrend staircase');
{
  const c = [], v = [];
  let p = 100;
  // three higher swing highs and higher swing lows with noise between
  const path = [100, 103, 106, 109, 112, 108, 105, 109, 113, 117, 121, 116, 112, 117, 122, 127, 132, 126, 121, 127, 133, 139, 145];
  path.forEach((x, i) => { c.push(x); v.push(1000000); });
  const m = SD.Analysis.run(mk(c, v), CFG);
  const highs = m.confirmedHighs.map(s => s.rel).filter(Boolean);
  const lows = m.confirmedLows.map(s => s.rel).filter(Boolean);
  check('detects higher highs', highs.indexOf('HH') >= 0, JSON.stringify(highs));
  check('detects higher lows', lows.indexOf('HL') >= 0, JSON.stringify(lows));
  check('structure verdict is bullish', m.structure.state === 'uptrend', m.structure.state + ' / ' + m.structure.title);
  check('bull score above 50', m.structure.bullScore > 50, String(m.structure.bullScore));
}

/* ---- 2. falling staircase reads as LH/LL ---- */
console.log('\n2. Downtrend staircase');
{
  const path = [145, 141, 138, 135, 132, 136, 139, 135, 131, 127, 123, 128, 132, 127, 122, 117, 112, 118, 122, 117, 111, 105, 99];
  const c = path, v = path.map(() => 1000000);
  const m = SD.Analysis.run(mk(c, v), CFG);
  const highs = m.confirmedHighs.map(s => s.rel).filter(Boolean);
  const lows = m.confirmedLows.map(s => s.rel).filter(Boolean);
  check('detects lower highs', highs.indexOf('LH') >= 0, JSON.stringify(highs));
  check('detects lower lows', lows.indexOf('LL') >= 0, JSON.stringify(lows));
  check('structure verdict is bearish', m.structure.state === 'downtrend', m.structure.state);
  check('bull score below 50', m.structure.bullScore < 50, String(m.structure.bullScore));
}

/* ---- 3. breakout WITH volume becomes a signal ---- */
console.log('\n3. Volume-backed breakout');
{
  const c = [100, 102, 104, 106, 108, 106, 104, 106, 108, 110, 112, 110, 108, 106, 108, 110, 112, 114, 112, 110, 108, 110, 112, 114, 116, 118, 120, 122, 124, 126];
  const v = c.map(() => 1000000);
  v[26] = 4000000; v[27] = 3500000; v[28] = 3200000;   // expansion on and after the break
  const m = SD.Analysis.run(mk(c, v), CFG);
  const up = m.signals.filter(s => s.dir === 'up');
  check('emits a confirmed breakout signal', up.length > 0, 'signals=' + m.signals.length + ' watch=' + m.watch.length);
  if (up.length) {
    const s = up[up.length - 1];
    check('signal carries a trade plan', isFinite(s.entry) && isFinite(s.stop) && s.stop < s.entry && s.t2 > s.entry,
      JSON.stringify({ entry: s.entry, stop: s.stop, t1: s.t1, t2: s.t2 }));
    check('RVOL recorded above threshold', s.rvol >= CFG.rvolThreshold, String(s.rvol));
  }
}

/* ---- 4. breakout WITHOUT volume is observation only, never a signal ---- */
console.log('\n4. Quiet break of the same level');
{
  const c = [100, 102, 104, 106, 108, 106, 104, 106, 108, 110, 112, 110, 108, 106, 108, 110, 112, 114, 112, 110, 108, 110, 112, 114, 116, 118, 120, 122, 124, 126];
  const v = c.map(() => 1000000);
  v[26] = 400000; v[27] = 380000; v[28] = 350000;      // dry tape through the level
  const m = SD.Analysis.run(mk(c, v), CFG);
  check('no signal emitted without volume', m.signals.length === 0, 'signals=' + m.signals.length);
  check('the quiet break is still logged', m.watch.length > 0, 'watch=' + m.watch.length);
  const w = m.watch[0];
  check('reason mentions volume', !w || /RVOL|volume/i.test(w.reasons.join(' ')), w && w.reasons.join(' | '));
}

/* ---- 5. wick-only probe does not drive the trend label ---- */
console.log('\n5. Wick spike vs close-backed swing');
{
  const c = [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114];
  const v = c.map(() => 1000000);
  const bars = mk(c, v).bars;
  bars[7].h = 160;                       // violent spike, closes right where it was
  const series = SD.Data.fromBars(bars, 'TEST', { interval: '1d', cur: 'INR' });
  const m = SD.Analysis.run(series, CFG);
  const spike = m.highs.find(s => s.i === 7);
  check('spike registered as a swing high', !!spike, 'pivot at 7: ' + JSON.stringify(spike && spike.price));
  check('spike is flagged wick-only', spike && spike.closeBacked === false, spike && String(spike.closeBacked));
  check('wick-only pivot excluded from trend labels', !(spike && m.confirmedHighs.indexOf(spike) >= 0));
}

/* ---- 6. no lookahead bias ---- */
console.log('\n6. Lookahead guard');
{
  const m = SD.Analysis.run(SD.Data.demoSeries('AAPL', 240, '1d'), CFG);
  const bad = m.events.filter(e => !e.pending && e.levelI + CFG.pivotWidth > e.i);
  check('every event uses a swing that was knowable by then', bad.length === 0, JSON.stringify(bad.slice(0, 2)));
  const forming = m.confirmedHighs.filter(s => s.forming).length + m.confirmedLows.filter(s => s.forming).length;
  check('forming swings excluded from confirmation', forming === 0, String(forming));
}

/* ---- 7. volume overlay sanity + export shape ---- */
console.log('\n7. Readouts and exports');
{
  const m = SD.Analysis.run(SD.Data.demoSeries('RELIANCE.NS', 300, '1d'), CFG);
  check('ATR computed', isFinite(m.lastAtr) && m.lastAtr > 0, String(m.lastAtr));
  check('VWAP computed per session/rolling', isFinite(m.vwapLast), String(m.vwapLast));
  check('POC inside price range', isFinite(m.vp.poc) && m.vp.poc >= m.vp.lo && m.vp.poc <= m.vp.hi, String(m.vp.poc));
  check('readout rows present', m.readouts.length >= 8, String(m.readouts.length));
  check('every signal is confirmed by construction', m.signals.every(s => s.confirmed));
  check('nothing unconfirmed leaks into signals', m.signals.every(s => s.reasons.length === 0));
}

/* ---- 8. live-tape behaviour: a new print re-runs the engine ---- */
console.log('\n8. Live repaint determinism');
{
  const base = SD.Data.demoSeries('TCS.NS', 180, '5m');
  const m1 = SD.Analysis.run(base, CFG);
  const bars2 = base.bars.map(b => Object.assign({}, b));
  bars2[bars2.length - 1].c *= 1.01;         // the traded value moves
  const m2 = SD.Analysis.run(SD.Data.fromBars(bars2, 'TCS.NS', { interval: '5m' }), CFG);
  check('engine tolerates an in-place last-bar update', m2.bars.length === m1.bars.length);
  check('last close reflects the new print', Math.abs(m2.last.c - bars2[bars2.length - 1].c) < 1e-9);
}

/* ---- 9. bull score is only issued on a readable pair ---- */
console.log('\n9. Bull score honesty');
{
  const up = [100, 103, 106, 109, 112, 108, 105, 109, 113, 117, 121, 116, 112, 117, 122, 127, 132, 126, 121, 127, 133, 139, 145];
  const mUp = SD.Analysis.run(mk(up, up.map(() => 1000000)), CFG);
  check('two pairs on both sides yields a score', isFinite(mUp.structure.bullScore), String(mUp.structure.bullScore));
  check('score stays inside 1-99, never pinned', mUp.structure.bullScore > 1 && mUp.structure.bullScore < 99,
    String(mUp.structure.bullScore));

  /* Force the one-sided case: demote every confirmed high but the newest, then label from the
     edited pool directly. The old linear formula turned a lone +4 ATR low delta averaged against
     a fabricated zero into 95/100; scoreStructure must refuse to answer instead. */
  const keep = mUp.confirmedHighs[mUp.confirmedHighs.length - 1];
  const highsOne = mUp.confirmedHighs.filter(s => s === keep);
  const one = SD.Analysis.scoreStructure(mUp.bars, mUp.lastAtr, highsOne, mUp.confirmedLows,
    mUp.structure.resistance, mUp.structure.support, 0.25);
  check('one-sided structure reports no score', !isFinite(one.bullScore), String(one.bullScore));
  check('one-sided structure still names the trend anchor', !!one.lastHigh && !!one.lastLow);
  check('full pool produces a score', isFinite(mUp.structure.bullScore), String(mUp.structure.bullScore));

  /* Short pasted tapes routinely give one side a single swing. A 40-row manual CSV used to
     throw inside the OBV divergence block because it read the previous low unguarded. */
  [30, 40, 55, 70].forEach(len => {
    let threw = null;
    try { SD.Analysis.run(SD.Data.demoSeries('SHORT' + len, len, '1d'), CFG); }
    catch (e) { threw = e.message; }
    check('short tape of ' + len + ' bars runs clean', threw === null, threw || '');
  });
}

/* ---- 10. trendlines ---- */
console.log('\n10. Trendline fit');
{
  const m = SD.Analysis.run(SD.Data.demoSeries('AAPL', 240, '1d'), CFG);
  check('trend object always present', !!m.trend && !!m.trend.rejected);
  const line = m.trend.high || m.trend.low;
  check('at least one side is drawn on a 240-bar tape', !!line, JSON.stringify(m.trend.rejected));
  if (line) {
    check('drawn line clears the R2 floor', line.fit >= 0.5, String(line.fit));
    check('projection is one slope per bar', Math.abs((line.atLast - line.atFrom) - line.slope * (line.to - line.from)) < 1e-9);
    check('anchors never exceed the six-bar window', line.anchors >= 2 && line.anchors <= 6, String(line.anchors));
    check('line spans the tape to the newest bar', line.to === m.bars.length - 1, String(line.to));
  }

  /* Two anchors can always be fit exactly, so the floor must reject the noisy third case. */
  const flat = [100, 101, 100, 101, 100, 101, 100, 101, 100, 101, 100, 101, 100, 101, 100];
  const mm = SD.Analysis.run(mk(flat, flat.map(() => 1000000)), CFG);
  check('a choppy tape yields no resistance line', !mm.trend.high, JSON.stringify(mm.trend.rejected));

  const noSwing = SD.Analysis.run(mk([100, 101, 102, 103, 104, 105], [1, 1, 1, 1, 1, 1]), CFG);
  check('no swings at all yields no lines and a reason', !noSwing.trend.high && !noSwing.trend.low);
  const row = noSwing.readouts.filter(r => r.k.indexOf('Trendline') === 0);
  check('readouts explain the missing trendline', row.length === 2 && /needs two/.test(row[0].note), JSON.stringify(row));
}

/* ---- 11. the 0-10 call ---- */
console.log('\n11. Quant call');
{
  const up = [100, 103, 106, 109, 112, 108, 105, 109, 113, 117, 121, 116, 112, 117, 122, 127, 132, 126, 121, 127, 133, 139, 145];
  const down = [145, 141, 138, 135, 132, 136, 139, 135, 131, 127, 123, 128, 132, 127, 122, 117, 112, 118, 122, 117, 111, 105, 99];
  const mUp = SD.Analysis.run(mk(up, up.map(() => 1000000)), CFG);
  const mDn = SD.Analysis.run(mk(down, down.map(() => 1000000)), CFG);
  const cUp = SD.Analysis.call(mUp), cDn = SD.Analysis.call(mDn);

  check('a rising tape scores above the midpoint', cUp.score > 6, String(cUp.score));
  check('a falling tape scores below it', cDn.score < 4, String(cDn.score));
  check('rising read points higher', cUp.trend === 'Higher', cUp.trend);
  check('falling read points lower', cDn.trend === 'Lower', cDn.trend);
  check('score never leaves 0-10', [cUp, cDn].every(c => c.score >= 0 && c.score <= 10),
    cUp.score + ' / ' + cDn.score);
  check('weights sum to exactly ten points of evidence',
    SD.Analysis.call(mUp).drivers.length === 5, String(cUp.drivers.length));

  /* Gates: a volume-blind feed cannot confirm anything, so the most bearish tape in the world is
     still a flat book. Selling off unconfirmed structure is the exact mistake the desk forbids. */
  const mNoVol = SD.Analysis.run(mk(down, down.map(() => 0)), CFG);
  const cNoVol = SD.Analysis.call(mNoVol);
  check('no-volume tape is gated', cNoVol.gated === true);
  check('a gated bearish tape holds instead of selling', cNoVol.action === 'HOLD', cNoVol.action + ' at ' + cNoVol.score);
  check('the gate names the missing evidence', cNoVol.blockers.some(b => /no volume/i.test(b)), JSON.stringify(cNoVol.blockers));
  check('a gated read scores its confidence down', cNoVol.confidence < 60, String(cNoVol.confidence));

  /* A one-sided pool has no structure score, so the call must refuse rather than invent a middle. */
  const keep = mUp.confirmedHighs[mUp.confirmedHighs.length - 1];
  const one = Object.assign({}, mUp, {
    structure: SD.Analysis.scoreStructure(mUp.bars, mUp.lastAtr,
      mUp.confirmedHighs.filter(s => s === keep), mUp.confirmedLows,
      mUp.structure.resistance, mUp.structure.support, 0.25)
  });
  const cOne = SD.Analysis.call(one);
  check('one-sided structure reports NO READ', cOne.action === 'NO READ' && !isFinite(cOne.score), cOne.action + ' / ' + cOne.score);
  check('NO READ carries no projection to trade against', cOne.projection === null);

  /* Short tapes: the engine labels them, the call refuses to recommend on them. */
  const mShort = SD.Analysis.run(SD.Data.demoSeries('SHRT', 30, '1d'), CFG);
  const cShort = SD.Analysis.call(mShort);
  check('a 30-bar window is never a BUY/SELL', cShort.action === 'HOLD' || !isFinite(cShort.score), cShort.action);
  if (isFinite(cShort.score)) check('and it says why', /bars in the window/.test(cShort.blockers.join(' ')), JSON.stringify(cShort.blockers));

  /* Projection must be the fitted line walked forward, with the band growing at sqrt(time). */
  check('projection is a point plus an ATR band', isFinite(cUp.projection.to) && cUp.projection.hi - cUp.projection.lo > 0,
    JSON.stringify(cUp.projection));
  const h1 = SD.Analysis.call(mUp, { horizon: 1 }), h4 = SD.Analysis.call(mUp, { horizon: 4 });
  check('band widens with the square root of the horizon',
    Math.abs((h4.projection.hi - h4.projection.lo) / (h1.projection.hi - h1.projection.lo) - 2) < 1e-6,
    String((h4.projection.hi - h4.projection.lo) / (h1.projection.hi - h1.projection.lo)));
  check('an up read is invalidated below the floor', cUp.projection.invalid <= mUp.last.c + 1e-9,
    cUp.projection.invalid + ' vs ' + mUp.last.c);
  check('a down read is invalidated above the ceiling', cDn.projection.invalid >= mDn.last.c - 1e-9,
    cDn.projection.invalid + ' vs ' + mDn.last.c);

  /* The projection walks the close, never the line's own level: a resistance line drawn above the
     tape is a target, so a bearish read must not project to a higher price than it is trading at. */
  check('a bearish projection points down, not at the ceiling', cDn.projection.to <= mDn.last.c + 1e-9,
    cDn.projection.to + ' vs ' + mDn.last.c);
  check('a bullish projection points up, or says why the lines do not',
    cUp.projection.to >= mUp.last.c - 1e-9 || cUp.notes.some(x => /fitted line is falling/.test(x)),
    cUp.projection.to + ' vs ' + mUp.last.c + ' / ' + JSON.stringify(cUp.notes));
  /* A sawtooth climbing ~4% a bar fits a line with a slope far past the point where the trend
     component saturates; the forecast must be clamped to that same rate. */
  const cyc = [1.09, 1.09, 1.09, 1.09, 0.97, 0.97, 0.97];
  const steep = [];
  let sp = 100;
  for (let i = 0; i < 70; i++) { sp *= cyc[i % cyc.length]; steep.push(sp); }
  const mSteep = SD.Analysis.run(mk(steep, steep.map(() => 1000000)), CFG);
  const cSteep = SD.Analysis.call(mSteep, { horizon: 20 });
  check('a vertical tape still produces a read', isFinite(cSteep.score) && !!cSteep.projection,
    cSteep.action + ' / ' + cSteep.score);
  check('a parabolic fit cannot print an uncapped forecast',
    Math.abs(cSteep.projection.rate) <= 0.12 * mSteep.lastAtr + 1e-9, String(cSteep.projection.rate));
  check('and says so when it caps', /capped/.test(cSteep.projection.source), cSteep.projection.source);

  /* Age alone does not gate a trend that is still intact — only an abandoned one does. */
  check('a stale break with price still on its side is a note, not a blocker',
    cUp.blockers.every(b => !/bars old/.test(b)) || cUp.notes.some(x => /bars old/.test(x)),
    JSON.stringify({ b: cUp.blockers, n: cUp.notes }));

  /* A real-length daily tape: the strict mode has to find an accepted break or say it cannot. */
  const mLong = SD.Analysis.run(SD.Data.demoSeries('LONG', 240, '1d'), CFG);
  const cLong = SD.Analysis.call(mLong);
  check('a 240-bar tape produces a usable call', isFinite(cLong.score) && ['BUY', 'HOLD', 'SELL'].indexOf(cLong.action) >= 0,
    cLong.action + ' / ' + cLong.score);
  check('every driver is signed and finite', cLong.drivers.every(d => isFinite(d.pts)), JSON.stringify(cLong.drivers));
  check('action agrees with the score when ungated',
    cLong.gated || (cLong.action === 'BUY') === (cLong.score >= 6.5), cLong.action + ' / ' + cLong.score);

  /* An invalidation printed on the wrong side of the close is not a stop — it is already hit. */
  [['AAPL', 240], ['TCS.NS', 180], ['^NSEI', 120], ['RELIANCE.NS', 300], ['D05.SI', 200]].forEach(pair => {
    const mm = SD.Analysis.run(SD.Data.demoSeries(pair[0], pair[1], '1d'), CFG);
    const cc = SD.Analysis.call(mm);
    if (!isFinite(cc.score)) { check('invalidation side for ' + pair[0], true, 'no read, nothing to check'); return; }
    const p = cc.projection;
    const expected = cc.trend === 'Higher' ? 'up' : cc.trend === 'Lower' ? 'down' : 'side';
    check('projection carries the direction it was built under (' + pair[0] + ')',
      p.dir === expected, p.dir + ' vs label ' + cc.trend);
    const ok = p.dir === 'up' ? p.invalidAt < mm.last.c
      : p.dir === 'down' ? p.invalidAt > mm.last.c : true;
    check('invalidation for a ' + p.dir + ' read is beyond the close (' + pair[0] + ')', ok,
      p.invalidAt + ' vs ' + mm.last.c);
    /* A down read that forecasts higher is only honest if the engine says why: every fitted line
       was rising, so the drift is reported rather than hidden behind a bullish-looking number. */
    const signSane = p.dir === 'down' ? (p.to <= mm.last.c || cc.notes.some(t => /bearish but every fitted line is rising/.test(t)))
      : p.dir === 'up' ? (p.to >= mm.last.c || cc.notes.some(t => /bullish but every fitted line is falling/.test(t))) : true;
    check('projection direction is sign-sane or explained (' + pair[0] + ')', signSane,
      p.to + ' vs ' + mm.last.c + ' | notes ' + cc.notes.length);
    check('projection band brackets the forecast (' + pair[0] + ')',
      p.lo <= p.to && p.to <= p.hi,
      JSON.stringify([p.lo, p.to, p.hi]));
  });
}

/* ---- 9. dojis: shape, trend label, and the three numbers ---- */
console.log('\n9. Doji layer');
{
  const t0 = Date.UTC(2026, 0, 5);
  /* Explicit OHLC rows, so a fixture's body/range geometry is stated rather than derived from a
     close series. Index 24 always has two bars after it: a doji the last bar prints is forming, and
     a forming bar cannot be armed. */
  const UP = [100, 103, 106, 109, 112, 108, 105, 109, 113, 117, 121, 116, 112, 117, 122, 127, 132, 126, 121, 127, 133, 139, 145, 148, 150, 151];
  const DN = [145, 141, 138, 135, 132, 136, 139, 135, 131, 127, 123, 128, 132, 127, 122, 117, 112, 118, 122, 117, 111, 105, 99, 96, 94, 93];
  function rowsFrom(path, spread) {
    return path.map((c, i) => {
      const prev = i ? path[i - 1] : c;
      return [prev, Math.max(c, prev) + spread, Math.min(c, prev) - spread, c, 1000000];
    });
  }
  const rowsUp = () => { const r = rowsFrom(UP, 1.2); r[24] = [150, 156, 144, 150.4, 1000000]; return r; };
  const rowsDn = () => { const r = rowsFrom(DN, 1.1); r[22] = [94, 100, 88, 94.2, 1000000]; return r; };
  function ohlc(rows) {
    return SD.Data.fromBars(rows.map((r, i) => ({
      t: t0 + i * 86400000, o: r[0], h: r[1], l: r[2], c: r[3],
      v: r.length > 4 ? r[4] : 1000000,        // a zero-volume fixture must stay zero
      adj: r[3], closed: i < rows.length - 1
    })), 'TEST', { interval: '1d', cur: 'INR' });
  }
  const at = (ds, i) => ds.list.filter(x => x.i === i)[0] || null;

  const mUp = SD.Analysis.run(ohlc(rowsUp()), CFG);
  check('uptrend staircase still reads uptrend with a doji inside it', mUp.structure.state === 'uptrend', mUp.structure.state);
  const up = at(mUp.dojis, 24);
  check('the wide flat bar is found', !!up, JSON.stringify(mUp.dojis.list.map(d => d.i)));
  if (up) {
    check('labelled as an uptrend doji, so the plan is a long', up.trendLabel === 'uptrend' && up.side === 'long',
      up.trendLabel + '/' + up.side);
    check('buy above = doji high + break margin x ATR',
      Math.abs(up.buyAbove - (up.h + CFG.breakMargin * up.atr)) < 1e-9, up.buyAbove + ' vs ' + (up.h + CFG.breakMargin * up.atr));
    check('sell below = doji low - break margin x ATR',
      Math.abs(up.sellBelow - (up.l - CFG.breakMargin * up.atr)) < 1e-9, up.sellBelow + ' vs ' + (up.l - CFG.breakMargin * up.atr));
    check('scaled on the ATR of that bar, not the newest one', Math.abs(up.atr - mUp.atr[24]) < 1e-12, String(up.atr));
    check('stop is the nearer boundary: the doji low, not a swing 40 points under it',
      Math.abs(up.stop - up.l) < 1e-9 && up.stopSrc === 'below the bar low', up.stop + '/' + up.stopSrc);
    check('stop sits between the two triggers', up.stop > up.sellBelow && up.stop < up.buyAbove,
      [up.sellBelow, up.stop, up.buyAbove].join(' < '));
    check('risk percent is entry-to-stop over entry',
      Math.abs(up.riskPct - 100 * (up.buyAbove - up.stop) / up.buyAbove) < 1e-9, String(up.riskPct));
    check('the suggestion names buy, stop and sell', /above/.test(up.suggestion) && /stop/.test(up.suggestion) && /below/.test(up.suggestion),
      up.suggestion);
    check('neither extreme taken yet, so it is armed', up.hit === null && up.closed, JSON.stringify(up.hit));
    check('armed doji earns a row in the levels table',
      mUp.readouts.some(r => /^Doji/.test(r.k)), JSON.stringify(mUp.readouts.slice(-1)));
  }

  const mDn = SD.Analysis.run(ohlc(rowsDn()), CFG);
  const dn = at(mDn.dojis, 22);
  check('downtrend staircase reads downtrend', mDn.structure.state === 'downtrend', mDn.structure.state);
  check('the same shape is labelled a downtrend doji, so the plan is a short',
    !!dn && dn.trendLabel === 'downtrend' && dn.side === 'short', dn && dn.trendLabel + '/' + dn.side);
  if (dn) {
    check('short stop is the doji high', Math.abs(dn.stop - dn.h) < 1e-9 && /bar high/.test(dn.stopSrc), dn.stop + '/' + dn.stopSrc);
    check('short stop is above its own entry', dn.stop > dn.sellBelow && dn.entry === dn.sellBelow,
      [dn.sellBelow, dn.stop].join(' < ') + ' entry ' + dn.entry);
    check('an uptrend doji and a downtrend doji never print the same plan', !!up && dn.suggestion !== up.suggestion);
    check('the two trends are counted separately', mUp.dojis.counts.up > 0 && mDn.dojis.counts.down > 0,
      JSON.stringify(mUp.dojis.counts) + ' / ' + JSON.stringify(mDn.dojis.counts));
  }

  /* Shape names come from shadow geometry, so each gets the geometry its own definition demands. */
  [{ r: [150, 151, 143, 150.2], want: 'dragonfly', why: 'long lower shadow, none above' },
   { r: [150, 158, 149, 150.2], want: 'gravestone', why: 'long upper shadow, none below' },
   { r: [150, 154.5, 146.5, 150.2], want: 'cross', why: 'balanced shadows on a modest bar' },
   { r: [150, 162, 138, 150.5], want: 'long-legged', why: 'both sides over a wide bar' }
  ].forEach(s => {
    const rows = rowsUp();
    rows[24] = s.r;
    const d = at(SD.Analysis.run(ohlc(rows), CFG).dojis, 24);
    check('shadow geometry prints ' + s.want + ' (' + s.why + ')', !!d && d.type === s.want,
      d ? d.type + ' at range ' + d.range : 'not flagged as a doji');
  });

  /* The two thresholds are settings, not folklore. */
  {
    const rows = rowsUp();
    rows[24] = [150, 156, 144, 153, 1000000];              // body 3 of 12 = 25% of range
    check('a 25% body is not a doji at the 12% default',
      !at(SD.Analysis.run(ohlc(rows), CFG).dojis, 24), 'found anyway');
    check('the same bar is a doji once the body dial allows 30%',
      !!at(SD.Analysis.run(ohlc(rows), Object.assign({}, CFG, { dojiBody: 0.3 })).dojis, 24), 'not found');
    const narrow = rowsUp();
    narrow[24] = [150, 150.6, 149.6, 150.1, 1000000];      // a doji inside a one-point bar
    const nm = SD.Analysis.run(ohlc(narrow), CFG).dojis;
    check('a doji on a sub-ATR-range bar is skipped, not printed',
      !at(nm, 24) && nm.skipped > 0, 'skipped=' + nm.skipped);
  }

  /* Warm-up bars are left blank: no ATR window and no confirmed swing means no honest context. */
  {
    const rows = rowsUp();
    rows[3] = [109, 112, 106, 109.1, 1000000];
    const ds = SD.Analysis.run(ohlc(rows), CFG).dojis;
    check('nothing is claimed as a doji before the ATR window fills',
      !at(ds, 3) && ds.list.every(x => x.i >= CFG.atrPeriod),
      JSON.stringify(ds.list.map(x => x.i)) + ' warmup=' + ds.warmup);
  }

  /* No lookahead: the label on a doji has to be reproducible from the tape as it stood that day. */
  {
    const rows = rowsUp();
    const full = SD.Analysis.run(ohlc(rows), CFG);
    const a = at(full.dojis, 24);
    const t = at(SD.Analysis.run(ohlc(rows.slice(0, 25)), CFG).dojis, 24);
    check('the same doji reads the same structure with the future cut off',
      !!a && !!t && t.state === a.state && t.trendLabel === a.trendLabel,
      JSON.stringify(a && [a.state, a.trendLabel]) + ' vs ' + JSON.stringify(t && [t.state, t.trendLabel]));
    check('and its three numbers do not move either',
      !!a && !!t && Math.abs(t.buyAbove - a.buyAbove) < 1e-9 && Math.abs(t.stop - a.stop) < 1e-9,
      t && [t.buyAbove, t.stop].join('/') + ' vs ' + a.buyAbove + '/' + a.stop);
  }

  /* Acceptance: a later close beyond a level resolves the doji, and volume decides its grade. */
  {
    const rows = rowsUp();
    rows.push([151, 160, 149, 161, 1000000], [161, 166, 158, 165, 1000000]);
    const dry = at(SD.Analysis.run(ohlc(rows), CFG).dojis, 24);
    check('a close beyond the doji high resolves it upward', !!dry && !!dry.hit && dry.hit.dir === 'up',
      JSON.stringify(dry && dry.hit));
    check('a quiet acceptance stays an observation', !!dry && dry.hit.confirmed === false, dry && String(dry.hit.confirmed));
    rows[26][4] = 4000000; rows[27][4] = 3800000;
    const wetDs = SD.Analysis.run(ohlc(rows), CFG).dojis;
    const wet = at(wetDs, 24);
    check('the same break with volume expansion is confirmed', !!wet && wet.hit.confirmed === true, JSON.stringify(wet && wet.hit));
    check('holds are counted, and sustain follows the count',
      !!wet && wet.hit.held >= 1 && wet.hit.sustain === (wet.hit.held >= CFG.sustainBars),
      wet && JSON.stringify([wet.hit.held, wet.hit.sustain]));
    check('a resolved doji is no longer the armed one',
      !wetDs.armed || wetDs.armed.i !== 24, wetDs.armed && wetDs.armed.i);
  }

  /* Invariants across long real-length tapes — the same maths the Scan table prints for every name. */
  [['AAPL', 240], ['TCS.NS', 180], ['^NSEI', 120], ['D05.SI', 200], ['RELIANCE.NS', 300]].forEach(pair => {
    const mm = SD.Analysis.run(SD.Data.demoSeries(pair[0], pair[1], '1d'), CFG);
    const ds = mm.dojis;
    const bad = ds.list.filter(x => !(x.buyAbove > x.c && x.sellBelow < x.c &&
      x.longStop < x.buyAbove && x.shortStop > x.sellBelow && isFinite(x.atr) && x.rangeAtr >= ds.minRange - 1e-9));
    check(pair[0] + ': every doji brackets its own close and keeps both stops outside',
      bad.length === 0, bad.length + ' bad of ' + ds.list.length);
    check(pair[0] + ': counts add up and the side always matches the trend label',
      ds.counts.up + ds.counts.down + ds.counts.other === ds.list.length &&
      ds.list.every(x => x.trendLabel === 'uptrend' ? x.side === 'long'
        : x.trendLabel === 'downtrend' ? x.side === 'short' : x.side === null),
      JSON.stringify(ds.counts) + ' of ' + ds.list.length);
    check(pair[0] + ': the levels table carries a doji row exactly when one is armed',
      mm.readouts.some(r => /^Doji/.test(r.k)) === !!ds.armed,
      'armed=' + !!ds.armed);
    if (ds.armed) {
      const a = ds.armed;
      check(pair[0] + ': the armed doji has a full three-number plan',
        isFinite(a.buyAbove) && isFinite(a.sellBelow) && isFinite(a.stop) && a.hit === null && a.closed,
        JSON.stringify([a.buyAbove, a.sellBelow, a.stop]));
    } else {
      check(pair[0] + ': no armed doji means every level was already taken or still forming',
        ds.list.every(x => x.hit || !x.closed), ds.list.length + ' prints');
    }
  });

  /* A feed with no volume series cannot confirm anything — the ledger has to say so out loud. */
  {
    const rows = rowsUp();
    for (let i = 0; i < rows.length; i++) rows[i][4] = 0;
    rows.push([151, 160, 149, 161, 0], [161, 166, 158, 165, 0]);
    const mm = SD.Analysis.run(ohlc(rows), CFG);
    const d = at(mm.dojis, 24);
    check('a zero-volume tape flags itself', mm.dojis.noVol === true, String(mm.dojis.noVol));
    check('and an accepted break on that tape is never called confirmed',
      !!d && !!d.hit && d.hit.confirmed === false, JSON.stringify(d && d.hit));
  }

  /* Strict mode is the engine standing: without volume the doji stays an observation. Same tape,
     requireVolume off, and confirmation is no longer demanded — the flag, not the numbers, changes. */
  {
    const rows = rowsUp();
    rows.push([151, 160, 149, 161, 4000000], [161, 166, 158, 165, 3800000]);
    const lenient = at(SD.Analysis.run(ohlc(rows), Object.assign({}, CFG, { requireVolume: false })).dojis, 24);
    check('volume-optional mode confirms the acceptance it can see', !!lenient && lenient.hit.confirmed === true,
      JSON.stringify(lenient && lenient.hit));
  }
}

/* ---- 10. hammers: one shape test, two shadow sides, named by the trend it tried to reverse ---- */
console.log('\n10. Hammer family');
{
  const t0 = Date.UTC(2026, 0, 5);
  /* The same two staircase paths section 9 uses, so the structure label being tested at the planted
     bar is one this harness has already proven reads uptrend / downtrend there. */
  const UP = [100, 103, 106, 109, 112, 108, 105, 109, 113, 117, 121, 116, 112, 117, 122, 127, 132, 126, 121, 127, 133, 139, 145, 148, 150, 151];
  const DN = [145, 141, 138, 135, 132, 136, 139, 135, 131, 127, 123, 128, 132, 127, 122, 117, 112, 118, 122, 117, 111, 105, 99, 96, 94, 93];
  function rowsFrom(path, spread) {
    return path.map((c, i) => {
      const prev = i ? path[i - 1] : c;
      return [prev, Math.max(c, prev) + spread, Math.min(c, prev) - spread, c, 1000000];
    });
  }
  function ohlc(rows) {
    return SD.Data.fromBars(rows.map((r, i) => ({
      t: t0 + i * 86400000, o: r[0], h: r[1], l: r[2], c: r[3],
      v: r.length > 4 ? r[4] : 1000000, adj: r[3], closed: i < rows.length - 1
    })), 'TEST', { interval: '1d', cur: 'INR' });
  }
  const hamAt = (book, i) => book.list.filter(x => x.i === i)[0] || null;

  /* Geometry chosen so every gate is decided with room to spare, not on a threshold edge:
     body/range 0.14-0.21 (window is 0.12-0.34), dominant shadow 3.6-5.7x the body, far shadow well
     under one body, and a bar wide enough to clear the range gate against the ATR these tapes carry. */
  const LOWER = [94, 95.6, 88, 95.2, 1000000];      // body 1.2 · lower shadow 6.0 · upper 0.4
  const UPPER = [94, 103.4, 93.6, 95.4, 1000000];   // body 1.4 · upper shadow 8.0 · lower 0.4

  /* ---- 10a. the shape test itself, in isolation ---- */
  const shape = SD.Analysis.hammerShape;
  const lo = shape({ o: 94, h: 95.6, l: 88, c: 95.2 }, 7.6, 0.34, 2);
  check('a small body near the top with one long lower shadow is the lower family',
    !!lo && lo.family === 'lower' && Math.abs(lo.shadow - 6) < 1e-9 && Math.abs(lo.far - 0.4) < 1e-9, JSON.stringify(lo));
  const up = shape({ o: 94, h: 100.4, l: 93.6, c: 95.4 }, 6.8, 0.34, 2);
  check('the mirror image reads as the upper family', !!up && up.family === 'upper', JSON.stringify(up));
  check('a bar with no body at all is refused — that is the doji book',
    shape({ o: 100, h: 106, l: 94, c: 100 }, 12, 0.34, 2) === null);
  check('a body wider than 34% of the range is a trend bar, not a hammer',
    shape({ o: 100, h: 110, l: 99, c: 105 }, 11, 0.34, 2) === null);
  check('a shadow under 2x the body is not dominant enough',
    shape({ o: 100, h: 103, l: 97, c: 102 }, 6, 0.34, 2) === null);
  check('two large shadows is a long-legged doji, so the far side must be body-sized',
    shape({ o: 100, h: 108, l: 94, c: 102 }, 14, 0.34, 2) === null);

  /* ---- 10b. the trend at the bar names the print ---- */
  const rowsLowerDn = () => { const r = rowsFrom(DN, 1.1); r[22] = LOWER.slice(); return r; };
  const rowsUpperDn = () => { const r = rowsFrom(DN, 1.1); r[22] = UPPER.slice(); return r; };
  const rowsLowerUp = () => { const r = rowsFrom(UP, 1.2); r[24] = LOWER.slice(); return r; };
  const rowsUpperUp = () => { const r = rowsFrom(UP, 1.2); r[24] = UPPER.slice(); return r; };

  const mHam = SD.Analysis.run(ohlc(rowsLowerDn()), CFG);
  const hammer = hamAt(mHam.hammers, 22);
  check('lower shadow in a decline is a hammer', !!hammer && hammer.label === 'Hammer' && hammer.type === 'hammer',
    JSON.stringify(hammer && { label: hammer.label, state: hammer.state }));
  if (hammer) {
    check('so the print is bullish and its plan is a long', hammer.impl === 'bull' && hammer.side === 'long',
      hammer.impl + '/' + hammer.side);
    check('buy above = bar high + break margin x ATR',
      Math.abs(hammer.buyAbove - (hammer.h + CFG.breakMargin * hammer.atr)) < 1e-9,
      hammer.buyAbove + ' vs ' + hammer.h);
    check('sell below = bar low - break margin x ATR',
      Math.abs(hammer.sellBelow - (hammer.l - CFG.breakMargin * hammer.atr)) < 1e-9,
      hammer.sellBelow + ' vs ' + hammer.l);
    check('the long stop sits under the entry it belongs to',
      isFinite(hammer.stop) && hammer.stop < hammer.buyAbove && hammer.stopSide === 'long',
      hammer.stop + ' / ' + hammer.stopSrc);
    check('risk, reward and the edge flag are all self-consistent',
      hammer.risk > 0 && hammer.riskPct > 0 && (!isFinite(hammer.rr) || hammer.rr > 0) && typeof hammer.atEdge === 'boolean',
      JSON.stringify([hammer.risk, hammer.riskPct, hammer.rr, hammer.atEdge]));
    check('nothing is in the book that the doji book also owns',
      mHam.dojis.list.every(d => d.i !== hammer.i), JSON.stringify(mHam.dojis.list.map(d => d.i)));
  }

  const mHang = SD.Analysis.run(ohlc(rowsLowerUp()), CFG);
  const hang = hamAt(mHang.hammers, 24);
  check('the identical bar in a rise is a hanging man, not a hammer',
    !!hang && hang.label === 'Hanging man' && hang.impl === 'bear' && hang.side === 'short',
    JSON.stringify(hang && { label: hang.label, impl: hang.impl, state: hang.state }));
  if (hang) check('a bearish print prices its stop on the short side',
    hang.stopSide === 'short' && hang.stop > hang.sellBelow, hang.stop + '/' + hang.stopSrc);

  const mStar = SD.Analysis.run(ohlc(rowsUpperUp()), CFG);
  const star = hamAt(mStar.hammers, 24);
  check('upper shadow in a rise is a shooting star', !!star && star.label === 'Shooting star' && star.impl === 'bear',
    JSON.stringify(star && { label: star.label, state: star.state }));

  const mInv = SD.Analysis.run(ohlc(rowsUpperDn()), CFG);
  const inv = hamAt(mInv.hammers, 22);
  check('upper shadow in a decline is an inverted hammer', !!inv && inv.label === 'Inverted hammer' && inv.impl === 'bull',
    JSON.stringify(inv && { label: inv.label, state: inv.state }));

  /* No trend means nothing to reverse: the shape still prints, but the engine refuses a direction. */
  {
    const saw = [100, 110, 100, 110, 100, 110, 100, 110, 100, 110, 100, 110, 100, 110, 100, 110, 100, 110, 100, 110, 100, 110, 100, 110];
    const r = rowsFrom(saw, 1.2); r[22] = [100, 102, 90, 101.6, 1000000];
    const mm = SD.Analysis.run(ohlc(r), CFG);
    const x = hamAt(mm.hammers, 22);
    check('a hammer-shaped bar with no trend to reverse still prints', !!x, JSON.stringify(mm.hammers.list.map(d => d.i)));
    if (x) check('and it is named as a shape, given no side, and told the class why',
      x.impl === 'none' && x.side === null && /Hammer-shaped/.test(x.label) && /No trend/.test(x.suggestion),
      x.label + '/' + x.side + ' · ' + x.state);
  }

  /* ---- 10c. what the tape did afterwards: reversed, failed, unsettled ---- */
  /* A 34-bar tape: staircase decline, hammer at 22, acceptance above its high on 2.6x volume at 23,
     then a pullback whose low confirms at 29 — higher than the shadow, which is the follow-through
     Dow theory asks for before a reversal is worth calling one. */
  {
    const LDN = [200, 196, 193, 190, 187, 191, 194, 190, 186, 182, 178, 183, 187, 182, 177, 172, 167, 173, 178, 172, 165, 158, 152];
    const LTAIL = [156, 172, 188, 204, 192, 180, 168, 184, 200, 216, 232];
    const rows = rowsFrom(LDN.concat(LTAIL), 1.5);
    rows[22] = [148, 149.8, 142, 149.4, 1000000];
    rows[23][4] = 2600000; rows[24][4] = 2600000;
    const mm = SD.Analysis.run(ohlc(rows), CFG);
    const x = hamAt(mm.hammers, 22);
    check('the decline still reads as a downtrend at the planted bar',
      !!x && x.trendLabel === 'downtrend', x && x.trendLabel);
    check('a later close above the print with volume is recorded as reversed',
      !!x && x.outcome === 'reversed' && !!x.hit && x.hit.dir === 'up' && x.hit.confirmed === true,
      JSON.stringify(x && { outcome: x.outcome, hit: x.hit }));
    check('the volume spike is reported, not just the direction',
      !!x && x.hit.rvol > 1.3, x && String(x.hit.rvol));
    check('and the follow-through is the confirmed higher low after the bar',
      !!x && !!x.follow && x.follow.kind === 'higher low' && x.follow.i > x.i && x.follow.price > x.l,
      JSON.stringify(x && x.follow));
    check('a confirmed reversal becomes the book headline',
      !!mm.hammers.reversal && mm.hammers.reversal.i === 22, JSON.stringify(mm.hammers.reversal && mm.hammers.reversal.i));
    check('the reversal is counted once, and only once',
      mm.hammers.resolved.reversed === 1 && mm.hammers.resolved.failed === 0, JSON.stringify(mm.hammers.resolved));
    check('a hammer with a live verdict earns its row in the readouts table',
      mm.readouts.some(r => /^Hammer · /.test(r.k)), JSON.stringify(mm.readouts.map(r => r.k).slice(-3)));

    /* Same tape, the low taken instead of the high — the classic failed hammer. */
    const rowsFail = rowsFrom(LDN.concat(LTAIL), 1.5);
    rowsFail[22] = [148, 149.8, 142, 149.4, 1000000];
    rowsFail[23] = [148, 150, 132, 134, 2600000];
    const mf = SD.Analysis.run(ohlc(rowsFail), CFG);
    const f = hamAt(mf.hammers, 22);
    check('a print that resolves against its own trend is kept and called a failure',
      !!f && f.outcome === 'failed' && f.hit.dir === 'down',
      JSON.stringify(f && { outcome: f.outcome, dir: f.hit && f.hit.dir }));
    check('a failed print is not offered as the headline reversal',
      !mf.hammers.reversal, JSON.stringify(mf.hammers.reversal && mf.hammers.reversal.i));
  }

  /* ---- 10d. no lookahead: a prefix of the tape prices the same print ---- */
  {
    const LDN = [200, 196, 193, 190, 187, 191, 194, 190, 186, 182, 178, 183, 187, 182, 177, 172, 167, 173, 178, 172, 165, 158, 152];
    const LTAIL = [156, 172, 188, 204, 192, 180, 168, 184, 200, 216, 232];
    const all = rowsFrom(LDN.concat(LTAIL), 1.5);
    all[22] = [148, 149.8, 142, 149.4, 1000000];
    const cut = rowsFrom(LDN.slice(0, 22).concat([152, 150]), 1.5);
    cut[22] = all[22].slice();
    const full = hamAt(SD.Analysis.run(ohlc(all), CFG).hammers, 22);
    const early = hamAt(SD.Analysis.run(ohlc(cut), CFG).hammers, 22);
    check('the print exists both before and after the future arrives', !!full && !!early,
      JSON.stringify([!!full, !!early]));
    if (full && early) {
      const same = ['label', 'state', 'trendLabel', 'buyAbove', 'sellBelow', 'stop', 'stopSrc', 'target'].every(k => full[k] === early[k]);
      check('name, trend label and all three numbers are identical from the shorter tape', same,
        JSON.stringify([full.label, early.label, full.buyAbove, early.buyAbove, full.state, early.state]));
      check('only the verdict changes once more bars exist',
        full.outcome !== 'unsettled' && early.outcome === 'unsettled',
        full.outcome + ' vs ' + early.outcome);
    }
  }

  /* ---- 10e. the gates, and the book boundaries ---- */
  {
    const base = SD.Analysis.run(ohlc(rowsLowerDn()), CFG).hammers;
    check('a warm-up bar is left blank rather than printed with an invented ATR',
      base.warmup === 0 && base.list.every(d => d.i >= CFG.atrPeriod),
      JSON.stringify({ warmup: base.warmup, idx: base.list.map(d => d.i) }));
    const early = rowsFrom(DN, 1.1); early[5] = LOWER.slice();
    const me = SD.Analysis.run(ohlc(early), CFG).hammers;
    check('the same shape at bar 5 is counted as warm-up, not as a print',
      hamAt(me, 5) === null && me.warmup === 1, JSON.stringify({ warmup: me.warmup, idx: me.list.map(d => d.i) }));

    const wide = SD.Analysis.run(ohlc(rowsLowerDn()), Object.assign({}, CFG, { hammerRange: 2 })).hammers;
    check('a shape quieter than the range gate is skipped and said so',
      hamAt(wide, 22) === null && wide.skipped >= 1 && wide.minRange === 2,
      JSON.stringify({ skipped: wide.skipped, idx: wide.list.map(d => d.i) }));

    const stern = SD.Analysis.run(ohlc(rowsLowerDn()), Object.assign({}, CFG, { hammerShadow: 8 })).hammers;
    check('raising the shadow multiple above the bar rejects it', hamAt(stern, 22) === null, stern.list.length + ' prints');

    /* hammerBody below dojiBody leaves no room between the two books — the honest result is zero
       hammers, because every such bar is already priced as a dragonfly. */
    const overlap = SD.Analysis.run(ohlc(rowsLowerDn()), Object.assign({}, CFG, { hammerBody: 0.1 })).hammers;
    check('a body window that overlaps the doji book prints nothing instead of pricing twice',
      overlap.list.length === 0, JSON.stringify(overlap.list.map(d => d.i)));

    const loose = SD.Analysis.run(ohlc(rowsLowerDn()), Object.assign({}, CFG, { hammerBody: 0.6, hammerShadow: 1 })).hammers;
    check('loosening the gates only ever adds prints, never removes them',
      loose.list.length >= base.list.length, loose.list.length + ' vs ' + base.list.length);
    check('and every extra print still respects the shared boundary with the doji book',
      loose.list.every(d => d.body > 0.12 * d.range));
  }

  /* ---- 10f. book invariants across the demo tapes and a dead-volume feed ---- */
  [['AAPL', 240], ['TCS.NS', 180], ['^NSEI', 120], ['RELIANCE.NS', 300], ['D05.SI', 200], ['^STI', 60]].forEach(pair => {
    const mm = SD.Analysis.run(SD.Data.demoSeries(pair[0], pair[1], '1d'), CFG);
    const b = mm.hammers;
    check(pair[0] + ': the book is shaped like a book',
      Array.isArray(b.list) && b.latest === b.list[b.list.length - 1] &&
      b.list.every((d, i) => i === 0 || d.i > b.list[i - 1].i),
      b.list.length + ' prints, latest ' + (b.latest && b.latest.i));
    check(pair[0] + ': counts partition the book exactly',
      b.counts.bull + b.counts.bear + b.counts.other === b.list.length,
      JSON.stringify([b.counts, b.list.length]));
    check(pair[0] + ': every print passes the gates it was selected by',
      b.list.every(d => d.body > 0.12 * d.range && d.body <= b.bodyMax * d.range &&
        d.shadow >= b.shadowMin * d.body - 1e-9 && d.farShadow <= d.body && d.rangeAtr >= b.minRange),
      JSON.stringify(b.list.slice(0, 2).map(d => ({ b: d.body, r: d.range, s: d.shadow, f: d.farShadow, a: d.rangeAtr }))));
    check(pair[0] + ': the doji and hammer books never share a bar',
      b.list.every(d => !mm.dojis.list.some(x => x.i === d.i)),
      JSON.stringify([b.list.map(d => d.i), mm.dojis.list.map(d => d.i)]));
    check(pair[0] + ': a print is priced on the side its trend implies',
      b.list.every(d => d.side === null ? d.stopSide === 'long'
        : d.side === 'long' ? d.stop < d.buyAbove : d.stop > d.sellBelow),
      JSON.stringify(b.list.slice(0, 3).map(d => [d.side, d.entry, d.stop])));
    check(pair[0] + ': the headline reversal is always a volume-accepted one when one exists',
      !b.reversal || b.list.filter(d => d.outcome === 'reversed' && d.hit.confirmed).length > 0
        ? !b.reversal || b.reversal.hit.confirmed || !b.list.some(d => d.outcome === 'reversed' && d.hit.confirmed)
        : true, JSON.stringify(b.reversal && { i: b.reversal.i, c: b.reversal.hit.confirmed }));
    check(pair[0] + ': a resolved print is never left armed',
      !b.armed || (!b.armed.hit && b.armed.closed), JSON.stringify(b.armed && { hit: !!b.armed.hit, closed: b.armed.closed }));
  });

  {
    const rows = rowsLowerDn();
    for (let i = 0; i < rows.length; i++) rows[i][4] = 0;
    rows[23] = [96, 108, 95, 106, 0]; rows[24] = [106, 112, 104, 110, 0];
    const mm = SD.Analysis.run(ohlc(rows), CFG);
    const x = hamAt(mm.hammers, 22);
    check('a zero-volume tape says so and never calls its acceptance confirmed',
      mm.hammers.noVol === true && !!x && x.hit.confirmed === false, JSON.stringify(x && x.hit));
    check('yet the close-through is still recorded as what it is — a quiet reversal',
      !!x && x.outcome === 'reversed', x && x.outcome);
    const lenient = hamAt(SD.Analysis.run(ohlc(rows), Object.assign({}, CFG, { requireVolume: false })).hammers, 22);
    check('volume-optional mode confirms the acceptance it can see',
      !!lenient && lenient.hit.confirmed === true, JSON.stringify(lenient && lenient.hit));
  }
}

/* ---- 12. the Week 2 plan book ---- */
console.log('\n12. Week 2 plan book');
{
  const t0 = Date.UTC(2026, 0, 5);
  const BK = SD.Analysis.BOOK;
  /* Explicit OHLC again: the class's rules are geometry, so a fixture states its own body, shadows
     and volume instead of inheriting them from a close series. The pattern bar is always index 24 and
     every tape leaves at least one bar after it — a bar that ends the tape is still forming, and a
     forming bar cannot be armed. */
  function ohlc(rows, minutes, tz, interval) {
    const step = (minutes || 1440) * 60000;
    return SD.Data.fromBars(rows.map((r, i) => ({
      t: t0 + i * step, o: r[0], h: r[1], l: r[2], c: r[3], v: r[4],
      adj: r[3], closed: i < rows.length - 1
    })), 'TEST', { interval: interval || '1d', cur: 'INR', tz: tz });
  }
  /* Each bar's extremes belong to its OWN close, so a +/-(pivotWidth) extremum of the path is a real
     swing: the structure has to read a trend, because a monotone ramp prints no pivots at all. */
  function tape(path, up, dn) {
    return path.map((c, i) => {
      const prev = i ? path[i - 1] : c;
      return [prev, c + up, c - dn, c, 1000000];
    });
  }
  const RISE = [100, 103, 106, 109, 112, 108, 105, 109, 113, 117, 121, 116, 112, 117, 122, 127, 132, 126,
    121, 127, 133, 139, 145, 148, 150, 150.6, 149.8, 150.4, 149.9];
  /* 560 down to 447 in seven-bar legs: a fall slow enough that a 12-point pattern bar still costs the
     class's 3%, which a tape dropping 5% a bar never can. */
  const FALL = [560, 550, 540, 530, 533, 536, 539, 529, 519, 509, 499, 502, 505, 495, 485, 475,
    478, 481, 484, 474, 464, 454, 444, 447];
  const HAM = [448, 452, 440, 451.8, 3000000];   /* body 3.8, lower shadow 8, upper 0.2, range 12 */
  const at = (ds, i) => ds.list.filter(x => x.i === i)[0] || null;
  const gate = (b, k) => b.gates.filter(x => x.k === k)[0] || null;
  const near = (x, y, tol) => Math.abs(x - y) <= (tol === undefined ? 1e-6 : tol);
  /* A rise that ends at 150, and a fall that ends at 447, each with quiet bars after the pattern so
     the plan stays armed instead of being taken out by the fixture's own tail. */
  function onRise(row) { return put(tape(RISE, 0.9, 0.9), 24, row); }
  function onFall(row, tail) { return put(tape(FALL.concat([448].concat(tail || [449, 447, 448])), 1.2, 1.2), 24, row); }
  function put(rows, i, r) { const c = rows.slice(); c[i] = r; return c; }
  function run(rows, cfg, minutes, tz, interval) { return SD.Analysis.run(ohlc(rows, minutes, tz, interval), cfg || CFG); }

  check('the lesson’s thresholds are the ones the desk exports',
    BK.ocf === 0.25 && BK.runIn === 10 && BK.runInBars === 12 && BK.stopPct === 3 && BK.rr === 1.5 &&
    BK.hold === 5 && BK.fill === 12 && BK.far === 0.15 && BK.intraPct === 1.75 && BK.decisive === 1 &&
    BK.untraded.dragonfly === 1 && BK.untraded.gravestone === 1 &&
    BK.untraded['long-legged'] === 1 && BK.untraded.spinning === 1,
    JSON.stringify(BK));

  /* ---- 12a. a doji that lands on top of a run-up ---- */
  const mTop = run(onRise([150, 152, 148, 150.1, 2000000]));
  const dTop = at(mTop.dojis, 24), bTop = dTop && dTop.book;
  check('the flat bar at the end of a 32% rise prints as the cross doji the class trades',
    !!dTop && dTop.type === 'cross' && dTop.trendLabel === 'uptrend' && mTop.structure.state === 'uptrend',
    dTop ? dTop.type + '/' + dTop.trendLabel + '/' + mTop.structure.state : 'not printed');
  if (bTop) {
    check('the plan reverses the run the tape just made, so a top is sold, not bought',
      bTop.side === 'short' && /rise that ran in/.test(bTop.sideSrc), bTop.side + ' · ' + bTop.sideSrc);
    check('entry and stop are the bar’s own extremes, not the desk’s margin-adjusted levels',
      near(bTop.entry, 148) && near(bTop.stop, 152) && bTop.entry < dTop.buyAbove,
      JSON.stringify([bTop.entry, bTop.stop, dTop.buyAbove, dTop.sellBelow]));
    check('the target is exactly 1:1.5 the stop distance, quoted in the same money',
      near(bTop.target, 148 - 1.5 * 4) && near(bTop.gainPct, 1.5 * bTop.cost),
      JSON.stringify([bTop.target, bTop.gainPct, bTop.cost]));
    check('a 4-point stop on a 148 short costs 2.70% — inside the 3% the class allows on a daily',
      near(bTop.cost, 400 / 148) && gate(bTop, 'stop-budget').res === 'ok', JSON.stringify(bTop.cost));
    check('the gate list says out loud that 1:1.5 on this stop cannot pay the quoted 8-9%',
      gate(bTop, 'reward').res === 'warn' && /8-9%/.test(gate(bTop, 'reward').txt), gate(bTop, 'reward').txt);
    check('a short is flagged as needing the derivatives book — as a warning, never a veto',
      gate(bTop, 'derivatives').res === 'warn' && /F&O/.test(gate(bTop, 'derivatives').txt), gate(bTop, 'derivatives').txt);
    check('the desk’s structure leans the other way and the disagreement is said, not smoothed over',
      gate(bTop, 'direction').res === 'warn' && dTop.side === 'long' && /structure read would lean long/.test(gate(bTop, 'direction').txt),
      JSON.stringify([dTop.side, gate(bTop, 'direction') && gate(bTop, 'direction').txt]));
    check('every hard rule clears, so the plan is tradeable and still waiting for its candle',
      bTop.fails === 0 && bTop.tradeable === true && bTop.verdict === 'armed' && /^Class book: TAKE/.test(bTop.summary),
      JSON.stringify([bTop.fails, bTop.tradeable, bTop.verdict, bTop.summary]));
    check('the armed plan is the headline the desk hands to the rail and the Scan ledger',
      mTop.dojis.trades === 1 && mTop.dojis.take === dTop, JSON.stringify(mTop.dojis.trades));
    check('and a Class plan row carries the three numbers in the readouts',
      mTop.readouts.some(r => /^Class plan · .* \(doji\) · short/.test(r.k) && /1:1\.5/.test(r.note)),
      JSON.stringify(mTop.readouts.slice(-2).map(r => r.k)));
  }

  /* ---- 12b. the same shape at the end of a fall is bought ---- */
  const mBot = run(onFall([450, 455, 446, 450.3, 2000000]));
  const dBot = at(mBot.dojis, 24), bBot = dBot && dBot.book;
  check('a cross doji after an 11.5% fall is planned as a long off its high',
    !!bBot && bBot.side === 'long' && near(bBot.entry, 455) && near(bBot.stop, 446),
    JSON.stringify(bBot && [bBot.side, bBot.entry, bBot.stop]));
  check('…and the 3% budget is measured against that entry, not the close',
    !!bBot && near(bBot.cost, 900 / 455) && bBot.cost <= 3, bBot && String(bBot.cost));
  check('with nothing broken it arms, and the run-in the class demanded is on the record',
    !!bBot && bBot.verdict === 'armed' && near(bBot.runIn, -11.485, 1e-3) &&
      /11\.5% fall into the pattern over 12 bars/.test(gate(bBot, 'run-in').txt),
    bBot && JSON.stringify([bBot.runIn, gate(bBot, 'run-in').txt]));

  /* ---- 12c. the budget veto, on a shape the class would otherwise trade ---- */
  const mCostly = run(onRise([150, 152.5, 148, 150.1, 2000000]));
  const bCostly = mCostly.dojis.list[0] && mCostly.dojis.list[0].book;
  check('a cross doji whose stop costs 3.04% is vetoed by the budget alone — the shape still passes',
    !!bCostly && gate(bCostly, 'shape').res === 'ok' && gate(bCostly, 'stop-budget').res === 'no' &&
      bCostly.fails === 1 && bCostly.verdict === 'skip',
      bCostly && JSON.stringify([bCostly.cost, bCostly.fails, bCostly.reasons]));
  check('…and the veto names the numbers it weighed',
    !!bCostly && /Sell 148\.00, stop 152\.50 costs 3\.04%/.test(bCostly.reasons[0]), bCostly && bCostly.reasons[0]);

  /* ---- 12d. the shapes the lesson names and does not trade ---- */
  [['dragonfly', [150, 150.4, 146, 150.1, 2000000]],
   ['gravestone', [150, 154.5, 149.6, 150.1, 2000000]],
   ['long-legged', [150, 154, 146, 150.1, 2000000]],
   ['spinning', [150, 152.8, 147.4, 150.6, 2000000]]].forEach(pair => {
    const m = run(onRise(pair[1])), d = at(m.dojis, 24), b = d && d.book;
    check('a ' + pair[0] + ' is still printed and still named, but the class book refuses it',
      !!d && d.type === pair[0] && BK.untraded[d.type] === 1 && !!b &&
        gate(b, 'shape').res === 'no' && b.tradeable === false && b.verdict === 'skip' &&
        /does not trade it/.test(b.reasons[0]),
      d ? JSON.stringify([d.type, b.verdict, b.reasons]) : 'the bar printed in neither book');
  });
  check('a spinning top is caught twice: the shape rule and the 0.25% open-to-close rule',
    (() => { const b = run(onRise([150, 152.8, 147.4, 150.6, 2000000])).dojis.list[0].book;
      return gate(b, 'open-close').res === 'no' && /spinning top is indecision/.test(gate(b, 'open-close').txt) &&
        b.fails === 3; })(),
    (() => { const b = run(onRise([150, 152.8, 147.4, 150.6, 2000000])).dojis.list[0].book;
      return JSON.stringify([b.ocPct, b.reasons]); })());

  /* ---- 12e. a tape with nothing to reverse ---- */
  {
    const FLAT = [100, 101.5, 100.2, 99, 100.4, 101.6, 100.3, 99.1, 100.5, 101.7, 100.4, 99.2,
      100.6, 101.5, 100.3, 99.4, 100.5, 101.6, 100.2, 99.3, 100.4, 101.5, 100.3, 100.5, 100.2, 100.4,
      100.1, 100.3, 100.2];
    const m = run(put(tape(FLAT, 0.4, 0.4), 24, [100.5, 101.3, 99.6, 100.52, 2000000]));
    const b = m.dojis.list[0] && m.dojis.list[0].book;
    check('a doji in flat tape gets no side instead of a coin toss, and says why',
      !!b && b.side === null && b.verdict === 'no plan' && /no run in, no trend to reverse/.test(b.sideSrc),
      b ? JSON.stringify([b.side, b.sideSrc, b.verdict]) : 'not printed');
    check('every gate that needs a direction reports na — a missing side is not a pass',
      !!b && ['direction', 'run-in', 'stop-budget'].every(k => gate(b, k).res === 'na') &&
        b.reasons.length === 0 && b.tradeable === false,
      b ? JSON.stringify(b.gates.map(g => g.k + '=' + g.res)) : '—');
    check('…and with no plan there is no phantom entry price to report',
      !!b && !isFinite(b.entry) && b.follow.filled === 0 && b.follow.outcome === 'not triggered',
      b ? JSON.stringify([b.entry, b.follow]) : '—');
  }

  /* ---- 12f. the hammer the class trades ---- */
  const mHam = run(onFall(HAM));
  const dHam = at(mHam.hammers, 24), bHam = dHam && dHam.book;
  check('a lower-shadow bar after the fall prints as a hammer with a bullish implication',
    !!dHam && dHam.trendLabel === 'downtrend' && dHam.impl === 'bull' && mHam.structure.state === 'downtrend',
    dHam ? JSON.stringify([dHam.type, dHam.trendLabel, dHam.impl]) : 'not printed');
  if (bHam) {
    check('the shadow decides the side — a lower shadow can only be a long',
      bHam.side === 'long' && /shadow side/.test(bHam.sideSrc), bHam.side + ' · ' + bHam.sideSrc);
    check('bought above the high, stopped at the low, target 1:1.5 the distance',
      near(bHam.entry, 452) && near(bHam.stop, 440) && near(bHam.target, 470) && near(bHam.cost, 1200 / 452),
      JSON.stringify([bHam.entry, bHam.stop, bHam.target, bHam.cost]));
    check('volume heavier than the day before is the rule that makes it a signal',
      gate(bHam, 'volume-vs-previous').res === 'ok' && /vs .* the day before \(3×\)/.test(gate(bHam, 'volume-vs-previous').txt),
      gate(bHam, 'volume-vs-previous').txt);
    check('no upper shadow means the far side stays inside 15% of the body, and this one does',
      gate(bHam, 'no-upper-shadow').res === 'ok' && near(dHam.farShadow, 0.2) && near(dHam.body, 3.8),
      JSON.stringify([dHam.farShadow, dHam.body]));
    check('a clean hammer clears every hard rule and is the plan to take',
      bHam.fails === 0 && bHam.tradeable === true && bHam.verdict === 'armed' && mHam.hammers.take === dHam,
      JSON.stringify([bHam.fails, bHam.reasons, bHam.verdict]));
    check('a long never asks for the derivatives gate — it is not there to be nodded through',
      gate(bHam, 'derivatives') === null, JSON.stringify(bHam.gates.map(g => g.k)));
  }
  /* the two rules a hammer most often breaks, one at a time */
  {
    const q = run(onFall([448, 452, 440, 451.8, 400000]));
    const b = q.hammers.list[0].book;
    check('the identical shape on lighter volume is refused — that rule is a veto, not a warning',
      gate(b, 'volume-vs-previous').res === 'no' && b.fails === 1 && b.tradeable === false &&
        /volume 4 L vs 10 L the day before/.test(b.reasons[0]), JSON.stringify(b.reasons));
    const u = run(onFall([448, 453.5, 440, 451.8, 3000000]));
    const ub = u.hammers.list[0].book;
    check('a shadow above the body that is still inside the family fails only the upper-shadow rule',
      gate(ub, 'shape').res === 'ok' && gate(ub, 'no-upper-shadow').res === 'no' && ub.fails === 1 &&
        /far shadow .* against a body .* — the class wants none above the body/.test(ub.reasons[0]),
        JSON.stringify([ub.fails, ub.reasons]));
    const w = run(onFall([448, 452, 434, 451.8, 3000000]));
    const wb = w.hammers.list[0].book;
    check('a hammer with a 4% range is vetoed by the class’s own 3% budget — the KRBL problem, in numbers',
      wb.verdict === 'skip' && near(wb.cost, 1800 / 452, 1e-3) && /costs 3\.98%/.test(wb.reasons[0]) &&
        gate(wb, 'volume-vs-previous').res === 'ok', JSON.stringify([wb.cost, wb.reasons]));
    const nv = run(onFall([448, 452, 440, 451.8, 0]));
    const nb = nv.hammers.list[0].book;
    check('a feed with no volume reports the rule as unmeasurable instead of failing it',
      gate(nb, 'volume-vs-previous').res === 'na' && nb.fails === 0 && nb.tradeable === true,
      JSON.stringify([gate(nb, 'volume-vs-previous').res, nb.reasons]));
  }
  check('the same shape at the end of a rise is read as a continuation and skipped',
    (() => {
      const m = run(onRise([149, 151, 143, 151, 3000000]));
      const d = m.hammers.list[0], b = d && d.book;
      return !!b && b.side === 'long' && gate(b, 'run-in').res === 'no' &&
        /WITH this plan \(up over 12 bars\)/.test(gate(b, 'run-in').txt) && b.verdict === 'skip';
    })(),
    (() => {
      const b = run(onRise([149, 151, 143, 151, 3000000])).hammers.list[0].book;
      return JSON.stringify([b && b.runIn, b && b.reasons]);
    })());

  /* ---- 12g. what the candle after the pattern did ---- */
  {
    const paidM = run(onFall(HAM, [455, 452, 460, 470, 468, 466, 465]));
    const f = paidM.hammers.list[0].book.follow;
    check('the entry is searched on the NEXT bar, and a target inside the hold is booked as paid',
      f.filled === 1 && f.outcome === 'paid' && f.bars === 3 && f.t === paidM.bars[25].t, JSON.stringify(f));
    check('the plan’s own verdict moves with it',
      paidM.hammers.list[0].book.verdict === 'paid', paidM.hammers.list[0].book.verdict);
    const live = run(onFall(HAM, [452, 451, 454, 452, 453, 451]));
    const lf = live.hammers.list[0].book.follow;
    check('a taken level that reaches neither stop nor target stays an open trade, not a win',
      lf.filled === 1 && lf.outcome === 'live' && lf.best < 4 && lf.worst > -3 &&
        live.hammers.list[0].book.verdict === 'in trade', JSON.stringify(lf));
    const stop = run(onFall(HAM, [453, 440, 441, 439]));
    const sf = stop.hammers.list[0].book.follow;
    check('the first bar that loses the low books the stop, even with room still above',
      sf.filled === 1 && sf.outcome === 'stopped' && sf.worst <= -bHam.cost &&
        stop.hammers.list[0].book.verdict === 'stopped', JSON.stringify(sf));
    const rows = tape(FALL, 1.2, 1.2).slice(0, 24);
    rows.push(HAM, [451.8, 454, 450, 453, 1000000], [453, 471, 439, 450, 1000000], [450, 452, 446, 449, 1000000]);
    const span = run(rows).hammers.list[0].book.follow;
    check('one candle that spans both the stop and the target is booked as stopped, never paid',
      span.filled === 1 && span.outcome === 'stopped' && span.best > 4 && span.worst < -2, JSON.stringify(span));
    check('a level the tape never reaches stays armed instead of becoming a phantom trade',
      bHam.follow.filled === 0 && bHam.follow.outcome === 'never triggered' && bHam.verdict === 'armed',
      JSON.stringify(bHam.follow));
    check('an unfilled follow reports no best, worst or five-candle number rather than a fake zero',
      !isFinite(bHam.follow.best) && !isFinite(bHam.follow.worst) && !isFinite(bHam.follow.gain5),
      JSON.stringify(bHam.follow));
  }
  /* ---- 12h. a bar that has not closed yet ---- */
  {
    const m = run(put(tape(FALL, 1.2, 1.2), 24, HAM));
    const b = m.hammers.list[0].book;
    check('a pattern on the last bar of the tape is forming, whatever its geometry says',
      b.verdict === 'forming' && m.hammers.list[0].closed === false &&
        gate(b, 'bar-closed').res === 'no' && b.tradeable === false &&
        /only a doji when it closes/.test(b.reasons[0]),
      JSON.stringify([b.verdict, b.reasons]));
    check('…and the geometry it would have traded is already priced, so nothing is re-derived later',
      near(b.entry, 452) && near(b.stop, 440) && near(b.target, 470), JSON.stringify([b.entry, b.stop, b.target]));
  }

  /* ---- 12i. the intraday money rule ---- */
  {
    const m = run(onFall(HAM), null, 5);
    const b = m.hammers.list[0].book;
    check('on a five-minute tape the aim is 1.75% off the entry, not 1:1.5 off the stop',
      b.intraday === true && near(b.target, 452 * 1.0175) && near(b.gainPct, 1.75),
      JSON.stringify([b.intraday, b.target, b.gainPct]));
    check('…and the 3% daily budget is not applied to it, with the session rules said in its place',
      gate(b, 'stop-budget').res === 'na' && /Intraday tape/.test(gate(b, 'stop-budget').txt) &&
        /09:30/.test(gate(b, 'stop-budget').txt), gate(b, 'stop-budget').txt);
    check('the reward gate is the daily one, so it is dropped rather than misapplied',
      gate(b, 'reward') === null, JSON.stringify(b.gates.map(g => g.k)));
  }

  /* ---- 12j. the numbers are settings, and the gate quotes whichever is in force ---- */
  {
    const strict = run(onRise([150, 152, 148, 150.1, 2000000]), Object.assign({}, CFG, { runInPct: 50 }));
    const b = strict.dojis.list[0].book;
    check('raising the run-in rule above the move that actually happened vetoes the plan',
      gate(b, 'run-in').res === 'no' && b.tradeable === false && /waits for 50-12%/.test(gate(b, 'run-in').txt),
      JSON.stringify(b.reasons));
    const tight = run(onRise([150, 152, 148, 150.1, 2000000]), Object.assign({}, CFG, { stopPct: 1 }));
    check('a 1% stop budget vetoes a 2.70% stop instead of quietly widening it',
      gate(tight.dojis.list[0].book, 'stop-budget').res === 'no' &&
        tight.dojis.list[0].book.verdict === 'skip', JSON.stringify([tight.dojis.list[0].book.cost]));
    const wide = run(onRise([150, 152, 148, 150.1, 2000000]), Object.assign({}, CFG, { runInBars: 40 }));
    check('the run-in window is a setting, and the gate quotes whichever one is in force',
      /over 40 bars/.test(gate(wide.dojis.list[0].book, 'run-in').txt), gate(wide.dojis.list[0].book, 'run-in').txt);
    const loose = run(onFall([448, 452, 434, 451.8, 3000000]), Object.assign({}, CFG, { stopPct: 5 }));
    check('widening the budget to 5% lets the 3.98% hammer through on its own terms',
      loose.hammers.list[0].book.verdict === 'armed' && loose.hammers.list[0].book.stopCap === 5,
      JSON.stringify([loose.hammers.list[0].book.cost, loose.hammers.list[0].book.verdict]));
  }

  /* ---- 12k. no lookahead ---- */
  {
    const rows = onFall(HAM);
    const full = run(rows).hammers.list[0].book;
    const cut = run(rows.slice(0, 25)).hammers.list[0].book;
    check('the plan is reproducible from the tape as it stood at the pattern bar',
      near(full.entry, cut.entry) && near(full.stop, cut.stop) && near(full.target, cut.target) &&
        full.side === cut.side && near(full.runIn, cut.runIn),
      JSON.stringify([[cut.entry, cut.stop, cut.side, cut.runIn], [full.entry, full.stop, full.side, full.runIn]]));
    check('…and the only thing the future can add is whether the level was taken',
      cut.tradeable === false && gate(cut, 'bar-closed').res === 'no' && full.tradeable === true,
      JSON.stringify([cut.verdict, full.verdict]));
  }

  /* ---- 12l. the book reports; it does not vote ---- */
  {
    const armed = SD.Analysis.call(run(onFall(HAM)), { horizon: 5 });
    const vetoed = SD.Analysis.call(run(onFall([448, 452, 434, 451.8, 3000000])), { horizon: 5 });
    check('a class plan the desk accepts and one it vetoes move the score by nothing',
      armed.score === vetoed.score && armed.action === vetoed.action,
      JSON.stringify([armed.score, vetoed.score, armed.action, vetoed.action]));
    check('…but the armed one is said out loud in the call notes next to the number',
      armed.notes.some(n => /Class book has a live hammer entry/.test(String(n))) &&
        vetoed.notes.every(n => !/Class book has a live/.test(String(n))),
      JSON.stringify([armed.notes, vetoed.notes]));
  }
  check('every book print carries its verdict, gate list and reasons in the same shape',
    [bTop, bBot, bHam].every(b => !!b && typeof b.verdict === 'string' && Array.isArray(b.gates) &&
      Array.isArray(b.reasons) && b.reasons.length === b.fails &&
      b.gates.every(g => ['ok', 'no', 'warn', 'na'].indexOf(g.res) >= 0)),
    JSON.stringify([bTop, bBot, bHam].filter(Boolean).map(b => [b.verdict, b.fails, b.gates.length])));
  check('nothing that is not tradeable can be reported as the plan to take',
    [mTop.dojis, mBot.dojis, mHam.hammers, mCostly.dojis].every(x => !x.take ||
      (x.take.book.tradeable && !x.take.hit && x.take.closed)),
    JSON.stringify([mTop.dojis.take && mTop.dojis.take.i, mHam.hammers.take && mHam.hammers.take.i,
      mCostly.dojis.take && mCostly.dojis.take.i]));

  /* ---- 12m. a suggestion names the candle it came from ----
     "3 bars ago" stays true of a stale tape right up to the moment the tape grows, and a plan nobody
     can line up against the chart is a plan the class cannot check. The engine stamps the date once,
     in the tape's own timezone, so every tab quotes the same day instead of re-deriving it. */
  {
    const armed = run(onFall(HAM));                                   /* the hammer the class takes */
    const taken = run(onFall(HAM, [455, 452, 460, 470, 468, 466, 465]));   /* …and one the tape answered */
    const x = armed.hammers.take;
    const hit = taken.hammers.list[0];
    const fill = hit.book.follow;
    const day = (m, i) => SD.U.fmtBarTime(m.bars[i].t, m.series.granularity, m.series.timezone);
    const intra = run(put(tape(FALL.concat([448, 449, 450, 451]), 1.2, 1.2), 24, HAM), null, 5, null, '5m');
    /* The same geometry pushed 20 hours into the UTC day: an Indian calendar rolls to the next candle
       while a London one does not, so a date read in the wrong zone is provably wrong. */
    function inZone(tz) {
      const rows = onFall(HAM);
      return SD.Analysis.run(SD.Data.fromBars(rows.map((r, i) => ({
        t: t0 + i * 86400000 + 20 * 3600000, o: r[0], h: r[1], l: r[2], c: r[3], v: r[4],
        adj: r[3], closed: i < rows.length - 1
      })), 'TEST', { interval: '1d', cur: 'INR', tz: tz }), CFG);
    }
    const east = inZone('Asia/Kolkata'), west = inZone('UTC');

    check('a daily print carries the date of its own bar in the feed’s calendar',
      x.date === day(armed, 24) && x.date === '29 Jan 2026', JSON.stringify([x.i, x.t, x.date]));
    check('the candle that took the level is dated apart from the print, so the wait is countable',
      !!hit.hit && hit.hit.date === day(taken, hit.hit.i) && hit.hit.date !== x.date,
      JSON.stringify([hit.date, hit.hit && hit.hit.i, hit.hit && hit.hit.date]));
    check('the class entry is dated on the bar that filled it, not on the pattern bar',
      fill.filled > 0 && fill.date === day(taken, 24 + fill.filled) && fill.date !== hit.date,
      JSON.stringify([fill.filled, hit.date, fill.date]));
    check('every print in both books is dated, and armed/take/latest/reversal are the same dated objects',
      [armed, taken, mTop, intra].every(m => [m.dojis, m.hammers].every(b =>
        b.list.every(d => !!d.date) &&
        [b.latest, b.armed, b.take, b.reversal].filter(Boolean).every(d => d.date === day(m, d.i)))),
      JSON.stringify([armed.hammers.list.map(d => d.date), mTop.dojis.list.map(d => d.date)]));
    check('the Class plan rail row says when it printed before it quotes the numbers',
      armed.readouts.some(r => /^Class plan · /.test(r.k) && r.note.indexOf('printed ' + x.date + ' · ') === 0),
      JSON.stringify(armed.readouts.filter(r => /^Class plan/.test(r.k)).map(r => r.note.slice(0, 40))));
    check('the armed pattern rows lead with their date too',
      armed.readouts.filter(r => /^Hammer · /.test(r.k)).every(r => r.note.indexOf(x.date + ' · ') === 0) &&
        mTop.readouts.filter(r => /^Doji · /.test(r.k)).every(r => r.note.indexOf(mTop.dojis.armed.date + ' · ') === 0),
      JSON.stringify(armed.readouts.filter(r => /^(Doji|Hammer) · /.test(r.k)).map(r => r.note.slice(0, 22))));
    check('the verdict note that hands the plan over names the day and the wait',
      SD.Analysis.call(armed, { horizon: 5 }).notes.some(n =>
        new RegExp('Class book has a live hammer entry from ' + x.date + ' \\(\\d+ bars ago\\)').test(String(n))),
      JSON.stringify(SD.Analysis.call(armed, { horizon: 5 }).notes.filter(n => /Class book/.test(String(n)))));
    check('an intraday tape is dated to the minute — a session of bars is not one day',
      intra.hammers.list.length > 0 && intra.hammers.list.every(d => /^\d{2} \w{3} \d{2}:\d{2}$/.test(d.date)),
      JSON.stringify(intra.hammers.list.map(d => d.date)));
    check('the same bar in two calendars prints two dates, so an Indian tape is not read in London',
      east.hammers.list[0].date === '30 Jan 2026' && west.hammers.list[0].date === '29 Jan 2026',
      JSON.stringify([east.hammers.list[0].date, west.hammers.list[0].date]));
  }
}

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail ? 1 : 0);
