/* Structure Desk — trade simulator on top of bar replay.
   Replay answers "what did the tape look like then?"; this answers "what would I have done with it?".
   Every fill is deterministic and local so the arithmetic can be asserted in Node (test/sim-harness.js):
   market orders take the close of the bar the cursor stands on, a bracket resolves only on bars strictly
   after the entry, and when a stop and a target both touch inside one bar the stop is taken — the
   pessimistic order. A level the bar gapped straight through fills at the bar's open, because that is the
   price a resting order really gets, not the price the trader wished for.
   Anchors are bar *timestamps*; the bar index is only ever looked up from them, so a trade survives
   exiting replay, changing the timeline, or a tape that scrolls the entry off the left edge.
   No build, no deps, no broker connection — this is a notebook, not an order route. */
SD.Sim = (function () {
  'use strict';
  const U = SD.U;
  const $ = U.$;

  // Bumped only when the stored shape changes; payloads from another version are dropped, not migrated.
  const VER = 1;
  const MAX_UNDO = 25;
  const CURVE_MAX = 4000;      // equity points: a 4× replay of a long tape must not grow without bound
  const DEF_CAP = 100000;
  const REASONS = ['manual', 'stop', 'target', 'reverse'];

  const C = {
    up: '#26b376', down: '#e34f5c', flat: '#8c9cb0',
    avg: '#d8e2ee', tag: '#0b0f14',
    mono: '"SFMono-Regular","Cascadia Mono","JetBrains Mono",ui-monospace,Consolas,monospace'
  };

  const st = {
    key: null, bridge: null, view: null, dec: 2, interval: '1d', tz: 'UTC',
    cap: DEF_CAP, feeBps: 0,
    pos: null, trades: [], curve: [],
    seq: 1, undo: [], redo: [], noView: true, _map: null
  };

  /* ------------------------------------------------------------------ pure arithmetic
     Exported so the harness can drive these with hand-built trades and never touch a DOM. */
  function sign(side) { return side === 'long' ? 1 : -1; }

  /* isFinite(null) is true — it coerces null to 0 — so it cannot guard a field that is legitimately
     absent. Every "does this trade carry an R / a bar count" test has to use this instead, or a book
     of trades without a stop silently averages its nulls in as zero-R losses. */
  function finite(v) { return typeof v === 'number' && isFinite(v); }

  // Price made per unit by closing a side at px against an average entry.
  function perUnit(side, entry, px) { return (px - entry) * sign(side); }

  function feeOf(qty, px, feeBps) { return qty * px * (feeBps === undefined ? st.feeBps : feeBps) / 1e4; }

  function avgAfter(pos, qty, px) {
    const q = pos.qty + qty;
    return q > 0 ? (pos.qty * pos.avg + qty * px) / q : px;
  }

  /* Where a resting order actually fills. A stop is a market order once triggered, so a gap through it
     gets the worse open; a target is a limit sitting at the level, so a gap through it gets the better
     open. Mirrored for the two sides. */
  function bracketFill(side, kind, level, bar) {
    const long = sign(side) > 0;
    if (kind === 'stop') return long ? Math.min(bar.o, level) : Math.max(bar.o, level);
    return long ? Math.max(bar.o, level) : Math.min(bar.o, level);
  }

  function rOf(netPerUnit, risk) {
    return isFinite(risk) && risk > 0 ? netPerUnit / risk : null;
  }

  // Unrealised P&L on a position, net of the entry fees already paid and the exit fee it would pay.
  function unrealOf(pos, px, feeBps) {
    const gross = perUnit(pos.side, pos.avg, px) * pos.qty;
    return gross - pos.feeIn - feeOf(pos.qty, px, feeBps);
  }

  /* Everything a trader reads off a trade list, from a list of closed trades. `pos`/`px` only matter for
     the unrealised line, `curve` only for drawdown. Gross profit and gross loss split on realised net,
     not on price move: a winner the commission ate belongs in the loss column, otherwise the profit
     factor flatters the strategy. */
  function statsOf(trades, cap, pos, px, curve, feeBps) {
    const o = {
      closed: 0, wins: 0, losses: 0, flats: 0, net: 0, gp: 0, gl: 0, fees: 0, gross: 0,
      pf: null, winRate: null, avg: null, avgWin: null, avgLoss: null, best: null, worst: null,
      rN: 0, rSum: 0, rAvg: null, dd: null, ddPct: null, bars: 0,
      equity: cap, unreal: 0, open: pos ? 1 : 0, qty: pos ? pos.qty : 0
    };
    let winSum = 0, lossSum = 0, barSum = 0;
    for (const t of trades || []) {
      o.closed++;
      o.net += t.net; o.gross += t.gross; o.fees += t.fee;
      if (t.net > 0) { o.wins++; o.gp += t.net; winSum += t.net; }
      else if (t.net < 0) { o.losses++; o.gl += -t.net; lossSum += t.net; }
      else o.flats++;
      if (finite(t.bars)) { o.bars++; barSum += t.bars; }
      if (o.best === null || t.net > o.best) o.best = t.net;
      if (o.worst === null || t.net < o.worst) o.worst = t.net;
      if (finite(t.r)) { o.rN++; o.rSum += t.r; }
    }
    if (o.closed) {
      o.winRate = o.wins / o.closed * 100;
      o.avg = o.net / o.closed;
      o.avgWin = o.wins ? winSum / o.wins : null;
      o.avgLoss = o.losses ? lossSum / o.losses : null;
      if (o.bars) o.avgBars = barSum / o.bars;
    }
    o.pf = o.gl > 0 ? o.gp / o.gl : (o.gp > 0 ? Infinity : null);
    o.rAvg = o.rN ? o.rSum / o.rN : null;
    o.equity = cap + o.net + (pos && isFinite(px) ? unrealOf(pos, px, feeBps) : 0);
    if (pos && isFinite(px)) o.unreal = unrealOf(pos, px, feeBps);
    if (Array.isArray(curve) && curve.length > 1) {
      let peak = -Infinity, dd = 0, ddp = 0;
      for (const p of curve) {
        if (!p || !finite(p.v)) continue;
        if (p.v > peak) peak = p.v;
        const fall = peak - p.v;
        if (fall > dd) dd = fall;
        if (peak > 0) { const pc = fall / peak * 100; if (pc > ddp) ddp = pc; }
      }
      if (isFinite(peak)) { o.dd = dd; o.ddPct = ddp; }
    }
    return o;
  }

  /* ------------------------------------------------------------------ records */
  function saneTrade(t) {
    if (!t || (t.side !== 'long' && t.side !== 'short')) return null;
    if (!isFinite(t.qty) || t.qty <= 0) return null;
    if (!isFinite(t.entryAvg) || t.entryAvg <= 0 || !isFinite(t.exitAvg)) return null;
    if (!isFinite(t.net) || !isFinite(t.t0) || !isFinite(t.t1)) return null;
    return {
      id: +t.id || 0, side: t.side, qty: +t.qty, entryAvg: +t.entryAvg, exitAvg: +t.exitAvg,
      t0: +t.t0, t1: +t.t1, bars: finite(t.bars) && t.bars > 0 ? +t.bars : null,
      gross: +t.gross, fee: +t.fee, net: +t.net,
      risk: finite(t.risk) && t.risk > 0 ? +t.risk : null,
      r: finite(t.r) ? +t.r : null,
      reason: REASONS.indexOf(t.reason) >= 0 ? t.reason : 'manual'
    };
  }

  function sanePos(p) {
    if (!p || (p.side !== 'long' && p.side !== 'short')) return null;
    if (!isFinite(p.qty) || p.qty <= 0 || !isFinite(p.avg) || p.avg <= 0) return null;
    if (!isFinite(p.t0)) return null;
    return {
      side: p.side, qty: +p.qty, avg: +p.avg, t0: +p.t0,
      stop: isFinite(p.stop) && p.stop > 0 ? +p.stop : null,
      target: isFinite(p.target) && p.target > 0 ? +p.target : null,
      risk: isFinite(p.risk) && p.risk > 0 ? +p.risk : null,
      feeIn: isFinite(p.feeIn) && p.feeIn >= 0 ? +p.feeIn : 0,
      checked: isFinite(p.checked) ? +p.checked : +p.t0,
      legs: Array.isArray(p.legs) ? p.legs.filter(l => l && isFinite(l.px) && isFinite(l.qty) && l.qty > 0 && isFinite(l.t))
        .map(l => ({ qty: +l.qty, px: +l.px, t: +l.t })) : []
    };
  }

  /* ------------------------------------------------------------------ books */
  function bookKey(symbol, interval) { return 'sim.' + symbol + '.' + interval; }

  // Capital and commission are account-level numbers, so a book never traded before inherits them.
  function seedFromSettings() {
    st.cap = U.clamp(+U.store.get('simCap', DEF_CAP) || DEF_CAP, 0, 1e12);
    st.feeBps = U.clamp(+U.store.get('simFeeBps', 0) || 0, 0, 1000);
  }

  function save() {
    if (!st.key) return;
    U.store.set(st.key, {
      v: VER, cap: st.cap, feeBps: st.feeBps,
      pos: st.pos, trades: st.trades, curve: st.curve.slice(-CURVE_MAX)
    });
  }

  function load(symbol, interval) {
    const key = bookKey(symbol, interval);
    if (key === st.key) return;
    st.key = key;
    st.pos = null; st.trades = []; st.curve = []; st.seq = 1;
    st.undo.length = 0; st.redo.length = 0;
    const raw = U.store.get(key, null);
    if (raw && raw.v === VER) {
      st.cap = isFinite(raw.cap) && raw.cap >= 0 ? +raw.cap : DEF_CAP;
      st.feeBps = isFinite(raw.feeBps) && raw.feeBps >= 0 ? +raw.feeBps : 0;
      st.trades = (Array.isArray(raw.trades) ? raw.trades : []).map(saneTrade).filter(Boolean);
      st.pos = sanePos(raw.pos);
      st.curve = (Array.isArray(raw.curve) ? raw.curve : []).filter(p => p && isFinite(p.t) && isFinite(p.v));
      st.seq = st.trades.reduce((m, t) => Math.max(m, t.id || 0), 0) + 1;
    } else {
      seedFromSettings();
    }
    sync();
  }

  /* ------------------------------------------------------------------ undo
     The whole book is plain JSON, so a snapshot is the honest way back: no per-action inverse to get
     wrong, and a restore cannot leave a half-applied trade. */
  function snapshot() {
    return JSON.stringify({ cap: st.cap, feeBps: st.feeBps, pos: st.pos, trades: st.trades, curve: st.curve, seq: st.seq });
  }
  function pushUndo() {
    st.undo.push(snapshot());
    if (st.undo.length > MAX_UNDO) st.undo.shift();
    st.redo.length = 0;
  }
  function restore(txt) {
    try {
      const o = JSON.parse(txt);
      st.cap = o.cap; st.feeBps = o.feeBps;
      st.pos = sanePos(o.pos); st.trades = (o.trades || []).map(saneTrade).filter(Boolean);
      st.curve = o.curve || []; st.seq = o.seq || (st.trades.length + 1);
    } catch (e) { /* a corrupt snapshot is not worth trading on */ }
  }
  function undo() {
    if (!st.undo.length) return false;
    st.redo.push(snapshot());
    restore(st.undo.pop());
    afterChange();
    return true;
  }
  function redo() {
    if (!st.redo.length) return false;
    st.undo.push(snapshot());
    restore(st.redo.pop());
    afterChange();
    return true;
  }

  /* ------------------------------------------------------------------ the view */
  function attach(o) {
    const wasBlind = st.noView;
    st.view = o; st.dec = o.dec; st.interval = o.interval; st.tz = o.tz;
    if (wasBlind && o && o.model) { st.noView = false; sync(); }
  }

  // The bar the cursor stands on: the rightmost bar of the tape currently loaded.
  function curBar() {
    const m = st.view && st.view.model;
    const b = m && m.bars;
    return b && b.length ? b[b.length - 1] : null;
  }

  function indexForT(t) {
    const m = st.view && st.view.model;
    if (!m || !m.bars || !isFinite(t)) return -1;
    if (!st._map || st._map.model !== m) {
      const map = new Map();
      for (let i = 0; i < m.bars.length; i++) {
        const b = m.bars[i];
        if (b && !map.has(b.t)) map.set(b.t, i);
      }
      st._map = { model: m, map: map };
    }
    const i = st._map.map.get(t);
    return i === undefined ? -1 : i;
  }

  function realized() {
    let s = 0;
    for (const t of st.trades) s += t.net;
    return s;
  }

  /* ------------------------------------------------------------------ fills */
  function closePart(qty, px, bar, reason) {
    const p = st.pos;
    if (!p) return null;
    const q = Math.min(qty, p.qty);
    if (!(q > 0)) return null;
    const before = p.qty;
    const entryFee = p.feeIn * (q / before);
    const gross = perUnit(p.side, p.avg, px) * q;
    const fee = entryFee + feeOf(q, px);
    const net = gross - fee;
    const i1 = indexForT(bar.t), i0 = indexForT(p.t0);
    const t = {
      id: st.seq++, side: p.side, qty: q, entryAvg: p.avg, exitAvg: px,
      t0: p.t0, t1: bar.t,
      bars: i0 >= 0 && i1 >= 0 ? Math.abs(i1 - i0) + 1 : null,
      gross: gross, fee: fee, net: net, risk: p.risk, r: rOf(net / q, p.risk), reason: reason
    };
    st.trades.push(t);
    p.qty -= q;
    p.feeIn -= entryFee;
    if (p.qty <= 1e-9) { st.pos = null; t.closed = true; }
    // The average of what is left is unchanged by a partial, at any price — so nothing else to adjust.
    return t;
  }

  function closeAll(px, bar, reason) {
    if (!st.pos) return null;
    const t = closePart(st.pos.qty, px, bar, reason);
    st.pos = null;
    if (t) t.closed = true;
    return t;
  }

  /* Buy and sell are net orders, the way a broker fills them: the opposite side first reduces what is
     already held, and only the leftover opens a position in the new direction. */
  function order(side, qty, bar) {
    if (side !== 'long' && side !== 'short') return { ok: false, msg: 'Side must be long or short.' };
    const b = bar || curBar();
    if (!b || !isFinite(b.c)) return { ok: false, msg: 'Load a tape before trading it.' };
    if (!isFinite(qty) || qty <= 0) return { ok: false, msg: 'Quantity must be a positive number.' };
    const px = b.c;
    pushUndo();
    const out = { ok: true, px: px, side: side, qty: qty, closed: [], kind: null };
    let rest = qty;
    if (st.pos && st.pos.side !== side) {
      const cut = Math.min(rest, st.pos.qty);
      const t = closePart(cut, px, b, qty > st.pos.qty ? 'reverse' : 'manual');
      if (t) out.closed.push(t);
      rest -= cut;
      out.kind = st.pos ? 'reduce' : 'close';
    }
    if (rest > 0) {
      const fee = feeOf(rest, px);
      if (st.pos) {
        const p = st.pos;
        out.wasAvg = p.avg;
        p.avg = avgAfter(p, rest, px);
        p.qty += rest;
        p.feeIn += fee;
        p.legs.push({ qty: rest, px: px, t: b.t });
        /* Risk is the distance agreed when the stop went on. Adding a leg moves the average, so the
           plan is re-read against the new average exactly here; trailing after that never changes it,
           which is why R stays comparable across the trade list. */
        if (p.stop !== null) p.risk = Math.abs(p.avg - p.stop);
        out.kind = out.closed.length ? 'reversed' : 'add';
        out.avg = p.avg;
      } else {
        st.pos = {
          side: side, qty: rest, avg: px, t0: b.t, stop: null, target: null, risk: null,
          feeIn: fee, checked: b.t, legs: [{ qty: rest, px: px, t: b.t }]
        };
        out.kind = out.closed.length ? 'reversed' : 'open';
        out.avg = px;
      }
      out.qty = rest;
    }
    afterChange();
    return out;
  }

  function flatten(bar) {
    if (!st.pos) return { ok: false, msg: 'No open position to close.' };
    const b = bar || curBar();
    if (!b || !isFinite(b.c)) return { ok: false, msg: 'Load a tape before trading it.' };
    pushUndo();
    const t = closeAll(b.c, b, 'manual');
    afterChange();
    return { ok: true, trade: t, px: b.c };
  }

  /* Setting a level is not a trade, but it rewrites the risk the R column quotes, so it belongs in the
     undo stack like everything else. Levels are validated before anything is pushed. */
  function setLevels(levels, pos) {
    const p = pos || st.pos;
    if (!p) return { ok: false, msg: 'Open a position before setting a stop or target.' };
    const stop = clean(levels.stop), tgt = clean(levels.target);
    if (stop === 'bad' || tgt === 'bad') return { ok: false, msg: 'A level must be a positive price, or blank for none.' };
    const s = sign(p.side);
    if (stop !== null && s > 0 && stop >= p.avg) return { ok: false, msg: 'A long stop sits below the average entry (' + U.fmtPrice(p.avg, st.dec) + ').' };
    if (stop !== null && s < 0 && stop <= p.avg) return { ok: false, msg: 'A short stop sits above the average entry (' + U.fmtPrice(p.avg, st.dec) + ').' };
    if (tgt !== null && s > 0 && tgt <= p.avg) return { ok: false, msg: 'A long target sits above the average entry (' + U.fmtPrice(p.avg, st.dec) + ').' };
    if (tgt !== null && s < 0 && tgt >= p.avg) return { ok: false, msg: 'A short target sits below the average entry (' + U.fmtPrice(p.avg, st.dec) + ').' };
    if (!pos) pushUndo();
    p.stop = stop; p.target = tgt;
    if (stop !== null && p.risk === null) p.risk = Math.abs(p.avg - stop);
    if (!pos) afterChange();
    return { ok: true, risk: p.risk };

    function clean(v) {
      if (v === null || v === undefined || v === '') return null;
      const n = +v;
      return isFinite(n) && n > 0 ? n : 'bad';
    }
  }

  // A starting bracket off the tape's own volatility, so the lecture can arm risk in one click.
  function suggest(atr, pos) {
    const p = pos || st.pos;
    if (!p || !isFinite(atr) || atr <= 0) return null;
    const s = sign(p.side);
    return { stop: U.round(p.avg - s * atr, 6), target: U.round(p.avg + s * atr * 2, 6), atr: atr };
  }

  /* One step of the tape. Called by replay every bar; returns the fills it produced so the caller can
     say out loud what happened. A bar at or before the entry is never resolved — the bracket protects
     the trade from here on, not from the bar it was opened on — and `checked` means scrubbing the same
     bar twice cannot fill it twice. */
  function onBar(bar) {
    const b = bar || curBar();
    const out = [];
    if (!b) return out;
    const p = st.pos;
    if (p && b.t > p.t0 && b.t > p.checked && (p.stop !== null || p.target !== null)) {
      p.checked = b.t;
      const s = sign(p.side);
      const hitStop = p.stop !== null && (s > 0 ? b.l <= p.stop : b.h >= p.stop);
      const hitTgt = p.target !== null && (s > 0 ? b.h >= p.target : b.l <= p.target);
      // Both inside one bar: the stop is taken. Assuming the favourable fill would be self-flattery.
      if (hitStop) out.push(closeAll(bracketFill(p.side, 'stop', p.stop, b), b, 'stop'));
      else if (hitTgt) out.push(closeAll(bracketFill(p.side, 'target', p.target, b), b, 'target'));
    } else if (p) {
      p.checked = Math.max(p.checked, b.t);
    }
    markCurve(b);
    if (out.length) { save(); sync(); }
    return out.filter(Boolean);
  }

  /* Flat and booking nothing means the equity line is a straight cap — 300 identical points are storage
     for no reading. The curve only records from the first trade onward. */
  function markCurve(bar) {
    if (!st.pos && !st.trades.length) return;
    if (!isFinite(bar.c)) return;
    const v = st.cap + realized() + (st.pos ? unrealOf(st.pos, bar.c) : 0);
    const last = st.curve[st.curve.length - 1];
    if (last && last.t === bar.t) { last.v = U.round(v, 4); return; }
    st.curve.push({ t: bar.t, v: U.round(v, 4) });
    if (st.curve.length > CURVE_MAX) st.curve.splice(0, st.curve.length - CURVE_MAX);
  }

  function reset() {
    if (!st.pos && !st.trades.length) return false;
    pushUndo();
    st.pos = null; st.trades = []; st.curve = [];
    afterChange();
    return true;
  }

  function afterChange() {
    save();
    sync();
    if (st.bridge && st.bridge.redraw) st.bridge.redraw();
  }

  /* ------------------------------------------------------------------ read-outs */
  function stats() {
    const b = curBar();
    return statsOf(st.trades, st.cap, st.pos, b ? b.c : NaN, st.curve, st.feeBps);
  }

  // Signed money, the way a trade blotters print it. U+2212 for minus so the column stays visually level.
  function money(v, dec) {
    if (!isFinite(v)) return '—';
    const d = dec === undefined ? 2 : dec;
    return (v > 0 ? '+' : v < 0 ? '−' : '') + U.fmtNum(Math.abs(v), d);
  }

  function layer() {
    if (!st.trades.length && !st.pos) return null;
    const marks = [];
    for (const t of st.trades) {
      marks.push({ t: t.t0, px: t.entryAvg, kind: 'in', side: t.side, tag: t.side === 'long' ? 'B' : 'S' });
      marks.push({
        t: t.t1, px: t.exitAvg, kind: 'out', side: t.side, net: t.net,
        tag: t.reason === 'stop' ? 'SL' : t.reason === 'target' ? 'TP' : t.reason === 'reverse' ? 'R' : 'X'
      });
    }
    /* The open position gets its entry mark too: the trader needs to see where they got in, not just a
       line at the average. */
    if (st.pos) marks.push({ t: st.pos.t0, px: st.pos.avg, kind: 'in', side: st.pos.side, tag: st.pos.side === 'long' ? 'B' : 'S', open: true });
    return {
      marks: marks,
      pos: st.pos ? { side: st.pos.side, qty: st.pos.qty, avg: st.pos.avg, stop: st.pos.stop, target: st.pos.target, t0: st.pos.t0 } : null
    };
  }

  function paint(ctx, v) {
    const g = v.geom, s = v.sim;
    if (!g || !g.xFor || !s) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(g.padL, g.priceTop, g.plotW, g.priceBot - g.priceTop);
    ctx.clip();

    // ---- the bracket being held, carried from its entry to the right edge of the tape
    const p = s.pos;
    if (p) {
      const i0 = Math.max(0, indexForT(p.t0));
      const x0 = g.xFor(i0), x1 = g.padL + g.plotW;
      const rows = [{ px: p.avg, col: C.avg, dash: [], txt: (sign(p.side) > 0 ? 'Long ' : 'Short ') + U.fmtNum(p.qty, 0) }];
      if (p.stop !== null) rows.push({ px: p.stop, col: C.down, dash: [5, 4], txt: 'Stop' });
      if (p.target !== null) rows.push({ px: p.target, col: C.up, dash: [5, 4], txt: 'Target' });
      ctx.lineWidth = 1;
      for (const r of rows) {
        const y = g.yFor(r.px);
        ctx.save();
        ctx.setLineDash(r.dash); ctx.strokeStyle = r.col; ctx.globalAlpha = r.dash.length ? 0.75 : 0.9;
        ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
        ctx.restore();
        ctx.font = '9px ' + C.mono; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = r.col;
        ctx.fillText(r.txt + ' ' + U.fmtPrice(r.px, v.dec), x0 + 4, y - 3);
      }
    }

    // ---- fills
    for (const m of s.marks) {
      const i = indexForT(m.t);
      if (i < 0 || i >= g.n) continue;
      const x = g.xFor(i), y = g.yFor(m.px);
      const long = m.side === 'long';
      const col = long ? C.up : C.down;
      const r = 4.5;
      ctx.save();
      ctx.globalAlpha = m.kind === 'in' ? 1 : 0.85;
      ctx.strokeStyle = m.kind === 'out' && isFinite(m.net) ? (m.net >= 0 ? C.up : C.down) : col;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = 1.3;
      if (m.kind === 'in') {
        // Entry: a solid triangle pointing the way the trade runs, on the side of the fill it belongs to.
        ctx.beginPath();
        if (long) { ctx.moveTo(x, y + r + 2); ctx.lineTo(x + r, y + r + 8); ctx.lineTo(x - r, y + r + 8); }
        else { ctx.moveTo(x, y - r - 2); ctx.lineTo(x + r, y - r - 8); ctx.lineTo(x - r, y - r - 8); }
        ctx.closePath(); ctx.fill();
      } else {
        // Exit: an X at the price actually realised, so a fill and a wish are never confused.
        ctx.beginPath();
        ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r);
        ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r);
        ctx.stroke();
      }
      ctx.restore();
      ctx.font = '9px ' + C.mono; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = m.kind === 'in' ? col : (isFinite(m.net) ? (m.net >= 0 ? C.up : C.down) : C.flat);
      ctx.fillText(m.tag, x, m.kind === 'in' ? (long ? y + r + 15 : y - r - 15) : (long ? y - r - 9 : y + r + 9));
    }
    ctx.restore();
  }

  /* ------------------------------------------------------------------ DOM */
  function sync() {
    paintRead();
    renderLedger();
  }

  function paintRead() {
    const b = curBar();
    const px = b ? b.c : NaN;
    const p = st.pos;
    const read = $('#simRead');
    if (read) {
      if (!p) {
        read.textContent = st.trades.length
          ? 'Flat · ' + st.trades.length + ' trade' + (st.trades.length > 1 ? 's' : '') + ' booked · net ' + money(realized())
          : 'Flat · no position';
        read.className = 'mono sim-read muted';
      } else {
        const u = isFinite(px) ? unrealOf(p, px) : NaN;
        read.textContent = (p.side === 'long' ? 'Long ' : 'Short ') + U.fmtNum(p.qty, 0) +
          ' @ ' + U.fmtPrice(p.avg, st.dec) +
          (isFinite(u) ? ' · open ' + money(u) : '') +
          (p.stop !== null ? ' · stop ' + U.fmtPrice(p.stop, st.dec) : ' · no stop') +
          (p.target !== null ? ' · target ' + U.fmtPrice(p.target, st.dec) : '');
        read.className = 'mono sim-read ' + (p.side === 'long' ? 'is-long' : 'is-short');
      }
    }
    const s = stats();
    const el = $('#simStats');
    if (el) {
      el.textContent = !s.closed && !s.open
        ? 'No trades on this tape yet. Replay it, deal on the bar you want, and the ledger fills in as the trades close.'
        : [
          'Net ' + money(s.net),
          s.closed + ' closed · ' + (s.winRate === null ? '—' : U.round(s.winRate, 0) + '% winners'),
          'PF ' + (s.pf === null ? '—' : isFinite(s.pf) ? U.round(s.pf, 2) : '∞'),
          'avg R ' + (s.rAvg === null ? '—' : money(s.rAvg, 2)),
          'equity ' + U.fmtNum(s.equity, 2),
          s.ddPct === null ? 'max DD —' : 'max DD ' + U.round(s.ddPct, 1) + '%'
        ].join(' · ');
    }
    const cnt = $('#simCount');
    if (cnt) cnt.textContent = String(s.closed + s.open);
    const any = !!p;
    [['#simFlat', any], ['#simLevels', any], ['#simSuggest', any && isFinite(px)]].forEach(x => {
      const e = $(x[0]); if (e) e.disabled = !x[1];
    });
    [['#simUndo', st.undo.length > 0], ['#simRedo', st.redo.length > 0]].forEach(x => {
      const e = $(x[0]); if (e) e.disabled = !x[1];
    });
    ['#simCap', '#simFee'].forEach(sel => {
      const e = $(sel);
      if (!e || (typeof document !== 'undefined' && document.activeElement === e)) return;
      e.value = String(sel === '#simCap' ? st.cap : st.feeBps);
    });
  }

  const REASON_TXT = { stop: 'Stop loss', target: 'Target', reverse: 'Reversed', manual: 'Manual' };

  function renderLedger() {
    const body = $('#simTable tbody');
    if (!body) return;
    const head = $('#simTable thead');
    if (head && !head.innerHTML) {
      head.innerHTML = '<tr><th>Side</th><th>Qty</th><th>Entry</th><th>Exit</th><th>Net</th><th>R</th><th>Closed by</th><th>Bars</th></tr>';
    }
    if (!st.trades.length && !st.pos) {
      body.innerHTML = '<tr><td colspan="8" class="muted">No trades yet. Start a replay, then Buy or Sell on the bar you want to enter.</td></tr>';
      return;
    }
    const b = curBar();
    const px = b ? b.c : NaN;
    const rows = [];
    if (st.pos) {
      const p = st.pos;
      const u = isFinite(px) ? unrealOf(p, px) : NaN;
      const r = rOf(u / p.qty, p.risk);
      rows.push('<tr class="sim-open"><td>' + (p.side === 'long' ? 'Long' : 'Short') + '</td>' +
        '<td class="num">' + U.fmtNum(p.qty, 0) + '</td>' +
        '<td class="num">' + U.fmtPrice(p.avg, st.dec) + '</td>' +
        '<td class="num muted">' + (isFinite(px) ? U.fmtPrice(px, st.dec) : '—') + '</td>' +
        '<td class="num ' + (u >= 0 ? 'pos' : 'neg') + '">' + money(u) + '</td>' +
        '<td class="num">' + (r === null ? '—' : money(r, 2)) + '</td>' +
        '<td>Open</td>' +
        '<td class="mono">' + U.fmtBarTime(p.t0, st.interval, st.tz) + '</td></tr>');
    }
    for (const t of st.trades.slice().reverse()) {
      rows.push('<tr><td>' + (t.side === 'long' ? 'Long' : 'Short') + '</td>' +
        '<td class="num">' + U.fmtNum(t.qty, 0) + '</td>' +
        '<td class="num">' + U.fmtPrice(t.entryAvg, st.dec) + '</td>' +
        '<td class="num">' + U.fmtPrice(t.exitAvg, st.dec) + '</td>' +
        '<td class="num ' + (t.net > 0 ? 'pos' : t.net < 0 ? 'neg' : 'muted') + '">' + money(t.net) + '</td>' +
        '<td class="num">' + (t.r === null ? '—' : money(t.r, 2)) + '</td>' +
        '<td>' + (REASON_TXT[t.reason] || t.reason) + '</td>' +
        '<td class="mono">' + (t.bars ? t.bars + ' · ' : '') + U.fmtBarTime(t.t1, st.interval, st.tz) + '</td></tr>');
    }
    body.innerHTML = rows.join('');
  }

  function csv() {
    const sym = (st.view && st.view.model && st.view.model.series && st.view.model.series.symbol) || '';
    const rows = st.trades.map(t => ({
      symbol: sym, interval: st.interval, id: t.id, side: t.side, qty: U.round(t.qty, 6),
      entry_bar_utc: new Date(t.t0).toISOString(), entry_price: U.round(t.entryAvg, 6),
      exit_bar_utc: new Date(t.t1).toISOString(), exit_price: U.round(t.exitAvg, 6),
      bars_held: t.bars || '', gross: U.round(t.gross, 4), fee: U.round(t.fee, 4), net: U.round(t.net, 4),
      risk_per_unit: t.risk === null ? '' : U.round(t.risk, 6), r_multiple: t.r === null ? '' : U.round(t.r, 4),
      closed_by: t.reason
    }));
    const s = stats();
    const b = curBar();
    const openGross = st.pos && isFinite(s.unreal) ? s.unreal + st.pos.feeIn + feeOf(st.pos.qty, b ? b.c : NaN) : null;
    rows.push({
      symbol: sym, interval: st.interval, id: '', side: st.pos ? st.pos.side : 'flat',
      qty: st.pos ? U.round(st.pos.qty, 6) : '',
      entry_bar_utc: st.pos ? new Date(st.pos.t0).toISOString() : '',
      entry_price: st.pos ? U.round(st.pos.avg, 6) : '',
      exit_bar_utc: '', exit_price: '', bars_held: '',
      gross: openGross === null ? '' : U.round(openGross, 4),
      fee: U.round(s.fees, 4),
      net: U.round(st.pos ? s.unreal : s.net, 4),
      risk_per_unit: st.pos && st.pos.risk ? U.round(st.pos.risk, 6) : '',
      r_multiple: '', closed_by: st.pos ? 'open' : 'book total'
    });
    return U.toCsv(rows);
  }

  function exportJson() {
    return JSON.stringify({
      app: 'structure-desk-simulator', v: VER, key: st.key,
      capital: st.cap, fee_bps: st.feeBps,
      fills_are: 'market at the replay bar close; a bracket resolving with both sides touched in one bar takes the stop',
      position: st.pos, trades: st.trades, stats: stats(), equity_curve: st.curve
    }, null, 2);
  }

  /* ------------------------------------------------------------------ wiring */
  function qtyFrom() {
    const el = $('#simQty');
    const v = el ? parseFloat(el.value) : NaN;
    return isFinite(v) && v > 0 ? v : null;
  }

  function describe(r) {
    const t = r.closed.length ? r.closed[0] : null;
    if (t && r.kind === 'reversed') {
      return ['Flattened ' + U.fmtNum(t.qty, 0) + ' @ ' + U.fmtPrice(t.exitAvg, st.dec) + ' · net ' + money(t.net) +
        ' · reversed into ' + (r.side === 'long' ? 'long ' : 'short ') + U.fmtNum(r.qty, 0) + ' @ ' + U.fmtPrice(r.px, st.dec),
        t.net >= 0 ? 'ok' : ''];
    }
    if (t) {
      return ['Closed ' + U.fmtNum(t.qty, 0) + ' @ ' + U.fmtPrice(t.exitAvg, st.dec) + ' · net ' + money(t.net),
        t.net >= 0 ? 'ok' : 'err'];
    }
    if (r.kind === 'add') {
      return ['Added ' + U.fmtNum(r.qty, 0) + ' @ ' + U.fmtPrice(r.px, st.dec) + ' · average now ' + U.fmtPrice(r.avg, st.dec), ''];
    }
    return [(r.side === 'long' ? 'Bought ' : 'Sold short ') + U.fmtNum(r.qty, 0) + ' @ ' + U.fmtPrice(r.px, st.dec) +
      ' · add a stop to make R meaningful', 'ok'];
  }

  /* The level boxes held the previous trade's plan; leaving a stale stop in them invites arming the next
     position at the wrong price. Fills clear them, editing a live bracket does not. */
  function clearLevelInputs() {
    ['#simStop', '#simTgt'].forEach(sel => { const e = $(sel); if (e) e.value = ''; });
  }

  function place(side) {
    const q = qtyFrom();
    if (q === null) { U.toast('Enter a quantity first.', 'warn', 3000); return; }
    const r = order(side, q);
    if (!r.ok) { U.toast(r.msg, 'warn', 5000); return; }
    clearLevelInputs();
    const d = describe(r);
    U.toast(d[0], d[1], 5200);
  }

  function inField(el) {
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable === true);
  }

  function init(bridge) {
    st.bridge = bridge || {};
    const capEl = $('#simCap'), feeEl = $('#simFee'), qtyEl = $('#simQty');
    seedFromSettings();
    if (capEl) capEl.value = String(st.cap);
    if (feeEl) feeEl.value = String(st.feeBps);
    if (qtyEl) qtyEl.value = String(U.store.get('simQty', 1));
    U.on($('#simBuy'), 'click', () => place('long'));
    U.on($('#simSell'), 'click', () => place('short'));
    U.on($('#simFlat'), 'click', () => {
      const r = flatten();
      if (!r.ok) { U.toast(r.msg, 'warn', 3000); return; }
      const t = r.trade;
      clearLevelInputs();
      U.toast('Flattened @ ' + U.fmtPrice(t.exitAvg, st.dec) + ' · net ' + money(t.net), t.net >= 0 ? 'ok' : 'err', 5200);
    });
    U.on($('#simLevels'), 'click', () => {
      const r = setLevels({ stop: $('#simStop').value, target: $('#simTgt').value });
      if (!r.ok) { U.toast(r.msg, 'warn', 7000); return; }
      U.toast('Bracket armed — the stop is tested on every bar after the entry' +
        (r.risk ? ' · risk ' + U.fmtPrice(r.risk, st.dec) + ' per unit.' : '.'), 'ok', 5200);
    });
    U.on($('#simSuggest'), 'click', () => {
      const m = st.view && st.view.model;
      const sug = suggest(m ? m.lastAtr : NaN);
      if (!sug) { U.toast('No ATR on this tape — type the levels yourself.', 'warn', 5000); return; }
      $('#simStop').value = String(U.round(sug.stop, 4));
      $('#simTgt').value = String(U.round(sug.target, 4));
      U.toast('Stop 1 ATR, target 2 ATR off ' + U.fmtPrice(st.pos.avg, st.dec) + ' · press Set levels to arm it.', '', 5200);
    });
    U.on($('#simStop'), 'change', fillStopFromLevels);
    U.on($('#simTgt'), 'change', fillStopFromLevels);
    U.on($('#simUndo'), 'click', () => { if (!undo()) U.toast('Nothing left to undo.', '', 2600); });
    U.on($('#simRedo'), 'click', () => { if (!redo()) U.toast('Nothing to redo.', '', 2600); });
    U.on($('#simReset'), 'click', () => {
      if (!reset()) { U.toast('The book is already empty.', '', 2600); return; }
      U.toast('Simulator cleared — Undo brings the book back.', 'ok');
    });
    [['#simCap', 'simCap', 'cap'], ['#simFee', 'simFeeBps', 'feeBps']].forEach(x => {
      const el = $(x[0]);
      U.on(el, 'change', () => {
        const v = parseFloat(el.value);
        if (!isFinite(v) || v < 0) { sync(); return; }
        st[x[2]] = v;
        U.store.set(x[1], v);
        save(); sync();
      });
    });
    U.on($('#simQty'), 'change', () => {
      const v = parseFloat($('#simQty').value);
      if (isFinite(v) && v > 0) U.store.set('simQty', v);
    });
    /* B and S deal at the cursor, which is how the lecture runs a trade without leaving the keyboard.
       Only while the simulator row is on screen, and never inside a field — the fields still type. */
    U.on(window, 'keydown', e => {
      const bar = $('#simBar');
      if (!bar || bar.hidden || inField(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'b' || e.key === 'B') { e.preventDefault(); place('long'); }
      else if (e.key === 's' || e.key === 'S') { e.preventDefault(); place('short'); }
    });
    sync();
  }

  // A stop typed as a distance ("−12") is what a trader actually thinks in; land it on the entry.
  function fillStopFromLevels() {
    const el = $('#simStop'), p = st.pos;
    if (!el || !p) return;
    const raw = parseFloat(el.value);
    if (!isFinite(raw) || raw >= 0) return;
    el.value = String(U.round(p.avg + raw, 6));
  }

  return {
    VER: VER, CURVE_MAX: CURVE_MAX, MAX_UNDO: MAX_UNDO, DEF_CAP: DEF_CAP,
    sign: sign, perUnit: perUnit, feeOf: feeOf, avgAfter: avgAfter, bracketFill: bracketFill, rOf: rOf,
    unrealOf: unrealOf, statsOf: statsOf, money: money, saneTrade: saneTrade, sanePos: sanePos,
    init: init, attach: attach, sync: sync, layer: layer, paint: paint,
    load: load, save: save, key: () => st.key, bookKey: bookKey,
    order: order, flatten: flatten, setLevels: setLevels, suggest: suggest, onBar: onBar, reset: reset,
    undo: undo, redo: redo, canUndo: () => !!st.undo.length, canRedo: () => !!st.redo.length,
    stats: stats, position: () => st.pos, trades: () => st.trades.slice(), curve: () => st.curve.slice(),
    curBar: curBar, indexForT: indexForT,
    csv: csv, exportJson: exportJson, count: () => st.trades.length + (st.pos ? 1 : 0)
  };
})();
