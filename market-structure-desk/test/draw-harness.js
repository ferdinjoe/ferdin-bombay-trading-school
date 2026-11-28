/* Drawing harness — the tools are geometry, so every claim here is about numbers the trader reads
   off the chart: where a ray stops, what a Fib level costs, whether an anchor survives a resize, and
   whether the pointer state machine actually produces the shape it promised. Pixels use exactly the
   layout chart.js builds (padL 6, padR 64, xFor = padL + (i+0.5)*slot), so a passing assertion means
   the shape lands where the bars are.
   Run: node test/draw-harness.js */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;

/* localStorage and the one DOM node the module reads are stubbed — the point of this file is the
   maths and the state machine, and both are only reachable if the module is allowed to run. */
const mem = {};
global.localStorage = {
  getItem: k => (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null),
  setItem: (k, v) => { mem[k] = String(v); },
  removeItem: k => { delete mem[k]; }
};
const textInput = { value: '', hidden: true, dataset: {}, style: {}, focus() {}, blur() {} };
global.document = {
  querySelector: sel => (sel === '#drawTextIn' ? textInput : null),
  querySelectorAll: () => [],
  activeElement: null
};

['js/util.js', 'js/data.js', 'js/draw.js'].forEach(f => {
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f });
});
const SD = global.SD;
const U = SD.U;
const D = SD.Draw;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}
const near = (a, b, tol) => isFinite(a) && Math.abs(a - b) <= (tol === undefined ? 1e-9 : tol);

/* ------------------------------------------------------------------ the tape and the layout */
const N = 120, LO = 90, HI = 150, PADL = 6, PADR = 64, W = 970, PT = 10, PB = 400;
const PLOTW = W - PADL - PADR;
const SLOT = PLOTW / N;
const IR = N - 0.5;                    // iRight(): the right edge of the tape
const bars = [];
for (let i = 0; i < N; i++) {
  const c = 110 + 20 * Math.sin(i / 9) + i * 0.12;
  bars.push({ t: Date.UTC(2026, 0, 5 + i), o: c - 0.6, h: c + 1.4, l: c - 1.6, c: c, v: 1e6 + i, closed: true });
}
function mkGeom(over) {
  return Object.assign({
    padL: PADL, padR: PADR, plotW: PLOTW, priceTop: PT, priceBot: PB, plotBot: PB + 60,
    n: N, slot: SLOT, cw: 5, w: W, h: 460,
    xFor: i => PADL + (i + 0.5) * SLOT,
    yFor: p => PB - (p - LO) / (HI - LO) * (PB - PT),
    pFor: y => LO + (PB - y) / (PB - PT) * (HI - LO),
    iFor: x => (x - PADL) / SLOT - 0.5
  }, over || {});
}
const geom = mkGeom();
const model = { bars: bars, dec: 2, series: { granularity: '1d', timezone: 'UTC' } };
const view = { n: N, dec: 2, model: model, interval: '1d', tz: 'UTC' };
D.attach({ geom: Object.assign({ model: model }, geom), model: model, dec: 2, interval: '1d', tz: 'UTC' });

const mk = (kind, pts, style, text) => ({
  id: 0, kind: kind, pts: pts, text: text,
  style: Object.assign({ col: '#4ba3d8', w: 1.6, dash: 'solid', fill: false }, style || {}),
  locked: false, hidden: false
});
const prims = (kind, pts, style) => D.project(mk(kind, pts, style), view);
/* The Fib grid paints its level lines with alpha 0.9 — that is how the harness picks them out of the
   zone (fill) and the swing diagonal (dotted) that share the primitive type. */
const levelsOf = pr => pr.filter(p => p.t === 'poly' && p.alpha === 0.9);
const polysOf = pr => pr.filter(p => p.t === 'poly');
const txtOf = pr => pr.filter(p => p.t === 'text');
const slopeOf = p => (p.pts[p.pts.length - 1][1] - p.pts[0][1]) / (p.pts[p.pts.length - 1][0] - p.pts[0][0]);
const priceAt = (p, i) => p.pts[0][1] + slopeOf(p) * (i - p.pts[0][0]);

console.log('\n1 · catalogue and builders');
const KINDLIST = Object.keys(D.KINDS);
const anchorsFor = (k, n) => { const a = [], need = D.KINDS[k].pts === Infinity ? n : D.KINDS[k].pts; for (let i = 0; i < need; i++) a.push([10 + i * 6, 110 + i * 3]); return a; };
check('every tool has a builder that returns at least one primitive',
  KINDLIST.every(k => prims(k, anchorsFor(k, 4)).length > 0),
  KINDLIST.filter(k => prims(k, anchorsFor(k, 4)).length === 0).join(','));
check('every primitive carries a type the painter understands',
  KINDLIST.every(k => prims(k, anchorsFor(k, 4)).every(p => ['poly', 'text', 'vline', 'ellipse', 'arrow'].indexOf(p.t) >= 0)));
check('every tool has a ledger label', KINDLIST.every(k => !!D.summary(mk(k, anchorsFor(k, 3), null, 'x'), view).label));
check('the catalogue offers the TradingView set',
  ['segment', 'ray', 'line', 'hline', 'vline', 'rect', 'ellipse', 'channel', 'fib', 'fibext', 'pitchfork', 'mm', 'arrow', 'text', 'brush']
    .every(k => !!D.KINDS[k]), KINDLIST.join(','));

console.log('\n2 · anchors live in bar/price space, not in pixels');
const seg = prims('segment', [[20, 100], [80, 130]])[0];
const px = D.screen(seg, geom);
check('a segment ends exactly on its two anchors',
  near(px.pts[0][0], geom.xFor(20)) && near(px.pts[1][0], geom.xFor(80)) && near(px.pts[0][1], geom.yFor(100)) && near(px.pts[1][1], geom.yFor(130)));
const narrow = mkGeom({ plotW: 400, slot: 400 / N, xFor: i => PADL + (i + 0.5) * (400 / N) });
const px2 = D.screen(seg, narrow);
check('halving the plot width moves the pixels but not the data',
  near(px.pts[0][0], geom.xFor(20)) && near(px2.pts[0][0], narrow.xFor(20)) && px.pts[0][0] !== px2.pts[0][0]);
const tall = mkGeom({ priceBot: 200, yFor: p => 200 - (p - LO) / (HI - LO) * 190 });
check('a shorter canvas re-anchors to the same price', near(D.screen(seg, tall).pts[1][1], 200 - (130 - LO) / (HI - LO) * 190));

console.log('\n3 · straight tools');
const rayP = prims('ray', [[20, 100], [40, 110]]);
const ray = polysOf(rayP);
check('a ray is solid between its clicks and ghosted past them',
  ray.length === 2 && !ray[0].dash && ray[1].dash === 'dashed', JSON.stringify(ray.map(p => p.dash || 'solid')));
check('a ray starts at its origin and its ghost runs to the right edge of the tape',
  near(ray[0].pts[0][0], 20) && near(ray[0].pts[1][0], 40) && near(ray[1].pts[1][0], IR));
check('a ray keeps the slope it was drawn with, in both pieces', near(slopeOf(ray[0]), 0.5) && near(slopeOf(ray[1]), 0.5));
check('the ghost is dimmed while the span keeps the trader\'s own colour strength',
  ray[1].alpha < 1 && ray[0].alpha === undefined, ray[1].alpha + ' vs ' + ray[0].alpha);
const backRay = polysOf(prims('ray', [[60, 120], [40, 110]]));
check('a ray dragged backwards runs its ghost left to the first bar',
  near(backRay[1].pts[1][0], -0.5) && backRay[1].pts[0][0] > backRay[1].pts[1][0], JSON.stringify(backRay.map(p => p.pts)));
const ext = polysOf(prims('line', [[20, 100], [40, 110]]));
check('an extended line reaches both edges in three pieces', ext.length === 3 &&
  near(ext[0].pts[0][0], -0.5) && near(ext[2].pts[1][0], IR) && !ext[1].dash, JSON.stringify(ext.map(p => p.dash || 'solid')));
check('an extended line still passes through both anchors',
  near(priceAt(ext[1], 20), 100, 1e-6) && near(priceAt(ext[1], 40), 110, 1e-6));
check('a line drawn right-to-left is extended the same way', (() => {
  const e2 = polysOf(prims('line', [[40, 110], [20, 100]]));
  return e2.length === 3 && near(e2[0].pts[0][0], -0.5) && near(e2[2].pts[1][0], IR);
})(), JSON.stringify(polysOf(prims('line', [[40, 110], [20, 100]])).map(p => p.pts)));
const vert = polysOf(prims('ray', [[30, 100], [30, 120]]));
check('a vertical ray degrades to the segment instead of dividing by zero',
  vert[0] && vert[0].pts.length === 2 && isFinite(vert[0].pts[1][1]) && vert[1].pts.every(q => isFinite(q[0]) && isFinite(q[1])));
const hl = prims('hline', [[44, 118]]);
check('a price level spans the plot at its own price',
  near(hl[0].pts[0][1], 118) && near(hl[0].pts[1][1], 118) && near(hl[0].pts[0][0], -0.5) && near(hl[0].pts[1][0], IR));
check('a price level says its price out loud', hl[1].t === 'text' && hl[1].s === U.fmtPrice(118, 2), JSON.stringify(hl[1]));
const vl = prims('vline', [[44, 118]])[0];
check('a time line carries its bar and the bar\'s own date', vl.t === 'vline' && near(vl.i, 44) && vl.s === U.fmtBarTime(bars[44].t, '1d', 'UTC'), JSON.stringify(vl));
check('a time line maps to the centre of its bar', near(D.screen(vl, geom).x, geom.xFor(44)));

console.log('\n4 · boxes');
const rc = prims('rect', [[20, 100], [60, 130]])[0];
check('a rectangle closes on its four corners', rc.close === true && rc.pts.length === 4 && near(rc.pts[0][0], 20) && near(rc.pts[2][0], 60));
check('a rectangle is a box even dragged right-to-left', (() => {
  const r = prims('rect', [[60, 130], [20, 100]])[0];
  const xs = r.pts.map(q => q[0]);
  return Math.min.apply(null, xs) === 20 && Math.max.apply(null, xs) === 60;
})());
const el = prims('ellipse', [[20, 100], [60, 130]])[0];
const esp = D.screen(el, geom);
check('an ellipse is built from the drag box', el.t === 'ellipse' && near(esp.x0, geom.xFor(20)) && near(esp.x1, geom.xFor(60)) && esp.y0 < esp.y1);

console.log('\n5 · channel, fork, measured move');
const ch = polysOf(prims('channel', [[10, 100], [50, 120], [30, 130]]));
check('a channel is a trendline, its projection, the parallel line and the width measurement', ch.length === 4, ch.length + ' lines');
check('the second channel line runs through the third anchor on the same slope',
  near(ch[2].pts[0][0], 30) && near(ch[2].pts[0][1], 130) && near(slopeOf(ch[2]), slopeOf(ch[0]), 1e-9),
  JSON.stringify(ch.map(p => p.pts)));
check('both channel lines run forward to the last bar', near(ch[1].pts[1][0], IR) && near(ch[2].pts[1][0], IR));
check('the width is shown as a measurement, not a second trendline', ch[3].dash === 'dotted' && ch[3].alpha < 0.6);
const pf = polysOf(prims('pitchfork', [[10, 100], [50, 140], [35, 130]]));
check('the baseline joins the two pivots and is not a forward line',
  pf.some(p => p.pts.length === 2 && near(p.pts[0][0], 10) && near(p.pts[1][0], 50) && p.dash === 'dotted'), JSON.stringify(pf.map(p => p.pts)));
check('the median runs from the midpoint of the pivots through the third anchor',
  pf.some(p => p.pts.length === 3 && near(p.pts[0][0], 30) && near(p.pts[0][1], 120) && near(p.pts[1][0], 35) && near(p.pts[1][1], 130)),
  JSON.stringify(pf.map(p => p.pts)));
check('a fork is three forward lines on one slope plus the baseline',
  pf.filter(p => isFinite(slopeOf(p)) && near(slopeOf(p), 2)).length === 3 && pf.length === 4, pf.map(slopeOf).join(' '));
const mm = prims('mm', [[10, 100], [40, 130], [70, 115]]);
const arrow = mm.filter(p => p.t === 'arrow')[0];
check('a measured move projects the second leg from the first anchor',
  arrow && near(arrow.b[0], 40) && near(arrow.b[1], 85), JSON.stringify(arrow && arrow.b));
check('the target is named in price, next to the arrow',
  txtOf(mm).some(p => /^target /.test(p.s)), JSON.stringify(txtOf(mm).map(p => p.s)));

console.log('\n6 · Fibonacci');
const fibPr = prims('fib', [[10, 100], [70, 150]]);
const fibLines = levelsOf(fibPr);
const labels = txtOf(fibPr).map(p => p.s);
check('a retracement grid carries the seven standard levels', fibLines.length === 7 && labels.some(s => /^61\.8%/ .test(s)), fibLines.length + ' lines');
check('0% sits on the end anchor and 100% on the start', fibLines.some(l => near(l.pts[0][1], 150)) && fibLines.some(l => near(l.pts[0][1], 100)));
check('50% is the midpoint of the swing', fibLines.some(l => near(l.pts[0][1], 125)));
check('the grid spans exactly the swing in bars', fibLines.every(l => near(l.pts[0][0], 10) && near(l.pts[1][0], 70)));
check('the 38.2–61.8 zone is shaded between the two levels that bound it', (() => {
  const zone = fibPr.filter(p => p.fill)[0];
  return !!zone && near(Math.max(zone.pts[0][1], zone.pts[3][1]), 130.9) && near(Math.min(zone.pts[0][1], zone.pts[3][1]), 119.1);
})(), JSON.stringify((fibPr.filter(p => p.fill)[0] || {}).pts));
check('the swing itself is drawn so the grid can be read against it', polysOf(fibPr).some(p => near(p.pts[0][0], 10) && near(p.pts[1][0], 70) && near(p.pts[0][1], 100) && p.dash === 'dotted'));
const fibDown = levelsOf(prims('fib', [[10, 150], [70, 100]]));
check('a decline retraces the mirror image of the advance about the swing midpoint', (() => {
  const mirror = fibLines.map(l => l.pts[0][1]).map(p => 250 - p).sort((a, b) => a - b);
  const dnP = fibDown.map(l => l.pts[0][1]).sort((a, b) => a - b);
  return mirror.length === dnP.length && mirror.every((p, k) => near(p, dnP[k], 1e-9));
})(), 'down=' + fibDown.map(q => q.pts[0][1]).join(' '));
const fxPr = prims('fibext', [[10, 100], [50, 140], [70, 120]]);
const fxLines = levelsOf(fxPr);
check('an extension grid is projected from the swing length applied to the third anchor',
  fxLines.length === 4 && fxLines.some(l => near(l.pts[0][1], 120)) && fxLines.some(l => near(l.pts[0][1], 160 - 40 * 0.618)) &&
  fxLines.some(l => near(l.pts[0][1], 120 - 40 * 0.618)), fxLines.map(l => l.pts[0][1]).join(' '));
check('an extension names 100% and 161.8%', txtOf(fxPr).some(s => /^100%/.test(s.s)) && txtOf(fxPr).some(s => /^161\.8%/.test(s.s)));
check('the extension also draws the leg it measures', polysOf(fxPr).some(p => p.pts.length === 3));
const flatFib = prims('fib', [[10, 120], [70, 120]]);
check('a zero-length swing still paints without producing NaN',
  flatFib.length > 0 && flatFib.every(p => (p.pts || []).every(q => isFinite(q[0]) && isFinite(q[1])) && (!p.i || isFinite(p.i))));

console.log('\n7 · notes and brush');
const nt = D.project(mk('text', [[30, 110]], null, 'result day'), view);
check('a note draws the words that were typed', nt[0].t === 'text' && nt[0].s === 'result day', JSON.stringify(nt[0]));
check('an untitled note announces itself instead of drawing nothing',
  D.project(mk('text', [[30, 110]]), view)[0].s === 'note');
const brushPts = [];
for (let i = 0; i < 30; i++) brushPts.push([10 + i, 100 + Math.sin(i / 3) * 8]);
check('a brush keeps every point of the stroke', prims('brush', brushPts)[0].pts.length === 30);
check('a brush stroke is rounded, not mitred', prims('brush', brushPts)[0].cap === 'round');

console.log('\n8 · degenerate anchors must never throw');
check('identical anchors return primitives that are paintable, not NaN', (() => {
  const sp = D.screen(prims('segment', [[40, 100], [40, 100]])[0], geom);
  return sp && isFinite(sp.pts[0][0]) && isFinite(sp.pts[1][1]);
})());
check('a one-point tool fed two points still draws', prims('hline', [[20, 100], [60, 130]]).length >= 1);
check('an unknown tool paints nothing instead of crashing the frame', D.project(mk('nope', [[1, 2]]), view).length === 0);
check('a tool with no anchors paints nothing', D.project(mk('fib', []), view).length === 0);
check('a brush with one point is still a polyline the painter accepts', prims('brush', [[5, 100]]).length === 1);
/* The three-click tools are only half-placed while the first drag is still under the cursor, and a
   trader aiming the third anchor has to see the two points already committed. */
const TWO = [[20, 100], [60, 130]];
['channel', 'pitchfork', 'fibext', 'mm'].forEach(k => {
  const half = prims(k, TWO);
  check('a two-point ' + k + ' draft paints the line dragged so far instead of vanishing',
    half.length > 0 && half.every(p => !p.pts || p.pts.every(q => isFinite(q[0]) && isFinite(q[1]))),
    JSON.stringify(half.map(p => p.t + ':' + (p.pts || [p.a, p.b]).length)));
  check('a single-point ' + k + ' draft still cannot throw', D.project(mk(k, [TWO[0]]), view).length === 0);
});
check('a two-point channel draft is the projected base line, not a collapsed second line', (() => {
  const h = prims('channel', TWO);
  return h.length === 2 && isFinite(h[1].pts[1][0]) && h[1].pts[1][0] > h[0].pts[1][0];
})(), JSON.stringify(prims('channel', TWO).map(p => p.pts)));

console.log('\n9 · the painter walks every tool');
function fakeCtx() {
  const calls = [];
  const c = { globalAlpha: 1, strokeStyle: '', fillStyle: '', lineWidth: 1, lineJoin: '', lineCap: '', font: '', textAlign: '', textBaseline: '' };
  ['save', 'restore', 'beginPath', 'closePath', 'stroke', 'fill', 'clip', 'rect', 'moveTo', 'lineTo', 'fillText', 'setLineDash', 'ellipse'].forEach(m => {
    c[m] = function () { calls.push(m + (m === 'fillText' ? ':' + arguments[0] : '') + (m === 'lineTo' ? ':' + Math.round(arguments[0]) + ',' + Math.round(arguments[1]) : '')); };
  });
  c.__calls = calls;
  return c;
}
const PAINT_VIEW = { items: null, draft: null, sel: null, style: {}, geom: geom, model: model, dec: 2, interval: '1d', tz: 'UTC', clipBot: PB + 60 };
const paintReport = KINDLIST.map(k => {
  const pts = anchorsFor(k, 5).map((q, i) => [10 + i * 8, 105 + i * 4]);
  const ctx = fakeCtx();
  D.paint(ctx, Object.assign({}, PAINT_VIEW, { items: [Object.assign(mk(k, pts, null, 'note'), { id: 1 })] }));
  return { kind: k, calls: ctx.__calls.filter(c => c === 'stroke' || c === 'fill' || c.indexOf('fillText') === 0).length };
});
check('every tool reaches the canvas', paintReport.every(r => r.calls > 0), JSON.stringify(paintReport.filter(r => !r.calls)));
check('painting clips to the plot so a drawing cannot cover the axis gutter', (() => {
  const ctx = fakeCtx();
  D.paint(ctx, Object.assign({}, PAINT_VIEW, { items: [mk('hline', [[20, 110]])], clipBot: PB }));
  return ctx.__calls.indexOf('clip') > 0 && ctx.__calls.indexOf('save') === 0 && ctx.__calls.lastIndexOf('restore') === ctx.__calls.length - 1;
})());
check('a hidden drawing paints nothing', (() => {
  const ctx = fakeCtx();
  const it = mk('segment', [[20, 100], [60, 130]]);
  it.hidden = true;
  D.paint(ctx, Object.assign({}, PAINT_VIEW, { items: [it], clipBot: PB }));
  return ctx.__calls.indexOf('stroke') < 0;
})());

console.log('\n10 · hit-testing in pixels');
const sp1 = D.screen(prims('segment', [[20, 100], [80, 130]])[0], geom);
check('clicking on a line hits it', D.distPrim(sp1, (sp1.pts[0][0] + sp1.pts[1][0]) / 2, (sp1.pts[0][1] + sp1.pts[1][1]) / 2) <= D.HIT);
check('clicking 30 px away misses it', D.distPrim(sp1, sp1.pts[0][0], sp1.pts[0][1] + 30) > D.HIT);
const spRect = D.screen(prims('rect', [[20, 100], [80, 130]])[0], geom);
const cRect = [(spRect.pts[0][0] + spRect.pts[2][0]) / 2, (spRect.pts[0][1] + spRect.pts[2][1]) / 2];
check('an outline box is missed in the middle and hit on its edge',
  D.distPrim(spRect, cRect[0], cRect[1]) > D.HIT && D.distPrim(spRect, cRect[0], spRect.pts[0][1]) <= D.HIT);
const spV = D.screen(prims('vline', [[44, 118]])[0], geom);
check('a time line is hit by its column alone', D.distPrim(spV, spV.x + 2, geom.priceTop + 5) <= D.HIT && D.distPrim(spV, spV.x + 20, geom.priceTop + 5) > D.HIT);
const spE = D.screen(prims('ellipse', [[20, 100], [80, 130]])[0], geom);
check('an ellipse is hit on its rim', D.distPrim(spE, (spE.x0 + spE.x1) / 2, spE.y0) <= D.HIT + 1);
/* the pointer-facing path, through live state rather than a hand-built primitive */
D.load('HITBOX', '1d');
D.importJson(JSON.stringify({ items: [{ kind: 'rect', pts: [[20, 100], [80, 130]], style: { fill: true } }] }));
const inside = [(geom.xFor(20) + geom.xFor(80)) / 2, (geom.yFor(100) + geom.yFor(130)) / 2];
check('a tinted box is grabbable anywhere inside it, the way it is painted', !!D.hitAt(inside[0], inside[1]));
D.load('HITBOX2', '1d');
D.importJson(JSON.stringify({ items: [{ kind: 'rect', pts: [[20, 100], [80, 130]] }] }));
check('an untinted box is only grabbable on its rim', !D.hitAt(inside[0], inside[1]) && !!D.hitAt(inside[0], geom.yFor(100)));
D.setFlag(D.list()[0].id, 'locked', true);
check('a locked drawing cannot be grabbed by the pointer', !D.hitAt(inside[0], geom.yFor(100)));
D.load('POINTER-RESET', '1d');

console.log('\n11 · the magnet sticks to what the bar actually traded');
D.setSnap(true);
const bar = bars[50];
check('the magnet takes the bar high when the cursor is on it', (() => {
  const q = D.snapTo(50, bar.h, false);
  return q[0] === 50 && near(q[1], bar.h);
})(), JSON.stringify(D.snapTo(50, bar.h, false)));
check('half a bar away it still pins the anchor to the bar', (() => {
  const q = D.snapTo(50.3, bar.h + 0.8, false);
  return q[0] === 50 && near(q[1], bar.h);
})(), JSON.stringify(D.snapTo(50.3, bar.h + 0.8, false)));
check('far from every extreme the cursor keeps its own price', (() => {
  const q = D.snapTo(50, bar.h + 12, false);
  return q[0] === 50 && q[1] === bar.h + 12;
})(), JSON.stringify(D.snapTo(50, bar.h + 12, false)));
check('Alt suppresses the magnet for a deliberate level', (() => {
  const q = D.snapTo(50.4, bar.h, true);
  return near(q[0], 50.4) && near(q[1], bar.h);
})(), JSON.stringify(D.snapTo(50.4, bar.h, true)));
check('with the magnet off the anchor stays fractional', (() => {
  D.setSnap(false);
  const q = D.snapTo(50.4, bar.h, false);
  D.setSnap(true);
  return near(q[0], 50.4) && near(q[1], bar.h);
})());

console.log('\n12 · the pointer state machine');
function drag(kind, from, to, more) {
  D.setTool(kind);
  D.pointer('down', geom.xFor(from[0][0]), geom.yFor(from[0][1]), {});
  D.pointer('move', geom.xFor(to[0][0]), geom.yFor(to[0][1]), {});
  D.pointer('up', geom.xFor(to[0][0]), geom.yFor(to[0][1]), {});
  (more || []).forEach(s => {
    D.pointer('down', geom.xFor(s[0][0]), geom.yFor(s[0][1]), {});
    D.pointer('move', geom.xFor(s[1][0]), geom.yFor(s[1][1]), {});
    D.pointer('up', geom.xFor(s[1][0]), geom.yFor(s[1][1]), {});
  });
  return D.list();
}
let items = drag('segment', [[20, 100]], [[80, 130]]);
check('one drag with the trendline tool makes exactly one two-anchor shape',
  items.length === 1 && items[0].pts.length === 2, JSON.stringify(items.map(i => i.pts)));
check('the anchors land on the bars asked for, magnet included',
  items[0].pts.every(p => isFinite(p[0]) && isFinite(p[1])) && near(items[0].pts[1][0], 80, 1));
check('the tool disarms after a shape lands, like TradingView', D.tool() === null);
check('the committed shape is the selected shape', D.selected() === items[0].id);
items = drag('channel', [[10, 100]], [[50, 120]], [[[30, 130], [30, 130]]]);
check('a three-anchor tool waits for the second drag before committing',
  items.length === 2 && items[1].pts.length === 3, JSON.stringify(items.map(i => i.pts && i.pts.length)));
const brushSamples = [];
for (let k = 1; k <= 4; k++) brushSamples.push([10 + 7.5 * k, 100 + 5 * k]);
D.setTool('brush');
D.pointer('down', geom.xFor(10), geom.yFor(100), {});
brushSamples.forEach(s => D.pointer('move', geom.xFor(s[0]), geom.yFor(s[1]), {}));
D.pointer('up', geom.xFor(40), geom.yFor(120), {});
items = D.list();
check('a brush stroke keeps more than two points', items.length === 3 && items[2].pts.length === 5, JSON.stringify(items.map(i => i.kind + ':' + i.pts.length)));
items = drag('hline', [[44, 118]], [[44, 118]]);
check('a single click with the price-level tool commits one anchor',
  items.length === 4 && items[3].kind === 'hline' && items[3].pts.length === 1, JSON.stringify(items.map(i => i.kind)));
check('a click that goes nowhere with the trendline tool makes no shape', (() => {
  const before = D.count();
  drag('segment', [[30, 110]], [[30, 110]]);
  return D.count() === before;
})());
check('a wasted click leaves the tool armed for the next try', D.tool() === 'segment');
D.setTool(null);
check('Pick hands the mouse back to the selector', D.tool() === null && D.busy() === false);
check('clicking empty space deselects', (() => {
  D.pointer('down', geom.xFor(2), geom.yFor(148), {});
  D.pointer('up', geom.xFor(2), geom.yFor(148), {});
  return D.selected() === null;
})());
items = drag('segment', [[20, 100]], [[80, 130]]);
const last = items[items.length - 1];
const midPx = [(geom.xFor(last.pts[0][0]) + geom.xFor(last.pts[1][0])) / 2, (geom.yFor(last.pts[0][1]) + geom.yFor(last.pts[1][1])) / 2];
D.pointer('down', midPx[0], midPx[1], {});
D.pointer('up', midPx[0], midPx[1], {});
check('clicking a committed shape selects it', D.selected() === last.id);

console.log('\n13 · move, re-anchor, lock, delete, undo');
const target = last;
const ptsBefore = target.pts.map(q => [q[0], q[1]]);
D.select(target.id);
D.pointer('down', geom.xFor(ptsBefore[0][0]), geom.yFor(ptsBefore[0][1]), { alt: true });
D.pointer('move', geom.xFor(ptsBefore[0][0] + 10), geom.yFor(ptsBefore[0][1] + 5), { alt: true });
D.pointer('up', geom.xFor(ptsBefore[0][0] + 10), geom.yFor(ptsBefore[0][1] + 5), { alt: true });
const afterAnchor = D.list().filter(i => i.id === target.id)[0].pts;
check('dragging an anchor moves only that anchor',
  near(afterAnchor[0][0], ptsBefore[0][0] + 10, 1e-6) && near(afterAnchor[0][1], ptsBefore[0][1] + 5, 1e-6) &&
  near(afterAnchor[1][0], ptsBefore[1][0], 1e-6), JSON.stringify(afterAnchor));
const body = D.list().filter(i => i.id === target.id)[0];
const b0 = body.pts.map(q => [q[0], q[1]]);
const midI = (b0[0][0] + b0[1][0]) / 2;
D.pointer('down', geom.xFor(midI), geom.yFor((b0[0][1] + b0[1][1]) / 2), {});
D.pointer('move', geom.xFor(midI + 14), geom.yFor((b0[0][1] + b0[1][1]) / 2), {});
D.pointer('up', geom.xFor(midI + 14), geom.yFor((b0[0][1] + b0[1][1]) / 2), {});
const afterMove = D.list().filter(i => i.id === target.id)[0].pts;
check('grabbing the body and dragging moves every anchor by the same amount',
  near(afterMove[0][0], b0[0][0] + 14, 1e-6) && near(afterMove[1][0], b0[1][0] + 14, 1e-6) &&
  near(afterMove[0][1], b0[0][1], 1e-9), JSON.stringify(afterMove));
check('a whole-shape drag keeps the slope — both anchors shift by the same delta', (() => {
  const s0 = (b0[1][1] - b0[0][1]) / (b0[1][0] - b0[0][0]);
  const s1 = (afterMove[1][1] - afterMove[0][1]) / (afterMove[1][0] - afterMove[0][0]);
  return near(afterMove[1][0] - afterMove[0][0], b0[1][0] - b0[0][0], 1e-9) && near(s1, s0, 1e-9);
})(), JSON.stringify(afterMove));
const n0 = D.count();
D.setFlag(target.id, 'locked', true);
check('a locked shape survives Del and refuses to be removed', D.remove(target.id) === false && D.count() === n0);
D.setFlag(target.id, 'locked', false);
check('unlocking it again lets it be deleted', D.remove(target.id) === true && D.count() === n0 - 1);
check('undo brings the deleted shape back', D.undo() === true && D.count() === n0);
check('redo takes it away again', D.redo() === true && D.count() === n0 - 1);
check('undo all the way back to an empty tape is allowed and then stops', (() => {
  let g = 0;
  while (D.undo() && g < 60) g++;
  return D.count() === 0 && D.undo() === false;
})(), 'count=' + D.count());

console.log('\n14 · persistence keyed to symbol and interval');
D.load('RELIANCE.NS', '1d');
check('a fresh tape starts clean', D.count() === 0);
drag('segment', [[20, 100]], [[80, 130]]);
drag('fib', [[10, 100]], [[70, 150]]);
check('two shapes were drawn onto the tape', D.count() === 2);
const anchorsBefore = D.list().map(i => i.kind + ':' + i.pts.map(q => q.join('/')).join(','));
D.load('TCS.NS', '1d');
check('switching symbol swaps the drawing book out', D.count() === 0);
D.load('RELIANCE.NS', '1d');
check('coming back restores them from localStorage', D.count() === 2, 'count=' + D.count());
check('the restored anchors equal the originals to storage precision', (() => {
  const now = D.list().map(i => i.kind + ':' + i.pts.map(q => q.join('/')).join(','));
  return now.length === anchorsBefore.length && anchorsBefore.every((s, k) => {
    const a = s.split(':')[1].split(',').map(q => q.split('/').map(Number));
    const b = now[k].split(':')[1].split(',').map(q => q.split('/').map(Number));
    return s.split(':')[0] === now[k].split(':')[0] && a.length === b.length &&
      a.every((q, j) => near(q[0], b[j][0], 1e-4) && near(q[1], b[j][1], 1e-4));
  });
})(), D.list().map(i => i.kind + ':' + JSON.stringify(i.pts)).join(' | '));
D.load('RELIANCE.NS', '1h');
check('a different interval of the same symbol starts clean', D.count() === 0);
D.load('RELIANCE.NS', '1d');
check('and the daily book is still there untouched', D.count() === 2);
check('the saved payload is versioned so an old shape book cannot half-load', (() => {
  U.store.set('draw.X.1d', { v: 999, items: [{ k: 'segment', p: [[1, 2], [3, 4]] }] });
  D.load('X', '1d');
  return D.count() === 0;
})());
check('an anchor list with a broken price is dropped whole', (() => {
  U.store.set('draw.Y.1d', { v: D.VER, items: [{ k: 'segment', p: [[1, 2], [3, 'abc']] }] });
  D.load('Y', '1d');
  return D.count() === 0;
})());
check('a shape with more anchors than its tool allows is rejected', (() => {
  U.store.set('draw.Z.1d', { v: D.VER, items: [{ k: 'hline', p: [[1, 2], [3, 4], [5, 6]] }] });
  D.load('Z', '1d');
  return D.count() === 0;
})());
check('a good shape in a corrupt book still loads', (() => {
  U.store.set('draw.W.1d', { v: D.VER, items: [{ k: 'hline', p: [[1, 2]] }, { k: 'squiggle', p: [[1, 2]] }, { k: 'segment', p: [[3, 4], [9, 7]] }] });
  D.load('W', '1d');
  return D.count() === 2 && D.list()[0].kind === 'hline' && D.list()[1].pts.length === 2;
})(), 'count=' + D.count());

console.log('\n15 · import, export and the CSV');
D.load('WIPRO.NS', '1d');
check('garbage is refused with a reason, not a crash', D.importJson('not json at all').ok === false);
check('a JSON file with no items array is refused', D.importJson('{"a":1}').ok === false);
check('an item whose kind is unknown is refused', D.importJson('{"items":[{"kind":"squiggle","pts":[[1,2],[3,4]]}]}').ok === false);
check('a refusal names the problem so the trader can fix the file', /nothing usable/.test(D.importJson('{"items":[{"kind":"squiggle","pts":[[1,2]]}]}').error || ''));
const good = JSON.stringify({ items: [{ kind: 'segment', pts: [[5, 100], [45, 128]], style: { col: '#e34f5c' } }, { kind: 'hline', pts: [[9, 121]] }] });
check('a valid export imports both shapes', D.importJson(good).count === 2);
check('the import keeps the style the file asked for', D.list()[0].style.col === '#e34f5c');
check('exporting then re-importing is lossless in anchors', (() => {
  const a = JSON.parse(D.exportJson());
  D.load('EXPORT-TWICE', '1d');
  D.importJson(JSON.stringify(a));
  return D.count() === 2 && near(D.list()[1].pts[0][1], 121, 1e-6) && D.list()[0].style.col === '#e34f5c';
})());
const csv = D.csv();
check('the CSV header carries the columns a class hand-out needs', /^tool,anchors,from,to,price_low,price_high,bars,read,locked,hidden/.test(csv), csv.split('\n')[0]);
check('one CSV line per drawing', csv.trim().split('\n').length === 3);
check('anchors survive the CSV with enough precision to redraw from', /45\.00@128\.0000/.test(csv), csv.split('\n')[1]);
check('an empty book exports a header-less empty file', (() => { D.load('EMPTY-CSV', '1d'); return D.csv() === ''; })());

console.log('\n16 · the ledger says what a shape means');
D.load('LEDGER', '1d');
D.importJson(JSON.stringify({ items: [
  { kind: 'segment', pts: [[20, 100], [80, 130]] },
  { kind: 'fib', pts: [[10, 100], [70, 150]] },
  { kind: 'rect', pts: [[30, 105], [60, 125]] },
  { kind: 'hline', pts: [[44, 118]] },
  { kind: 'text', pts: [[20, 110]], text: 'budget day' },
  { kind: 'mm', pts: [[10, 100], [40, 130], [70, 115]] },
  { kind: 'vline', pts: [[44, 110]] },
  { kind: 'ray', pts: [[20, 100], [80, 1310.2]] }
] }));
const sums = D.list().map(i => D.summary(i, view));
check('a trendline reports its slope per bar', sums[0].note === 'slope ' + U.fmtPrice(0.5, 2) + ' / bar', sums[0].note);
check('a trendline reports the dates of both ends', /\d{2} \w{3} \d{4}/.test(sums[0].from) && sums[0].from !== sums[0].to, sums[0].from + ' → ' + sums[0].to);
check('a fib reports the swing and the 61.8 level', /swing 50\.00 · 61\.8% at 119\.10/.test(sums[1].note), sums[1].note);
check('a box reports its height in price and width in bars', sums[2].note === '20.00 tall · 30 bars wide', sums[2].note);
check('a price level reports the level', sums[3].note === 'level 118.00', sums[3].note);
check('a note reports its own words', sums[4].note === 'budget day');
check('a measured move reports the target price', sums[5].note === 'target 85.00', sums[5].note);
check('a time line reports the day it stands on', sums[6].note === 'as of ' + U.fmtBarTime(bars[44].t, '1d', 'UTC'), sums[6].note);
check('a steep slope is formatted, not spat out raw', sums[7].note === 'slope ' + U.fmtPrice((1310.2 - 100) / 60, 2) + ' / bar', sums[7].note);
check('the bar span is counted, not guessed', sums[0].bars === 60 && sums[2].bars === 30);
check('every row carries the tool name the strip uses', sums.every((s, k) => s.label === D.KINDS[D.list()[k].kind].label));
check('the price span brackets the anchors', sums[0].lo === '100.00' && sums[0].hi === '130.00', sums[0].lo + '/' + sums[0].hi);

console.log('\n17 · keyboard');
function keyx(k, over) {
  let prevented = false;
  const e = Object.assign({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, target: { tagName: 'BODY' }, preventDefault() { prevented = true; } }, over || {});
  const handled = D.keys(e);
  return { handled: handled, prevented: prevented };
}
D.load('KEYS', '1d');
drag('segment', [[20, 100]], [[80, 130]]);
check('a freshly drawn shape is the selected shape', D.count() === 1 && D.selected() === D.list()[0].id);
check('Delete removes the selected shape and drops the selection',
  keyx('Delete').handled === true && D.count() === 0 && D.selected() === null);
check('Ctrl+Z is claimed, stops the page, and undoes', (() => { const r = keyx('z', { ctrlKey: true }); return r.handled === true && r.prevented && D.count() === 1; })());
check('Ctrl+Y is claimed and redoes', (() => { const r = keyx('y', { ctrlKey: true }); return r.handled === true && r.prevented && D.count() === 0; })());
check('Delete with nothing selected is not claimed', keyx('Delete').handled === false);
D.setTool('rect');
check('Escape drops the armed tool', keyx('Escape').handled === true && D.tool() === null);
check('Escape with nothing armed and nothing selected passes through', keyx('Escape').handled === false);
check('typing is never stolen from an input',
  keyx('Delete', { target: { tagName: 'INPUT' } }).handled === false && keyx('z', { ctrlKey: true, target: { tagName: 'TEXTAREA' } }).handled === false);
check('Cmd+Z is claimed on a Mac exactly as Ctrl+Z is on Windows', (() => { const r = keyx('z', { metaKey: true }); return r.handled === true && r.prevented; })());
check('an unclaimed key passes straight through', keyx('x').handled === false);

console.log('\n18 · style is remembered and applied');
D.load('STYLE', '1d');
D.importJson(JSON.stringify({ items: [{ kind: 'segment', pts: [[10, 100], [60, 140]] }] }));
D.select(D.list()[0].id);
D.applyStyle({ col: '#26b376', w: 2.4, dash: 'dashed', fill: true });
check('a selected shape takes the palette immediately',
  D.list()[0].style.col === '#26b376' && D.list()[0].style.w === 2.4 && D.list()[0].style.dash === 'dashed' && D.list()[0].style.fill === true);
check('the palette also becomes the default for the next shape', D.style().col === '#26b376' && D.style().w === 2.4);
check('the palette survives a reload of the app', U.store.get('drawStyle', null) && U.store.get('drawStyle').col === '#26b376');
check('a dashed style reaches the canvas as a dash pattern', (() => {
  const ctx = fakeCtx();
  const dashes = [];
  ctx.setLineDash = a => { dashes.push(a); };
  D.paint(ctx, Object.assign({}, PAINT_VIEW, { items: D.list(), clipBot: PB }));
  return dashes.some(a => a.length === 2 && a[0] === 6 && a[1] === 4);
})());
check('a filled box paints its own colour at 13% alpha', (() => {
  const it = Object.assign(mk('rect', [[20, 100], [60, 130]], { col: '#26b376', fill: true }), { id: 1 });
  const ctx = fakeCtx();
  let fill = null;
  ctx.fill = function () { fill = this.fillStyle; };
  D.paint(ctx, Object.assign({}, PAINT_VIEW, { items: [it], clipBot: PB }));
  return fill === 'rgba(38,179,118,0.13)';
})());
check('the Fibonacci zone keeps its own gold tint whatever the palette says', (() => {
  const it = Object.assign(mk('fib', [[10, 100], [70, 150]], { col: '#e34f5c' }), { id: 1 });
  const ctx = fakeCtx();
  const fills = [];
  ctx.fill = function () { fills.push(this.fillStyle); };
  D.paint(ctx, Object.assign({}, PAINT_VIEW, { items: [it], clipBot: PB }));
  return fills.indexOf('rgba(242,181,60,.10)') >= 0;
})(), 'fills=' + JSON.stringify((() => { const c = fakeCtx(); const f = []; c.fill = function () { f.push(this.fillStyle); }; D.paint(c, Object.assign({}, PAINT_VIEW, { items: [Object.assign(mk('fib', [[10, 100], [70, 150]], { col: '#e34f5c' }), { id: 1 })], clipBot: PB })); return f; })()));
check('an unfilled shape paints no fill at all', (() => {
  const ctx = fakeCtx();
  let fill = false;
  ctx.fill = () => { fill = true; };
  D.paint(ctx, Object.assign({}, PAINT_VIEW, { items: [Object.assign(mk('segment', [[20, 100], [60, 130]]), { id: 1 })], clipBot: PB }));
  return fill === false;
})());
check('Hide all takes every drawing off the tape but keeps the book', (() => {
  D.setHiddenAll(true);
  const off = D.layer().items.length === 0 && D.list().length === 1;
  D.setHiddenAll(false);
  return off && D.layer().items.length === 1;
})());

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
