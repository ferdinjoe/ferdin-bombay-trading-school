/* Trends harness — every class the 3…10 day window classifier can print is built here from bars
   whose arithmetic is known in advance, so the read is provable without a relay and a threshold
   cannot drift unnoticed into a run of live quotes. Two sections guard the Buy/Sell/Hold line under
   each chip: a trigger must be the window's own extreme and a stop must be one ATR behind it, and a
   window with no direction must refuse both. The last section drives the read queue itself: a
   throttled chain must stop after one name, not print the same fault once per holding.
   Run: node test/trend-harness.js */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;
global.addEventListener = () => {};
const LS = {};
global.localStorage = {
  getItem: k => Object.prototype.hasOwnProperty.call(LS, k) ? LS[k] : null,
  setItem: (k, v) => { LS[k] = String(v); },
  removeItem: k => { delete LS[k]; },
  key: i => Object.keys(LS)[i],
  get length() { return Object.keys(LS).length; }
};
global.document = { querySelector: () => null, querySelectorAll: () => [], activeElement: null };

['js/util.js', 'js/icons.js', 'js/data.js', 'js/analysis.js', 'js/trend.js'].forEach(f => {
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f });
});

const SD = global.SD;
const T = SD.Trend;
SD.U.toast = () => {};
SD.Watch = { spec: () => ({ interval: '1d', range: '3mo' }), lists: () => [] };

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail === undefined ? '' : '  → ' + detail)); }
}
function near(a, b, tol) { return isFinite(a) && isFinite(b) && Math.abs(a - b) <= (tol === undefined ? 1e-8 : tol); }

/* ------------------------------------------------------------------ fixtures
   Geometry rule (learned the hard way): every bar gets its own high above and its own low below its
   own body. A ladder whose bars share one range reads as a flat tape to the pivot detector and then
   "no structure" proves nothing about the classifier. */
const DAY = 86400000;
const START = Date.UTC(2026, 9, 1);

function barsOf(rows, wick) {
  // rows = [open, close] pairs; wick = the distance the high/low sit outside the body.
  const w = wick === undefined ? 0.4 : wick;
  return rows.map((r, i) => {
    const o = r[0], c = r[1];
    return { t: START + i * DAY, o: o, h: Math.max(o, c) + w, l: Math.min(o, c) - w, c: c,
      v: 1000 + i * 10, adj: c, closed: true };
  });
}
function seriesOf(bars, symbol) {
  return SD.Data.fromBars(bars, symbol || 'TEST.NS', { interval: '1d', cur: 'INR', tz: 'Asia/Kolkata', exchange: 'NSE' });
}
/* closes → gapless [open, close] rows: each bar opens exactly where the last one closed. */
function fromCloses(closes, wick) {
  const rows = [];
  for (let i = 0; i < closes.length; i++) rows.push([i === 0 ? closes[0] : closes[i - 1], closes[i]]);
  return barsOf(rows, wick);
}
function stair(n, step, wick) {              // a textbook monotone climb
  const c = []; for (let i = 0; i < n; i++) c.push(100 + i * step);
  return fromCloses(c, wick);
}
function ramp(n, step, wick) {               // its mirror
  const c = []; for (let i = 0; i < n; i++) c.push(100 + (n - 1 - i) * step);
  return fromCloses(c, wick);
}
/* Higher highs and higher lows, one swing per two bars. The wicks bracket each bar's OWN close: a
   bar that opens at the previous close would otherwise print a low below the next bar's, the pivot
   detector would find no sequence, and the swing half of the classifier would go untested.
   flip mirrors the tape about 104.5 so every assertion can be proved in both directions. */
const LADDER = [97, 100, 98, 103, 100, 106, 103, 109, 106, 112];
function ladderBars(w, flip) {
  const cl = LADDER.map(c => flip ? 209 - c : c);
  return cl.map((c, i) => ({ t: START + i * DAY, o: i ? cl[i - 1] : c, h: c + w, l: c - w, c: c,
    v: 1000 + i * 10, adj: c, closed: true }));
}
function classes(bars) { return T.windows(bars).map(r => r.cls); }
function clsOf(bars, n) { return T.windows(bars, { from: n, to: n })[0].cls; }
function recOf(bars, n) { return T.windows(bars, { from: n, to: n })[0]; }

console.log('\n[1] the shape of the answer');
const st8 = T.windows(stair(14, 3, 0.4));
check('eight windows come back, 3 through 10 days', st8.length === 8 && st8.map(r => r.n).join() === '3,4,5,6,7,8,9,10', st8.map(r => r.n).join());
check('every record carries the evidence the table prints', ['n', 'cls', 't0', 't1', 'net', 'netPct', 'atr', 'scale', 'drift', 'er', 'upShare', 'cq', 'pos', 'rng', 'rn', 'volR', 'swing', 'forming', 'bars']
  .every(k => st8.every(r => Object.prototype.hasOwnProperty.call(r, k))));
check('the window’s own bar dates survive onto the record', st8[0].t0 === START + 11 * DAY && st8[0].t1 === START + 13 * DAY, st8[0].t0 + '/' + st8[0].t1);
check('a class is always one this desk can label', st8.every(r => !!T.CLASSES[r.cls]), classes(stair(14, 3, 0.4)).join(','));

console.log('\n[2] a clean stair reads up in every window');
const stairCls = classes(stair(14, 3, 0.4));
check('all eight windows of the stair are up', stairCls.every(c => c === 'up'), stairCls.join(','));
check('the stair nets positive in every window', st8.every(r => r.net > 0 && r.netPct > 0));
check('a monotone path scores efficiency 1', st8.every(r => near(r.er, 1, 1e-9)), st8.map(r => r.er).join(','));
check('every candle in the stair is bullish', st8.every(r => r.upShare === 1 && r.dnShare === 0));
check('the last close sits at the top of its window', st8.every(r => r.pos > 0.9), st8.map(r => r.pos).join(','));
check('mean close quality is high on a stair', st8.every(r => r.cq > 0.8), st8.map(r => Math.round(r.cq * 100) / 100).join(','));
const rdUp = T.read(st8);
check('the term-structure line calls a full agreement persistent', rdUp.txt === 'all 8 windows up — persistent' && rdUp.tone === 'bull', rdUp.txt);
check('a unanimous up scores +1 and counts eight directional windows', rdUp.score === 1 && rdUp.ups === 8 && rdUp.dns === 0);
const dn8 = T.windows(ramp(14, 3, 0.4));
check('the mirror stair reads down in all eight windows', dn8.every(r => r.cls === 'down'), classes(ramp(14, 3, 0.4)).join(','));
check('its headline reads persistent down', T.read(dn8).txt === 'all 8 windows down — persistent' && T.read(dn8).score === -1, T.read(dn8).txt);
check('the down stair nets negative with the same efficiency', dn8.every(r => r.net < 0 && near(r.er, 1, 1e-9)));

console.log('\n[3] the staircase that is not steep enough is not a trend');
const crawl = T.windows(stair(14, 0.05, 3));     // bodies 0.05, wicks 3 → all noise, no displacement
const crawlCls = crawl.map(r => r.cls);
check('a crawling stair never claims a direction', crawl.every(r => T.CLASSES[r.cls].dir <= 0), crawlCls.join(','));
check('a crawling stair has no trend in the headline', T.read(crawl).ups === 0, crawlCls.join(','));

console.log('\n[4] churn, and the swing read that carries a tame window');
/* A climb that arrives but doubles back on the way — the course’s trend, inefficient by Kaufman. */
const zigCloses = [];
for (let i = 0; i < 16; i++) zigCloses.push(100 + Math.floor(i / 2) * 14 + (i % 2 ? -6 : 0));
const zig = fromCloses(zigCloses, 0.6);
const zig8 = recOf(zig, 8);
check('a violent climb is directional on its own scale', Math.abs(zig8.drift) >= T.TUNE.dir, zig8.drift);
check('but its route doubles back, so it fails the clean-path test', zig8.er < T.TUNE.er, zig8.er);
check('so the class is up, churned — not up', zig8.cls === 'up_churn', zig8.cls);
check('and the headline still counts it as an up window', T.read(T.windows(zig)).ups > 0, T.read(T.windows(zig)).txt);
const down8 = recOf(fromCloses(zigCloses.map(c => 400 - c), 0.6), 8);
check('the mirrored zigzag reads down, churned', down8.cls === 'down_churn' && down8.net < 0, down8.cls + '/' + down8.net);

/* The swing gate: a window too tame for either candle test, but whose own swings make higher highs
   and higher lows. Nothing but the engine’s structure read can move this one off "range". */
const lad = ladderBars(3);
const lad7 = recOf(lad, 7);
check('the 7-day ladder confirms two close-backed swing highs and lows',
  lad7.swing === 'uptrend' && lad7.swHighs >= 2 && lad7.swLows >= 2,
  lad7.swing + ' ' + lad7.swHighs + '/' + lad7.swLows);
check('neither candle gate fires on it',
  Math.abs(lad7.drift) < T.TUNE.dir && !(Math.abs(lad7.drift) >= T.TUNE.dirMid && lad7.er >= T.TUNE.cleanEr),
  'drift=' + lad7.drift + ' er=' + lad7.er);
check('the swing read alone still calls it a churned up', lad7.cls === 'up_churn', lad7.cls);
check('and its swings agree with the direction the candles found', lad7.swingDir === 1 && lad7.net > 0);
const lad6 = recOf(lad, 6);
check('the same gate on a straighter route is a clean up', lad6.cls === 'up' && lad6.er >= T.TUNE.er, lad6.cls + ' er=' + lad6.er);
const lad4 = recOf(lad, 4);
check('four bars confirm no swing pair, so that window is carried by the candles alone',
  lad4.swHighs < 2 && lad4.swing !== 'uptrend' && lad4.cls === 'up', lad4.swing + ' ' + lad4.swHighs + '/' + lad4.swLows + ' ' + lad4.cls);
const ladM = ladderBars(3, true);
check('the mirrored ladder is down, churned by the same gate',
  recOf(ladM, 7).cls === 'down_churn' && recOf(ladM, 7).swing === 'downtrend',
  recOf(ladM, 7).cls + '/' + recOf(ladM, 7).swing);
check('and its headline is the mirror too', T.read(T.windows(ladM)).txt === '0 up · 6 down · 2 without direction',
  T.read(T.windows(ladM)).txt);

console.log('\n[5] reversals: the two halves disagree');
/* A V: two bars down, then a stronger leg up, closing in the upper part of the window. */
const vUp = fromCloses([100, 96, 88, 101, 112], 0.5);
check('the 5-day V reads a reversal up', clsOf(vUp, 5) === 'rev_up', classes(vUp).join(','));
const vDn = fromCloses([100, 104, 112, 99, 88], 0.5);
check('the inverted V reads a reversal down', clsOf(vDn, 5) === 'rev_down', classes(vDn).join(','));
check('a reversal keeps the direction of its second leg', T.CLASSES.rev_up.dir === 1 && T.CLASSES.rev_down.dir === -1);
check('the V is not called a plain up', clsOf(vUp, 5) !== 'up');

console.log('\n[6] width without direction: expanding against coiled');
/* Up then back down to the middle: liquidity taken on both sides, nothing decided. */
const tri = fromCloses([100, 110, 120, 130, 140, 150, 140, 130, 120, 110], 0.2);
const tri9 = recOf(tri, 9);
check('a window that swings both ways and nets nil is expanding', tri9.cls === 'expanding' && tri9.rn >= T.TUNE.wide,
  tri9.cls + ' net=' + tri9.net + ' rn=' + tri9.rn);
check('the 10-day view of the same triangle is still expanding', clsOf(tri, 10) === 'expanding', classes(tri).join(','));
check('the fall inside it is still called a fall — width does not erase a leg', clsOf(tri, 5) === 'down', classes(tri).join(','));
/* Twelve bars of violence, then a seven-bar tight stretch: the tape is quiet against ITS OWN noise. */
const coil = fromCloses([100, 120, 100, 120, 100, 120, 100, 120, 100, 120, 100, 120,
  120.6, 120.2, 120.8, 120.3, 120.7, 120.4, 120.9], 0.2);
check('a window far narrower than its own recent noise is coiled',
  clsOf(coil, 4) === 'coiled' && recOf(coil, 4).rn <= T.TUNE.tight, clsOf(coil, 4) + ' rn=' + recOf(coil, 4).rn);
check('and the tight stretch stays coiled however far back it is read',
  [3, 4, 5, 6, 7].every(n => clsOf(coil, n) === 'coiled'), classes(coil).join(','));
check('neither of them claims a trend', T.CLASSES[clsOf(tri, 9)].dir === 0 && T.CLASSES[clsOf(coil, 4)].dir === 0);

console.log('\n[7] an honest flat tape is not a neutral one');
const dead = barsOf([[100, 100]].map(() => [100, 100]).concat(Array.from({ length: 9 }, () => [100, 100])), 0);
check('a zero-range tape is called flat, never range', classes(dead).every(c => c === 'flat'), classes(dead).join(','));
check('the flat sentence says why there is no read', /same price/.test(T.sentence(recOf(dead, 5))), T.sentence(recOf(dead, 5)));
check('flat windows carry no direction into the headline', T.read(T.windows(dead)).tone === 'none', T.read(T.windows(dead)).txt);

console.log('\n[8] a tape that is too short says so');
const few = stair(5, 3, 0.4);
const fewR = T.windows(few);
check('windows longer than the tape are labelled, not guessed', fewR.filter(r => r.n > 5).every(r => r.cls === 'short'), classes(few).join(','));
check('windows the tape can cover are still judged', fewR.filter(r => r.n <= 5).every(r => r.cls === 'up'), classes(few).join(','));
check('the short sentence names the bar count it needed', /tape holds 5 bar/.test(T.sentence(fewR[3])) && /6-day/.test(T.sentence(fewR[3])), T.sentence(fewR[3]));
check('the headline counts only the windows it could judge', T.read(fewR).judged === 3, T.read(fewR).txt);
check('a two-bar tape is too short for the shortest window, and says so',
  T.windows(fromCloses([100, 103], 0.4)).every(r => r.cls === 'short') && T.read(T.windows(fromCloses([100, 103], 0.4))).txt === 'tape too short');

console.log('\n[9] nothing read is printed as nothing read');
const emptyR = T.windows([]);
check('an empty tape yields eight labelled windows, no crash', emptyR.length === 8 && emptyR.every(r => r.cls === 'none'), classes([]).join(','));
check('a missing bar array is treated as no tape', T.windows(undefined).every(r => r.cls === 'none'));
check('and its headline says no tape rather than a neutral read', T.read(emptyR).txt === 'no tape' && T.read(emptyR).tone === 'none', T.read(emptyR).txt);
const row = T.rowOf({ key: 'AAPL', name: 'Apple' }, null);
check('a row with no tape says no tape, not flat', row.read.txt === 'no tape' && row.notRead === true, row.read.txt);
check('every window of an unread row is a no-tape window', row.recs.every(r => r.cls === 'none'));
const badRow = T.rowOf({ key: 'XXX.NS', name: '' }, { series: null, model: null, spec: '1d|3mo', from: '', error: 'relay refused' });
check('a failed request keeps its error on the row', badRow.error === 'relay refused' && badRow.read.txt === 'no tape', badRow.error);

console.log('\n[10] the scale is the name’s own volatility, not a percent');
const calmBars = fromCloses([100, 102, 104, 106, 108, 110, 112, 114, 116, 118], 0.2);     // ~2.4 ATR, +2%/day
const wildBars = fromCloses([100, 102, 104, 106, 108, 110, 112, 114, 116, 118], 20);      // same closes, huge wicks
const calm5 = recOf(calmBars, 5), wild5 = recOf(wildBars, 5);
check('the same closes on a wilder tape measure a smaller drift', wild5.drift < calm5.drift * 0.5, calm5.drift + ' vs ' + wild5.drift);
check('both keep the identical net percent', near(calm5.netPct, wild5.netPct, 1e-9), calm5.netPct + ' vs ' + wild5.netPct);
check('the calm tape is called up and the wild one is not', calm5.cls === 'up' && T.CLASSES[wild5.cls].dir <= 0, calm5.cls + ' / ' + wild5.cls);
check('ATR really is the denominator of the drift', near(calm5.drift, calm5.net / (calm5.atr * Math.sqrt(5)), 1e-9));

console.log('\n[11] the newest bar being open is printed, not hidden');
const liveBars = stair(14, 3, 0.4);
liveBars[liveBars.length - 1].closed = false;
const liveR = T.windows(liveBars);
check('an unfinished daily bar marks every window that contains it', liveR.every(r => r.forming === true));
check('and its sentence warns the leg is not finished', /still open/.test(T.sentence(liveR[0])), T.sentence(liveR[0]));

console.log('\n[12] a tape shorter than the ATR period still measures something');
const shortTape = stair(4, 3, 0.4);
const s4 = recOf(shortTape, 4);
check('four bars classify instead of reading flat', s4.cls === 'up', s4.cls);
check('the ATR falls back to the mean true range on hand', isFinite(s4.atr) && s4.atr > 0, s4.atr);

console.log('\n[13] term structure: agreement, opposition and the turn');
const riseThenFall = fromCloses([100, 106, 112, 118, 124, 130, 136, 142, 148, 142, 136, 130, 124, 118, 112, 106], 0.4);
const rtf = T.windows(riseThenFall);
check('the short windows of that tape point down', rtf.filter(r => r.n <= 5).every(r => T.CLASSES[r.cls].dir === -1), classes(riseThenFall).join(','));
/* Honest version of the old claim: a 6-bar fall at this slope outweighs the 6-bar climb inside every
   window that holds both, so the long end turns down with the short end. No window on this tape
   claims the climb — which is exactly why the turn below needs its own wording. */
check('a turn this steep drags the long windows down with it', T.read(rtf).txt === 'all 8 windows down — persistent', T.read(rtf).txt);
function rec(n, cls) { return { n: n, cls: cls }; }
const turnUp = T.read([rec(3, 'up'), rec(4, 'up'), rec(5, 'up'), rec(6, 'range'), rec(8, 'down'), rec(9, 'down'), rec(10, 'down')]);
check('3–5d up inside an 8–10d down is named as a turn, not as mixed', turnUp.tone === 'watch' && /^turning up/.test(turnUp.txt), turnUp.txt);
const turnDn = T.read([rec(3, 'down'), rec(4, 'down'), rec(5, 'down'), rec(8, 'up'), rec(9, 'up'), rec(10, 'up')]);
check('and the mirror is named as a turn down', turnDn.tone === 'watch' && /^turning down/.test(turnDn.txt), turnDn.txt);
check('two agreeing windows on each side are required before a turn is claimed',
  !/turning/.test(T.read([rec(3, 'up'), rec(8, 'down'), rec(9, 'down'), rec(10, 'down')]).txt),
  T.read([rec(3, 'up'), rec(8, 'down'), rec(9, 'down'), rec(10, 'down')]).txt);
const noneR = T.read(T.windows(fromCloses([100, 100.4, 100.1, 100.5, 100.2, 100.6, 100.3, 100.7, 100.4, 100.8, 100.5, 100.9], 1)));
check('a tape with no displacement anywhere reports no direction', /no direction in any window/.test(noneR.txt), noneR.txt);
check('an empty record list reads as no tape, never as neutral', T.read([]).txt === 'no tape' && T.read(null).tone === 'none');
check('mixed windows are counted rather than averaged away', (() => {
  const recs = T.windows(stair(14, 3, 0.4));
  recs[0].cls = 'range'; recs[1].cls = 'down'; recs[2].cls = 'up';
  const r = T.read(recs);
  return r.judged === 8 && r.ups >= 1 && r.dns >= 1 && Math.abs(r.score - (r.ups - r.dns) / 8) < 1e-9;
})());

console.log('\n[14] the sentence is the numbers, in words');
const s = T.sentence(recOf(stair(14, 3, 0.4), 5));
check('it states the window, the net percent and the drift', /5 days:/.test(s) && /close-to-close/.test(s) && /× the drift/.test(s), s);
check('it names the class the chip shows', /Up —/.test(s), s);
check('it states efficiency, candle count and where the close sits in the range',
  /Path efficiency/.test(s) && /of 5 candles bullish/.test(s) && /% of the way up the window’s own range/.test(s), s);
check('every ratio in it carries two decimals, so 1.00 cannot read as a missing number',
  /\d+\.\d\d× the drift/.test(s) && /Path efficiency \d+\.\d\d,/.test(s), s);
check('no invented figure appears in it', !/\btarget\b|\bstop\b|\bBUY\b/i.test(s), s);
check('a sentence is written for every class that can print a chip',
  Object.keys(T.CLASSES).filter(k => k !== 'short').every(k => {
    const txt = T.sentence(Object.assign(recOf(stair(14, 3, 0.4), 5), { cls: k }));
    return typeof txt === 'string' && txt.length > 12;
  }));

console.log('\n[15] class bookkeeping');
const keys = Object.keys(T.CLASSES);
check('every class names a code, a label, a tone and a say', keys.every(k => T.CLASSES[k].code && T.CLASSES[k].label && T.CLASSES[k].tone && T.CLASSES[k].say));
check('only the unreadable classes are directionless', keys.filter(k => T.CLASSES[k].dir === null).join() === 'flat,short,none', keys.filter(k => T.CLASSES[k].dir === null).join());
check('the table asks for exactly the windows the class named', T.NLO === 3 && T.NHI === 10 && T.COLS.filter(c => /^n\d+$/.test(c.k)).length === 8);
check('a clean read is the longest window without churn', (() => {
  const recs = T.windows(stair(14, 3, 0.4));
  recs[7].cls = 'up_churn';
  return T.longestClean(recs).n === 9;
})());

console.log('\n[16] the longest-clean cell never borrows the term-structure sentence');
const mkRec = (n, drift) => ({ n: n, cls: 'range', drift: drift, net: drift, netPct: drift * 3, er: NaN, swing: 'insufficient' });
const flatRow = { recs: [3, 4, 5, 6, 7, 8, 9, 10].map(n => mkRec(n, [0.10, -0.20, 0.85, 0.30, -0.40, 0.20, -0.05, 0.15][n - 3])), notRead: false, error: '' };
const whyFlat = T.whyOf(flatRow);
check('a name with no window at trend scale is told by its biggest mover',
  /no window at trend scale · biggest is 5d at 0\.85× noise \(\+2\.55%\)/.test(whyFlat), whyFlat);
check('and it is not a second copy of the summary column',
  whyFlat.indexOf('no direction in any window') === -1, whyFlat);
const churnRow = { recs: [3, 4, 5, 6, 7, 8, 9, 10].map(n => mkRec(n, n === 6 ? -0.95 : 0.10)), notRead: false, error: '' };
check('a name whose only large move churned is named as churn, not as a trend',
  /^<span class="muted">only churned windows: 6d -2\.85%<\/span>$/.test(T.whyOf(churnRow)), T.whyOf(churnRow));
const cleanRow = { recs: T.windows(stair(14, 3, 0.4)), notRead: false, error: '' };
check('a clean read is named with its window, net and label',
  /^<span class="pos">10d \+/.test(T.whyOf(cleanRow)), T.whyOf(cleanRow));
check('a tape with no scale at all says so instead of printing a zero',
  /nothing to scale against/.test(T.whyOf({ recs: [3, 4, 5, 6, 7, 8, 9, 10].map(n => mkRec(n, NaN)), notRead: false, error: '' })),
  T.whyOf({ recs: [3, 4, 5, 6, 7, 8, 9, 10].map(n => mkRec(n, NaN)), notRead: false, error: '' }));
check('unread and failed names keep their own words',
  T.whyOf({ recs: [], notRead: true, error: '' }) === '<span class="muted">not requested</span>' &&
  /sc-err/.test(T.whyOf({ recs: [], notRead: false, error: 'relay 429' })));

console.log('\n[17] every readable cell pairs its pattern with a Buy, Sell or Hold on real levels');
/* The rule the cell is not allowed to break: a trigger is one of the window's own extremes and the
   stop is exactly one ATR behind it. Anything else would be a price out of thin air. */
const upBars = stair(14, 3, 0.4);
const dnBars = ramp(14, 3, 0.4);
const upRec = recOf(upBars, 5), dnRec = recOf(dnBars, 5);
const upCall = T.call(upRec), dnCall = T.call(dnRec);
check('a window that closed higher asks for a Buy', upCall.act === 'buy' && upCall.word === 'Buy', JSON.stringify(upCall));
check('and its trigger is that window’s own high, never a round number',
  near(upCall.trig, upRec.hi), upCall.trig + ' vs ' + upRec.hi);
check('with a stop exactly one ATR behind the trigger',
  near(upCall.stop, upRec.hi - upRec.atr), upCall.stop + ' vs ' + (upRec.hi - upRec.atr));
check('the trigger always sits above the last close, so it is still ahead of the tape',
  upCall.trig >= (upBars[upBars.length - 1].c), upCall.trig);
check('a window that closed lower asks for a Sell at its own low',
  dnCall.act === 'sell' && near(dnCall.trig, dnRec.lo) && near(dnCall.stop, dnRec.lo + dnRec.atr), JSON.stringify(dnCall));
check('and that trigger sits at or under the last close',
  dnCall.trig <= dnBars[dnBars.length - 1].c, dnCall.trig);

const flatRec = recOf(fromCloses([100, 100.4, 100.1, 100.5, 100.2, 100.6, 100.3, 100.7, 100.4, 100.8, 100.5, 100.9], 1), 5);
const flatCall = T.call(flatRec);
check('a window with no direction takes neither side', flatCall.act === 'hold' && flatCall.word === 'Hold', JSON.stringify(flatCall));
check('and says which two extremes would settle it instead of inventing one',
  !isFinite(flatCall.trig) && !isFinite(flatCall.stop) && isFinite(flatCall.hi) && isFinite(flatCall.lo) &&
  /extreme/.test(flatCall.note), JSON.stringify(flatCall));
const rngCall = T.call({ cls: 'range', n: 5, hi: 210, lo: 180, atr: 4 });
check('a plain range waits for a daily close outside the box',
  rngCall.act === 'hold' && /close beyond either extreme/.test(rngCall.note), rngCall.note);

const shortCall = T.call({ cls: 'short', n: 9, hi: NaN, lo: NaN, atr: NaN });
check('a class with no tape behind it prints no instruction',
  T.call({ cls: 'none', n: 5 }).act === 'none' && shortCall.word === '—' &&
  T.call({ cls: 'flat', n: 4 }).act === 'none', JSON.stringify([T.call({ cls: 'none' }).act, shortCall.word]));
check('a flat window is not offered a level',
  !isFinite(T.call({ cls: 'flat', n: 4, hi: 10, lo: 5, atr: 1 }).trig));

const churnCall = T.call({ cls: 'up_churn', n: 6, hi: 210, lo: 180, atr: 4, pos: 0.7 });
check('a churned climb keeps the trigger and warns that the close has to hold',
  churnCall.act === 'buy' && near(churnCall.trig, 210) && /churn/.test(churnCall.note), JSON.stringify(churnCall));
const revCall = T.call({ cls: 'rev_up', n: 8, hi: 210, lo: 180, atr: 4, pos: 0.8 });
check('a V names the supply its trigger is standing in front of',
  revCall.act === 'buy' && /supply/.test(revCall.note), revCall.note);
const coilCall = T.call({ cls: 'coiled', n: 5, hi: 210, lo: 180, atr: 4 });
const expCall = T.call({ cls: 'expanding', n: 5, hi: 210, lo: 180, atr: 4 });
check('coiled and expanding both hold, and say why in different words',
  coilCall.act === 'hold' && expCall.act === 'hold' && /contract/.test(coilCall.note) && /liquidity/.test(expCall.note));

console.log('\n[18] the cell markup and the tooltip carry the same numbers as the record');
const cell = T.callCell(upRec, '₹', 2);
check('the cell prints the word and the level, no second opinion',
  /tr-call tr-call-buy/.test(cell) && /Buy/.test(cell), cell);
check('the level in the cell is the record’s trigger rounded to six figures',
  cell.indexOf(T.compact(upCall.trig)) !== -1, cell + ' vs ' + upCall.trig);
check('the tooltip names the stop and where both came from',
  /Stop: ₹/.test(T.callSentence(upRec, '₹', 2)) && /window/.test(T.callSentence(upRec, '₹', 2)) &&
  /ATR/.test(T.callSentence(upRec, '₹', 2)), T.callSentence(upRec, '₹', 2));
check('and every call signs itself as a level, not a size',
  /Observation only/.test(T.callSentence(upRec, '₹', 2)) && /never a size/.test(T.callSentence(flatRec, '₹', 2)));
check('an open bar is marked on the instruction as well as the chip',
  /\*/.test(T.callCell(Object.assign({}, upRec, { forming: true }), '₹', 2)));
check('a hold lists both window extremes in the tooltip',
  /window’s extremes are/.test(T.callSentence(flatRec, '₹', 2)), T.callSentence(flatRec, '₹', 2));
check('six figures keep a Nifty-scale price shorter than a Rupee-scale one',
  T.compact(25012.345) === '25012.3' && T.compact(42.1) === '42.1' && T.compact(2345.678) === '2345.68',
  [T.compact(25012.345), T.compact(42.1), T.compact(2345.678)].join(' / '));
check('and no class the table can print is left without a call',
  Object.keys(T.CLASSES).every(k => {
    const o = T.call({ cls: k, n: 5, hi: 10, lo: 9, atr: 0.2, pos: 0.5 });
    return o.act === 'buy' || o.act === 'sell' || o.act === 'hold' || o.act === 'none';
  }));

/* The cell has to say what it saw. A chip printed the class's five-letter code ("REVDN", "UP~") and
   the pattern only appeared on hover, so eight columns of a book read as eight abbreviations. The
   face now prints the label — "Reversal down" sets 85 px inside a 96 px cell at 1440 px, measured —
   and the code stays in the legend, which is where the two are paired. */
const TSRC = fs.readFileSync(path.join(__dirname, '..', 'js', 'trend.js'), 'utf8');
const rowFn = (TSRC.match(/function rowHtml[\s\S]*?\n  }/) || [''])[0];
check('the cell face prints the pattern in words', /\.label/.test(rowFn), rowFn.slice(0, 200));
check('and never the code, which only the legend can explain', !/\.code/.test(rowFn));
check('the legend still prints the code beside the label',
  /CLASSES\[k\]\.code/.test(TSRC) && /tr-lg/.test(TSRC));
check('every class has words short enough for a window column',
  Object.keys(T.CLASSES).every(k => T.CLASSES[k].label.length <= 14),
  Object.keys(T.CLASSES).map(k => k + '=' + T.CLASSES[k].label.length).join(' '));
/* The cell shows the word and the shape of the move together. Shape without word would fail the reader
   who cannot see it, word without shape is only slower — so both must be in the markup, and the
   library must actually own the glyph or the cell quietly degrades to text. */
check('a buy cell draws an arrow beside the word', /svg class="ic"/.test(cell) && /Buy/.test(cell), cell);
check('a hold cell draws the flat line beside its word',
  /svg class="ic"/.test(T.callCell(flatRec, '₹', 2)) && /Hold/.test(T.callCell(flatRec, '₹', 2)));
check('the glyph library really carries all three directions',
  ['buy', 'sell', 'hold'].every(n => SD.Icons.has(n)));
check('a cell that refuses to call prints no glyph and no level',
  !/svg/.test(T.callCell({ cls: 'short', n: 9, hi: 10, lo: 9, atr: 0.2, pos: 0.5 }, '₹', 2)));

/* ------------------------------------------------------------------ [9] the read queue
   A throttled relay has to cost one row, not the whole book. Before this, a six-name read walked the
   same seven dead paths once per name — six identical "no relay returned data" cells and ~2 minutes of
   public quota for nothing. The queue now stops when a failure carries relay-class faults. */
(async () => {
  const statusEl = { textContent: '' };
  global.document.querySelector = sel => sel === '#trStatus' ? statusEl : null;
  global.document.querySelectorAll = () => [];

  SD.Tickers = { nameOf: () => 'stub name' };
  const NAMES = ['A1.NS', 'A2.NS', 'A3.NS', 'A4.NS', 'A5.NS', 'A6.NS'];
  SD.Holdings = {
    positions: NAMES.map(s => ({ sym: s })),
    book: () => NAMES.map(s => ({ sym: s, cur: 'INR', qty: 1, cost: 100 })),
    tapes: {}
  };
  T.init({ cfg: () => ({ atrPeriod: 14, pivotWidth: 3, closeWeight: 0.75 }), fetchCfg: () => ({}) });

  let asked = [];
  SD.Data.fetchSeries = async spec => {
    asked.push(spec.symbol);
    const e = new Error('no relay returned data (2 of 7 paths failed: https://r.jina.ai/{url}: HTTP 429;' +
      ' https://api.allorigins.win/raw?url={url}: timeout after 7333ms)');
    e.relayAttempts = ['https://r.jina.ai/{url}: HTTP 429', 'https://api.allorigins.win/raw?url={url}: timeout after 7333ms'];
    throw e;
  };
  await T.run(true);
  check('a throttled read stops the queue instead of re-paying it per name', asked.length === 2, asked.join(','));
  check('and the status says the relays throttled, not the book',
    /relays throttled after 2 read\(s\), 4 name\(s\) never requested/.test(statusEl.textContent), statusEl.textContent);
  check('the names never asked for keep the not-requested label, not an error',
    T.results.filter(r => r.notRead).length === 4 && T.results.filter(r => r.error && !r.notRead).length === 2,
    JSON.stringify(T.results.map(r => r.key + ':' + (r.notRead ? 'never' : 'err'))));
  check('a stopped run does not also claim the tape came back empty',
    !/returned no tape/.test(statusEl.textContent), statusEl.textContent);

  /* The other half of the rule: a name Yahoo does not have is not a throttled relay. Every row must
     still be asked for, or one delisted scrip would silently stop the book. */
  asked = [];
  SD.Data.fetchSeries = async spec => {
    asked.push(spec.symbol);
    const e = new Error('no relay returned data (1 of 1 paths failed: direct: no chart in payload)');
    e.relayAttempts = ['direct: no chart in payload'];
    throw e;
  };
  await T.run(true);
  check('a symbol-level miss is not treated as a throttled chain', asked.length === 6, asked.length + ' asked');
  check('and the status names the failures it did see',
    /0 of 6 names read · .* · 6 returned no tape/.test(statusEl.textContent), statusEl.textContent);

  /* The one fact a reader cannot infer from "no relay returned data": the server answering the page is
     older than the /proxy route, so the book is spending the shared quota. The chain rests that route
     and stops naming it, so the queue has to say it out loud. */
  asked = [];
  SD.Data.fetchSeries = async spec => {
    asked.push(spec.symbol);
    const e = new Error('no relay returned data (2 of 7 paths failed: HTTP 429; timeout after 7333ms)');
    e.relayAttempts = ['https://r.jina.ai/{url}: HTTP 429', 'timeout after 7333ms'];
    throw e;
  };
  Object.defineProperty(SD.Data, 'deskRouteMissing', { get: () => true, configurable: true });
  await T.run(true);
  check('a throttled book also says the desk relay itself is missing',
    /no \/proxy relay/.test(statusEl.textContent), statusEl.textContent);
  check('and names the command that fixes it',
    /run node tools\/serve\.js again/.test(statusEl.textContent), statusEl.textContent);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exitCode = 1;
})();
