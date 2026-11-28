/* Holdings harness — the book's arithmetic must be provable without a relay. A missing quote or FX
   rate stays NaN all the way through the totals; only real or explicitly typed conversion is allowed.
   Run: node test/holdings-harness.js */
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

['js/util.js', 'js/data.js', 'js/analysis.js', 'js/holdings.js'].forEach(f => {
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f });
});

const SD = global.SD;
const H = SD.Holdings;
SD.U.toast = () => {};
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail === undefined ? '' : '  → ' + detail)); }
}
function near(a, b, tol) { return isFinite(a) && isFinite(b) && Math.abs(a - b) <= (tol === undefined ? 1e-8 : tol); }

console.log('\n[1] pasted rows and validation');
const parsed = H.parse([
  'RELIANCE.NS, INR, 40, 1180, core lot',
  'AAPL,USD,12,178.5,US growth',
  'D05.SI;200;42.1;Singapore bank',
  'PTT.BK\tTHB\t100\t35.5\tThai energy',
  'INFY.NS 60 1420 optional currency',
  '# a comment, not a position',
  ''
].join('\n'));
check('five positions parse and comments/blank lines are ignored', parsed.length === 5, parsed.length);
check('comma row keeps symbol, currency, quantity and cost', parsed[0].sym === 'RELIANCE.NS' && parsed[0].cur === 'INR' && parsed[0].qty === '40' && parsed[0].cost === '1180');
check('currency is optional when the exchange can supply it', parsed[2].cur === '' && parsed[2].qty === '200' && parsed[2].cost === '42.1');
check('tab-delimited Thai row parses', parsed[3].sym === 'PTT.BK' && parsed[3].cur === 'THB' && parsed[3].note === 'Thai energy');
check('whitespace row keeps a trailing note', parsed[4].sym === 'INFY.NS' && parsed[4].note === 'optional currency');
const commaNote = H.parse('AAPL, USD, 2, 100, first note, second note')[0];
check('commas inside a trailing note survive', commaNote.note === 'first note, second note', commaNote.note);
check('blank pasted cost survives for automatic quote retrieval', H.parse('AAPL,USD,12,,blank cost')[0].cost === '');
const good = H.normaliseRow({ sym: '  reliance.ns ', cur: 'inr', qty: '40', cost: '1180', note: ' core ' });
check('valid row is normalised', good.sym === 'RELIANCE.NS' && good.cur === 'INR' && good.qty === 40 && good.cost === 1180 && good.note === 'core');
check('quote-derived cost provenance survives validation', H.normaliseRow({ sym: 'AAPL', cur: 'USD', qty: 1, cost: 200, costAuto: true }).costAuto === true);
check('zero average cost is allowed', H.normaliseRow({ sym: 'BONUS.NS', cur: 'INR', qty: 2, cost: 0 }).cost === 0);
check('missing symbol is refused', /no symbol/.test(H.normaliseRow({ sym: '', cur: 'INR', qty: 1, cost: 1 }).error));
check('unknown currency is refused', /currency/.test(H.normaliseRow({ sym: 'AAPL', cur: 'XXX', qty: 1, cost: 1 }).error));
check('zero quantity is refused', /positive/.test(H.normaliseRow({ sym: 'AAPL', cur: 'USD', qty: 0, cost: 1 }).error));
check('negative quantity is refused', /positive/.test(H.normaliseRow({ sym: 'AAPL', cur: 'USD', qty: -2, cost: 1 }).error));
check('non-numeric quantity is refused', /positive/.test(H.normaliseRow({ sym: 'AAPL', cur: 'USD', qty: 'many', cost: 1 }).error));
check('missing cost is refused', /average cost/.test(H.normaliseRow({ sym: 'AAPL', cur: 'USD', qty: 1, cost: '' }).error));
check('negative cost is refused', /average cost/.test(H.normaliseRow({ sym: 'AAPL', cur: 'USD', qty: 1, cost: -1 }).error));

console.log('\n[2] FX provenance and position arithmetic');
check('INR needs no FX pair', H.pairOf('INR') === null);
check('USD conversion reads USDINR=X', H.pairOf('USD') === 'USDINR=X');
check('THB conversion reads THBINR=X', H.pairOf('THB') === 'THBINR=X');
check('INR rate is definitional', H.rateOf('INR', { manual: {}, rates: {} }).rate === 1);
const fxBook = { manual: { USD: 83.25 }, rates: { USD: { rate: 82.9, t: 123, from: 'relays' }, SGD: { rate: 61.4, from: 'relays' } } };
check('typed rate wins over a live rate', H.rateOf('USD', fxBook).rate === 83.25 && H.rateOf('USD', fxBook).from === 'typed in');
check('live rate is used when no override exists', H.rateOf('SGD', fxBook).rate === 61.4 && H.rateOf('SGD', fxBook).from === 'relays');
check('missing rate remains missing', H.rateOf('THB', fxBook).rate === null && H.rateOf('THB', fxBook).from === 'none');
check('nonpositive live rate is not accepted', H.rateOf('EUR', { manual: {}, rates: { EUR: { rate: 0 } } }).rate === null);
const p = { qty: 10, cost: 100 };
const m = H.positionMath(p, { last: 120, chg: 2.5 }, { rate: 80 });
check('native cost basis', near(m.basis, 1000));
check('native market value', near(m.value, 1200));
check('native unrealised P&L', near(m.pnl, 200));
check('P&L percentage uses cost basis', near(m.pnlPct, 20));
check('day change passes through', near(m.chg, 2.5));
check('INR value uses the supplied real rate', near(m.valueInr, 96000));
check('INR basis uses the same rate', near(m.basisInr, 80000));
check('INR P&L uses the same rate', near(m.pnlInr, 16000));
const noQuote = H.positionMath(p, null, { rate: 80 });
check('missing quote withholds native value', Number.isNaN(noQuote.value));
check('missing quote withholds P&L and P&L %', Number.isNaN(noQuote.pnl) && Number.isNaN(noQuote.pnlPct));
check('missing quote withholds INR value but not known basis', Number.isNaN(noQuote.valueInr) && near(noQuote.basisInr, 80000));
const noRate = H.positionMath(p, { last: 120 }, { rate: null });
check('missing FX withholds every converted money figure', Number.isNaN(noRate.valueInr) && Number.isNaN(noRate.basisInr) && Number.isNaN(noRate.pnlInr));
check('zero FX is not treated as a conversion', Number.isNaN(H.positionMath(p, { last: 120 }, { rate: 0 }).valueInr));
check('negative FX is not treated as a conversion', Number.isNaN(H.positionMath(p, { last: 120 }, { rate: -80 }).valueInr));
check('zero-cost position has value and P&L but no P&L percentage', (() => { const z = H.positionMath({ qty: 4, cost: 0 }, { last: 25 }, { rate: 1 }); return near(z.value, 100) && near(z.pnl, 100) && Number.isNaN(z.pnlPct); })());

console.log('\n[3] converted-only totals, weights and coverage');
function entry(id, sym, cur, money) { return { p: { id, sym, cur }, money }; }
const rows = [
  entry('a', 'AAA.NS', 'INR', H.positionMath({ qty: 10, cost: 80 }, { last: 100 }, { rate: 1 })),
  entry('b', 'BBB', 'USD', H.positionMath({ qty: 2, cost: 75 }, { last: 100 }, { rate: 80 })),
  entry('c', 'CCC.SI', 'SGD', H.positionMath({ qty: 10, cost: 40 }, { last: 50 }, { rate: null })),
  entry('d', 'DDD.BK', 'THB', H.positionMath({ qty: 5, cost: 30 }, null, { rate: 2 }))
];
const t = H.totals(rows);
check('all positions are counted', t.count === 4);
check('only actual quotes count as priced', t.priced === 3, t.priced);
check('only converted positions enter INR totals', t.converted === 2 && t.unconverted === 1, t.converted + '/' + t.unconverted);
check('INR total value excludes the unconverted SGD leg', near(t.valueInr, 17000), t.valueInr);
check('INR total basis excludes the unconverted SGD leg', near(t.basisInr, 12800), t.basisInr);
check('INR total P&L excludes the unconverted SGD leg', near(t.pnlInr, 4200), t.pnlInr);
check('total P&L percentage uses converted basis', near(t.pnlPct, 100 * 4200 / 12800), t.pnlPct);
check('weights are shares of converted value', near(t.weights.a, 100 * 1000 / 17000) && near(t.weights.b, 100 * 16000 / 17000));
check('unconverted and unquoted positions get no weight', t.weights.c === undefined && t.weights.d === undefined);
check('missing FX names the affected position and currency', t.noFx.length === 1 && t.noFx[0] === 'CCC.SI (SGD)');
check('missing quote is reported separately from missing FX', t.noQuote.length === 1 && t.noQuote[0] === 'DDD.BK' && t.noFx.indexOf('DDD.BK (THB)') < 0);
check('native SGD subtotal remains available without conversion', near(t.byCur.SGD.value, 500) && t.byCur.SGD.unconverted === 1 && t.byCur.SGD.converted === 0);
check('currency subtotals retain their own basis', near(t.byCur.USD.basis, 150) && near(t.byCur.INR.basis, 800));
const empty = H.totals([]);
check('empty book totals are zero, not NaN', empty.count === 0 && empty.valueInr === 0 && empty.basisInr === 0 && empty.pnlInr === 0 && Number.isNaN(empty.pnlPct));

console.log('\n[4] position store, duplicates and relay-bounded book size');
const added = H.add({ sym: 'AAPL', cur: 'USD', qty: 12, cost: 178.5, note: 'test lot' });
check('valid position enters the book', !!added.ok && H.positions.length === 1);
check('position receives a stable id', typeof H.positions[0].id === 'string' && H.positions[0].id.length > 0);
check('duplicate symbol and currency are refused', H.add({ sym: 'aapl', cur: 'usd', qty: 3, cost: 190 }).error === 'duplicate' && H.positions.length === 1);
check('the saved book is persisted through the desk store', SD.U.store.get('holdings', {}).rows.length === 1);
const autoAdded = H.add({ sym: 'MSFT', cur: 'USD', qty: 2, cost: 400, costAuto: true });
check('quote-derived cost provenance persists with the position', autoAdded.ok.costAuto === true && SD.U.store.get('holdings', {}).rows.find(r => r.sym === 'MSFT').costAuto === true);
for (let i = 0; H.positions.length < 60; i++) H.add({ sym: 'TEST' + i + '.NS', cur: 'INR', qty: 1, cost: 10 });
check('book accepts its documented sixty-position maximum', H.positions.length === 60, H.positions.length);
const overflow = H.add({ sym: 'ONE_TOO_MANY.NS', cur: 'INR', qty: 1, cost: 10 });
check('sixty-first position is refused instead of starting an unbounded relay queue', /sixty|60/.test(overflow.error) && H.positions.length === 60, overflow.error);

console.log('\n[5] exchange-derived currency hints');
check('NSE holding hints INR', H.guessCur('RELIANCE.NS') === 'INR');
check('Singapore holding hints SGD', H.guessCur('D05.SI') === 'SGD');
check('Bangkok holding hints THB', H.guessCur('PTT.BK') === 'THB');
check('Bursa Malaysia holding hints MYR', H.guessCur('1155.KL') === 'MYR');
check('bare US holding hints USD', H.guessCur('AAPL') === 'USD');
const bangkok = SD.Data.venueFor('PTT.BK');
check('.BK is the SET Bangkok venue, not Jakarta', bangkok.meta.name === 'SET Bangkok' && bangkok.meta.tz === 'Asia/Bangkok' && bangkok.meta.cur === 'THB');

console.log('\n[6] the book as the other tabs read it');
/* Watchlist, Scan, Screen and Books ask this module who is in the book and what the position looks
   like. The tapes below are the real engine run over a hand-built staircase, so the structure and
   money numbers a tab prints are the same ones the Holdings tab holds — not fixtures this test invents. */
H.positions.length = 0;
Object.keys(H.tapes).forEach(s => { delete H.tapes[s]; });
H.fx.rates = {}; H.fx.manual = { USD: 83.25 };

const CFG = {
  pivotWidth: 3, closeWeight: 0.75, lookback: 4, atrPeriod: 14,
  rvolThreshold: 1.3, sustainBars: 2, breakMargin: 0.15, requireVolume: true, wickPivots: true
};
function tapeFor(sym, path, cur, vols) {
  const t0 = Date.UTC(2026, 0, 5);
  const bars = path.map((c, i) => {
    const prev = i ? path[i - 1] : c;
    const spread = Math.abs(c - prev) * 0.35 + c * 0.002;
    return { t: t0 + i * 86400000, o: prev, h: Math.max(c, prev) + spread * 0.4,
      l: Math.min(c, prev) - spread * 0.4, c, v: vols ? vols[i] : 1000000, adj: c, closed: i < path.length - 1 };
  });
  const series = SD.Data.fromBars(bars, sym, { interval: '1d', cur });
  return { series: series, model: SD.Analysis.run(series, CFG), spec: '1d|6mo', from: 'relays', error: '' };
}
/* A monotonic ramp confirms no swing, so a structure stop would read NaN and prove nothing. This
   staircase turns often enough for the engine to label real pivots — the tape the tabs rank from. */
const PATH = [100, 103, 106, 109, 112, 108, 105, 109, 113, 117, 121, 116, 112, 117, 122, 127, 132, 126, 121, 127, 133, 139, 145];
const STAIR = []; for (let k = 0; k < 3; k++) PATH.forEach(x => STAIR.push(x + 50 * k));
const STAIRV = STAIR.map(() => 1000000); STAIRV[STAIR.length - 1] = 4000000;

/* The tapes are laid down before the rows, exactly as a read populates the book: a position needs
   its tape at the moment the row is built, not some time afterwards. */
const NB_TAPE = tapeFor('NIFTYBEES.NS', STAIR, 'INR', STAIRV);
const LAST = NB_TAPE.model.last.c;
H.tapes.NIFTYBEES = NB_TAPE;
H.tapes.AAPL = tapeFor('AAPL', STAIR, 'USD', STAIRV);
H.tapes['D05.SI'] = tapeFor('D05.SI', STAIR, 'SGD', STAIRV);
/* Priced below its cost on purpose: a losing leg is the one a chip must not flatter. */
H.tapes['RELIANCE.NS'] = tapeFor('RELIANCE.NS', STAIR.map(x => 1000 - x), 'INR', STAIRV);

H.add({ sym: 'NIFTYBEES', cur: 'INR', qty: 100, cost: 100 });
H.add({ sym: 'AAPL', cur: 'USD', qty: 12, cost: 178.5, costAuto: true });
H.add({ sym: 'PTT.BK', cur: 'THB', qty: 100, cost: 35.5 });
H.add({ sym: 'D05.SI', cur: 'SGD', qty: 200, cost: 42 });
H.add({ sym: 'RELIANCE.NS', cur: 'INR', qty: 40, cost: 1180 });

const nB = H.position('NIFTYBEES');
check('a book symbol finds its position', !!nB && nB.sym === 'NIFTYBEES' && nB.qty === 100);
check('the resolved tape symbol is the same holding', (() => { const q = H.position('NIFTYBEES.NS', 'INR'); return !!q && q.sym === 'NIFTYBEES'; })());
check('matching ignores case and spacing', (() => { const q = H.position('  aapl ', 'usd'); return !!q && q.cur === 'USD'; })());
check('an empty symbol asks nothing of the book', H.position('') === null && H.position(null) === null);
check('a name that is not held returns no position', H.position('TCS.NS', 'INR') === null);
check('a priced leg carries last, value, P&L and the percentage',
  near(nB.last, LAST) && near(nB.value, 100 * LAST) && near(nB.pnl, 100 * LAST - 10000) &&
  near(nB.pnlPct, 100 * (100 * LAST - 10000) / 10000),
  JSON.stringify([LAST, nB.last, nB.value, nB.pnl, nB.pnlPct]));
check('the snapshot exposes the tape and model the row is ranked from', nB.model === H.tapes.NIFTYBEES.model && nB.series === H.tapes.NIFTYBEES.series);
check('the structure stop and room come from the same engine read the Holdings tab prints',
  isFinite(nB.stop) && nB.stop < LAST && near(nB.room, 100 * (LAST - nB.stop) / LAST),
  JSON.stringify([nB.stop, nB.room]));

const ap = H.position('AAPL');
check('a typed FX rate converts the foreign leg', near(ap.fx, 83.25) && near(ap.valueInr, ap.value * 83.25), JSON.stringify([ap.fx, ap.valueInr]));
check('conversion provenance is named so a tab can say where the rate came from', ap.fxFrom === 'typed in');
check('quote-derived cost provenance travels with the snapshot', ap.costAuto === true && nB.costAuto === false);
const pt = H.position('PTT.BK', 'THB');
check('a position with no tape withholds every money figure',
  Number.isNaN(pt.value) && Number.isNaN(pt.pnl) && Number.isNaN(pt.pnlPct) && Number.isNaN(pt.valueInr) && Number.isNaN(pt.last));
check('a withheld position still knows its basis', near(pt.basis, 3550));

console.log('\n[7] suffix matching is guarded by currency');
check('a short code matches when the currencies agree', (() => { const q = H.position('D05', 'SGD'); return !!q && q.sym === 'D05.SI'; })());
check('…and a book short code matches a suffixed query the same way',
  (() => { const q = H.position('NIFTYBEES.NS', 'INR'); return !!q && q.sym === 'NIFTYBEES'; })());
check('the same code in another currency does not borrow the position', H.position('D05', 'USD') === null);
check('a bare short code with no currency is refused, not guessed into a foreign listing',
  H.position('D05') === null);
check('an India-listed symbol is not the US leg of the same name', H.position('AAPL.NS', 'INR') === null);
check('a code the book never carries stays unmatched', H.position('TCS', 'INR') === null);
H.add({ sym: 'MINT.SI', cur: 'SGD', qty: 10, cost: 2 });
H.add({ sym: 'MINT.BK', cur: 'THB', qty: 10, cost: 2 });
check('one naked code on two venues resolves by the currency asked for',
  H.position('MINT', 'SGD').sym === 'MINT.SI' && H.position('MINT', 'THB').sym === 'MINT.BK',
  JSON.stringify([H.position('MINT', 'SGD').sym, H.position('MINT', 'THB').sym]));

console.log('\n[8] the shared snapshot keeps one set of numbers');
const bk = H.book();
check('the book exposes every position', bk.length === 7, bk.length);
check('every snapshot carries the fields a tab paints',
  bk.every(q => ['id', 'sym', 'cur', 'qty', 'cost', 'note', 'model', 'call', 'last', 'chg', 'value',
    'valueInr', 'pnl', 'pnlPct', 'basis', 'fx', 'fxFrom', 'weight', 'room', 'stop'].every(k => k in q)));
check('book() and position() cannot disagree about the same name',
  JSON.stringify(bk.find(q => q.sym === 'AAPL')) === JSON.stringify(H.position('AAPL', 'USD')));
/* Three legs converted: the two INR ones and the USD one at a typed rate. SGD has no rate and the
   Thai and Singapore MINT lots have no tape, so none of them may claim a share of the book. */
const weighted = bk.filter(q => isFinite(q.weight));
check('weights cover only the legs that really converted',
  weighted.length === 3 && near(weighted.reduce((a, q) => a + q.weight, 0), 100) &&
  ['D05.SI', 'PTT.BK', 'MINT.SI', 'MINT.BK'].every(s => Number.isNaN(bk.find(q => q.sym === s).weight)),
  JSON.stringify(bk.map(q => [q.sym, q.weight])));
check('a priced day change is reported, and an unpriced one stays blank',
  isFinite(bk.find(q => q.sym === 'AAPL').chg) && Number.isNaN(bk.find(q => q.sym === 'PTT.BK').chg));
check('a leg priced under its cost snapshots as a loss', (() => {
  const r = bk.find(q => q.sym === 'RELIANCE.NS');
  return r.last < r.cost && r.pnl < 0 && r.pnlPct < 0;
})(), JSON.stringify(bk.find(q => q.sym === 'RELIANCE.NS')).slice(0, 200));
H.add({ sym: 'INFY.NS', cur: 'INR', qty: 60, cost: 1420 });
check('a position added after the tabs opened is in the book they read', H.book().length === 8 && !!H.position('INFY.NS'));

console.log('\n[9] the holding chip the other tabs print');
const nbBadge = H.badge('NIFTYBEES');
check('a held name is badged with its size and cost', /held 100 @ ₹100\.00/.test(nbBadge), nbBadge);
check('a winning leg is badged in the up tone, showing its own snapshot percentage',
  nB.pnlPct > 0 && /class="hld-tag up"/.test(nbBadge) && nbBadge.indexOf(SD.U.fmtPct(nB.pnlPct)) > 0, nbBadge);
check('the chip states the rate a foreign leg converted at',
  /USD = ₹[\d,.]+ at 83\.25/.test(H.badge('AAPL', 'USD')), H.badge('AAPL', 'USD'));
check('a quote-derived cost keeps its ≈ so it never reads as a broker average',
  /held 12 @ \$≈178\.50/.test(H.badge('AAPL', 'USD')) && /not your broker average/.test(H.badge('AAPL', 'USD')), H.badge('AAPL'));
check('a broker-typed cost prints no ≈', (() => {
  const b = H.badge('RELIANCE.NS', 'INR').replace(/,/g, '');
  return /@ ₹1180\.00/.test(b) && !/≈/.test(b);
})(), H.badge('RELIANCE.NS', 'INR'));
check('an unpriced position says there is no tape instead of showing zero',
  /flat/.test(H.badge('PTT.BK', 'THB')) && /no tape in THB yet/.test(H.badge('PTT.BK', 'THB')), H.badge('PTT.BK', 'THB'));
check('an unconverted leg is labelled as unconverted in the chip',
  /not converted to INR/.test(H.badge('D05.SI', 'SGD')), H.badge('D05.SI', 'SGD'));
check('a losing leg is badged in the down tone',
  /hld-tag down/.test(H.badge('RELIANCE.NS', 'INR')), H.badge('RELIANCE.NS', 'INR'));
check('a name that is not held prints no chip', H.badge('TCS.NS', 'INR') === '' && H.badge('', '') === '');

console.log('\n[10] the book is priced off the spec the ranking tab uses');
check('with no watch module on the page the spec cannot be adopted', H.syncSpec() === false);
SD.Watch = { spec: () => ({ interval: '5m', range: '5d' }) };
check('a shared spec change is reported as an adoption', H.syncSpec() === true);
check('the book takes the desk interval and window', H.state.interval === '5m' && H.state.range === '5d');
check('adopting a different bar size drops the stale tapes rather than ranking off them',
  Object.keys(H.tapes).length === 0 && Number.isNaN(H.position('AAPL', 'USD').value));
check('the same spec twice adopts nothing', (SD.Watch.spec = () => ({ interval: '5m', range: '5d' }), H.syncSpec() === false));
check('the adopted spec is persisted so a reload reads the same bars',
  SD.U.store.get('holdingsView', {}).interval === '5m' && SD.U.store.get('holdingsView', {}).range === '5d');

console.log('\n[11] the book borrows a tape the Watch list already read');
/* The row is keyed by what the user typed, the book by the listing. If the book only matched the
   key, a watched RELIANCE would price the row and leave the chip beside it saying "no tape yet". */
H.positions.length = 0;
Object.keys(H.tapes).forEach(s => { delete H.tapes[s]; });
const SPEC = H.state.interval + '|' + H.state.range;
const WATCH_ROWS = [];
SD.Watch = { spec: () => ({ interval: H.state.interval, range: H.state.range }), lists: () => [{ id: 'IN', name: 'India', rows: WATCH_ROWS }] };
function watchRow(key, sym, cur, spec) {
  const t = tapeFor(sym, STAIR, cur, STAIRV);
  return { key: key, series: t.series, model: t.model, spec: spec || SPEC, error: '' };
}
WATCH_ROWS.length = 0;
WATCH_ROWS.push(watchRow('RELIANCE', 'RELIANCE.NS', 'INR'));
H.add({ sym: 'RELIANCE.NS', cur: 'INR', qty: 40, cost: 1180 });
const borrowed = H.position('RELIANCE.NS', 'INR');
check('a watch row under the typed short name prices the listing in the book',
  isFinite(borrowed.value) && H.tapes['RELIANCE.NS'].from === 'watch list', JSON.stringify([borrowed.value, H.tapes['RELIANCE.NS'] && H.tapes['RELIANCE.NS'].from]));
check('…and the chip stops saying there is no tape', /no tape yet/.test(H.badge('RELIANCE.NS', 'INR')) === false, H.badge('RELIANCE.NS', 'INR'));
WATCH_ROWS.length = 0;
WATCH_ROWS.push(watchRow('AAPL', 'AAPL.NS', 'INR'));
H.add({ sym: 'AAPL', cur: 'USD', qty: 12, cost: 178.5 });
check('an India-listed tape of the same name does not price a US leg',
  Number.isNaN(H.position('AAPL', 'USD').value) && !H.tapes.AAPL);
WATCH_ROWS.length = 0;
WATCH_ROWS.push(watchRow('NVDA', 'NVDA', 'USD', '1d|6mo'));
H.add({ sym: 'NVDA', cur: 'USD', qty: 6, cost: 412 });
check('a tape at another bar size is not the same tape', Number.isNaN(H.position('NVDA', 'USD').value));
WATCH_ROWS.length = 0;
WATCH_ROWS.push(watchRow('INFY', 'INFY.NS', 'INR'));
H.add({ sym: 'INFY.NS', cur: 'INR', qty: 60, cost: 1420 });
check('a watch tape that arrives after the book was built is picked up',
  isFinite(H.position('INFY.NS', 'INR').value), 'built on the read, not on the length');

console.log('\n[12] a chip on another tab prices itself from the tape that tab is holding');
/* The Trends tab reads every holding in the book without the Holdings tab ever running. Its rows print
   a live last price, and the chip beside them used to insist "no tape yet" — the same row disagreeing
   with itself. A real quote from the calling tab is the honest answer; an invented one is not. */
H.positions.length = 0;
Object.keys(H.tapes).forEach(s => { delete H.tapes[s]; });
WATCH_ROWS.length = 0;
H.add({ sym: 'TCS.NS', cur: 'INR', qty: 25, cost: 250 });
const bare = H.badge('TCS.NS', 'INR');
check('with no tape anywhere the chip says so, and names the currency it needs',
  /flat/.test(bare) && /no tape in INR yet/.test(bare), bare);
const altTape = tapeFor('TCS.NS', STAIR, 'INR', STAIRV);
const priced = H.badge('TCS.NS', 'INR', altTape);
const pricedText = priced.replace(/^<span[^>]*>/, '').replace(/<\/span>$/, '');
check('the tape on the tab that paints the row prices the chip',
  !/no tape/.test(pricedText) && /hld-tag down/.test(priced), priced);
check('and prints the percentage that tape implies against the typed cost',
  priced.indexOf(SD.U.fmtPct(100 * (altTape.model.last.c / 250 - 1))) > 0, priced);
check('the tooltip names which tape did the pricing',
  /priced from the relays tape on this tab; the Holdings tab has no tape of its own yet/.test(priced), priced);
const wrongCur = H.badge('TCS.NS', 'INR', tapeFor('TCS.NS', STAIR, 'USD', STAIRV));
check('a foreign tape does not price the local leg', /no tape in INR yet/.test(wrongCur), wrongCur);
H.add({ sym: 'INFY.NS', cur: 'INR', qty: 60, cost: 0 });
check('a position typed without a cost says the cost is missing, not the tape',
  /no cost typed/.test(H.badge('INFY.NS', 'INR', tapeFor('INFY.NS', STAIR, 'INR', STAIRV))),
  H.badge('INFY.NS', 'INR', tapeFor('INFY.NS', STAIR, 'INR', STAIRV)));
WATCH_ROWS.push(watchRow('RELIANCE.NS', 'RELIANCE.NS', 'INR'));
H.add({ sym: 'RELIANCE.NS', cur: 'INR', qty: 40, cost: 1180 });
const otherTape = tapeFor('RELIANCE.NS', STAIR.map(x => x * 2), 'INR', STAIRV);
check('a tape this tab already has is never overridden by the caller\u2019s',
  H.badge('RELIANCE.NS', 'INR', otherTape) === H.badge('RELIANCE.NS', 'INR'),
  H.badge('RELIANCE.NS', 'INR', otherTape));
WATCH_ROWS.length = 0;

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
