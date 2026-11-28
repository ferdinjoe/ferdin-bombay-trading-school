/* Structure Desk — manual drawing tools (trendlines, Fibonacci, boxes, notes, brush).
   Anchors are stored as (bar index, price) and never as pixels: a trendline has to land on the same
   two candles after a window resize, a log-scale flip, a symbol reload or a bar-replay step, and
   pixels belong to the renderer. So every tool is pure geometry in data space — project() — and
   screen() maps those primitives through the layout chart.js hands back. The same mapped primitives
   drive painting and hit-testing, which is what lets the maths be asserted in Node. No build, no deps. */
SD.Draw = (function () {
  'use strict';
  const U = SD.U;
  const $ = U.$, $$ = U.$$;

  // Bumped only when the stored shape changes; payloads from another version are dropped, not migrated.
  const VER = 1;

  const COLORS = ['#4ba3d8', '#26b376', '#e34f5c', '#f2b53c', '#c48fe3', '#d8e2ee'];
  const DASHES = ['solid', 'dotted', 'dashed'];
  const WIDTHS = [1, 1.6, 2.4];
  const FIB = [[0, '0'], [0.236, '23.6'], [0.382, '38.2'], [0.5, '50'], [0.618, '61.8'], [0.786, '78.6'], [1, '100']];
  const FIBX = [[0.618, '61.8'], [1, '100'], [1.618, '161.8'], [2.618, '261.8']];

  const MAGNET = 7;      // px: how close the cursor must be to a bar extreme to stick to it
  const HIT = 6;         // px: click tolerance on a line
  const HANDLE = 8;      // px: grab radius on an anchor of the selected shape
  const MAX_UNDO = 40;
  const BRUSH_MAX = 600; // points: a freehand drag must not turn into a megabyte
  const BRUSH_MIN = 3;   // px: coalesce jitter so brush points stay meaningful
  const I_L = -0.5;      // xFor(-0.5) is the left edge of the plot
  const MONO = '"SFMono-Regular","Cascadia Mono","JetBrains Mono",ui-monospace,Consolas,monospace';

  /* ------------------------------------------------------------------ catalogue */
  const KINDS = {
    segment: { label: 'Trend / segment', ic: 'segment', pts: 2, hint: 'Drag from the first anchor to the last. Shift snaps the slope to 0°, 45° or 90°.' },
    ray: { label: 'Ray', ic: 'ray', pts: 2, hint: 'Drag out from a pivot — the line runs forward only, never behind its origin.' },
    line: { label: 'Extended line', ic: 'xline', pts: 2, hint: 'Drag through two anchors; the line runs to both edges of the tape.' },
    hline: { label: 'Price level', ic: 'hline', pts: 1, hint: 'Click once at the price. The magnet sticks it to the bar under the cursor.' },
    vline: { label: 'Time line', ic: 'vline', pts: 1, hint: 'Click once on the bar worth remembering — an event, a result, a pivot day.' },
    rect: { label: 'Rectangle', ic: 'rect', pts: 2, hint: 'Drag a consolidation box. Fill tints it so the coil reads as a zone.' },
    ellipse: { label: 'Ellipse', ic: 'ellipse', pts: 2, hint: 'Drag the bounding box around the coil.' },
    channel: { label: 'Parallel channel', ic: 'channel', pts: 3, hint: 'Drag the trendline, release, then click the opposite side.' },
    fib: { label: 'Fib retracement', ic: 'fib', pts: 2, hint: 'Drag swing start → swing end. 0% sits on the end anchor, 100% on the start.' },
    fibext: { label: 'Fib extension', ic: 'fibext', pts: 3, hint: 'Swing, swing, then the leg to project from — the grid runs off the third anchor.' },
    pitchfork: { label: 'Pitchfork', ic: 'pitchfork', pts: 3, hint: 'Two pivots set the baseline, the third sets the median line.' },
    mm: { label: 'Measured move', ic: 'mm', pts: 3, hint: 'A→B→C: the B→C leg is repeated from A, and the arrow lands on the target.' },
    arrow: { label: 'Arrow', ic: 'arrow', pts: 2, hint: 'Point from the reason to the level you expect.' },
    text: { label: 'Note', ic: 'text', pts: 1, hint: 'Click, type, Enter. Double-click a note to rewrite it.' },
    brush: { label: 'Brush', ic: 'brush', pts: Infinity, hint: 'Freehand curve — hold the button and drag.' }
  };

  /* ------------------------------------------------------------------ helpers */
  function mid(a, b) { return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; }
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1]]; }
  function add(a, b) { return [a[0] + b[0], a[1] + b[1]]; }
  function iRight(v) { return v.n - 0.5; }
  function rgba(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function price(v, p) { return U.fmtPrice(p, v.dec); }
  // The line through a and b, evaluated at bar iTarget. Null when the line is vertical.
  function rayTo(a, b, iTarget) {
    const di = b[0] - a[0];
    if (Math.abs(di) < 1e-9) return null;
    return [iTarget, a[1] + (b[1] - a[1]) * (iTarget - a[0]) / di];
  }
  function priceAt(a, b, i) {
    const di = b[0] - a[0];
    if (Math.abs(di) < 1e-9) return b[1];
    return a[1] + (b[1] - a[1]) * (i - a[0]) / di;
  }
  // A ray from pt travelling along dir, cut at bar iTarget.
  function dirRay(pt, dir, iTarget) {
    if (Math.abs(dir[0]) < 1e-9) return null;
    return [iTarget, pt[1] + dir[1] * (iTarget - pt[0]) / dir[0]];
  }
  function poly(pts, over) {
    const p = { t: 'poly', pts: pts };
    if (over) Object.assign(p, over);
    return p;
  }
  /* Solid between the anchors, then a ghost of the same line projected forward: the part nobody has
     traded yet must not look like the part that has. */
  function withProjection(v, a, b, over) {
    const i0 = Math.min(a[0], b[0]), i1 = Math.max(a[0], b[0]);
    const out = [poly([[i0, priceAt(a, b, i0)], [i1, priceAt(a, b, i1)]], over)];
    const end = rayTo(a, b, iRight(v));
    if (end && end[0] > i1) out.push(poly([[i1, priceAt(a, b, i1)], end], Object.assign({ alpha: 0.4, dash: 'dashed' }, over || {})));
    return out;
  }

  /* ------------------------------------------------------------------ geometry (data space) */
  const BUILD = {
    segment: (p) => [poly([p[0], p[1]])],

    ray: (p, v) => {
      /* A ray points where it was drawn, so the ghost goes out of the second anchor on that side. The
         span between the two clicks is the tape; everything past it is a forecast and has to look like one. */
      const e = rayTo(p[0], p[1], p[1][0] < p[0][0] ? I_L : iRight(v)) || p[1];
      return [poly([p[0], p[1]]), poly([p[1], e], { alpha: 0.4, dash: 'dashed' })];
    },

    line: (p, v) => {
      const fwd = p[0][0] <= p[1][0] ? [p[0], p[1]] : [p[1], p[0]];
      const l = rayTo(fwd[0], fwd[1], I_L), r = rayTo(fwd[0], fwd[1], iRight(v));
      const out = [];
      if (l) out.push(poly([l, fwd[0]], { alpha: 0.4, dash: 'dashed' }));
      out.push(poly([fwd[0], fwd[1]]));
      if (r) out.push(poly([fwd[1], r], { alpha: 0.4, dash: 'dashed' }));
      return out;
    },

    hline: (p, v) => [
      poly([[I_L, p[0][1]], [iRight(v), p[0][1]]]),
      { t: 'text', at: [I_L, p[0][1]], s: price(v, p[0][1]), dx: 5, dy: -8, align: 'left' }
    ],

    vline: (p, v) => {
      const b = barAt(v, p[0][0]);
      return [{ t: 'vline', i: p[0][0], s: b ? U.fmtBarTime(b.t, v.interval, v.tz) : 'bar ' + Math.round(p[0][0]) }];
    },

    rect: (p) => {
      const a = p[0], b = p[1];
      return [poly([[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]], { close: true })];
    },

    ellipse: (p) => [{ t: 'ellipse', a: p[0], b: p[1] }],

    channel: (p, v) => {
      /* A three-anchor tool only carries two points while its first drag is still under the cursor.
         Showing the line dragged so far is what makes click-click-click placement aimable. */
      if (p.length < 3) return p.length < 2 ? [] : withProjection(v, p[0], p[1]);
      const out = withProjection(v, p[0], p[1]);
      const d = sub(p[1], p[0]);
      const e = dirRay(p[2], d, iRight(v));
      out.push(poly([p[2], e || add(p[2], d)]));
      out.push(poly([p[1], p[2]], { alpha: 0.45, dash: 'dotted' }));   // the width, said as a measurement
      return out;
    },

    fib: (p, v) => fibGrid(v, p[0], p[1], FIB, true),

    fibext: (p, v) => p.length < 3
      ? (p.length < 2 ? [] : [poly([p[0], p[1]])])
      : [poly([p[0], p[1], p[2]], { alpha: 0.45, dash: 'dotted' })]
        .concat(fibGrid(v, p[2], add(p[2], sub(p[1], p[0])), FIBX, false)),

    pitchfork: (p, v) => {
      if (p.length < 3) return p.length < 2 ? [] : [poly([p[0], p[1]])];
      const m = mid(p[0], p[1]);
      const d = sub(p[2], m);
      const out = [poly([p[0], p[1]], { alpha: 0.45, dash: 'dotted' })];            // baseline
      const med = dirRay(m, d, iRight(v));
      out.push(poly(med ? [m, p[2], med] : [m, p[2]]));                              // median line
      [p[0], p[1]].forEach(o => {                                                    // the two tines
        const e = dirRay(o, d, iRight(v));
        if (e) out.push(poly([o, e], { alpha: 0.75 }));
      });
      return out;
    },

    mm: (p, v) => {
      if (p.length < 3) return p.length < 2 ? [] : [poly([p[0], p[1]])];
      const target = add(p[0], sub(p[2], p[1]));
      return [
        poly([p[0], p[1], p[2]], { alpha: 0.5, dash: 'dashed' }),
        poly([p[2], target], { alpha: 0.35, dash: 'dotted' }),
        { t: 'arrow', a: p[0], b: target },
        { t: 'text', at: target, s: 'target ' + price(v, target[1]), dx: 6, dy: -9, align: 'left' }
      ];
    },

    arrow: (p) => [{ t: 'arrow', a: p[0], b: p[1] }],

    text: (p, v, item) => [{ t: 'text', at: p[0], s: item.text || 'note', align: 'left', dy: -7, size: 12 }],

    brush: (p) => [poly(p, { cap: 'round' })]
  };

  /* 0% sits on the end anchor and 100% on the start, so dragging swing-low → swing-high puts a full
     retracement back on the low — the reading the class hand-outs use. */
  function fibGrid(v, a, b, levels, zone) {
    const i0 = Math.min(a[0], b[0]), i1 = Math.max(a[0], b[0]);
    const out = [];
    if (zone) {
      const p382 = b[1] + (a[1] - b[1]) * 0.382, p618 = b[1] + (a[1] - b[1]) * 0.618;
      out.push(poly([[i0, p382], [i1, p382], [i1, p618], [i0, p618]], { close: true, fill: 'gold', w: 0 }));
    }
    for (const L of levels) {
      const y = b[1] + (a[1] - b[1]) * L[0];
      out.push(poly([[i0, y], [i1, y]], { alpha: 0.9 }));
      out.push({ t: 'text', at: [i1, y], s: L[1] + '% · ' + price(v, y), dx: 5, dy: -6, align: 'left', alpha: 0.8 });
    }
    out.push(poly([a, b], { alpha: 0.3, dash: 'dotted' }));            // the swing itself, for reading against the grid
    return out;
  }

  function barAt(v, i) {
    if (!v.model || !v.model.bars) return null;
    const k = Math.round(i);
    if (k < 0 || k >= v.model.bars.length) return null;
    return v.model.bars[k];
  }

  function project(item, v) {
    const fn = BUILD[item.kind];
    if (!fn || !item.pts || !item.pts.length) return [];
    try { return (fn(item.pts.map(q => [q[0], q[1]]), v, item) || []).filter(pr => pr && pr.t); }
    catch (e) { return []; }        // a degenerate anchor pair must never take the chart down
  }

  /* ------------------------------------------------------------------ screen space */
  function screen(pr, g) {
    const X = i => g.xFor(i), Y = p => g.yFor(p);
    switch (pr.t) {
      case 'poly': return { t: 'poly', pts: pr.pts.map(q => [X(q[0]), Y(q[1])]), close: !!pr.close, fill: pr.fill, col: pr.col, w: pr.w, dash: pr.dash, alpha: pr.alpha, cap: pr.cap };
      case 'vline': return { t: 'vline', x: X(pr.i), y0: g.priceTop, y1: g.plotBot, s: pr.s, col: pr.col, w: pr.w, dash: pr.dash, alpha: pr.alpha };
      case 'ellipse': return { t: 'ellipse', x0: Math.min(X(pr.a[0]), X(pr.b[0])), x1: Math.max(X(pr.a[0]), X(pr.b[0])), y0: Math.min(Y(pr.a[1]), Y(pr.b[1])), y1: Math.max(Y(pr.a[1]), Y(pr.b[1])), fill: pr.fill, col: pr.col, w: pr.w, dash: pr.dash, alpha: pr.alpha };
      case 'text': return { t: 'text', x: X(pr.at[0]) + (pr.dx || 0), y: Y(pr.at[1]) + (pr.dy || 0), s: pr.s, align: pr.align || 'left', size: pr.size || 10, col: pr.col, alpha: pr.alpha };
      case 'arrow': {
        const ax = X(pr.a[0]), ay = Y(pr.a[1]), bx = X(pr.b[0]), by = Y(pr.b[1]);
        const ang = Math.atan2(by - ay, bx - ax);
        const len = Math.min(11, Math.max(4, Math.hypot(bx - ax, by - ay) * 0.35));
        return { t: 'poly', col: pr.col, w: pr.w, dash: pr.dash, alpha: pr.alpha, close: false, cap: 'round',
          pts: [[ax, ay], [bx, by], [bx - len * Math.cos(ang - 0.42), by - len * Math.sin(ang - 0.42)], [bx, by], [bx - len * Math.cos(ang + 0.42), by - len * Math.sin(ang + 0.42)]] };
      }
      default: return null;
    }
  }

  // Style lives on the item; a primitive only overrides what the tool needs to say for itself.
  function styleOf(item, pr) {
    const s = item.style || {};
    return {
      col: pr.col || s.col || COLORS[0],
      w: pr.w === undefined ? (s.w === undefined ? 1.6 : s.w) : pr.w,
      dash: pr.dash || s.dash || 'solid',
      alpha: pr.alpha === undefined ? (s.alpha === undefined ? 1 : s.alpha) : pr.alpha,
      fill: pr.fill || (s.fill ? rgba(s.col || COLORS[0], 0.13) : null)
    };
  }
  function dashArr(kind) { return kind === 'dotted' ? [2, 3] : kind === 'dashed' ? [6, 4] : []; }

  /* ------------------------------------------------------------------ painting */
  function paint(ctx, v) {
    const g = v.geom;
    if (!g || !g.xFor) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(g.padL, g.priceTop, g.plotW, (v.clipBot || g.priceBot) - g.priceTop);
    ctx.clip();
    for (const it of (v.items || [])) {
      if (it.hidden) continue;
      drawItem(ctx, it, v, g, it.id === v.sel);
    }
    if (v.draft && v.draft.kind) {
      const ghost = { id: '~', kind: v.draft.kind, pts: v.draft.pts, style: v.draft.style || v.style, text: v.draft.text };
      drawItem(ctx, ghost, v, g, false);
      const last = ghost.pts[ghost.pts.length - 1];
      if (last) handle(ctx, g.xFor(last[0]), g.yFor(last[1]), true);
    }
    const sel = (v.items || []).filter(i => i.id === v.sel)[0];
    if (sel && !sel.hidden && !sel.locked) for (const q of sel.pts) handle(ctx, g.xFor(q[0]), g.yFor(q[1]), false);
    ctx.restore();
  }

  function drawItem(ctx, item, v, g, selected) {
    const view = viewOf(v);
    const prims = project(item, view);
    for (const pr of prims) {
      const sp = screen(pr, g);
      if (!sp) continue;
      const st = styleOf(item, pr);
      ctx.save();
      ctx.globalAlpha = selected ? Math.min(1, st.alpha + 0.15) : st.alpha;
      ctx.strokeStyle = st.col;
      ctx.fillStyle = st.col;
      ctx.lineWidth = st.w;
      ctx.setLineDash(dashArr(st.dash));
      ctx.lineJoin = 'round';
      ctx.lineCap = sp.cap || 'butt';
      if (sp.t === 'poly') {
        // st.w and st.fill are the single source of truth: a plain shape carries its width in the
        // item's style, and only the tool's own zone (gold) or the trader's Fill toggle paints a fill.
        if (st.w > 0 || st.fill) {
          ctx.beginPath();
          sp.pts.forEach((q, k) => { k ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); });
          if (sp.close) ctx.closePath();
          if (st.fill) { ctx.fillStyle = st.fill === 'gold' ? 'rgba(242,181,60,.10)' : st.fill; ctx.fill(); ctx.fillStyle = st.col; }
          if (st.w > 0) ctx.stroke();
        }
      } else if (sp.t === 'vline') {
        ctx.beginPath(); ctx.moveTo(Math.round(sp.x) + .5, sp.y0); ctx.lineTo(Math.round(sp.x) + .5, sp.y1); ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = '9px ' + MONO; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(sp.s, Math.min(sp.x + 4, g.padL + g.plotW - 64), g.priceTop + 7);
      } else if (sp.t === 'ellipse') {
        ctx.beginPath();
        ctx.ellipse((sp.x0 + sp.x1) / 2, (sp.y0 + sp.y1) / 2, Math.abs(sp.x1 - sp.x0) / 2, Math.abs(sp.y1 - sp.y0) / 2, 0, 0, Math.PI * 2);
        if (st.fill) { ctx.fillStyle = st.fill; ctx.fill(); }
        ctx.stroke();
      } else if (sp.t === 'text') {
        ctx.setLineDash([]);
        ctx.font = (sp.size || 10) + 'px ' + MONO;
        ctx.textAlign = sp.align; ctx.textBaseline = 'middle';
        ctx.fillText(sp.s, sp.x, sp.y);
      }
      ctx.restore();
    }
  }

  function handle(ctx, x, y, ghost) {
    ctx.save();
    ctx.setLineDash([]);
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = ghost ? '#f2b53c' : '#d8e2ee';
    ctx.fillStyle = ghost ? 'rgba(242,181,60,.35)' : '#141b26';
    const r = 3.6;
    ctx.beginPath(); ctx.rect(x - r, y - r, r * 2, r * 2); ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  /* ------------------------------------------------------------------ hit-testing (px space) */
  function d2seg(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    if (!len) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / len;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }
  function distPrim(sp, x, y) {
    if (!sp) return Infinity;
    if (sp.t === 'poly') {
      let d = Infinity;
      const n = sp.pts.length;
      for (let i = 1; i < n; i++) d = Math.min(d, d2seg(x, y, sp.pts[i - 1][0], sp.pts[i - 1][1], sp.pts[i][0], sp.pts[i][1]));
      if (sp.close && n > 2) d = Math.min(d, d2seg(x, y, sp.pts[n - 1][0], sp.pts[n - 1][1], sp.pts[0][0], sp.pts[0][1]));
      if (d <= HIT) return d;
      if (sp.fill) return insidePoly(sp, x, y) ? 1 : d;
      return d;
    }
    if (sp.t === 'vline') return Math.abs(sp.x - x);
    if (sp.t === 'ellipse') {
      const cx = (sp.x0 + sp.x1) / 2, cy = (sp.y0 + sp.y1) / 2, rx = Math.abs(sp.x1 - sp.x0) / 2, ry = Math.abs(sp.y1 - sp.y0) / 2;
      let d = Infinity, prev = null;
      for (let k = 0; k <= 32; k++) {
        const a = k / 32 * Math.PI * 2, q = [cx + rx * Math.cos(a), cy + ry * Math.sin(a)];
        if (prev) d = Math.min(d, d2seg(x, y, prev[0], prev[1], q[0], q[1]));
        prev = q;
      }
      if (d <= HIT) return d;
      if (sp.fill && rx > 0 && ry > 0 && Math.pow((x - cx) / rx, 2) + Math.pow((y - cy) / ry, 2) <= 1) return 1;
      return d;
    }
    if (sp.t === 'text') {
      const w = String(sp.s).length * (sp.size || 10) * 0.62;
      const x0 = sp.align === 'right' ? sp.x - w : sp.align === 'center' ? sp.x - w / 2 : sp.x;
      return (x >= x0 - 3 && x <= x0 + w + 3 && y >= sp.y - (sp.size || 10) - 2 && y <= sp.y + (sp.size || 10) + 2) ? 1 : Infinity;
    }
    return Infinity;
  }
  function insidePoly(sp, x, y) {
    let inside = false;
    for (let i = 0, j = sp.pts.length - 1; i < sp.pts.length; j = i++) {
      const xi = sp.pts[i][0], yi = sp.pts[i][1], xj = sp.pts[j][0], yj = sp.pts[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  /* ------------------------------------------------------------------ state */
  let st = {
    key: '', items: [], seq: 1, sel: null,
    tool: null, draft: null, editing: null, drag: null,
    style: { col: COLORS[0], w: 1.6, dash: 'solid', fill: false },
    snap: true, hiddenAll: false, undo: [], redo: [], noView: false,
    geom: null, model: null, dec: 2, interval: '1d', tz: 'UTC',
    bridge: null
  };

  function viewOf(v) {
    return { n: v.geom ? v.geom.n : (v.n || 1), dec: v.dec, model: v.model, interval: v.interval, tz: v.tz };
  }
  function selfView() {
    return st.geom ? { n: st.geom.n, dec: st.dec, model: st.model, interval: st.interval, tz: st.tz } : null;
  }
  function clone(it) {
    return { id: it.id, kind: it.kind, pts: it.pts.map(q => [q[0], q[1]]), style: Object.assign({}, it.style), text: it.text, locked: !!it.locked, hidden: !!it.hidden };
  }
  function snapshot() { return st.items.map(clone); }
  function pushUndo(snap) {
    st.undo.push(snap || snapshot());
    if (st.undo.length > MAX_UNDO) st.undo.shift();
    st.redo.length = 0;
  }
  function find(id) { return st.items.filter(i => i.id === id)[0] || null; }
  function make(kind, pts, style) {
    return { id: st.seq++, kind: kind, pts: pts, style: Object.assign({}, style || st.style), text: kind === 'text' ? '' : undefined, locked: false, hidden: false };
  }

  /* ------------------------------------------------------------------ magnet + pointer */
  function snapTo(i, p, alt) {
    const g = st.geom;
    if (!g || alt || !st.snap || !st.model || !st.model.bars) return [i, p];
    const k = U.clamp(Math.round(i), 0, st.model.bars.length - 1);
    const b = st.model.bars[k];
    if (!b) return [i, p];
    const yp = g.yFor(p), xp = g.xFor(i);
    let best = null;
    for (const q of [[k, b.h], [k, b.l], [k, b.o], [k, b.c]]) {
      const d = Math.hypot(g.xFor(q[0]) - xp, g.yFor(q[1]) - yp);
      if (!best || d < best.d) best = { d: d, q: q };
    }
    if (!best) return [i, p];
    const dy = Math.abs(g.yFor(best.q[1]) - yp), dx = Math.abs(g.xFor(best.q[0]) - xp);
    if (dy > MAGNET || dx > MAGNET) return [i, p];
    return best.q;
  }
  function toData(x, y, alt) {
    const g = st.geom;
    if (!g) return null;
    return snapTo(g.iFor(x), g.pFor(y), alt);
  }
  function hitAt(x, y) {
    const g = st.geom, v = selfView();
    if (!g || !v) return null;
    for (let i = st.items.length - 1; i >= 0; i--) {
      const it = st.items[i];
      if (it.hidden || it.locked) continue;
      for (const pr of project(it, v)) {
        const sp = screen(pr, g);
        // styleOf is what makes a tinted shape a target anywhere inside it, exactly as it is painted.
        if (sp && distPrim(Object.assign(sp, { fill: sp.fill || styleOf(it, pr).fill }), x, y) <= HIT) return it;
      }
    }
    return null;
  }
  function handleAt(x, y) {
    const g = st.geom;
    const sel = find(st.sel);
    if (!g || !sel || sel.hidden || sel.locked) return null;
    for (let k = 0; k < sel.pts.length; k++) {
      if (Math.hypot(g.xFor(sel.pts[k][0]) - x, g.yFor(sel.pts[k][1]) - y) <= HANDLE) return { id: sel.id, k: k };
    }
    return null;
  }

  /* One entry point for the mouse: ui.js converts the event to canvas pixels and lets this module own
     the state machine. The return value is the CSS cursor, so nothing has to be guessed from the DOM. */
  function pointer(ev, x, y, mods) {
    const g = st.geom;
    if (!g || !st.model) return 'default';
    mods = mods || {};

    if (ev === 'down') {
      if (st.editing) finishEdit();
      const pt = toData(x, y, mods.alt);
      if (!pt) return 'default';
      if (st.tool) {
        const d = st.draft;
        if (d && d.kind === st.tool) d.pts[d.pts.length - 1] = pt;   // re-position the live anchor
        else st.draft = newDraft(st.tool, pt);
        st.drag = { mode: 'draw' };
        sync();
        return 'crosshair';
      }
      const h = handleAt(x, y);
      if (h) { st.drag = { mode: 'anchor', id: h.id, k: h.k, before: snapshot() }; sync(); return 'grabbing'; }
      const it = hitAt(x, y);
      if (it) {
        st.sel = it.id;
        st.drag = { mode: 'move', id: it.id, last: [g.iFor(x), g.pFor(y)], before: snapshot() };
        sync();
        return 'grabbing';
      }
      if (st.sel) { st.sel = null; sync(); }
      return 'default';
    }

    if (ev === 'move') {
      const d = st.draft;
      if (d) {
        let pt = toData(x, y, mods.alt) || [g.iFor(x), g.pFor(y)];
        if (d.kind === 'brush') {
          const l = d.pts[d.pts.length - 1];
          if (Math.hypot(g.xFor(pt[0]) - g.xFor(l[0]), g.yFor(pt[1]) - g.yFor(l[1])) >= BRUSH_MIN && d.pts.length < BRUSH_MAX) d.pts.push(pt);
        } else {
          if (mods.shift && d.pts.length > 1) pt = angleSnap(d.pts[d.pts.length - 2], pt);
          d.pts[d.pts.length - 1] = pt;                 // the live anchor follows the cursor
        }
        sync(true);
        return 'crosshair';
      }
      const dr = st.drag;
      if (dr && dr.mode === 'anchor') {
        const it = find(dr.id), pt = toData(x, y, mods.alt);
        if (it && pt && !it.locked) { it.pts[dr.k] = pt; sync(true); }
        return 'grabbing';
      }
      if (dr && dr.mode === 'move') {
        const it = find(dr.id);
        if (it && !it.locked) {
          const cur = [g.iFor(x), g.pFor(y)];
          const di = cur[0] - dr.last[0], dp = cur[1] - dr.last[1];
          it.pts = it.pts.map(q => [q[0] + di, q[1] + dp]);
          dr.last = cur;
          sync(true);
        }
        return 'grabbing';
      }
      return st.tool ? 'crosshair' : (handleAt(x, y) || hitAt(x, y) ? 'grab' : 'default');
    }

    if (ev === 'up') {
      const dr = st.drag;
      st.drag = null;
      if (st.draft && dr && dr.mode === 'draw') { finishDraft(); return cursor(); }
      if (dr && (dr.mode === 'anchor' || dr.mode === 'move')) {
        if (dr.before) { pushUndo(dr.before); save(); }
        sync();
        return cursor();
      }
      sync();
      return cursor();
    }

    if (ev === 'leave') { st.drag = null; sync(); return cursor(); }
    return 'default';
  }

  /* A draft always carries one live anchor at the end — the point still under the cursor. Releasing
     short of the tool's anchor count turns the live point into a placed one and starts a new live
     point, which is how the three-click tools (channel, fib extension, fork, measured move) chain
     drags into one shape. */
  function newDraft(kind, pt) {
    const need = KINDS[kind].pts;
    const pts = need === 1 || kind === 'brush' ? [pt] : [pt, pt];
    return { kind: kind, pts: pts, style: Object.assign({}, st.style), text: '', waiting: false };
  }
  function tiny(pts, g) {
    if (pts.length < 2) return false;                     // a one-anchor tool is never a mistake
    for (let k = 1; k < pts.length; k++) {
      if (Math.hypot(g.xFor(pts[k][0]) - g.xFor(pts[k - 1][0]), g.yFor(pts[k][1]) - g.yFor(pts[k - 1][1])) >= 2) return false;
    }
    return true;
  }
  function finishDraft() {
    const d = st.draft;
    const need = KINDS[d.kind].pts;
    if (tiny(d.pts, st.geom)) {
      if (d.kind !== 'brush' && need > 2 && d.pts.length === 2) { d.waiting = true; sync(); return; }   // click-click-click placement
      st.draft = null; sync(); return;
    }
    if (d.kind === 'brush') {
      if (d.pts.length < 2) { st.draft = null; sync(); return; }   // a click is not a stroke
    } else if (d.pts.length < need) {
      d.pts.push(d.pts[d.pts.length - 1]);                  // place it, open the next live anchor
      d.waiting = true;
      sync();
      return;
    }
    pushUndo();
    const item = make(d.kind, d.pts.map(q => [q[0], q[1]]), d.style);
    st.items.push(item);
    st.draft = null;
    st.sel = item.id;
    st.tool = null;                        // like TradingView: one shape per click on the tool
    if (item.kind === 'text') st.editing = item.id;
    commit();
  }

  function angleSnap(from, to) {
    const dx = to[0] - from[0], dy = to[1] - from[1];
    if (!dx && !dy) return to;
    const step = Math.PI / 4;
    const ang = Math.round(Math.atan2(dy, dx) / step) * step;
    const len = Math.hypot(dx, dy);
    return [from[0] + len * Math.cos(ang), from[1] + len * Math.sin(ang)];
  }

  function cursor() { return st.tool ? 'crosshair' : find(st.sel) ? 'grab' : 'default'; }
  function commit() { save(); sync(); }

  /* ------------------------------------------------------------------ mutations */
  function remove(id) {
    const it = find(id);
    if (!it || it.locked) return false;
    pushUndo();
    st.items = st.items.filter(i => i.id !== id);
    if (st.sel === id) st.sel = null;
    if (st.editing === id) st.editing = null;
    commit();
    return true;
  }
  function setFlag(id, name, val) {
    const it = find(id);
    if (!it) return;
    pushUndo();
    it[name] = !!val;
    if (it.hidden && st.sel === id) st.sel = null;
    commit();
  }
  function clearAll() {
    if (!st.items.length) return;
    pushUndo();
    st.items = [];
    st.sel = null;
    st.draft = null;
    commit();
  }
  function undo() {
    if (!st.undo.length) return false;
    st.redo.push(snapshot());
    st.items = st.undo.pop();
    st.sel = null; st.draft = null; st.editing = null;
    commit();
    return true;
  }
  function redo() {
    if (!st.redo.length) return false;
    st.undo.push(snapshot());
    st.items = st.redo.pop();
    st.sel = null; st.draft = null;
    commit();
    return true;
  }
  function applyStyle(patch) {
    Object.assign(st.style, patch);
    U.store.set('drawStyle', st.style);
    const sel = find(st.sel);
    if (sel) { pushUndo(); sel.style = Object.assign({}, sel.style, patch); commit(); }
    else if (st.draft) { st.draft.style = Object.assign({}, st.draft.style, patch); sync(); }
    else sync();
  }
  // Double-click is the only way back into a note, and it must not fire for shapes that have no text.
  function editHit(x, y) {
    const it = hitAt(x, y);
    if (!it || it.kind !== 'text' || it.locked) return false;
    st.sel = it.id;
    st.tool = null;
    st.editing = it.id;
    sync();
    return true;
  }
  function editBox() {    const it = st.editing ? find(st.editing) : null;
    if (!it || !st.geom) return null;
    return { id: it.id, x: st.geom.xFor(it.pts[0][0]), y: st.geom.yFor(it.pts[0][1]), value: it.text || '' };
  }
  function typedText() {
    const inp = $('#drawTextIn');
    return inp ? String(inp.value || '').trim().slice(0, 120) : '';
  }
  function finishEdit() {
    const it = st.editing ? find(st.editing) : null;
    st.editing = null;
    if (!it) { sync(); return; }
    pushUndo();
    const s = typedText();
    if (!s) st.items = st.items.filter(i => i.id !== it.id);   // a note with no words is not a drawing
    else it.text = s;
    commit();
  }
  function cancelEdit() {
    const it = st.editing ? find(st.editing) : null;
    st.editing = null;
    if (it && !it.text) st.items = st.items.filter(i => i.id !== it.id);
    commit();
  }
  function cancelDraft() {
    const had = !!st.draft || !!st.tool || !!st.editing;
    if (st.editing) cancelEdit();
    st.draft = null; st.tool = null; st.drag = null;
    if (had) sync();
    return had;
  }

  /* ------------------------------------------------------------------ persistence */
  function save() {
    if (!st.key) return;
    U.store.set(st.key, {
      v: VER,
      items: st.items.map(it => ({
        k: it.kind, p: it.pts.map(q => [U.round(q[0], 3), U.round(q[1], 6)]),
        s: it.style, t: it.text, L: it.locked ? 1 : 0, H: it.hidden ? 1 : 0
      }))
    });
  }
  function read(key) {
    const raw = U.store.get(key, null);
    if (!raw || raw.v !== VER || !Array.isArray(raw.items)) return [];
    const out = [];
    for (const r of raw.items) {
      if (!KINDS[r.k] || !Array.isArray(r.p) || !r.p.length) continue;
      const pts = [];
      let ok = true;
      for (const q of r.p) {
        if (!Array.isArray(q) || !isFinite(q[0]) || !isFinite(q[1])) { ok = false; break; }
        pts.push([+q[0], +q[1]]);
      }
      if (!ok) continue;                                   // a half-corrupt anchor list is dropped whole
      if (r.k !== 'brush' && pts.length > KINDS[r.k].pts) continue;
      out.push({ id: 0, kind: r.k, pts: pts, style: Object.assign({ col: COLORS[0], w: 1.6, dash: 'solid', fill: false }, r.s || {}), text: typeof r.t === 'string' ? r.t : undefined, locked: !!r.L, hidden: !!r.H });
    }
    return out;
  }
  function load(symbol, interval) {
    const key = 'draw.' + symbol + '.' + interval;
    if (key === st.key) return;
    st.key = key;
    st.items = read(key);
    st.seq = 1;
    st.items.forEach(it => { it.id = st.seq++; });
    st.sel = null; st.draft = null; st.editing = null; st.drag = null;
    st.undo.length = 0; st.redo.length = 0;
    sync();
  }
  function exportJson() {
    return JSON.stringify({
      app: 'structure-desk-drawings', v: VER, key: st.key,
      items: st.items.map(it => ({ kind: it.kind, pts: it.pts, style: it.style, text: it.text, locked: !!it.locked, hidden: !!it.hidden }))
    }, null, 2);
  }
  function usable(r) {
    if (!r || !KINDS[r.kind] || !Array.isArray(r.pts) || !r.pts.length) return null;
    if (r.kind !== 'brush' && r.pts.length > KINDS[r.kind].pts) return null;
    const pts = [];
    for (const q of r.pts) {
      if (!Array.isArray(q) || !isFinite(q[0]) || !isFinite(q[1])) return null;
      pts.push([+q[0], +q[1]]);
    }
    return { id: 0, kind: r.kind, pts: pts, style: Object.assign({ col: COLORS[0], w: 1.6, dash: 'solid', fill: false }, r.style || {}), text: typeof r.text === 'string' ? r.text : undefined, locked: !!r.locked, hidden: !!r.hidden };
  }
  function importJson(text) {
    let data;
    try { data = JSON.parse(text); } catch (e) { return { ok: false, error: 'not JSON — ' + e.message }; }
    const arr = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : null);
    if (!arr) return { ok: false, error: 'no items array in that file' };
    const items = arr.map(usable).filter(Boolean);
    if (!items.length) return { ok: false, error: 'nothing usable in that file' };
    pushUndo();
    items.forEach(it => { it.id = st.seq++; });
    st.items = st.items.concat(items);
    st.sel = null;
    commit();
    return { ok: true, count: items.length };
  }

  /* ------------------------------------------------------------------ ledger rows */
  function summary(item, v) {
    const k = KINDS[item.kind];
    const pts = item.pts;
    let i0 = Infinity, i1 = -Infinity, p0 = Infinity, p1 = -Infinity;
    for (const q of pts) {
      i0 = Math.min(i0, q[0]); i1 = Math.max(i1, q[0]);
      p0 = Math.min(p0, q[1]); p1 = Math.max(p1, q[1]);
    }
    const t = i => {
      const b = v && v.model ? barAt(v, i) : null;
      return b ? U.fmtBarTime(b.t, v.interval, v.tz) : 'bar ' + Math.round(i);
    };
    const pr = p => (v ? price(v, p) : String(p));
    let note = '';
    if (item.kind === 'fib' && pts.length >= 2) {
      note = 'swing ' + pr(Math.abs(pts[0][1] - pts[1][1])) + ' · 61.8% at ' + pr(pts[1][1] + (pts[0][1] - pts[1][1]) * 0.618);
    } else if (item.kind === 'fibext' && pts.length >= 3) {
      note = '100% at ' + pr(pts[2][1] + (pts[1][1] - pts[0][1]));
    } else if (item.kind === 'mm' && pts.length >= 3) {
      note = 'target ' + pr(pts[0][1] + (pts[2][1] - pts[1][1]));
    } else if (item.kind === 'channel' && pts.length >= 3) {
      note = 'width ' + pr(Math.abs(pts[2][1] - priceAt(pts[0], pts[1], pts[2][0])));
    } else if (item.kind === 'pitchfork' && pts.length >= 3) {
      note = 'median from ' + pr(mid(pts[0], pts[1])[1]) + ' to ' + pr(pts[2][1]);
    } else if (item.kind === 'segment' || item.kind === 'ray' || item.kind === 'line' || item.kind === 'arrow') {
      const di = pts[1][0] - pts[0][0];
      note = di ? 'slope ' + pr((pts[1][1] - pts[0][1]) / di) + ' / bar' : 'vertical';
    } else if (item.kind === 'rect' || item.kind === 'ellipse') {
      note = pr(p1 - p0) + ' tall · ' + Math.round(i1 - i0) + ' bars wide';
    } else if (item.kind === 'text') {
      note = item.text || '(empty note)';
    } else if (item.kind === 'brush') {
      note = pts.length + ' points';
    } else if (item.kind === 'hline') {
      note = 'level ' + pr(pts[0][1]);
    } else if (item.kind === 'vline') {
      note = 'as of ' + t(pts[0][0]);
    }
    return { kind: item.kind, label: (k ? k.label : item.kind), from: t(i0), to: t(i1), lo: pr(p0), hi: pr(p1), bars: Math.max(0, Math.round(i1 - i0)), note: note, anchors: pts.length, locked: !!item.locked, hidden: !!item.hidden, id: item.id, col: (item.style || {}).col || COLORS[0] };
  }

  /* ------------------------------------------------------------------ view: tool strip, palette, ledger */
  function init(bridge) {
    st.bridge = bridge || {};
    st.style = Object.assign({ col: COLORS[0], w: 1.6, dash: 'solid', fill: false }, U.store.get('drawStyle', {}));
    st.snap = U.store.get('drawSnap', true) !== false;
    st.hiddenAll = !!U.store.get('drawHidden', false);
    buildStrip();
    const head = $('#drawTable thead');
    if (head) head.innerHTML = '<tr><th>Tool</th><th>Anchors</th><th>Price span</th><th>Bars</th><th>Read</th><th></th></tr>';
    U.on($('#drawUndo'), 'click', () => { if (!undo()) U.toast('Nothing left to undo.', '', 2600); });
    U.on($('#drawRedo'), 'click', () => { if (!redo()) U.toast('Nothing to redo.', '', 2600); });
    U.on($('#drawClear'), 'click', () => {
      if (!st.items.length) { U.toast('No drawings on this tape.', '', 2600); return; }
      clearAll();
      U.toast('Drawings cleared — Undo brings them back.', 'ok');
    });
    U.on($('#drawSnap'), 'change', e => { st.snap = e.target.checked; U.store.set('drawSnap', st.snap); });
    U.on($('#drawHide'), 'change', e => { st.hiddenAll = e.target.checked; U.store.set('drawHidden', st.hiddenAll); sync(); });
    U.on($('#drawExport'), 'click', () => {
      if (!st.items.length) { U.toast('Nothing to export yet.', '', 2600); return; }
      U.download('drawings-' + (st.key || 'tape').replace(/[^\w.]+/g, '-') + '.json', exportJson(), 'application/json');
    });
    U.on($('#drawImport'), 'click', () => $('#drawImportFile').click());
    U.on($('#drawImportFile'), 'change', e => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => {
        const res = importJson(String(r.result || ''));
        U.toast(res.ok ? 'Imported ' + res.count + ' drawing(s).' : 'Import failed — ' + res.error, res.ok ? 'ok' : 'err', 6000);
      };
      r.onerror = () => U.toast('Could not read that file.', 'err');
      r.readAsText(f);
      e.target.value = '';
    });
    const inp = $('#drawTextIn');
    if (inp) {
      U.on(inp, 'keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter') { finishEdit(); inp.blur(); }
        else if (e.key === 'Escape') { cancelEdit(); inp.blur(); }
      });
      U.on(inp, 'blur', () => { if (st.editing) finishEdit(); });
    }
    sync();
  }

  /* The strip is icon-only by intent: sixteen tools spelled out in words wrapped onto five rows and
     pushed the chart off the screen. Each glyph is the shape the tool lays down, its name rides in
     the DOM (visually hidden) and in the hover tip, and the hint line under the strip still spells
     out the selected tool in prose. */
  function icBtn(cls, attrs, ic, name, tip) {
    return '<button class="ic-btn ' + cls + '" type="button"' + attrs + ' data-name="' + U.escapeHtml(name) + '"' +
      (tip ? ' title="' + U.escapeHtml(tip) + '"' : '') + '>' + SD.Icons.svg(ic) +
      '<span class="ic-txt">' + U.escapeHtml(name) + '</span></button>';
  }

  function buildStrip() {
    const host = $('#drawBar');
    if (!host) return;
    const tools = Object.keys(KINDS).map(k => icBtn('draw-tool', ' data-tool="' + k + '"',
      KINDS[k].ic, KINDS[k].label, KINDS[k].hint)).join('');
    const swatch = '<span class="draw-swatches">' + COLORS.map((c, i) => '<button class="draw-sw" type="button" data-col="' + c + '" title="colour ' + (i + 1) + '" style="background:' + c + '"></button>').join('') + '</span>';
    const widths = '<span class="draw-widths">' + WIDTHS.map(w => '<button class="draw-w" type="button" data-w="' + w + '" title="width ' + w + '"><i style="height:' + w + 'px"></i></button>').join('') + '</span>';
    host.innerHTML =
      '<span class="db-label">Draw</span>' + tools +
      icBtn('draw-tool db-none', ' data-tool=""', 'pick', 'Pick', 'Stop drawing and select instead (Esc)') +
      '<span class="sep"></span><span class="db-label">Style</span>' + swatch + widths +
      '<select id="drawDash" class="draw-sel" aria-label="Line style" title="Line style"><option value="solid">solid</option><option value="dotted">dotted</option><option value="dashed">dashed</option></select>' +
      '<label class="ic-btn" data-name="Fill" title="Tint the inside of a closed shape"><input type="checkbox" id="drawFill"><i class="dt-ic" data-ic="patterns"></i><span class="ic-txt">Fill</span></label>' +
      '<label class="ic-btn" data-name="Magnet" title="Snap anchors to the bar under the cursor"><input type="checkbox" id="drawSnap"><i class="dt-ic" data-ic="pick"></i><span class="ic-txt">Magnet</span></label>' +
      '<label class="ic-btn" data-name="Hide drawings" title="Keep them saved, stop drawing them"><input type="checkbox" id="drawHide"><i class="dt-ic" data-ic="eyeoff"></i><span class="ic-txt">Hide all</span></label>' +
      '<span class="sep"></span>' +
      icBtn('', ' id="drawUndo"', 'undo', 'Undo', 'Undo (Ctrl+Z)') +
      icBtn('', ' id="drawRedo"', 'redo', 'Redo', 'Redo (Ctrl+Y)') +
      icBtn('', ' id="drawClear"', 'trash', 'Clear', 'Remove every drawing on this tape') +
      icBtn('', ' id="drawExport"', 'download', 'Export', 'Download these drawings as JSON') +
      icBtn('', ' id="drawImport"', 'upload', 'Import', 'Load drawings from a JSON file') +
      '<input id="drawImportFile" type="file" accept="application/json,.json" hidden>';
    SD.Icons.hydrate(host);
    $$('#drawBar [data-tool]').forEach(b => U.on(b, 'click', () => setTool(b.dataset.tool || null)));
    $$('#drawBar [data-col]').forEach(b => U.on(b, 'click', () => applyStyle({ col: b.dataset.col })));
    $$('#drawBar [data-w]').forEach(b => U.on(b, 'click', () => applyStyle({ w: parseFloat(b.dataset.w) })));
    U.on($('#drawDash'), 'change', e => applyStyle({ dash: e.target.value }));
    U.on($('#drawFill'), 'change', e => applyStyle({ fill: e.target.checked }));
  }

  function setTool(kind) {
    st.tool = kind && KINDS[kind] ? kind : null;
    st.draft = null;
    if (st.editing) finishEdit();
    sync();
  }

  /* `light` skips the ledger rebuild — a drag repaints every mouse move and re-rendering the table
     each time is work nobody can see. */
  function sync(light) {
    paintStrip();
    if (!light) renderLedger();
    if (st.bridge && st.bridge.redraw) st.bridge.redraw();
  }

  function paintStrip() {
    $$('#drawBar [data-tool]').forEach(b => {
      const on = (b.dataset.tool || null) === st.tool;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    $$('#drawBar [data-col]').forEach(b => b.classList.toggle('is-on', b.dataset.col === st.style.col));
    $$('#drawBar [data-w]').forEach(b => b.classList.toggle('is-on', parseFloat(b.dataset.w) === st.style.w));
    const d = $('#drawDash'); if (d) d.value = st.style.dash;
    const f = $('#drawFill'); if (f) f.checked = !!st.style.fill;
    const s = $('#drawSnap'); if (s) s.checked = !!st.snap;
    const h = $('#drawHide');
    if (h) {
      h.checked = !!st.hiddenAll;
      /* The eye closes when the drawings are off the chart — the box is already amber, but "hidden"
         and "shown" look identical until the glyph says which. */
      U.swapIc(h.closest ? h.closest('.ic-btn') : h.parentNode, st.hiddenAll ? 'eyeoff' : 'eye');
    }
    const u = $('#drawUndo'); if (u) u.disabled = !st.undo.length;
    const r = $('#drawRedo'); if (r) r.disabled = !st.redo.length;
    const c = $('#drawClear'); if (c) c.disabled = !st.items.length;
    const hint = $('#drawHint');
    if (hint) {
      const it = st.tool ? null : find(st.sel);
      hint.textContent = st.tool ? KINDS[st.tool].hint
        : it ? ((KINDS[it.kind] || {}).hint || '') + (it.locked ? ' · Locked, so dragging and Del do nothing — unlock it first.' : '')
        : 'Pick a tool, or click a drawing to move it · drag a square to re-anchor · Del removes the selection.';
    }
    const box = editBox();
    const inp = $('#drawTextIn');
    if (inp) {
      if (box && st.geom) {
        if (inp.dataset.edit !== String(box.id)) { inp.dataset.edit = String(box.id); inp.value = box.value; }
        inp.hidden = false;
        inp.style.left = Math.round(box.x) + 'px';
        inp.style.top = Math.round(box.y - 10) + 'px';
        if (document.activeElement !== inp) inp.focus();
      } else if (!box) { inp.hidden = true; delete inp.dataset.edit; }
    }
  }

  function renderLedger() {
    const body = $('#drawTable tbody');
    if (!body) return;
    const count = $('#drawCount');
    if (count) count.textContent = String(st.items.length);
    const v = selfView();
    /* A restored book is read before the first frame exists, so the ledger can only say "load a tape".
       Remember that, because attach() must not repaint the table on every hover frame — only close it. */
    st.noView = !v;
    if (!st.items.length) { body.innerHTML = '<tr><td colspan="6" class="muted">No drawings on this tape. Pick a tool and drag on the chart.</td></tr>'; return; }
    if (!v) { body.innerHTML = '<tr><td colspan="6" class="muted">Load a tape to list them.</td></tr>'; return; }
    body.innerHTML = st.items.slice().reverse().map(it => {
      const s = summary(it, v);
      const span = s.from === s.to ? s.from : s.from + ' → ' + s.to;
      return '<tr' + (it.id === st.sel ? ' class="is-sel"' : '') + (it.hidden ? ' class="is-off"' : '') + ' data-row="' + it.id + '">' +
        '<td><i class="dt-sw" style="background:' + s.col + '"></i>' + U.escapeHtml(s.label) + '</td>' +
        '<td class="mono">' + U.escapeHtml(span) + '</td>' +
        '<td class="mono">' + U.escapeHtml(s.lo === s.hi ? s.lo : s.lo + ' → ' + s.hi) + '</td>' +
        '<td class="mono">' + s.bars + '</td>' +
        '<td class="dt-note">' + U.escapeHtml(s.note) + '</td>' +
        '<td class="dt-act">' +
          '<button class="ghost-btn xs" type="button" data-act="sel" title="Select on the chart">Show</button>' +
          '<button class="ghost-btn xs" type="button" data-act="lock" title="' + (it.locked ? 'Unlock so it can move again' : 'Lock — cannot be dragged or deleted') + '">' + (it.locked ? 'Unlock' : 'Lock') + '</button>' +
          '<button class="ghost-btn xs" type="button" data-act="hide" title="Keep it saved but off the chart">' + (it.hidden ? 'Reveal' : 'Hide') + '</button>' +
          '<button class="ghost-btn xs" type="button" data-act="del"' + (it.locked ? ' disabled title="Locked — unlock it before deleting"' : ' title="Delete this drawing"') + '>Del</button>' +
        '</td></tr>';
    }).join('');
    $$('#drawTable tbody tr[data-row]').forEach(tr => {
      const id = parseInt(tr.dataset.row, 10);
      U.on(tr, 'click', () => { st.sel = id; st.tool = null; sync(); });
      $$('[data-act]', tr).forEach(b => U.on(b, 'click', e => {
        e.stopPropagation();
        const it = find(id);
        if (!it) return;
        if (b.dataset.act === 'del') remove(id);
        else if (b.dataset.act === 'lock') setFlag(id, 'locked', !it.locked);
        else if (b.dataset.act === 'hide') setFlag(id, 'hidden', !it.hidden);
        else { st.sel = id; st.tool = null; sync(); }
      }));
    });
  }

  /* ------------------------------------------------------------------ feed to the renderer */
  function attach(o) {
    const closed = st.noView;
    st.geom = o.geom;
    st.model = o.model;
    st.dec = o.dec;
    st.interval = o.interval;
    st.tz = o.tz;
    paintStrip();
    if (closed) renderLedger();
  }

  function layer() {
    if (st.hiddenAll) return { items: [], draft: null, sel: null, style: st.style };
    return { items: st.items, draft: st.draft, sel: st.sel, style: st.style };
  }

  function csv() {
    const v = selfView() || { n: 1, dec: st.dec };
    return U.toCsv(st.items.map(it => {
      const s = summary(it, v);
      return {
        tool: s.label, anchors: it.pts.map(q => q[0].toFixed(2) + '@' + q[1].toFixed(4)).join(' | '),
        from: s.from, to: s.to, price_low: s.lo, price_high: s.hi, bars: s.bars, read: s.note,
        locked: it.locked ? 'yes' : '', hidden: it.hidden ? 'yes' : ''
      };
    }));
  }

  // Global shortcuts, but never while a text field has the caret. Returns true when handled.
  function keys(e) {
    const tag = (e.target && e.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag)) return false;
    const meta = e.ctrlKey || e.metaKey;
    if (meta && e.key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
    if (meta && e.key.toLowerCase() === 'y') { e.preventDefault(); return redo(); }
    if (e.key === 'Delete' || e.key === 'Backspace') return !!st.sel && remove(st.sel);
    if (e.key === 'Escape') {
      if (st.draft || st.tool || st.editing) { cancelDraft(); return true; }
      if (st.sel) { st.sel = null; sync(); return true; }
      return false;
    }
    return false;
  }

  return {
    VER: VER, KINDS: KINDS, COLORS: COLORS, DASHES: DASHES, WIDTHS: WIDTHS, HIT: HIT, HANDLE: HANDLE, MAGNET: MAGNET,
    project: project, screen: screen, summary: summary, distPrim: distPrim, hitAt: hitAt, handleAt: handleAt,
    init: init, attach: attach, layer: layer, paint: paint, pointer: pointer, csv: csv, keys: keys,
    setTool: setTool, tool: () => st.tool, draft: () => st.draft, busy: () => !!(st.drag || st.tool || st.editing || st.draft),
    list: () => st.items.slice(), count: () => st.items.length, selected: () => st.sel,
    select: id => { st.sel = id; st.tool = null; sync(); },
    undo: undo, redo: redo, canUndo: () => !!st.undo.length, canRedo: () => !!st.redo.length,
    clearAll: clearAll, remove: remove, setFlag: setFlag, cancelDraft: cancelDraft,
    editBox: editBox, finishEdit: finishEdit, cancelEdit: cancelEdit, make: make,
    load: load, save: save, exportJson: exportJson, importJson: importJson, key: () => st.key,
    style: () => Object.assign({}, st.style), applyStyle: applyStyle,
    setSnap: v => { st.snap = !!v; U.store.set('drawSnap', st.snap); sync(); },
    setHiddenAll: v => { st.hiddenAll = !!v; U.store.set('drawHidden', st.hiddenAll); sync(); },
    snapTo: snapTo, toData: toData,
    _state: () => st
  };
})();
