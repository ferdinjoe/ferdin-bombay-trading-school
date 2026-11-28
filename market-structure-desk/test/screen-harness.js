/* Screener harness — a scan that silently mis-parses is worse than no scan, because the trader sees a
   list of names and assumes the sentence they typed is what produced it. So every claim here is about
   the sentence: that "or" binds looser than "and", that a warm-up bar can never pass, that a cross is a
   one-bar event, that a field the tape never printed stays NaN instead of becoming a huge number, and
   that the numbers printed in the evidence column are the ones the comparison actually used.
   The tapes are the engine harness's own staircase, so the structure fields are real reads rather than
   fixtures I invented.
   Run: node test/screen-harness.js */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;
global.addEventListener = () => {};
global.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
global.document = { querySelector: () => null, querySelectorAll: () => [], activeElement: null };

['js/util.js', 'js/data.js', 'js/analysis.js', 'js/indicators.js', 'js/holdings.js', 'js/screen.js'].forEach(f => {
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f });
});

const SD = global.SD;
const SC = SD.Screen;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail === undefined ? '' : '  → ' + detail)); }
}
const near = (a, b, tol) => isFinite(a) && Math.abs(a - b) <= (tol === undefined ? 1e-6 : tol);
const lastOf = r => r.series[r.series.length - 1];

const CFG = {
  pivotWidth: 3, closeWeight: 0.75, lookback: 4, atrPeriod: 14,
  rvolThreshold: 1.3, sustainBars: 2, breakMargin: 0.15, requireVolume: true, wickPivots: true
};
function model(bars) { return SD.Analysis.run(SD.Data.fromBars(bars, 'TEST', { interval: '1d', cur: 'INR' }), CFG); }
function run(src, m) { return SC.run(src, m || stair); }
function ok(r) { if (!r.ok) throw new Error('would not evaluate: ' + r.err); return r; }

/* ------------------------------------------------------------------ the tapes
   STAIR  — a noisy staircase repeated three times: a real uptrend, so the structure fields carry a read.
            Its last bar is a 4× volume day, which the engine accepts as an upward swing break.
   SMOOTH — a monotonic ramp: no confirmed swing at all, so score/resistance/support read as NaN. This is
            the tape that catches "missing value quietly compared as zero".
   TURN   — climbs then falls: exactly one moving-average crossunder in the window.
   FALLRISE — falls then climbs: exactly one crossover, at a known bar.
   DOWN   — the staircase mirrored: a real downtrend, so a lower-shadow bar there is a bullish hammer.
   FLAT   — a stale tape: every bar has no body, which is how a desk full of dojis happens. */
const PATH = [100, 103, 106, 109, 112, 108, 105, 109, 113, 117, 121, 116, 112, 117, 122, 127, 132, 126, 121, 127, 133, 139, 145];
const STAIRC = []; for (let k = 0; k < 3; k++) PATH.forEach(x => STAIRC.push(x + 50 * k));
const STAIRV = STAIRC.map(() => 1000000); STAIRV[STAIRC.length - 1] = 4000000;
const stair = model(mkBars(STAIRC, STAIRV));
function mkBars(closes, vols) {
  const t0 = Date.UTC(2026, 0, 5);
  return closes.map((c, i) => {
    const prev = i ? closes[i - 1] : c;
    const spread = Math.abs(c - prev) * 0.35 + c * 0.002;
    return {
      t: t0 + i * 86400000, o: prev, h: Math.max(c, prev) + spread * 0.4,
      l: Math.min(c, prev) - spread * 0.4, c, v: vols ? vols[i] : 1000000, adj: c, closed: i < closes.length - 1
    };
  });
}
const SMOOTH = []; for (let i = 0; i < 70; i++) SMOOTH.push(100 + i * 2);
const smooth = model(mkBars(SMOOTH, SMOOTH.map((c, i) => i === 69 ? 3000000 : 1000000)));
const TURN = []; for (let i = 0; i < 40; i++) TURN.push(100 + i * 3);
for (let i = 1; i <= 30; i++) TURN.push(220 - i * 4);
const turn = model(mkBars(TURN, null));
const FR = []; for (let i = 0; i < 30; i++) FR.push(220 - i * 4);
for (let i = 1; i <= 40; i++) FR.push(100 + i * 3);
const fallrise = model(mkBars(FR, null));
const DOWN = model(mkBars(STAIRC.map(x => 600 - x), null));
const FLAT = []; for (let i = 0; i < 70; i++) FLAT.push(100);
const flat = model(mkBars(FLAT, null));
/* Same ramp with no volume at all — the shape a delayed feed leaves behind. */
const novol = model(mkBars(SMOOTH, SMOOTH.map(() => 0)));

/* Append one unmistakable pattern bar as the newest (still forming) bar on a tape. */
function withBar(m, kind) {
  const bars = m.bars.map(b => Object.assign({}, b));
  const at = m.atr[bars.length - 1];
  const base = bars[bars.length - 1].c;
  const t = bars[bars.length - 1].t + 86400000;
  if (kind === 'doji') bars.push({ t, o: base, h: base + 0.6 * at, l: base - 0.6 * at, c: base, v: 1000000, adj: base, closed: false });
  else { const b = 0.5 * at; bars.push({ t, o: base, h: base + 1.15 * b, l: base - 2.8 * b, c: base + b, v: 1000000, adj: base, closed: false }); }
  return model(bars);
}
const stairDoji = withBar(stair, 'doji');
const downHammer = withBar(DOWN, 'hammer');

/* The four facts the rest of the file leans on. If one of these breaks, the tape — not the screener —
   has moved, and every check below it stops meaning anything. */
console.log('\n0. the tapes are what they claim to be');
check('the staircase reads as an uptrend', stair.structure.state === 'uptrend', stair.structure.state);
check('the staircase has no doji or hammer to begin with', stair.dojis.list.length === 0 && stair.hammers.list.length === 0);
check('the volume day is accepted as an upward break', stair.signals.length === 1 && stair.signals[0].dir === 'up' &&
  stair.signals[0].i === stair.bars.length - 1, JSON.stringify(stair.signals.map(s => [s.dir, s.i])));
check('the ramp has no confirmed structure', !isFinite(smooth.structure.bullScore) && !isFinite(smooth.structure.distRes));
check('the mirrored staircase reads as a downtrend', DOWN.structure.state === 'downtrend', DOWN.structure.state);
check('a doji bar really prints on the staircase', stairDoji.dojis.list.length === 1 &&
  stairDoji.dojis.list[0].trendLabel === 'uptrend', JSON.stringify(stairDoji.dojis.list));
check('a lower-shadow bar really prints as a bullish hammer in a downtrend',
  downHammer.hammers.list.length === 1 && downHammer.hammers.list[0].impl === 'bull',
  JSON.stringify(downHammer.hammers.list));

/* ------------------------------------------------------------------ 1. tokenizer */
console.log('\n1. tokenizer');
{
  const a = SC.lex('Close > 1_000.5 AND volume>=2e3');
  check('identifiers fold to lower case', a.tokens[0].v === 'close');
  check('underscores are digit separators', a.tokens[2].v === 1000.5, JSON.stringify(a.tokens[2]));
  check('exponents read', a.tokens[a.tokens.length - 1].v === 2000);
  check('two-character operators land in one token', a.tokens.some(t => t.v === '>='));
  check('the words and/or/not leave the lexer as operators',
    a.tokens.filter(t => t.t === 'op').map(t => t.v).join(',') === '>,and,>=',
    a.tokens.filter(t => t.t === 'op').map(t => t.v).join(','));
  const sym = SC.lex('close > 1 && volume || !obv');
  check('&& and || fold to the same operators', sym.tokens.filter(t => t.t === 'op').map(t => t.v).join(',') === '>,and,or,not',
    sym.tokens.filter(t => t.t === 'op').map(t => t.v).join(','));
  check('a leading exclamation is “not”', SC.lex('!close').tokens[0].v === 'not');
  check('an unreadable character names itself and its column', /column 13/.test(SC.lex('close > 100 # monday').err), SC.lex('close > 100 # monday').err);
  check('a nonsense number is refused, not truncated', /not a number/.test(SC.lex('close > 1.2.3').err), SC.lex('close > 1.2.3').err);
  check('an empty condition lexes to nothing', SC.lex('').tokens.length === 0);
  check('a bare decimal reads', SC.lex('.5').tokens[0].v === 0.5);
}

/* ------------------------------------------------------------------ 2. parser */
console.log('\n2. parser and precedence');
{
  function ast(src) { const lx = SC.lex(src); if (lx.err) return { err: lx.err }; return SC.parser(lx.tokens); }
  const p = ast('close > 1 or volume > 2 and rsi(close,14) < 3');
  check('“and” binds tighter than “or”', p.n && p.n.t === 'or' && p.n.b.t === 'and', JSON.stringify(p.n));
  const g = ast('(close > 1 or volume > 2) and rsi(close,14) < 3');
  check('parentheses override it', g.n && g.n.t === 'and' && g.n.a.t === 'group' && g.n.a.a.t === 'or', JSON.stringify(g.n));
  const n = ast('not close > 1');
  check('“not” binds looser than a comparison', n.n && n.n.t === 'not' && n.n.a.t === 'cmp', JSON.stringify(n.n));
  const m = ast('close - 1 * 2 > 3 + 4');
  check('arithmetic binds tighter than a comparison',
    m.n && m.n.t === 'cmp' && m.n.a.op === '-' && m.n.a.b.op === '*' && m.n.b.op === '+', JSON.stringify(m.n));
  const neg = ast('-close + 5');
  check('a leading minus is unary, not a binary with a missing left side',
    neg.n && neg.n.t === 'bin' && neg.n.a.t === 'neg', JSON.stringify(neg.n));
  const call = ast('crossover(sma(close, 20), sma(close, 50))');
  check('a call keeps its arguments as nodes', call.n && call.n.t === 'call' && call.n.args.length === 2 &&
    call.n.args[1].t === 'call', JSON.stringify(call.n.args[1]));
  const nested = ast('every(close > prev(close), 3) and volume > 0');
  check('a call inside a condition parses', nested.n && nested.n.t === 'and' && nested.n.a.t === 'call', JSON.stringify(nested.n));
  const kw = ast('close > 1 and not volume < 2 or obv > 0');
  check('a mixed sentence builds', kw.n && kw.n.t === 'or' && kw.n.a.t === 'and' && kw.n.a.b.t === 'not', JSON.stringify(kw.n));
  check('a chained comparison is refused', /chained/.test(ast('close > high > low').err), ast('close > high > low').err);
  check('a condition that stops early says so', !!ast('close >').err);
  check('a leftover word is reported with its column', /left over/.test(ast('close 5').err) && /column 7/.test(ast('close 5').err), ast('close 5').err);
  check('an unbalanced bracket is caught', /expected/.test(ast('(close > 5').err), ast('(close > 5').err);
  check('an extra closing bracket is caught', /left over/.test(ast('close > 5)').err), ast('close > 5)').err);
  check('an operator with nothing after it is caught', !!ast('and close').err, ast('and close').err);
}

/* ------------------------------------------------------------------ 3. verdicts */
console.log('\n3. verdicts, on the last bar only');
{
  check('a price comparison passes', ok(run('close > 200')).pass === true);
  check('the verdict is the LAST bar, not any bar',
    ok(run('close > 244')).pass === true && ok(run('close > 246')).pass === false, 'last close ' + stair.last.c);
  check('a failing comparison still prints its numbers',
    ok(run('close < 200')).terms[0].av === stair.last.c && ok(run('close < 200')).terms[0].ok === false);
  check('the readable form is the trader’s own sentence', ok(run('close > 200')).txt === 'close > 200', ok(run('close > 200')).txt);
  check('and needs both sides', ok(run('close > 200 and volume > 3e6')).pass === true &&
    ok(run('close > 200 and volume > 9e6')).pass === false);
  check('or needs one', ok(run('close < 1 or volume > 3e6')).pass === true);
  check('not flips', ok(run('not close < 200')).pass === true && ok(run('not volume > 9e6')).pass === true);
  check('arithmetic inside a comparison', ok(run('high - low > 0')).pass === true);
  check('division and multiplication', ok(run('close / 2 > 100')).pass === true && ok(run('close * 2 > close')).pass === true);
  check('abs of a body', ok(run('abs(open - close) > 0')).pass === true);
  check('min/max pick elementwise', ok(run('min(close, open) > 0')).pass === true &&
    ok(run('max(close, high) >= close')).pass === true);
  check('round keeps a whole number', near(lastOf(ok(run('round(close)'))), Math.round(stair.last.c)));
  check('a bare field is a claim about the last bar', ok(run('volume')).pass === true &&
    ok(run('volume')).terms.some(t => t.kind === 'truth'));
  check('a bare field that is zero fails', ok(run('is_down')).pass === false && ok(run('doji')).pass === false);
  check('a bare number carries the verdict', ok(run('1')).pass === true && ok(run('0')).pass === false);
  check('two constants compare', ok(run('2 > 1')).pass === true && ok(run('2 > 3')).pass === false);
  check('== and != are not the same as > and <', ok(run('is_up == 1')).pass === true &&
    ok(run('is_up != 1')).pass === false);
  check('&& and || spellings work', ok(run('close > 200 && volume > 3e6')).pass === true &&
    ok(run('close < 1 || volume > 3e6')).pass === true);
  check('! prefix works', ok(run('!close < 200')).pass === true);
  check('a series is the length of the tape', ok(run('close > 0')).series.length === stair.bars.length);
}

/* ------------------------------------------------------------------ 4. NaN cannot pass */
console.log('\n4. warm-up bars and missing values never pass');
{
  const r = ok(run('rsi(close, 14) > 50'));
  check('a study with a warm-up answers on the last bar', r.pass === true);
  check('the first bar of an oscillator is a gap, not a pass', r.series[0] === 0);
  const w = ok(run('sma(close, 50) > 0'));
  check('an averaging window has no verdict before it fills',
    w.series.slice(0, 49).every(v => v === 0) && w.series[49] === 1);
  /* The failure this guards: a tape with no structure must fail rather than pass on a zero. */
  check('a name with no structure quotes no score', ok(run('score > 0', smooth)).pass === false);
  check('…no confidence…', ok(run('confidence >= 0', smooth)).pass === false);
  check('…no trend direction…', ok(run('trend_dir != 0', smooth)).pass === false);
  check('…and no distance to a level that does not exist',
    ok(run('dist_res > -1e9', smooth)).pass === false && ok(run('dist_res < 1e9', smooth)).pass === false);
  check('a level that does exist reads as a number', ok(run('dist_sup < 100')).pass === true);
  check('a tape with no prints cannot pass “bars since a doji < 5”',
    ok(run('bars_since_doji < 5')).pass === false);
  check('…nor “bars since a hammer”', ok(run('bars_since_hammer < 5')).pass === false);
  check('a volume-free tape fails rather than passing on zero',
    ok(run('volume > 0', novol)).pass === false && ok(run('obv > 0', novol)).pass === false &&
    ok(run('rvol > 0', novol)).pass === false);
  check('an unknown field is an error, not a silent fail',
    run('close > nothing').ok === false && /no field or study/.test(run('close > nothing').err));
  check('an unknown function is an error too',
    run('nonsense(close) > 1').ok === false && /no function/.test(run('nonsense(close) > 1').err));
  check('a bad arity is named with the count', /takes 1 to 2 arguments, this gave 3/.test(run('rsi(close, 14, 3)').err), run('rsi(close, 14, 3)').err);
  check('too few arguments is named too', /takes 2 arguments, this gave 1/.test(run('crossover(close)').err), run('crossover(close)').err);
  check('an empty condition explains itself', run('').ok === false && /empty/.test(run('').err));
  check('a condition on no tape fails gracefully', SC.run('close > 1', null).ok === false);
  check('a broken sentence never throws out of the engine',
    SC.run('close > > 1', stair).ok === false && SC.run('((', stair).ok === false && SC.run('and', stair).ok === false);
}

/* ------------------------------------------------------------------ 5. series functions */
console.log('\n5. series functions');
{
  const p1 = ok(run('prev(close)'));
  check('prev() shifts by one', near(lastOf(p1), stair.bars[stair.bars.length - 2].c));
  check('the first bar of a shifted series is a gap', p1.series[0] !== p1.series[0]);
  check('prev(close, 5) shifts by five', near(lastOf(ok(run('prev(close, 5)'))), stair.bars[stair.bars.length - 6].c));
  check('change() is the difference', near(lastOf(ok(run('change(close, 1)'))),
    stair.last.c - stair.bars[stair.bars.length - 2].c));
  const pc = ok(run('pct_change(close, 1)'));
  check('pct_change() is a percent, not a fraction',
    near(lastOf(pc), 100 * (stair.last.c - stair.bars[stair.bars.length - 2].c) / stair.bars[stair.bars.length - 2].c, 1e-9));
  const h = ok(run('highest(high, 20)'));
  check('highest() looks back over the window', near(lastOf(h), Math.max.apply(null, stair.bars.slice(-20).map(b => b.h))));
  check('lowest() looks forward from the bottom', near(lastOf(ok(run('lowest(low, 20)'))),
    Math.min.apply(null, stair.bars.slice(-20).map(b => b.l))));
  check('sum() adds the window', near(lastOf(ok(run('sum(volume, 5)'))),
    stair.bars.slice(-5).reduce((a, b) => a + b.v, 0)));
  const av = ok(run('abs(open - close)'));
  check('abs() is elementwise', av.series.every((v, i) => v === Math.abs(stair.bars[i].o - stair.bars[i].c)));
  check('every() demands the whole window', ok(run('every(close > prev(close), 3)', smooth)).pass === true &&
    ok(run('every(close > prev(close), 10)')).pass === false, 'the staircase dips inside ten bars');
  check('some() needs only one', ok(run('some(volume > 3e6, 5)')).pass === true &&
    ok(run('some(volume > 9e6, 5)')).pass === false);
  check('count_if() counts the window', near(lastOf(ok(run('count_if(is_up, 10)'))),
    stair.bars.slice(-10).filter(b => b.c >= b.o).length));
  check('in_range() is inclusive on both ends', ok(run('in_range(pos_in_range, 0, 1) == 1')).pass === true &&
    ok(run('in_range(pos_in_range, 0.9, 1) == 1')).pass === true &&
    ok(run('in_range(pos_in_range, 0, 0.1) == 1')).pass === false);
  const mh = ok(run('macd_hist()'));
  check('macd_hist() matches the chart library on the same closes',
    near(lastOf(mh), SD.Ind.lastVal(SD.Ind.macd(stair.bars.map(b => b.c), 12, 26, 9).hist), 1e-9));
  check('macd_line() and macd_signal() are the other two panels',
    isFinite(lastOf(ok(run('macd_line()')))) && isFinite(lastOf(ok(run('macd_signal()')))));
  check('bb_upper sits above bb_lower', ok(run('bb_upper() > bb_lower()')).pass === true);
  check('a Bollinger mid is the SMA it claims to be', near(lastOf(ok(run('bb_mid()'))),
    lastOf(ok(run('sma(close, 20)'))), 1e-9));
  check('stoch_k is a percent', lastOf(ok(run('stoch_k()'))) >= 0 && lastOf(ok(run('stoch_k()'))) <= 100);
  check('ema and sma both answer', isFinite(lastOf(ok(run('ema(close, 9)')))) && isFinite(lastOf(ok(run('sma(close, 20)')))));
  const aw = ok(run('atr(14)'));
  check('atr() and the atr field describe the same dispersion',
    near(lastOf(aw), stair.atr[stair.bars.length - 1], stair.atr[stair.bars.length - 1] * 0.02),
    'atr()=' + lastOf(aw) + ' model=' + stair.atr[stair.bars.length - 1]);
  check('a study over a short tape has no verdict rather than a false one',
    ok(run('sma(close, 100) > 0')).pass === false);
}

/* ------------------------------------------------------------------ 6. crosses */
console.log('\n6. crossover / crossunder are one-bar events');
{
  const cu = ok(run('crossunder(sma(close, 3), sma(close, 10))', turn));
  const idx = cu.series.reduce((a, v, i) => (v > 0 ? i : a), -1);
  check('a climb-then-fall tape produces exactly one crossunder',
    cu.series.filter(v => v > 0).length === 1, 'fired at ' + idx);
  check('…and it is not today’s signal once the fast average is well clear', cu.pass === false);
  check('…while the crossover the same tape never did stays empty',
    ok(run('crossover(sma(close, 3), sma(close, 10))', turn)).series.every(v => v === 0));
  const co = ok(run('crossover(sma(close, 3), sma(close, 10))', fallrise));
  const ci = co.series.reduce((a, v, i) => (v > 0 ? i : a), -1);
  check('a fall-then-climb tape produces exactly one crossover',
    co.series.filter(v => v > 0).length === 1, 'fired at ' + ci);
  /* Cut the tape one bar after the cross and the same sentence has to read as today's signal — this is
     the whole difference between a screener and a chart. */
  const cut = model(fallrise.bars.slice(0, ci + 1).map(b => Object.assign({}, b, { closed: false })));
  check('…and it passes on the bar it lands, not a bar later',
    ok(run('crossover(sma(close, 3), sma(close, 10))', cut)).pass === true, 'cross at bar ' + ci);
  check('the same tape one bar earlier has no signal yet',
    ok(run('crossover(sma(close, 3), sma(close, 10))',
      model(fallrise.bars.slice(0, ci).map(b => Object.assign({}, b, { closed: false }))))).pass === false);
  check('a cross records the two things that crossed',
    co.terms.some(t => t.kind === 'crossover' && /sma/.test(t.a) && /sma/.test(t.b)), JSON.stringify(co.terms));
  check('the same series never crosses itself', ok(run('crossover(close, close)')).pass === false);
  check('two constants never cross', ok(run('crossover(1, 1)')).pass === false);
  /* A study that only becomes readable on the newest bar has no "before" to cross from, so a cross
     against it must never fire — this is the warm-up trap a naive screener falls into. */
  check('a cross needs a readable bar before it',
    ok(run('crossover(sma(close, 69), 0)', fallrise)).pass === false);
}

/* ------------------------------------------------------------------ 7. this desk's own fields */
console.log('\n7. structure, read and pattern fields');
{
  const eng = SD.Analysis.call(stair, { horizon: 5 });
  check('the structure score is the engine’s own 0–10 number', near(lastOf(ok(run('score'))), eng.score),
    'score ' + lastOf(ok(run('score'))) + ' engine ' + eng.score);
  check('a score beyond 10 cannot pass', ok(run('score > 10')).pass === false);
  check('trend_dir on a staircase is +1', near(lastOf(ok(run('trend_dir'))), eng.trend === 'Higher' ? 1 : 0) &&
    ok(run('trend_dir > 0')).pass === true);
  check('…and −1 in a downtrend', near(lastOf(ok(run('trend_dir', DOWN))), -1));
  check('confidence is a percent', lastOf(ok(run('confidence'))) >= 0 && lastOf(ok(run('confidence'))) <= 100);
  check('bull_seq is the HH/HL score the rail prints', near(lastOf(ok(run('bull_seq'))), stair.structure.bullScore));
  check('a downtrend scores under half', ok(run('bull_seq < 50', DOWN)).pass === true);
  check('pos_in_range is 0…1 and near the top on a staircase', ok(run('pos_in_range > 0.9')).pass === true);
  check('the range levels bracket the tape', ok(run('close > range_lo and close < range_hi + 0.01')).pass === true);
  check('distance to support is a real percent', near(lastOf(ok(run('dist_sup'))), stair.structure.distSup, 1e-9));
  check('rvol is the volume gate the engine already applied', near(lastOf(ok(run('rvol'))), stair.volume.rvol));
  check('the atr field is the engine’s own ATR series',
    near(lastOf(ok(run('atr'))), stair.atr[stair.bars.length - 1]));
  check('atr_pct is that ATR as a share of price',
    near(lastOf(ok(run('atr_pct'))), 100 * stair.lastAtr / stair.last.c, 1e-9));
  check('vwap answers on a tape with volume', ok(run('vwap > 0')).pass === true);
  check('obv climbs with an up tape', ok(run('obv > prev(obv)', smooth)).pass === true);
  check('bar_count is the tape length', lastOf(ok(run('bar_count'))) === stair.bars.length);
  check('ago is 0 on the last bar', lastOf(ok(run('ago'))) === 0);
  check('closed is 0 while the newest bar is forming',
    lastOf(ok(run('closed'))) === 0 && ok(run('closed == 1')).pass === false);
  check('the shadow fields are non-negative', ok(run('up_shadow >= 0 and dn_shadow >= 0')).pass === true);
  check('a bar built with a long lower shadow really reads that way',
    ok(run('dn_shadow > 2 * up_shadow', downHammer)).pass === true &&
    ok(run('dn_shadow >= 0 and up_shadow >= 0', downHammer)).pass === true);
  check('typical price is the mean of the three', ok(run('abs(typical - hlc3) < 1e-9')).pass === true);
  check('hl2 sits between low and high', ok(run('hl2 >= low and hl2 <= high')).pass === true);

  const brk = ok(run('break_up == 1'));
  check('the accepted swing break shows on the bar the engine put it on', brk.pass === true);
  check('the opposite side stays empty', ok(run('break_dn == 1')).pass === false);
  check('the flag series has exactly as many marks as the engine’s signal list',
    ok(run('break_up')).series.filter(v => v === 1).length === stair.signals.filter(s => s.dir === 'up').length);

  check('a printed doji is flagged on its own bar', ok(run('doji == 1', stairDoji)).pass === true);
  check('…with “bars since” reading zero there', near(lastOf(ok(run('bars_since_doji', stairDoji))), 0));
  check('…and one bar later on the tape that followed it',
    near(lastOf(ok(run('bars_since_doji', withBar(stairDoji, 'hammer')))), 1));
  check('the trend the doji printed in is readable', ok(run('doji_up == 1', stairDoji)).pass === true &&
    ok(run('doji_dn == 1', stairDoji)).pass === false);
  check('the flag series and the engine’s own list agree bar for bar',
    ok(run('doji')).series.filter(v => v === 1).length === stair.dojis.list.length &&
    ok(run('doji', stairDoji)).series.filter(v => v === 1).length === stairDoji.dojis.list.length);
  check('a doji can be counted inside a window', ok(run('count_if(doji, 10) >= 1', stairDoji)).pass === true &&
    ok(run('count_if(doji, 10) >= 1')).pass === false);
  check('a bullish hammer in a downtrend is classified as one', ok(run('hammer_bull == 1', downHammer)).pass === true);
  check('…and nothing yet reversed', ok(run('hammer_rev == 1', downHammer)).pass === false);
  check('the hammer flag series matches the engine’s list by implication count',
    ok(run('hammer_bull', downHammer)).series.filter(v => v === 1).length ===
    downHammer.hammers.list.filter(d => d.impl === 'bull').length &&
    ok(run('hammer_bear', downHammer)).series.filter(v => v === 1).length ===
    downHammer.hammers.list.filter(d => d.impl === 'bear').length);
  check('a stale flat tape really does print dojis everywhere', ok(run('count_if(doji, 10) == 10', flat)).pass === true,
    'flat dojis ' + flat.dojis.list.length);
}

/* ------------------------------------------------------------------ 8. evidence and reuse */
console.log('\n8. the evidence a result row shows');
{
  const r = ok(run('close > 200 and rsi(close, 14) > 50'));
  check('both comparisons earn a line', r.terms.length === 2, JSON.stringify(r.terms.map(t => t.a)));
  check('each line carries the numbers, not just the words', r.terms.every(t => 'av' in t && 'bv' in t && 'ok' in t));
  check('a passing sentence shows passing lines', r.terms.every(t => t.ok === true));
  const f = ok(run('close < 200 or volume > 99e6'));
  check('a failing side still prints its pair', f.terms.some(t => t.ok === false && t.av === stair.last.c));
  /* Without the per-node cache the label pass re-evaluates the arguments and the ledger shows the same
     comparison twice — the bug this check exists to keep dead. */
  const dbl = ok(run('crossover(close > 150, 1)'));
  check('a comparison inside a call is recorded once, not once per label',
    dbl.terms.filter(t => t.kind === 'cmp').length === 1, JSON.stringify(dbl.terms.map(t => t.kind)));
  const thr = ok(run('close > 200 and (volume > 3e6 or obv > 0)'));
  check('a three-clause sentence shows three lines', thr.terms.filter(t => t.kind === 'cmp').length === 3,
    JSON.stringify(thr.terms.map(t => t.kind)));
  const vals = SC.values('close > sma(close, 20) and rvol > 1', stair);
  check('values() names the fields the sentence mentions',
    vals.some(x => x.k === 'close') && vals.some(x => x.k === 'RVOL'), JSON.stringify(vals));
  check('…with the number the tape actually shows', vals.filter(x => x.k === 'close')[0].v === stair.last.c);
  check('a field mentioned twice is listed once',
    SC.values('close > prev(close) and close > 1', stair).filter(x => x.k === 'close').length === 1);
  check('values() on junk returns an empty list rather than throwing',
    SC.values('close >>>', stair).length === 0);
  check('values() on an unknown field returns what it could read', SC.values('nope > 1', stair).length === 0);
  /* Memoised field series live on the context, so one tape can never be read into another. */
  const a = ok(run('bars_since_doji < 5', stairDoji));
  const b = ok(run('bars_since_doji < 5'));
  check('one run cannot poison the next tape', a.pass === true && b.pass === false);
  check('…nor a re-run of the same sentence', ok(run('doji == 1', stairDoji)).pass === a.pass);
  check('a condition reads the model it was given, not a global',
    ok(run('hammer_bull == 1', downHammer)).pass === true && ok(run('hammer_bull == 1')).pass === false);
  const twice = [run('close > 200 and volume > 1'), run('close > 200 and volume > 1')];
  check('a run builds a fresh context, so evidence never accumulates',
    twice[0].terms.length === 2 && twice[1].terms.length === twice[0].terms.length,
    JSON.stringify(twice.map(t => t.terms.length)));
}

/* ------------------------------------------------------------------ 9. Week 2's book fields and scanners */
console.log('\n9. the class book fields and the class’s own scanners');
{
  /* A scanner answers “what can I trade tomorrow morning”, so the pattern bar has to be the NEWEST bar
     on the tape and closed. Appending a forming bar — what section 7 does — can never arm anything,
     because the class fills on the next candle. Two of these fixtures are deliberately narrow, and both
     for arithmetic reasons rather than to make a test pass: the staircase's ATR is 6.7 on a 245 close,
     so a ±0.6×ATR doji is a 3.3% stop the class's own 3% budget vetoes; and a class hammer needs
     range ≥ 1.8×ATR while paying ≤ 3%, which only fits a tape whose ATR is under ~1.7% of price — so the
     hammer arms on the engine harness's quiet fall, never on the mirrored staircase. */
  function shut(m, rows) {
    const bars = m.bars.map(b => Object.assign({}, b));
    let t = bars[bars.length - 1].t;
    rows.forEach(r => { t += 86400000;
      bars.push({ t: t, o: r[0], h: r[1], l: r[2], c: r[3], v: r[4], adj: r[3], closed: true }); });
    return model(bars);
  }
  const atLast = m => m.atr[m.bars.length - 1];
  const dojiRow = m => { const c = m.last.c, at = atLast(m); return [[c, c + 0.3 * at, c - 0.3 * at, c + 0.01, 1000000]]; };
  const dojiWide = m => { const c = m.last.c, at = atLast(m); return [[c, c + 0.6 * at, c - 0.6 * at, c + 0.01, 1000000]]; };
  const quietRow = m => { const c = m.last.c; return [[c, c * 1.002, c * 0.998, c, 1000000]]; };
  const dArmed = shut(stair, dojiRow(stair));
  const dVetoed = shut(stair, dojiWide(stair));
  const dAfter = shut(dArmed, quietRow(dArmed));
  const FALLP = [560, 550, 540, 530, 533, 536, 539, 529, 519, 509, 499, 502, 505, 495, 485, 475,
    478, 481, 484, 474, 464, 454, 444, 447];
  const fall = model(FALLP.map((c, i) => { const prev = i ? FALLP[i - 1] : c;
    return { t: Date.UTC(2026, 0, 5) + i * 86400000, o: prev, h: c + 1.2, l: c - 1.2, c,
      v: 1000000, adj: c, closed: true }; }));
  const hArmed = shut(fall, [[448, 452, 440, 451.8, 3000000]]);
  const hAfter = shut(hArmed, quietRow(hArmed));
  const preset = id => SC.PRESETS.filter(p => p.id === id)[0];
  const w2h = preset('w2hammer'), w2d = preset('w2doji'), w2p = preset('w2plan');
  const scans = (p, m) => p.conds.every(s => ok(run(s, m)).pass === true) && ok(run(p.conds.join(' and '), m)).pass === true;

  check('the fixtures are the class’s own arithmetic: a narrow doji arms, a wide one is priced out',
    dArmed.dojis.trades === 1 && dArmed.dojis.take.book.cost < 3 && dVetoed.dojis.trades === 0,
    JSON.stringify([dArmed.dojis.take.book.cost, dVetoed.dojis.list[0].book.cost]));
  check('a still-forming pattern cannot arm a plan for tomorrow',
    ok(run('take_live == 1', stairDoji)).pass === false && ok(run('take_live == 1', downHammer)).pass === false);
  check('the armed doji is the newest closed bar and the book calls it armed',
    dArmed.dojis.take === dArmed.dojis.list[dArmed.dojis.list.length - 1] &&
    dArmed.dojis.take.i === dArmed.bars.length - 1 && dArmed.dojis.take.closed === true &&
    dArmed.dojis.take.book.verdict === 'armed', JSON.stringify([dArmed.dojis.take.i, dArmed.bars.length]));

  const bk = dArmed.dojis.take.book;
  check('a class plan is armed answers on the plan, not on any shape that printed',
    ok(run('take_live == 1', dArmed)).pass === true);
  check('the plan fields broadcast the engine’s own numbers',
    near(lastOf(run('take_entry', dArmed)), bk.entry) && near(lastOf(run('take_stop', dArmed)), bk.stop) &&
    near(lastOf(run('take_target', dArmed)), bk.target) && near(lastOf(run('take_cost_pct', dArmed)), bk.cost) &&
    near(lastOf(run('take_run_in_pct', dArmed)), bk.runIn),
    JSON.stringify([bk.entry, bk.stop, bk.target, bk.cost, bk.runIn]));
  check('one plan is one decision, so its scalars answer on every bar of the tape',
    run('take_entry', dArmed).series.filter(v => v === bk.entry).length === dArmed.bars.length);
  check('the doji at the top of a 13% run reads as a sell and is priced off its own extremes',
    ok(run('take_side == -1', dArmed)).pass === true && ok(run('take_side == 1', dArmed)).pass === false &&
    ok(run('take_target < take_entry', dArmed)).pass === true && bk.stop > bk.entry && bk.entry < dArmed.last.c,
    JSON.stringify([bk.side, bk.entry, bk.stop, bk.target]));
  check('…priced so that its stop costs under the 3% the class allows on a daily',
    ok(run('take_cost_pct <= 3', dArmed)).pass === true && near(bk.cost, 1.647, 0.02), 'cost ' + bk.cost);
  check('the run into the plan clears the lesson’s 10% test',
    ok(run('abs(take_run_in_pct) >= 10', dArmed)).pass === true && Math.abs(bk.runIn) >= 10, 'runIn ' + bk.runIn);

  const vb = dVetoed.dojis.list[0].book;
  check('a doji whose own extremes cost 3.3% is refused by the class’s own budget, in its own words',
    vb.verdict === 'skip' && vb.fails === 1 && /over the 3% the class allows/.test(vb.reasons[0]),
    JSON.stringify(vb.reasons));
  check('so no claim about a plan it never made can pass',
    ['take_live == 1', 'take_entry > 0', 'take_stop > 0', 'take_target > 0', 'take_cost_pct <= 3',
      'take_cost_pct > 0', 'take_side == -1', 'take_gain_pct > 0', 'bars_since_take <= 12', 'take_count > 0']
      .every(s => ok(run(s, dVetoed)).pass === false),
    JSON.stringify(['take_cost_pct', 'take_side', 'bars_since_take'].map(s => SC.run(s, dVetoed).series.slice(-1))));
  check('a missing plan reads NaN, never null — the hole a “<= 3” comparison used to fall into',
    ['take_entry', 'take_stop', 'take_target', 'take_cost_pct', 'take_gain_pct', 'take_run_in_pct',
      'take_side', 'bars_since_take'].every(f => SC.run(f, dVetoed).series.every(v => v !== v)));
  check('the book still reports a shape it refuses: the print is on the tape, the plan is not',
    ok(run('doji == 1', dVetoed)).pass === true && ok(run('abs(book_run_in_pct) >= 10', dVetoed)).pass === true &&
    ok(run('book_side == -1', dVetoed)).pass === true && ok(run('book_take == 1', dVetoed)).pass === false &&
    ok(run('book_cost_pct <= 3', dVetoed)).pass === false);
  check('a per-print series is NaN on every bar that never printed',
    run('book_run_in_pct').series.every(v => v !== v) &&
    SC.run('book_cost_pct', downHammer).series.filter(v => isFinite(v)).length === 1);
  check('only the pattern bar carries a book readout, and only it clears the book',
    run('book_run_in_pct', dArmed).series.filter(v => isFinite(v)).length === 1 &&
    run('book_take == 1', dArmed).series.filter(v => v === 1).length === 1);

  check('one candle later the print series is silent again…',
    ok(run('doji == 1', dAfter)).pass === false && ok(run('book_take == 1', dAfter)).pass === false &&
    ok(run('abs(book_run_in_pct) >= 10', dAfter)).pass === false);
  check('…but the plan is still the plan, and now it is one bar old',
    ok(run('take_live == 1', dAfter)).pass === true && near(lastOf(run('bars_since_take', dAfter)), 1) &&
    ok(run('bars_since_take <= 12', dAfter)).pass === true);
  check('a plan armed on this very bar has no bars since it, so a bare bars_since_take cannot pass',
    ok(run('bars_since_take', dArmed)).pass === false && near(lastOf(run('bars_since_take', dArmed)), 0) &&
    ok(run('bars_since_take <= 12', dArmed)).pass === true);
  check('take_count counts the prints the class would really trade',
    lastOf(run('take_count', hArmed)) === hArmed.hammers.trades + hArmed.dojis.trades &&
    lastOf(run('take_count', hArmed)) === 1 && lastOf(run('take_count')) === 0 &&
    ok(run('take_count', hArmed)).pass === true, JSON.stringify([hArmed.hammers.trades, lastOf(run('take_count'))]));

  const hb = hArmed.hammers.take.book;
  check('a hammer after an 11.5% fall arms long off its own high',
    hArmed.hammers.take.i === hArmed.bars.length - 1 && hb.verdict === 'armed' && hb.side === 'long' &&
    near(hb.entry, 452) && near(hb.stop, 440) && near(hb.target, 470) && near(hb.cost, 2.655, 0.02),
    JSON.stringify([hb.verdict, hb.side, hb.entry, hb.stop, hb.target, hb.cost]));
  check('…and the fall into it is measured off the close before the bar, not the bar itself',
    near(hb.runIn, -11.485, 0.02) && ok(run('book_run_in_pct < -10', hArmed)).pass === true, 'runIn ' + hb.runIn);
  check('the target is the class’s 1:1.5 on its own stop — which cannot pay the 8–9% it quotes',
    near(hb.gainPct, 1.5 * hb.cost, 1e-9) && hb.gainPct < 8 && near(lastOf(run('take_gain_pct', hArmed)), 3.98, 0.02),
    JSON.stringify([hb.gainPct, hb.cost]));
  check('the class’s hammer scanner passes clause by clause on that bar',
    scans(w2h, hArmed), JSON.stringify(w2h.conds.map(s => [s, ok(run(s, hArmed)).pass])));
  check('…and cannot be passed by a bare volume day',
    w2h.conds.filter(s => ok(run(s)).pass === true).length === 1 &&
    ok(run(w2h.conds.join(' and '))).pass === false,
    JSON.stringify(w2h.conds.map(s => ok(run(s)).pass)));
  check('a real hammer in a volatile staircase fails the class’s own run-in and budget',
    ok(run('hammer_bull == 1', downHammer)).pass === true &&
    ok(run('book_run_in_pct < -10', downHammer)).pass === false &&
    near(SC.run('book_cost_pct', downHammer).series.filter(v => isFinite(v))[0], 3.82, 0.02) &&
    ok(run(w2h.conds.join(' and '), downHammer)).pass === false,
    'runIn ' + SC.run('book_run_in_pct', downHammer).series.slice(-1));
  check('the doji scanner is the lesson’s sentence: a doji, and a 10% move into it',
    scans(w2d, dArmed) && !scans(w2d, hArmed) && !scans(w2d, stair));
  check('…which a stale tape full of zero-body bars cannot claim, however many dojis it prints',
    ok(run('doji == 1', flat)).pass === true && ok(run('abs(book_run_in_pct) >= 10', flat)).pass === false &&
    ok(run(w2d.conds.join(' and '), flat)).pass === false);
  check('…and it is a one-bar event: the same doji one candle old no longer scans',
    ok(run(w2d.conds.join(' and '), dAfter)).pass === false);
  check('the plan scanner arms for either side of the book',
    scans(w2p, dArmed) && scans(w2p, hArmed) && scans(w2p, dAfter) && scans(w2p, hAfter));
  check('…and answers nothing for a tape with no plan',
    [stair, DOWN, flat, novol, smooth, turn, dVetoed, stairDoji, downHammer]
      .every(m => ok(run(w2p.conds.join(' and '), m)).pass === false));
  check('the follow walk moves the verdict but not the plan: filled, the class is in the trade',
    hAfter.hammers.take.book.verdict === 'in trade' &&
    near(hAfter.hammers.take.book.entry, hb.entry) && near(hAfter.hammers.take.book.stop, hb.stop) &&
    near(hAfter.hammers.take.book.target, hb.target) && ok(run(w2p.conds.join(' and '), hAfter)).pass === true,
    JSON.stringify([hAfter.hammers.take.book.verdict, hAfter.hammers.take.book.entry]));

  check('every preset is reachable: a unique id, a name, and clauses that parse on any tape',
    new Set(SC.PRESETS.map(p => p.id)).size === SC.PRESETS.length &&
    SC.PRESETS.every(p => !!p.id && !!p.name && p.conds.length > 0 &&
      p.conds.every(s => SC.run(s, flat).ok === true)),
    JSON.stringify(SC.PRESETS.map(p => [p.id, p.conds.filter(s => !SC.run(s, flat).ok).join(';')])));
  const BOOK_FIELDS = ['take_live', 'take_count', 'take_side', 'take_entry', 'take_stop', 'take_target',
    'take_cost_pct', 'take_gain_pct', 'take_run_in_pct', 'bars_since_take', 'book_take', 'book_run_in_pct',
    'book_cost_pct', 'book_gain_pct', 'book_side'];
  check('the book exposes every field with a blurb the reference panel can print',
    BOOK_FIELDS.every(k => !!SC.FIELDS[k] && typeof SC.FIELDS[k].txt === 'string' && SC.FIELDS[k].txt.length > 3) &&
    SC.FIELDS.take_cost_pct.txt !== SC.FIELDS.book_cost_pct.txt,
    JSON.stringify(BOOK_FIELDS.filter(k => !SC.FIELDS[k])));
  check('a scanner sentence names only fields, so it reads the same on a re-run',
    BOOK_FIELDS.every(k => { const a = SC.run(k + ' == ' + k, dArmed), b = SC.run(k + ' == ' + k, dArmed);
      return a.ok && b.ok && String(a.series.slice(-1)) === String(b.series.slice(-1)); }));
}

console.log('\n[15] the Holdings book as the universe this tab screens');
/* The screen tab is the one place a trader asks "which of the names I own match this sentence", so
   the scoping rules are proven here: the book is a universe in its own right, a scoped run asks only
   the held names, and a scoped run never silently empties itself when the book is not loaded yet. */
(async function () {
  const HD = SD.Holdings;
  SD.Tickers = {
    nameOf: s => 'Named ' + s,
    loadSeed: () => Promise.resolve([
      { s: '1COMP.NS', name: 'First', kind: 'equity', series: 'EQ' },
      { s: '2COMP.NS', name: 'Second', kind: 'equity', series: 'EQ' },
      { s: '3COMP.NS', name: 'Third', kind: 'equity', series: 'EQ' },
      { s: '4COMP.NS', name: 'Fourth', kind: 'equity', series: 'EQ' },
      { s: '5COMP.NS', name: 'Fifth', kind: 'equity', series: 'EQ' },
      { s: '6COMP.NS', name: 'Sixth', kind: 'equity', series: 'EQ' },
      { s: '7BANK.BZ', name: 'Seventh', kind: 'equity', series: 'BZ' },
      { s: '8IND.NS', name: 'Eighth', kind: 'index', series: 'EQ' }
    ])
  };
  SD.Watch = { lists: () => [{ id: 'IN', name: 'India', rows: [
    { key: '5COMP.NS' }, { key: '6COMP.NS' }, { key: 'TCS.NS' }
  ] }] };
  HD.positions.length = 0;
  HD.add({ sym: '5COMP.NS', cur: 'INR', qty: 10, cost: 100 });
  HD.add({ sym: '6COMP.NS', cur: 'INR', qty: 10, cost: 100 });

  SC.state.universe = 'holdings'; SC.state.cap = 200; SC.state.bookOnly = true;
  const asBook = await SC.universe();
  check('the book is a screening universe in its own right',
    JSON.stringify(asBook.map(r => r.key)) === JSON.stringify(['5COMP.NS', '6COMP.NS']),
    JSON.stringify(asBook));
  check('a book universe still names its rows for the ledger',
    asBook.every(r => r.name === 'Named ' + r.key), JSON.stringify(asBook.map(r => r.name)));
  SC.state.cap = 1;
  check('the relay budget caps the book universe like any other',
    (await SC.universe()).length === 1, (await SC.universe()).length);
  SC.state.cap = 200;

  const keys = SC.heldKeys();
  check('a held name is known both with and without its exchange suffix',
    keys['5COMP.NS'] === 1 && keys['5COMP'] === 1, JSON.stringify(Object.keys(keys)));
  check('a name the book does not carry is not held', !keys['TCS.NS']);

  const mixed = [{ key: '5COMP' }, { key: '5COMP.NS' }, { key: 'TCS.NS' }, { key: 'AAPL' }];
  check('Book-only keeps the held forms and drops the rest',
    JSON.stringify(SC.bookFilter(mixed).map(r => r.key)) === JSON.stringify(['5COMP', '5COMP.NS']),
    JSON.stringify(SC.bookFilter(mixed)));
  SC.state.bookOnly = false;
  check('turning Book-only off hands back the whole list, unfiltered',
    SC.bookFilter(mixed).length === mixed.length);
  SC.state.bookOnly = true;

  SC.state.universe = 'watch-IN';
  const fromWatch = await SC.universe();
  check('a watch-list universe scoped to the book keeps only the held names',
    JSON.stringify(fromWatch.map(r => r.key)) === JSON.stringify(['5COMP.NS', '6COMP.NS']),
    JSON.stringify(fromWatch.map(r => r.key)));
  SC.state.universe = 'nse';
  const fromSeed = await SC.universe();
  check('the listed universe is scoped to the book before it is sampled',
    JSON.stringify(fromSeed.map(r => r.key)) === JSON.stringify(['5COMP.NS', '6COMP.NS']),
    JSON.stringify(fromSeed.map(r => r.key)));
  SC.state.bookOnly = false;
  const wideSeed = await SC.universe();
  check('widening the universe brings back every common-stock listing',
    JSON.stringify(wideSeed.map(r => r.key)) === JSON.stringify(['1COMP.NS', '2COMP.NS', '3COMP.NS',
      '4COMP.NS', '5COMP.NS', '6COMP.NS']), JSON.stringify(wideSeed.map(r => r.key)));
  SC.state.bookOnly = true;

  /* An empty book must not read as "nothing matches": that is how a tab looks broken when the real
     answer is "the scope has nothing to scope to". */
  HD.positions.length = 0;
  check('an empty book leaves the scope open rather than printing an empty table',
    (await SC.universe()).length === 6, (await SC.universe()).length);

  console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
  if (fail) process.exitCode = 1;
})();
