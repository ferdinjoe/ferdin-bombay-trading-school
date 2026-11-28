/* Simulator harness — the whole point of this file is that a trade bloter has to be right before it is
   interesting. Every claim below is arithmetic a trader would check by hand: what scaling in does to the
   average, what a gap through a stop really costs, whether a bar that touches both bracket sides closes
   the trade at the pessimistic price, and whether rewinding the tape and stepping over the same bar twice
   fills the order twice. DOM is stubbed — none of these numbers depend on it.
   Run: node test/sim-harness.js */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;
global.addEventListener = () => {};

const mem = {};
global.localStorage = {
  getItem: k => (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null),
  setItem: (k, v) => { mem[k] = String(v); },
  removeItem: k => { delete mem[k]; }
};
global.document = { querySelector: () => null, querySelectorAll: () => [], activeElement: null };

['js/util.js', 'js/sim.js'].forEach(f => {
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f });
});
const SD = global.SD;
const U = SD.U;
const S = SD.Sim;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail === undefined ? '' : '  → ' + detail)); }
}
const near = (a, b, tol) => isFinite(a) && Math.abs(a - b) <= (tol === undefined ? 1e-9 : tol);

/* ------------------------------------------------------------------ the tape
   A synthetic 60-bar tape with a rising close and known extremes, so every fill price is a number the
   reader can re-derive from the printed bars. */
const T0 = Date.UTC(2026, 0, 5, 9, 15);
const bars = [];
for (let i = 0; i < 60; i++) {
  const c = 100 + i * 0.5;
  bars.push({ t: T0 + i * 60000, o: c - 0.4, h: c + 1.2, l: c - 1.1, c: c, v: 1000 + i, closed: true });
}
const model = { bars: bars, dec: 2, series: { symbol: 'TEST.NS', granularity: '1m', timezone: 'UTC' } };
const view = { model: model, dec: 2, interval: '1m', tz: 'UTC' };
const at = (i, over) => Object.assign({}, bars[i], over || {});

/* Every section starts from a wiped book: storage is cleared, the module is switched onto a scratch key
   and back (which drops the in-memory book and the undo stack), then the tape is re-attached. Without
   this, a section inherits the previous section's trades and every count is a lie. */
function fresh(sym, iv) {
  Object.keys(mem).forEach(k => { if (/^sd:sim/.test(k)) delete mem[k]; });
  S.load('~scratch~', '1m');
  S.load(sym || 'TEST.NS', iv || '1m');
  S.init({});                    // re-reads capital and fee defaults from the now-empty store
  S.attach(view);
}
S.load('TEST.NS', '1m');
S.attach(view);

/* ------------------------------------------------------------------ 1. pure maths */
check('sign: long +1, short −1', S.sign('long') === 1 && S.sign('short') === -1);
check('perUnit: long 100→115 is +15', near(S.perUnit('long', 100, 115), 15));
check('perUnit: short 100→92 is +8', near(S.perUnit('short', 100, 92), 8));
check('perUnit: short 100→110 is −10', near(S.perUnit('short', 100, 110), -10));
check('feeOf: 10 @ 500 at 2bp = 1.00', near(S.feeOf(10, 500, 2), 1.0));
check('feeOf: 0bp costs nothing', S.feeOf(10, 500, 0) === 0);
check('avgAfter: 10@100 + 5@130 → 110', near(S.avgAfter({ qty: 10, avg: 100 }, 5, 130), 110));
check('avgAfter: 3@250 + 7@200 → 215', near(S.avgAfter({ qty: 3, avg: 250 }, 7, 200), 215));
check('rOf: +15 against 10 risk is 1.5R', near(S.rOf(15, 10), 1.5));
check('rOf: no stop means no R', S.rOf(15, null) === null && S.rOf(15, 0) === null);
check('rOf: −8 against 10 risk is −0.8R', near(S.rOf(-8, 10), -0.8));

/* Gap fills: a stop is a market order once triggered (worse open), a target is a limit resting at the
   level (better open). Mirrored for both sides. */
check('long stop gapped down fills at the worse open', near(S.bracketFill('long', 'stop', 95, { o: 90, h: 92, l: 88, c: 89 }), 90));
check('long stop touched intraday fills at the level', near(S.bracketFill('long', 'stop', 95, { o: 99, h: 99.5, l: 94, c: 95 }), 95));
check('long target gapped up fills at the better open', near(S.bracketFill('long', 'target', 110, { o: 114, h: 116, l: 113, c: 115 }), 114));
check('long target touched intraday fills at the level', near(S.bracketFill('long', 'target', 110, { o: 105, h: 111, l: 104, c: 110.5 }), 110));
check('short stop gapped up fills at the worse open', near(S.bracketFill('short', 'stop', 110, { o: 115, h: 117, l: 112, c: 114 }), 115));
check('short target gapped down fills at the better open', near(S.bracketFill('short', 'target', 90, { o: 85, h: 88, l: 82, c: 86 }), 85));

check('money: positive gets a plus', S.money(1234.5) === '+1,234.50');
check('money: negative is signed', S.money(-1234.5).charAt(0) === '−');
check('money: NaN reads as a dash', S.money(NaN) === '—');

/* ------------------------------------------------------------------ 2. records survive garbage */
check('saneTrade drops a missing side', S.saneTrade({ side: 'sideways', qty: 1, entryAvg: 1, exitAvg: 2, net: 1, t0: 1, t1: 2 }) === null);
check('saneTrade drops a zero quantity', S.saneTrade({ side: 'long', qty: 0, entryAvg: 1, exitAvg: 2, net: 1, t0: 1, t1: 2 }) === null);
check('saneTrade drops a NaN net', S.saneTrade({ side: 'long', qty: 1, entryAvg: 1, exitAvg: 2, net: NaN, t0: 1, t1: 2 }) === null);
check('saneTrade defaults an unknown reason to manual', S.saneTrade({ id: 3, side: 'short', qty: 2, entryAvg: 10, exitAvg: 9, net: 2, t0: 5, t1: 9, reason: 'nonsense' }).reason === 'manual');
check('sanePos drops a position with no timestamp', S.sanePos({ side: 'long', qty: 1, avg: 10, t0: NaN }) === null);
check('sanePos turns a negative stop into none', S.sanePos({ side: 'long', qty: 1, avg: 10, t0: 1, stop: -5 }).stop === null);
check('sanePos keeps only legs it can read', S.sanePos({ side: 'long', qty: 1, avg: 10, t0: 1, legs: [{ qty: 1, px: 10, t: 1 }, { qty: 'x' }] }).legs.length === 1);

/* ------------------------------------------------------------------ 3. stats over a fixed book */
const mkT = (side, qty, entry, exit, r) => {
  const gross = S.perUnit(side, entry, exit) * qty;
  return { side, qty, entryAvg: entry, exitAvg: exit, net: gross, gross, fee: 0, r, risk: null, t0: 0, t1: 1, reason: 'manual', bars: 2 };
};
const book = [mkT('long', 10, 100, 110, 1), mkT('long', 10, 100, 95, -1), mkT('short', 5, 100, 100, 0)];
const s1 = S.statsOf(book, 100000, null, NaN, [], 0);
check('stats: 1 win, 1 loss, 1 flat', s1.wins === 1 && s1.losses === 1 && s1.flats === 1);
check('stats: net = +100 −50 +0', near(s1.net, 50));
check('stats: gross profit 100, gross loss 50', near(s1.gp, 100) && near(s1.gl, 50));
check('stats: profit factor 2.0', near(s1.pf, 2));
check('stats: win rate counts a flat trade in the denominator', near(s1.winRate, 100 / 3));
check('stats: expectancy = net / closed', near(s1.avg, 50 / 3));
check('stats: avg win 100, avg loss −50', near(s1.avgWin, 100) && near(s1.avgLoss, -50));
check('stats: best and worst', s1.best === 100 && s1.worst === -50);
check('stats: avg R averages only the trades that carry one', near(s1.rAvg, 0));
check('stats: equity without a position is capital + net', near(s1.equity, 100050));
check('stats: PF is infinite when nothing was lost', S.statsOf([mkT('long', 10, 100, 110, 1)], 1000, null, NaN, [], 0).pf === Infinity);
check('stats: PF is null on an empty book', S.statsOf([], 1000, null, NaN, [], 0).pf === null);
check('stats: win rate is null on an empty book', S.statsOf([], 1000, null, NaN, [], 0).winRate === null);
check('stats: holding time averages the bars each trade lived through', near(s1.avgBars, 2));

/* A trade closed without ever arming a stop has no R to report — r === null. isFinite(null) is true,
   so the count has to test for a real number or the book averages that absence in as a 0R loss and the
   expectancy the lecture reads off the screen is wrong. Found live: a manual flatten read avg R +0.67
   where the only bracketed trade was +2.00R. */
const noRisk = [mkT('long', 10, 100, 110, 2), { ...mkT('short', 5, 100, 100, null), bars: null }];
const sNo = S.statsOf(noRisk, 1000, null, NaN, [], 0);
check('stats: a trade with no R is left out of the average', near(sNo.rAvg, 2) && sNo.rN === 1);
check('stats: a trade with no bar count is left out of the holding average', near(sNo.avgBars, 2) && sNo.bars === 1);
check('stats: an all-null-R book quotes no R rather than zero', S.statsOf([noRisk[1]], 1000, null, NaN, [], 0).rAvg === null);
check('saneTrade drops a null R instead of reading it as 0', S.saneTrade({ ...noRisk[0], r: null }).r === null);
check('saneTrade drops null bars instead of reading them as 0', S.saneTrade({ ...noRisk[0], bars: null }).bars === null);

const curve = [{ t: 1, v: 1000 }, { t: 2, v: 1100 }, { t: 3, v: 880 }, { t: 4, v: 990 }];
const s3 = S.statsOf([], 1000, null, NaN, curve, 0);
check('drawdown measures peak-to-trough, not start-to-trough', near(s3.dd, 220));
check('drawdown per cent is against the peak', near(s3.ddPct, 20));
check('a one-point curve is not a drawdown', S.statsOf([], 1000, null, NaN, [{ t: 1, v: 5 }], 0).ddPct === null);
check('a rising curve has no drawdown', near(S.statsOf([], 1000, null, NaN, [{ t: 1, v: 1000 }, { t: 2, v: 1200 }], 0).dd, 0));

/* ------------------------------------------------------------------ 4. open, scale, close */
fresh();
check('a fresh book is flat', S.position() === null && S.trades().length === 0);
check('order refuses a zero quantity', S.order('long', 0).ok === false);
check('order refuses a negative quantity', S.order('long', -3).ok === false);
check('order refuses a side that is neither', S.order('both', 1).ok === false);
S.attach({ model: { bars: [], dec: 2, series: model.series }, dec: 2, interval: '1m', tz: 'UTC' });
check('order refuses a tape with nothing on it', S.order('long', 1).ok === false);
S.attach(view);

const o1 = S.order('long', 10, at(10));
check('buy fills at the bar close', o1.ok && o1.px === bars[10].c && S.position().avg === bars[10].c);
check('the position is long 10', S.position().side === 'long' && S.position().qty === 10);
check('the first fill is an open', o1.kind === 'open');
check('the entry is stamped with the bar timestamp', S.position().t0 === bars[10].t);
check('the entry index is looked up from that timestamp', S.indexForT(bars[10].t) === 10);
check('no R is quoted without a stop', S.stats().rAvg === null);

const o2 = S.order('long', 10, at(20));
check('scaling in is an add, not a new trade', o2.kind === 'add' && S.position().qty === 20 && S.trades().length === 0);
check('the average is the weighted mean of both legs', near(S.position().avg, (bars[10].c + bars[20].c) / 2));
check('risk stays undefined while no stop is held', S.position().risk === null);

const avgBefore = S.position().avg;
const lv = S.setLevels({ stop: avgBefore - 5, target: avgBefore + 10 });
check('a bracket arms', lv.ok === true && S.position().stop === avgBefore - 5);
check('risk locked is |average − stop|', near(S.position().risk, 5));
check('a long stop above the average is refused', S.setLevels({ stop: avgBefore + 1 }).ok === false);
check('a long target below the average is refused', S.setLevels({ target: avgBefore - 1 }).ok === false);
check('a level that is not a price is refused', S.setLevels({ stop: 'abc' }).ok === false);
check('refusals left the armed bracket untouched', S.position().stop === avgBefore - 5 && S.position().target === avgBefore + 10);
check('blanking a level is allowed', S.setLevels({ stop: avgBefore - 5, target: '' }).ok === true && S.position().target === null);
S.setLevels({ stop: avgBefore - 5, target: avgBefore + 10 });

fresh();
S.order('long', 10, at(10));
S.setLevels({ stop: bars[10].c - 5 });
check('risk is the distance agreed when the stop went on', near(S.position().risk, 5));
S.setLevels({ stop: bars[30].c - 1, target: null });
check('trailing the stop does not rewrite the quoted risk', near(S.position().risk, 5));
fresh();
S.order('long', 10, at(10));
S.setLevels({ stop: bars[10].c - 5 });
S.order('long', 10, at(30));
check('adding a leg re-reads risk off the new average', near(S.position().risk, Math.abs(S.position().avg - (bars[10].c - 5))));

/* The bar the trade was opened on cannot close it — the bracket protects the position from here on. */
fresh();
S.order('long', 5, at(10));
S.setLevels({ stop: bars[10].c - 5, target: bars[10].c + 5 });
check('the entry bar cannot stop the entry out', S.onBar(at(10, { l: bars[10].c - 9 })).length === 0 && S.position() !== null);
check('an older bar cannot stop the entry out', S.onBar(at(5, { l: 0 })).length === 0 && S.position() !== null);

/* Both sides touched inside one bar → the stop is taken, not the flattering target. */
fresh();
S.order('long', 5, at(10));
S.setLevels({ stop: 99, target: 106 });
const both = S.onBar({ t: bars[20].t, o: 104, h: 108, l: 97, c: 100 });
check('a bar touching both sides closes the trade', both.length === 1 && S.position() === null);
check('…at the stop, not the target', near(both[0].exitAvg, 99));
check('…and says it was the stop', both[0].reason === 'stop');
check('…books the loss against the 6-point risk it armed', near(both[0].net, (99 - bars[10].c) * 5) && near(both[0].r, -1));
check('stepping the same bar again cannot fill twice', S.onBar({ t: bars[20].t, o: 104, h: 108, l: 97, c: 100 }).length === 0 && S.trades().length === 1);
check('a later bar with no position fills nothing', S.onBar(at(21)).length === 0);

/* Gap through the stop gets the worse open; gap through the target gets the better open. */
fresh();
S.order('long', 5, at(10));
S.setLevels({ stop: 100, target: 120 });
const gap = S.onBar({ t: bars[25].t, o: 96, h: 99, l: 94, c: 97 });
check('a gap down through the stop fills at the open', gap.length === 1 && near(gap[0].exitAvg, 96));
check('…and the slippage is booked, not the level', near(gap[0].net, (96 - bars[10].c) * 5));
fresh();
S.order('long', 5, at(10));
S.setLevels({ stop: 90, target: 120 });
const up = S.onBar({ t: bars[30].t, o: 125, h: 128, l: 124, c: 126 });
check('a gap up through the target fills at the better open', up.length === 1 && near(up[0].exitAvg, 125));
check('…closed by the target', up[0].reason === 'target');
check('…and R reads the fill, not the wish: (125−105) over 15 of risk', near(up[0].r, (125 - bars[10].c) / 15));

/* Short side mirrored. */
fresh();
S.order('short', 4, at(10));
check('a short opens at the close', S.position().side === 'short' && S.position().avg === bars[10].c);
check('a short stop below the average is refused', S.setLevels({ stop: bars[10].c - 1 }).ok === false);
S.setLevels({ stop: 112, target: 96 });
check('a short stop above the average is armed', S.position().stop === 112 && S.position().target === 96);
check('a short target above the average is refused', S.setLevels({ stop: 112, target: bars[10].c + 2 }).ok === false);
const sh = S.onBar({ t: bars[20].t, o: 108, h: 111, l: 95, c: 100 });
check('a short target touched intraday fills at the level', sh.length === 1 && near(sh[0].exitAvg, 96));
check('a short winner reports positive net', sh[0].net > 0 && sh[0].r > 0);

/* Net ordering: the opposite side reduces before it reverses. */
fresh();
S.order('short', 8, at(10));
const red = S.order('long', 3, at(20));
check('buying 3 into a short 8 reduces it, no reversal', red.kind === 'reduce' && S.position().side === 'short' && S.position().qty === 5);
check('the reduction books one closed trade of 3', S.trades().length === 1 && S.trades()[0].qty === 3);
check('a partial leaves the average of what is held', near(S.position().avg, bars[10].c));
const rev = S.order('long', 9, at(30));
check('buying 9 into a short 5 flattens then goes long 4', rev.kind === 'reversed' && S.position().side === 'long' && S.position().qty === 4);
check('the leftover leg is the new position size', near(rev.qty, 4));
check('the flatten is booked as a reverse', S.trades().length === 2 && S.trades()[1].reason === 'reverse' && S.trades()[1].qty === 5);
check('the reversal opens at the same close it closed at', near(S.position().avg, bars[30].c));

/* Fees: charged on entry, allocated pro-rata across a partial, and they move net and R. */
fresh();
mem['sd:simFeeBps'] = '20';
S.init({});
S.order('long', 10, at(10));
const entryFee = 10 * bars[10].c * 20 / 1e4;
check('the open position carries its entry fee', near(S.position().feeIn, entryFee));
check('unrealised is net of both legs of commission', near(S.stats().unreal, (bars[59].c - bars[10].c) * 10 - entryFee - 10 * bars[59].c * 20 / 1e4));
S.flatten(at(20));
const ft = S.trades()[0];
check('a fee-paying trade books a fee', near(ft.fee, entryFee + 10 * bars[20].c * 20 / 1e4));
check('net is gross less the fee', near(ft.net, ft.gross - ft.fee));
S.order('long', 10, at(30));
S.setLevels({ stop: bars[30].c - 10 });
const fr = S.flatten(at(40));
check('a fee-paying flatten charges both legs', near(fr.trade.fee, 10 * bars[30].c * 20 / 1e4 + 10 * bars[40].c * 20 / 1e4));
check('with fees, R is quoted on net per unit, not the price move',
  near(fr.trade.r, ((bars[40].c - bars[30].c) * 10 - fr.trade.fee) / 10 / 10) && fr.trade.r < 0.5);
check('stats total the fees across the whole book', near(S.stats().fees, ft.fee + fr.trade.fee));
fresh();
S.order('long', 10, at(10));
check('the default book pays no commission', S.position().feeIn === 0);

/* ------------------------------------------------------------------ 5. unrealised + curve */
fresh();
S.order('long', 10, at(10));
check('the mark uses the last close on the tape', near(S.stats().unreal, (bars[59].c - bars[10].c) * 10));
check('equity is capital plus unrealised', near(S.stats().equity, S.DEF_CAP + (bars[59].c - bars[10].c) * 10));
check('unrealised with no fees is pure price', near(S.unrealOf({ side: 'long', qty: 10, avg: 100, feeIn: 0 }, 110, 0), 100));
check('unrealised nets the entry fee and the exit fee it would pay', near(S.unrealOf({ side: 'long', qty: 10, avg: 100, feeIn: 3 }, 110, 2), 100 - 3 - 10 * 110 * 2 / 1e4));

fresh();
S.onBar(at(1));
check('a flat book records no equity curve', S.curve().length === 0);
S.order('long', 10, at(10));
S.onBar(at(11)); S.onBar(at(12)); S.onBar(at(12));
check('the curve grows one point per bar, never per step', S.curve().length === 2);
check('a curve point carries the bar timestamp it was marked on', S.curve()[0].t === bars[11].t);
check('the curve marks equity, not price', near(S.curve()[1].v, S.DEF_CAP + (bars[12].c - bars[10].c) * 10));

/* ------------------------------------------------------------------ 6. undo / redo / reset */
fresh();
check('an untouched book offers no undo', S.canUndo() === false);
S.order('long', 10, at(10));
check('a fill is undoable', S.canUndo() === true && S.canRedo() === false);
S.setLevels({ stop: 95, target: 120 });
S.undo();
check('undo rolls the bracket back', S.position().stop === null && S.position().risk === null);
S.undo();
check('undo closes the trade and flattens', S.position() === null && S.trades().length === 0);
S.redo();
check('redo puts the position back', S.position() !== null && S.position().qty === 10 && S.position().avg === bars[10].c);
S.flatten(at(20));
const afterFlatten = S.trades().length;
check('flatten closes the position', S.position() === null && afterFlatten === 1);
check('undo removes the flatten', S.undo() === true && S.trades().length === 0 && S.position() !== null);
check('redo puts the flatten back', S.redo() === true && S.trades().length === 1);
check('reset empties the book', S.reset() === true && S.trades().length === 0 && S.position() === null);
check('reset is undoable', S.undo() === true && S.trades().length === 1);
S.reset();
check('reset on an already-empty book does nothing', S.reset() === false);

/* ------------------------------------------------------------------ 7. persistence */
fresh('BOOK.NS', '5m');
S.order('long', 7, at(12));
S.setLevels({ stop: 100, target: 130 });
S.flatten(at(30));
const kept = S.trades().length, keptNet = S.trades()[0].net, keptT0 = S.trades()[0].t0;
check('the book is saved under symbol and interval', mem['sd:sim.BOOK.NS.5m'] !== undefined);
const parsed = JSON.parse(mem['sd:sim.BOOK.NS.5m']);
check('the saved record carries the version', parsed.v === S.VER);
check('the saved record carries the bracket history', parsed.trades.length === 1 && parsed.trades[0].reason === 'manual');
S.load('OTHER.NS', '5m');
check('a different tape starts flat', S.trades().length === 0 && S.position() === null);
S.load('BOOK.NS', '5m');
check('coming back restores the trade', S.trades().length === kept && near(S.trades()[0].net, keptNet) && S.trades()[0].t0 === keptT0);
check('restored trades feed the stats', near(S.stats().net, keptNet));
S.load('OPEN.NS', '5m');
S.order('short', 6, at(40));
S.load('TEST.NS', '1m');
check('switching tapes drops the position from the screen', S.position() === null);
S.load('OPEN.NS', '5m');
check('a position left open is restored with its bracket', S.position() !== null && S.position().side === 'short' && S.position().qty === 6);
check('…and so is its entry timestamp', S.position().t0 === bars[40].t);
mem['sd:sim.BOGUS.NS.5m'] = JSON.stringify({ v: 99, trades: [{ side: 'long', qty: 1, entryAvg: 1, exitAvg: 2, net: 5, t0: 1, t1: 2 }] });
S.load('BOGUS.NS', '5m');
check('a foreign version is dropped, not migrated', S.trades().length === 0);
mem['sd:sim.JUNK.NS.5m'] = '{ not json at all';
S.load('JUNK.NS', '5m');
check('corrupt storage cannot crash the desk', S.trades().length === 0 && S.position() === null);

/* Capital is an account number, not a tape number: a symbol traded for the first time must inherit the
   settings the trader just typed, otherwise a lecture that switches from RELIANCE to a fresh ticker
   silently runs on whatever the last book's balance happened to be. */
U.store.set('simCap', 250000); U.store.set('simFeeBps', 5);
S.load('FRESH.NS', '1m');
check('a book never traded before inherits the stored capital', near(S.stats().equity, 250000));
S.order('long', 10, at(10)); S.flatten(at(20));
check('…and the stored commission', S.trades().length === 1 && S.stats().fees > 0);
mem['sd:sim.OWN.NS.1m'] = JSON.stringify({ v: S.VER, cap: 75000, feeBps: 0, pos: null, trades: [], curve: [] });
S.load('OWN.NS', '1m');
check('a book with its own saved capital keeps it, not the newer global', near(S.stats().equity, 75000));
S.load('FRESH.NS', '1m');
check('switching back to a saved book restores that book again', near(S.stats().equity, 250000 + S.stats().net));

/* ------------------------------------------------------------------ 8. chart layer */
fresh();
check('an empty book paints nothing', S.layer() === null);
S.order('long', 5, at(10));
check('an open position alone is one mark', S.layer().marks.length === 1 && S.layer().marks[0].kind === 'in');
check('the long entry is tagged B', S.layer().marks[0].tag === 'B');
check('the layer carries the bracket lines', S.layer().pos && S.layer().pos.qty === 5 && S.layer().pos.stop === null);
S.setLevels({ stop: 100, target: 130 });
check('the layer shows the armed stop', S.layer().pos.stop === 100);
S.onBar({ t: bars[20].t, o: 132, h: 135, l: 129, c: 133 });
const L = S.layer();
check('a closed trade leaves two marks', L.marks.length === 2 && L.marks[1].kind === 'out');
check('the exit is tagged with what closed it', L.marks[1].tag === 'TP');
check('the exit mark sits on the fill price the tape gave', near(L.marks[1].px, 132));
check('the position line is gone once flat', L.pos === null);
check('marks travel by timestamp, never by pixel', L.marks.every(m => isFinite(m.t) && isFinite(m.px)));
check('a timestamp before the tape resolves to −1', S.indexForT(bars[0].t - 60000) === -1);
S.attach({ model: { bars: bars.slice(30), dec: 2, series: model.series }, dec: 2, interval: '1m', tz: 'UTC' });
check('after the tape scrolls the entry index is unknown', S.indexForT(bars[10].t) === -1);
check('…and so is the exit', S.indexForT(bars[20].t) === -1);
S.attach(view);
check('re-attaching the original tape finds both again', S.indexForT(bars[10].t) === 10 && S.indexForT(bars[20].t) === 20);

/* paint is only asserted not to throw and to reach the canvas — the pixel proof owns what it draws. */
const calls = [];
const seen = () => calls.length;
const fakeCtx = new Proxy({}, {
  get(t, k) {
    if (typeof k === 'string' && ['save', 'restore', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'fill',
      'stroke', 'rect', 'clip', 'setLineDash', 'fillText'].indexOf(k) >= 0) return (...a) => { calls.push([k].concat(a)); };
    return t[k];
  },
  set(t, k, v) { t[k] = v; return true; }
});
const geom = {
  padL: 6, padR: 64, plotW: 400, priceTop: 10, priceBot: 300, n: bars.length, slot: 400 / bars.length,
  xFor: i => 6 + (i + 0.5) * (400 / bars.length),
  yFor: p => 300 - (p - 90) / (140 - 90) * 290
};
const before = seen();
S.paint(fakeCtx, { geom: geom, sim: S.layer(), dec: 2 });
check('paint strokes the fills', calls.filter(c => c[0] === 'moveTo').length - before >= 2);
check('paint writes a label per mark', calls.filter((c, i) => c[0] === 'fillText' && i >= before).length === 2);
check('paint clips to the price pane', calls.slice(before).some(c => c[0] === 'clip') && calls.slice(before).some(c => c[0] === 'rect'));
const quiet = seen();
S.paint(fakeCtx, { geom: null, sim: S.layer(), dec: 2 });
S.paint(fakeCtx, { geom: geom, sim: null, dec: 2 });
check('paint draws nothing without geometry or a layer', seen() === quiet);
S.order('long', 5, at(10));
S.setLevels({ stop: 100, target: 130 });
const withBracket = seen();
S.paint(fakeCtx, { geom: geom, sim: S.layer(), dec: 2 });
check('an open bracket paints three lines: average, stop, target',
  calls.slice(withBracket).filter(c => c[0] === 'setLineDash').length === 3);
check('…and the entry of the open position is marked as well as lined',
  calls.slice(withBracket).filter(c => c[0] === 'fillText').length >= 4);

/* ------------------------------------------------------------------ 9. exports */
fresh();
check('csv on an empty book is a header plus one total row', S.csv().trim().split('\n').length === 2);
S.order('long', 3, at(10));
S.setLevels({ stop: 99, target: 130 });
S.onBar({ t: bars[20].t, o: 104, h: 108, l: 98, c: 100 });
const lines = S.csv().trim().split('\n');
check('csv adds one row per trade plus the book row', lines.length === 3);
const hdr = lines[0].split(',');
check('csv carries the columns a journal wants',
  ['symbol', 'interval', 'side', 'qty', 'entry_price', 'exit_price', 'bars_held', 'net', 'r_multiple', 'closed_by']
    .every(c => hdr.indexOf(c) >= 0));
check('csv names the stop as the reason it closed', /,stop$/.test(lines[1]));
check('csv writes the bar timestamps as ISO', /\d{4}-\d{2}-\d{2}T/.test(lines[1]));
check('csv counts the bars the trade was held', lines[1].split(',')[hdr.indexOf('bars_held')] === '11');
const j = JSON.parse(S.exportJson());
check('json export carries the book', j.trades.length === 1 && isFinite(j.stats.net));
check('json export states the fill model it used', /market at the replay bar close/.test(j.fills_are));
check('json export records the equity curve', Array.isArray(j.equity_curve) && j.equity_curve.length > 0);
check('json export is saved under the same key the desk reads', j.key === S.key());

/* ------------------------------------------------------------------ 10. the walk a lecture takes */
fresh();
check('paper capital starts at a round number', S.stats().equity === S.DEF_CAP);
S.order('long', 100, at(20));
check('walk: entered long 100', S.position().qty === 100 && S.position().avg === bars[20].c);
S.setLevels({ stop: bars[20].c - 2, target: bars[20].c + 6 });
check('walk: risk is 2 per unit', near(S.position().risk, 2));
let filled = [];
for (let i = 21; i <= 40; i++) filled = filled.concat(S.onBar(at(i)));
check('walk: the target resolves inside 20 rising bars', filled.length === 1 && filled[0].reason === 'target');
check('walk: 6 per unit on 100 units is 600 gross', near(filled[0].gross, 600));
check('walk: R is 3 (6 reward on 2 risk)', near(filled[0].r, 3));
check('walk: expectancy equals the one trade', near(S.stats().avg, filled[0].net));
check('walk: one winner, 100% win rate', S.stats().wins === 1 && near(S.stats().winRate, 100));
check('walk: PF is infinite with nothing lost', S.stats().pf === Infinity);
check('walk: equity moved by exactly the trade', near(S.stats().equity, S.DEF_CAP + filled[0].net));
check('walk: the book is flat after the fill', S.position() === null);
check('walk: two marks, entry and exit', S.layer().marks.length === 2);
check('walk: the exit mark is on the bar that resolved it', S.layer().marks[1].t === filled[0].t1);
check('walk: the trade was held 11 bars', filled[0].bars === 11);
S.flatten(at(41));
check('walk: flattening with nothing open is refused', S.flatten(at(41)).ok === false);
S.order('short', 50, at(41));
S.setLevels({ stop: bars[41].c + 3, target: bars[41].c - 6 });
const stopped = S.onBar(at(45, { h: bars[45].c + 5, l: bars[45].c - 5 }));
check('walk: a short stopped out books a loss', stopped.length === 1 && stopped[0].net < 0 && stopped[0].reason === 'stop');
check('walk: R on the loss is against the 3-point risk', near(stopped[0].r, (stopped[0].net / 50) / 3));
const two = S.stats();
check('walk: two trades, one winner, 50% win rate', two.closed === 2 && near(two.winRate, 50));
check('walk: PF now reads a real number, not infinity', isFinite(two.pf));
check('walk: R average spans both trades', near(two.rAvg, (3 + stopped[0].r) / 2));

console.log('\nsim harness: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
