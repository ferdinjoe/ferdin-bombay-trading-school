/* Structure Desk — market structure engine.
   Design stance (quant book, IN + US):
   1. The close carries the information. Pivots are detected on a close-weighted price and a swing
      that only exists in the wick is never allowed to drive a trend label.
   2. A level break is a hypothesis. It becomes a signal only with volume expansion + close
      acceptance. Everything else is logged as an observation, explicitly not tradeable.
   3. Structure is a state machine over the last two confirmed highs and lows, so a single bar can't
      flip the read. */
SD.Analysis = (function () {
  'use strict';

  const R = SD.U.round;

  /* ------------------------------------------------------------------ helpers */
  function atr(bars, period, idx) {
    // Wilder ATR, cached per run. idx optional: compute only up to that bar.
    const n = bars.length;
    const out = new Array(n).fill(NaN);
    let prev = null, sum = 0, cnt = 0;
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const tr = prev === null ? (b.h - b.l)
        : Math.max(b.h - b.l, Math.abs(b.h - prev.c), Math.abs(b.l - prev.c));
      if (i < period) { sum += tr; cnt++; prev = b; out[i] = sum / Math.max(cnt, 1); continue; }
      out[i] = (out[i - 1] * (period - 1) + tr) / period;
      prev = b;
    }
    return out;
  }

  function closeQuality(b) {
    // 1 = closed on the extreme of the bar, 0 = closed at the opposite end.
    const rng = b.h - b.l;
    if (!(rng > 0)) return 0.5;
    return (b.c - b.l) / rng;
  }

  function wavg(b, cw) {
    // Close-weighted bar price: the body carries the read, the extremes are discounted.
    const typical = (b.h + b.l + b.c) / 3;
    return { high: cw * b.h + (1 - cw) * typical, low: cw * b.l + (1 - cw) * typical, close: b.c };
  }

  /* ------------------------------------------------------------- swing detection */
  function findPivots(bars, cfg, atrArr) {
    const w = cfg.pivotWidth;
    const cw = cfg.closeWeight;
    const highs = [], lows = [];
    const n = bars.length;

    const wh = new Array(n), wl = new Array(n), wc = new Array(n);
    for (let i = 0; i < n; i++) { const x = wavg(bars[i], cw); wh[i] = x.high; wl[i] = x.low; wc[i] = bars[i].c; }

    for (let i = w; i < n - w; i++) {
      let isH = true, isL = true;
      for (let k = 1; k <= w; k++) {
        if (!(wh[i] > wh[i - k] && wh[i] > wh[i + k])) isH = false;
        if (!(wl[i] < wl[i - k] && wl[i] < wl[i + k])) isL = false;
        if (!isH && !isL) break;
      }
      if (isH) highs.push(i);
      if (isL) lows.push(i);
    }

    // A swing that also prints the best *close* in its window is close-backed.
    // Anything else is a wick — a probe into liquidity, useful as a level, not as a trend leg.
    function closeBacked(i, side) {
      for (let k = -w; k <= w; k++) {
        if (k === 0) continue;
        if (side === 'high' && wc[i] < wc[i + k]) return false;
        if (side === 'low' && wc[i] > wc[i + k]) return false;
      }
      return true;
    }

    function build(idxs, side) {
      const res = [];
      for (const i of idxs) {
        const b = bars[i];
        const price = side === 'high' ? b.h : b.l;
        const wprice = side === 'high' ? wh[i] : wl[i];
        const backed = closeBacked(i, side);
        const a = atrArr[i];
        const volMed = SD.U.median(volWindow(bars, i, 20));
        const rvol = volMed > 0 ? b.v / volMed : NaN;
        // Strength: separation from neighbours, in ATR, plus participation at the swing.
        let sep = 0;
        for (let k = 1; k <= w; k++) sep += side === 'high' ? (wprice - wh[i - k]) + (wprice - wh[i + k]) : (wl[i - k] - wprice) + (wl[i + k] - wprice);
        sep /= (2 * w);
        const strength = isFinite(a) && a > 0 ? SD.U.clamp(sep / a, 0, 3) : 0;
        res.push({
          i, t: b.t, side, price, wprice, close: b.c,
          closeBacked: backed,
          quality: side === 'high' ? closeQuality(b) : 1 - closeQuality(b),
          rvol, strength,
          forming: i >= n - w           // right side of the window is still unfinished
        });
      }
      // Non-max suppression: within w bars keep the most extreme so labels don't stack.
      const kept = [];
      for (const p of res) {
        const last = kept[kept.length - 1];
        if (!last || p.i - last.i > w) { kept.push(p); continue; }
        const better = p.side === 'high' ? p.price > last.price : p.price < last.price;
        if (better) kept[kept.length - 1] = p;
      }
      return kept;
    }

    return { highs: build(highs, 'high'), lows: build(lows, 'low') };
  }

  function volWindow(bars, i, len) {
    const out = [];
    for (let k = Math.max(0, i - len); k < i; k++) out.push(bars[k].v);
    return out;
  }

  /* ------------------------------------------------------------------ labelling */
  function label(pivots, side, atrRef, tol) {
    const seq = pivots.filter(p => p.closeBacked); // trend labels use close-backed swings only
    let prev = null;
    for (const p of seq) {
      if (prev) {
        const d = p.price - prev.price;
        const near = isFinite(atrRef) && atrRef > 0 && Math.abs(d) <= tol * atrRef;
        if (near) p.rel = side === 'high' ? 'EQH' : 'EQL';
        else if (side === 'high') p.rel = d > 0 ? 'HH' : 'LH';
        else p.rel = d > 0 ? 'HL' : 'LL';
        p.delta = d;
        p.deltaAtr = isFinite(atrRef) && atrRef > 0 ? d / atrRef : NaN;
      } else {
        p.rel = side === 'high' ? 'H' : 'L';
      }
      prev = p;
    }
    return seq;
  }

  /* ------------------------------------------------------------------ volume */
  function volumeStats(bars, i, cfg) {
    const med = SD.U.median(volWindow(bars, i, 20));
    const b = bars[i];
    const prior = bars[i - 1];
    const dir = prior ? (b.c > prior.c ? 1 : b.c < prior.c ? -1 : 0) : 0;
    return { med, rvol: med > 0 ? b.v / med : NaN, dir };
  }

  function obv(bars) {
    const out = new Array(bars.length).fill(0);
    for (let i = 1; i < bars.length; i++) {
      const d = bars[i].c - bars[i - 1].c;
      out[i] = out[i - 1] + (d > 0 ? bars[i].v : d < 0 ? -bars[i].v : 0);
    }
    return out;
  }

  function sessionVwap(bars, tz, isDaily) {
    // Intraday: VWAP anchored to each exchange-local session. Daily: 20-bar rolling anchor VWAP.
    const out = new Array(bars.length).fill(NaN);
    if (isDaily) {
      let pv = 0, vv = 0;
      const buf = [];
      for (let i = 0; i < bars.length; i++) {
        const tp = (bars[i].h + bars[i].l + bars[i].c) / 3;
        buf.push({ pv: tp * bars[i].v, v: bars[i].v });
        if (buf.length > 20) buf.shift();
        pv = 0; vv = 0;
        for (const x of buf) { pv += x.pv; vv += x.v; }
        out[i] = vv > 0 ? pv / vv : bars[i].c;
      }
      return out;
    }
    let cumPV = 0, cumV = 0, key = null;
    for (let i = 0; i < bars.length; i++) {
      const k = SD.U.dayKey(bars[i].t, tz);
      if (k !== key) { key = k; cumPV = 0; cumV = 0; }
      const tp = (bars[i].h + bars[i].l + bars[i].c) / 3;
      cumPV += tp * bars[i].v; cumV += bars[i].v;
      out[i] = cumV > 0 ? cumPV / cumV : bars[i].c;
    }
    return out;
  }

  function volumeProfile(bars, bins) {
    let lo = Infinity, hi = -Infinity;
    for (const b of bars) { if (b.l < lo) lo = b.l; if (b.h > hi) hi = b.h; }
    if (!isFinite(lo) || !(hi > lo)) return { poc: NaN, lo, hi, hist: [] };
    const size = (hi - lo) / bins;
    const hist = new Array(bins).fill(0);
    for (const b of bars) {
      const tp = (b.h + b.l + b.c) / 3;
      const k = SD.U.clamp(Math.floor((tp - lo) / size), 0, bins - 1);
      hist[k] += b.v;
    }
    let best = 0;
    for (let i = 1; i < bins; i++) if (hist[i] > hist[best]) best = i;
    return { poc: lo + (best + 0.5) * size, lo, hi, hist, size };
  }

  /* ------------------------------------------------------------------ trendline
     Least squares through the close-weighted swing prices of one side. Wicks are deliberately
     left out: a line drawn through spikes describes where liquidity was hunted, not the trend
     the closes actually made. The recent leg only (max 6 anchors) keeps the slope current. */
  function fitTrendline(pool, bars, lastAtr) {
    const pts = pool.slice();
    if (pts.length < 2) return null;
    const use = pts.slice(-Math.min(6, pts.length));
    const m = use.length;
    let sx = 0, sy = 0, sxy = 0, sxx = 0;
    for (const p of use) { sx += p.i; sy += p.wprice; sxy += p.i * p.wprice; sxx += p.i * p.i; }
    const den = m * sxx - sx * sx;
    if (!isFinite(den) || den === 0) return null;
    const slope = (m * sxy - sx * sy) / den;
    const intercept = (sy - slope * sx) / m;

    // R^2 over the anchors themselves: how much of the swing scatter the line explains.
    const meanY = sy / m;
    let sst = 0, sse = 0;
    for (const p of use) {
      const f = intercept + slope * p.i;
      sst += (p.wprice - meanY) * (p.wprice - meanY);
      sse += (p.wprice - f) * (p.wprice - f);
    }
    const fit = sst > 0 ? 1 - sse / sst : 1;
    const n = bars.length;
    const at = i => intercept + slope * i;
    return {
      side: use[0].side, anchors: m, from: use[0].i, lastAnchor: use[m - 1].i, to: n - 1,
      slope, slopeAtr: isFinite(lastAtr) && lastAtr > 0 ? slope / lastAtr : NaN,
      atFrom: at(use[0].i), atLast: at(n - 1), fit
    };
  }

  /* Two points always make a line, so a low-fit line is noise, not a trend. 0.5 is the level at
     which the line explains more of the scatter than the flat mean does. */
  const TREND_FIT_MIN = 0.5;

  function trendlines(confirmedHighs, confirmedLows, bars, lastAtr) {
    const hi = fitTrendline(confirmedHighs, bars, lastAtr);
    const lo = fitTrendline(confirmedLows, bars, lastAtr);
    const out = {
      high: hi && hi.fit >= TREND_FIT_MIN ? hi : null,
      low: lo && lo.fit >= TREND_FIT_MIN ? lo : null,
      rejected: { high: hi ? hi.fit : NaN, low: lo ? lo.fit : NaN }
    };
    const n = bars.length;
    if (out.low) {
      const linePrev = out.low.atLast - out.low.slope;
      out.supportHeld = bars[n - 1].c >= out.low.atLast;
      // A break only counts when the bar before it was still standing on the line.
      out.supportBroken = !out.supportHeld && n > 1 && bars[n - 2].c >= linePrev;
    }
    if (out.high) {
      const linePrev = out.high.atLast - out.high.slope;
      out.resistanceHeld = bars[n - 1].c <= out.high.atLast;
      out.resistanceBroken = !out.resistanceHeld && n > 1 && bars[n - 2].c <= linePrev;
    }
    return out;
  }

  /* ------------------------------------------------------------------ main */
  /* Structure read from the confirmed swing pairs, plus the levels that actually bind price.
     Kept separate from run() so a one-sided pool can be labelled without a live feed. */
  function scoreStructure(bars, lastAtr, confirmedHighs, confirmedLows, overhead, floor, tol) {
    const n = bars.length;
    const last = bars[n - 1];
    const h2 = confirmedHighs[confirmedHighs.length - 1];
    const h1 = confirmedHighs[confirmedHighs.length - 2];
    const l2 = confirmedLows[confirmedLows.length - 1];
    const l1 = confirmedLows[confirmedLows.length - 2];
    const oh = overhead ? overhead.price : null;
    const fl = floor ? floor.price : null;
    let structure = { state: 'insufficient', title: 'Not enough confirmed swings', tone: 'flat',
      sub: 'Widen the window or lower the pivot width; structure needs at least two close-backed swings on each side.',
      bullScore: NaN, runBars: 0, dH: NaN, dL: NaN, equalHighs: false, equalLows: false };

    if (h2 && l2) {
      const dH = isFinite(lastAtr) && lastAtr > 0 && h1 ? (h2.price - h1.price) / lastAtr : 0;
      const dL = isFinite(lastAtr) && lastAtr > 0 && l1 ? (l2.price - l1.price) / lastAtr : 0;
      const upLeg = h1 ? h2.price > h1.price + tol * lastAtr : false;
      const downLeg = h1 ? h2.price < h1.price - tol * lastAtr : false;
      const upLow = l1 ? l2.price > l1.price + tol * lastAtr : false;
      const downLow = l1 ? l2.price < l1.price - tol * lastAtr : false;
      const eqH = h1 ? Math.abs(h2.price - h1.price) <= tol * lastAtr : false;
      const eqL = l1 ? Math.abs(l2.price - l1.price) <= tol * lastAtr : false;

      let st, title, sub, tone;
      if (upLeg && upLow) { st = 'uptrend'; tone = 'bull'; title = 'Bullish structure · higher highs & higher lows';
        sub = 'Buyers are defending each pullback and paying for each push. Continuation needs acceptance above ' +
          SD.U.fmtPrice(oh === null ? h2.price : oh) + '.'; }
      else if (downLeg && downLow) { st = 'downtrend'; tone = 'bear'; title = 'Bearish structure · lower highs & lower lows';
        sub = 'Each rally is sold into a lower print. Continuation needs acceptance below ' +
          SD.U.fmtPrice(fl === null ? l2.price : fl) + '.'; }
      else if (upLeg && downLow) { st = 'expanding'; tone = 'range';
        title = 'Expanding range · higher high and lower low';
        sub = 'Both sides are taking liquidity and the range is widening. No directional edge — trade the edges or wait for contraction.'; }
      else if (downLeg && upLow) { st = 'compression'; tone = 'range';
        title = 'Contracting range · lower high and higher low';
        sub = 'Trades are overlapping inside the prior range and energy is building. Wait for the accepted break; do not pre-empt it.'; }
      else { st = 'neutral'; tone = 'range'; title = 'Mixed sequence · no clean structure';
        sub = 'The last swings do not form a readable pair on both sides. Widen the window or raise the pivot width before acting.'; }

      if (eqH) { st = 'eqh'; tone = 'range'; title = 'Equal highs under the tape'; sub = 'Twin highs at ' + SD.U.fmtPrice(h2.price) + ' pool resting stops. Expect a sweep before any true move.'; }
      if (eqL && st === 'eqh') { title = 'Equal highs and equal lows'; sub = 'A bracketed range: both extremes are liquidity, neither is information yet.'; }
      else if (eqL) { st = 'eql'; tone = 'range'; title = 'Equal lows under the tape'; sub = 'Twin lows at ' + SD.U.fmtPrice(l2.price) + ' pool resting stops. Expect a sweep before any true move.'; }

      // Run length: bars since the last confirmed swing of either type flipped the read.
      const runBars = n - 1 - Math.max(h2.i, l2.i);

      /* Score only when both sides carry a readable pair. A one-sided delta averaged against a
         fabricated zero invents conviction, and a linear ATR scale saturates on daily+ data, so
         the mean delta is pushed through a bounded tanh. */
      const both = !!(h1 && l1) && isFinite(dH) && isFinite(dL);
      const bullScore = both
        ? SD.U.clamp(Math.round(50 + 40 * Math.tanh(((dH + dL) / 2) / 4)), 1, 99)
        : NaN;

      structure = {
        state: st, title, sub, tone,
        bullScore, runBars, dH, dL, equalHighs: eqH, equalLows: eqL,
        lastHigh: h2, lastLow: l2, prevHigh: h1, prevLow: l1,
        resistance: overhead, support: floor
      };
    }

    const rangeLo = floor ? floor.price : Math.min.apply(null, bars.map(b => b.l));
    const rangeHi = overhead ? overhead.price : Math.max.apply(null, bars.map(b => b.h));
    structure.rangeLo = rangeLo;
    structure.rangeHi = rangeHi;
    structure.posInRange = rangeHi > rangeLo ? SD.U.clamp((last.c - rangeLo) / (rangeHi - rangeLo), 0, 1) : 0.5;
    structure.resistance = overhead || structure.resistance || null;
    structure.support = floor || structure.support || null;
    structure.distRes = overhead && last.c > 0 ? 100 * (overhead.price - last.c) / last.c : NaN;
    structure.distSup = floor && last.c > 0 ? 100 * (last.c - floor.price) / last.c : NaN;
    return structure;
  }

  function run(series, cfg) {
    const bars = series.bars;
    const n = bars.length;
    series.decimals = SD.U.priceDecimals(bars[n - 1].c);
    const isDaily = (series.intervalSeconds || 86400) >= 86400;
    const atrArr = atr(bars, cfg.atrPeriod);
    const { highs, lows } = findPivots(bars, cfg, atrArr);

    const lastAtr = atrArr[n - 1];
    const tol = 0.25;
    label(highs, 'high', lastAtr, tol);
    label(lows, 'low', lastAtr, tol);

    const swings = highs.concat(lows).sort((a, b) => a.i - b.i);
    const confirmedHighs = highs.filter(p => p.closeBacked && !p.forming);
    const confirmedLows = lows.filter(p => p.closeBacked && !p.forming);
    const last = bars[n - 1];

    // Nearest unbroken swing on each side of the last close — the levels that actually bind.
    const overhead = confirmedHighs.filter(p => p.price > last.c).sort((a, b) => a.price - b.price)[0] || null;
    const floor = confirmedLows.filter(p => p.price < last.c).sort((a, b) => b.price - a.price)[0] || null;

    const structure = scoreStructure(bars, lastAtr, confirmedHighs, confirmedLows, overhead, floor, tol);
    const rangeLo = structure.rangeLo, rangeHi = structure.rangeHi, posInRange = structure.posInRange;
    const trend = trendlines(confirmedHighs, confirmedLows, bars, lastAtr);

    /* ---- volume overlays ---- */
    const obvArr = obv(bars);
    const vwapArr = sessionVwap(bars, series.timezone, isDaily);
    const vp = volumeProfile(bars.slice(Math.max(0, n - 160)), 44);
    const vs = volumeStats(bars, n - 1, cfg);
    const upVolShare = (() => {
      const look = Math.min(cfg.lookback * 12, n - 1, 60);
      let up = 0, tot = 0;
      for (let i = n - look; i < n; i++) {
        if (i < 1) continue;
        tot += bars[i].v;
        if (bars[i].c > bars[i - 1].c) up += bars[i].v;
      }
      return tot > 0 ? up / tot : NaN;
    })();
    const obvSlope = (() => {
      const m = Math.min(20, n - 1);
      if (m < 4) return NaN;
      const a = obvArr[n - m], b2 = obvArr[n - 1];
      const av = SD.U.median(volWindow(bars, n - 1, m)) || 1;
      return (b2 - a) / (av * m);
    })();

    /* ---- OBV vs price divergence on the confirmed swings ---- */
    let divergence = null;
    const h2 = structure.lastHigh, h1 = structure.prevHigh, l2 = structure.lastLow, l1 = structure.prevLow;
    if (h2 && h1 && l2) {
      const o2 = obvArr[h2.i], o1 = obvArr[h1.i];
      const priceUp = h2.price > h1.price;
      const obvDown = o2 < o1 * 0.999;
      if (priceUp && obvDown) divergence = { kind: 'bearish', txt: 'Price made a higher high but OBV made a lower high — participation did not expand with the move.' };
      const l2v = obvArr[l2.i], l1v = l1 ? obvArr[l1.i] : NaN;
      if (l1 && l2.price > l1.price && l2v > l1v * 1.001 && priceUp) divergence = null;
      const priceDown = h1 && h2.price < h1.price;
      if (priceDown && obvArr[h2.i] > obvArr[h1.i]) divergence = { kind: 'bullish', txt: 'Price made a lower high while OBV improved — distribution is not confirming the fade.' };
    }

    /* ---- events: breakouts / breakdowns / failures ---- */
    const events = detectBreaks(bars, swings, atrArr, cfg, series);

    /* ---- signals: only confirmed events, with a plan ---- */
    const signals = [];
    const watch = [];
    for (const ev of events) {
      if (ev.confirmed) { signals.push(buildPlan(ev, swings, bars, atrArr, cfg)); }
      else watch.push(ev);
    }
    signals.sort((a, b) => b.i - a.i);
    watch.sort((a, b) => b.i - a.i);

    /* ---- doji prints, labelled with the trend that owned the bar ---- */
    const doji = scanDojis(bars, cfg, atrArr, highs, lows);

    /* ---- long-shadow family: hammer / hanging man / inverted hammer / shooting star ---- */
    const hammer = scanHammers(bars, cfg, atrArr, highs, lows);

    /* A pattern suggestion has to say which candle it came from. "3 bars ago" is true of a stale tape
       right up to the moment the tape grows, and a plan you cannot line up against the chart is a plan
       the class cannot check. Stamped here, in the tape's own timezone, so every tab quotes one date
       rather than each view re-deriving it from bar indices. */
    const when = t => SD.U.fmtBarTime(t, series.granularity, series.timezone);
    [doji.list, hammer.list].forEach(list => list.forEach(x => {
      x.date = when(x.t);
      if (x.hit) x.hit.date = when(x.hit.t);
      if (x.follow) x.follow.date = when(x.follow.t);
      if (x.book && x.book.follow && x.book.follow.t) x.book.follow.date = when(x.book.follow.t);
    }));

    /* ---- quality notes ---- */
    const quality = [];
    const zeroVol = bars.filter(b => b.v === 0).length;
    if (zeroVol > n * 0.2) quality.push({ lvl: 'warn', txt: (100 * zeroVol / n).toFixed(0) + '% of bars carry no volume. Volume confirmation is unavailable on this feed — treat all breaks as unconfirmed.' });
    if (cfg.requireVolume && zeroVol > n * 0.2) quality.push({ lvl: 'warn', txt: 'Strict mode is on, so nothing here is flagged tradeable. Load a volume-bearing feed or paste OHLCV.' });
    const gaps = (() => { let g = 0; const step = series.intervalSeconds * 1000; for (let i = 1; i < n; i++) if (bars[i].t - bars[i - 1].t > step * 4) g++; return g; })();
    if (gaps) quality.push({ lvl: 'info', txt: gaps + ' session gap(s) inside the window. Weekly/monthly buckets are calendar-based, so swing spacing is uneven.' });
    if (!last.closed) quality.push({ lvl: 'info', txt: 'Last bar is still forming and is excluded from pivot confirmation — its close is not yet a fact.' });
    if (confirmedHighs.length < 2 || confirmedLows.length < 2) quality.push({ lvl: 'warn', txt: 'Fewer than two close-backed swings on one side. Structure read is weak; widen the window.' });
    const stale = series.via !== 'manual' && series.regularMarketTime ? (Date.now() - series.regularMarketTime) / 3600000 : null;
    if (stale !== null && stale > 6) quality.push({ lvl: 'info', txt: 'Quote is ' + R(stale, 1) + 'h old — venue is outside its session. Levels are valid, freshness is not.' });

    const readouts = buildReadouts(bars, structure, cfg, vs, vp, series, lastAtr, posInRange, vwapArr[n - 1], upVolShare, obvSlope, trend);
    /* The newest unset doji prints levels the tape itself produced, so it earns a row in the same
       table as support, resistance and VWAP instead of living only in its own card. The note carries
       the class's verdict too, because a shape the lesson would not trade is not a level to set an
       alarm on. */
    if (doji.armed) {
      readouts.push({ k: 'Doji · ' + doji.armed.label.toLowerCase() + ' (' + doji.armed.trendLabel + ')',
        v: SD.U.fmtPrice(doji.armed.buyAbove) + ' / ' + SD.U.fmtPrice(doji.armed.sellBelow),
        note: doji.armed.date + ' · ' + doji.armed.ago + ' bars ago · stop ' + SD.U.fmtPrice(doji.armed.stop) + ' — ' + doji.armed.stopSrc +
          ' · class book: ' + doji.armed.book.verdict +
          (doji.armed.book.reasons.length ? ' (' + doji.armed.book.reasons[0].replace(/\.$/, '') + ')' : '') +
          (doji.noVol ? ' · no volume series, so acceptance cannot be confirmed' : '') });
    }
    /* A hammer print earns the same row: the shadow is the level being tested, so the numbers are
       as actionable as support and resistance, and the resolution is said out loud. */
    if (hammer.armed) {
      readouts.push({ k: 'Hammer · ' + hammer.armed.label.toLowerCase() + ' (' + hammer.armed.trendLabel + ')',
        v: SD.U.fmtPrice(hammer.armed.buyAbove) + ' / ' + SD.U.fmtPrice(hammer.armed.sellBelow),
        note: hammer.armed.date + ' · ' + hammer.armed.ago + ' bars ago · stop ' + SD.U.fmtPrice(hammer.armed.stop) + ' — ' + hammer.armed.stopSrc +
          (hammer.armed.atEdge ? ' · shadow at a confirmed swing' : ' · shadow mid-range') +
          ' · class book: ' + hammer.armed.book.verdict +
          (hammer.armed.book.reasons.length ? ' (' + hammer.armed.book.reasons[0].replace(/\.$/, '') + ')' : '') +
          (hammer.noVol ? ' · no volume series, so acceptance cannot be confirmed' : '') });
    }
    /* The plan the class would actually have taken — raw extremes, 1:1.5 target, next-candle entry —
       printed as its own row because these are the three numbers a book gets written against. */
    const take = [doji.take, hammer.take].filter(Boolean).sort((a, b) => b.i - a.i)[0];
    if (take) {
      readouts.push({ k: 'Class plan · ' + take.label.toLowerCase() + (take.book.kind === 'doji' ? ' (doji)' : ' (hammer)') + ' · ' + take.book.side,
        v: SD.U.fmtPrice(take.book.entry) + ' / ' + SD.U.fmtPrice(take.book.stop),
        note: 'printed ' + take.date + ' · target ' + SD.U.fmtPrice(take.book.target) + ' (' + R2(take.book.gainPct) + '%, 1:' + take.book.rr + ') · stop costs ' +
          R2(take.book.cost) + '% of ' + take.book.stopCap + '% budget · run-in ' + R1(Math.abs(take.book.runIn)) +
          '% over ' + take.book.back + ' bars · ' + take.ago + ' bar(s) old, entry taken on the candle after this one' });
    }
    if (hammer.reversal) {
      const r = hammer.reversal;
      readouts.push({ k: 'Hammer · ' + r.label.toLowerCase() + ' reversal held',
        v: SD.U.fmtPrice(r.hit.close) + ' (' + r.hit.dir + ' close)',
        note: r.date + ' · ' + r.ago + ' bars ago · ' + (r.hit.confirmed ? 'volume-accepted at RVOL ' + R2(r.hit.rvol) + '× on ' + r.hit.date : 'closed through without volume backing') +
          ' · ' + r.hit.held + '-bar hold' + (r.follow ? ' · ' + r.follow.kind + ' at ' + SD.U.fmtPrice(r.follow.price) + ' on ' + r.follow.date : ' · no follow-through swing yet') +
          ' · this window: ' + hammer.resolved.reversed + ' print(s) reversed, ' + hammer.resolved.failed + ' failed' });
    }

    return {
      series, bars, cfg, swings, highs, lows, confirmedHighs, confirmedLows,
      atr: atrArr, lastAtr, obv: obvArr, vwap: vwapArr, vwapLast: vwapArr[n - 1],
      vp, volume: { rvol: vs.rvol, med20: vs.med, upVolShare, obvSlope },
      structure, trend, posInRange, rangeLo, rangeHi, events, signals, watch, dojis: doji, hammers: hammer, quality, divergence,
      last, dec: SD.U.priceDecimals(last.c),
      readouts: readouts
    };
  }

  /* ------------------------------------------------------------------ breaks
     No lookahead: a swing at bar p is only usable from bar p+width onward, because its
     right-hand window has to finish before the market tells you it was a swing. */
  function detectBreaks(bars, swings, atrArr, cfg, series) {
    const events = [];
    const n = bars.length;
    const w = cfg.pivotWidth;

    const rvolAt = i => {
      const med = SD.U.median(volWindow(bars, i, 20));
      return med > 0 ? bars[i].v / med : NaN;
    };

    for (const side of ['high', 'low']) {
      const pool = swings.filter(s => s.side === side && (s.closeBacked || cfg.wickPivots)).sort((a, b) => a.i - b.i);
      let ptr = 0;
      let level = null;
      let ep = null;                 // one observation per level visit
      let confirmedLevel = null;     // for causal failure detection

      const above = (b, lv, m) => side === 'high' ? b.c > lv.price + m : b.c < lv.price - m;
      const holds = (b, lv) => side === 'high' ? b.c > lv.price : b.c < lv.price;

      for (let i = 0; i < n; i++) {
        while (ptr < pool.length && pool[ptr].i + w <= i) {
          level = pool[ptr]; ep = null; confirmedLevel = null; ptr++;
        }
        if (!level || i <= level.i + w) continue;

        const b = bars[i];
        const at = isFinite(atrArr[i]) ? atrArr[i] : level.price * 0.002;
        const unit = at > 0 ? at : level.price * 0.002;
        const margin = (cfg.breakMargin || 0) * unit;

        // A close back through a level we already accepted is the trap print, not a new signal.
        if (confirmedLevel && holdsAgainst(b, side, confirmedLevel.price)) {
          events.push({
            i, t: b.t, side, dir: 'fail', level: confirmedLevel.price, levelI: confirmedLevel.levelI,
            price: b.c, atr: at, rvol: rvolAt(i), sustain: 0, acceptance: false, confirmed: false,
            failed: true, brokenFrom: confirmedLevel.i, wickOnly: !!confirmedLevel.wickOnly,
            reasons: ['price reclaimed the level — the accepted break was a trap']
          });
          confirmedLevel = null;
          level = null; ep = null;
          continue;
        }

        if (!above(b, level, margin)) { ep = null; continue; }   // pullback: allow a fresh observation

        const cq = closeQuality(b);
        const acceptance = side === 'high' ? cq >= 0.58 : cq <= 0.42;
        const rvol = rvolAt(i);
        const volOk = isFinite(rvol) && rvol >= cfg.rvolThreshold;

        // Causal sustain: the acceptance run must already be in the tape behind this bar.
        let held = 1;
        for (let k = 1; k < cfg.sustainBars; k++) {
          const j = i - k;
          if (j <= level.i + w) break;
          if (!holds(bars[j], level)) break;
          const rv = rvolAt(j);
          if (isFinite(rv) && rv >= cfg.rvolThreshold * 0.75) held++;
        }
        const sustainOk = held >= cfg.sustainBars;

        const confirmed = volOk && acceptance && sustainOk;
        if (confirmed && ep && ep.confirmed) continue;
        if (!confirmed && ep && ep.observed) continue;

        const reasons = [];
        if (!volOk) reasons.push(isFinite(rvol) ? 'RVOL ' + U2(rvol) + '× vs ' + U2(cfg.rvolThreshold) + '× required' : 'volume unavailable on this feed');
        if (!acceptance) reasons.push('closed in the ' + (side === 'high' ? 'lower' : 'upper') + ' half of the bar — a wick probe, not acceptance');
        if (!sustainOk) reasons.push('acceptance run ' + held + ' of ' + cfg.sustainBars + ' bars');

        events.push({
          i, t: b.t, side, dir: side === 'high' ? 'up' : 'down',
          level: level.price, levelI: level.i, levelCloseBacked: !!level.closeBacked,
          price: b.c, atr: at, rvol, sustain: held, acceptance, confirmed, reasons,
          wickOnly: !level.closeBacked, dist: Math.abs(b.c - level.price) / unit
        });
        ep = { observed: true, confirmed };
        if (confirmed) confirmedLevel = { price: level.price, levelI: level.i, i, wickOnly: !level.closeBacked };
      }

      if (level && !confirmedLevel) {
        const b = bars[n - 1];
        const dist = side === 'high' ? (level.price - b.c) / b.c : (b.c - level.price) / b.c;
        if (dist >= 0 && dist <= 0.03) {
          events.push({
            i: n - 1, t: b.t, side, dir: 'test', level: level.price, levelI: level.i,
            price: b.c, atr: isFinite(atrArr[n - 1]) ? atrArr[n - 1] : b.c * 0.005,
            rvol: rvolAt(n - 1), sustain: 0, acceptance: false, confirmed: false, pending: true, dist,
            levelCloseBacked: !!level.closeBacked, wickOnly: !level.closeBacked,
            reasons: ['pressing the level with no close through it yet']
          });
        }
      }
    }
    events.sort((a, b) => a.i - b.i);
    return events;
  }

  function holdsAgainst(b, side, price) {
    return side === 'high' ? b.c < price : b.c > price;
  }
  function U2(v) { return SD.U.round(v, 2); }

  /* ------------------------------------------------------------------ plan */
  function buildPlan(ev, swings, bars, atrArr, cfg) {
    const i = ev.i;
    const at = atrArr[i];
    const entry = ev.price;
    let stop = null, stopSrc = '';
    if (ev.side === 'high') {
      const lows = swings.filter(s => s.side === 'low' && s.closeBacked && s.i <= i && s.price < entry).sort((a, b) => b.price - a.price);
      if (lows.length) { stop = lows[0].price; stopSrc = 'swing low ' + SD.U.fmtBarTime(lows[0].t, '', null); }
    } else {
      const highs = swings.filter(s => s.side === 'high' && s.closeBacked && s.i <= i && s.price > entry).sort((a, b) => a.price - b.price);
      if (highs.length) { stop = highs[0].price; stopSrc = 'swing high ' + SD.U.fmtBarTime(highs[0].t, '', null); }
    }
    // A structural stop hugging the entry is noise, not risk: widen to 1.5× ATR.
    if (stop === null || Math.abs(entry - stop) < 0.6 * at) {
      stop = ev.side === 'high' ? entry - 1.5 * at : entry + 1.5 * at;
      stopSrc = '1.5× ATR fallback';
    }
    const risk = Math.abs(entry - stop);
    const priorLeg = Math.abs(ev.level - (ev.side === 'high'
      ? Math.min.apply(null, bars.slice(Math.max(0, ev.levelI - 40), ev.levelI + 1).map(b => b.l))
      : Math.max.apply(null, bars.slice(Math.max(0, ev.levelI - 40), ev.levelI + 1).map(b => b.h))));
    const t1 = ev.side === 'high' ? entry + 1.5 * risk : entry - 1.5 * risk;
    const t2 = ev.side === 'high' ? entry + priorLeg : entry - priorLeg;
    return Object.assign({}, ev, {
      entry, stop, stopSrc, risk,
      riskPct: 100 * risk / entry,
      t1, t2,
      rr: risk > 0 ? Math.abs(t2 - entry) / risk : NaN,
      targetKind: 'measured move from the prior leg',
      plan: ev.side === 'high'
        ? 'Long acceptance above ' + SD.U.fmtPrice(ev.level) + '. Invalidate on a close back under the level, not on an intraday dip.'
        : 'Short acceptance below ' + SD.U.fmtPrice(ev.level) + '. Invalidate on a close back above the level.'
    });
  }

  /* ------------------------------------------------------------------ readouts */
  function buildReadouts(bars, structure, cfg, vs, vp, series, lastAtr, posInRange, vwap, upVolShare, obvSlope, trend) {
    const last = bars[bars.length - 1];
    const rows = [];
    const push = (k, v, note) => rows.push({ k, v, note: note || '' });
    push('Last close', SD.U.fmtPrice(last.c, series.decimals || 2), last.closed ? 'bar closed' : 'bar forming');
    push('ATR(' + cfg.atrPeriod + ')', SD.U.fmtPrice(lastAtr, 4), isFinite(lastAtr) ? R(100 * lastAtr / last.c, 2) + '% of price' : '');
    push('RVOL of last bar', isFinite(vs.rvol) && vs.rvol > 0 ? R(vs.rvol, 2) + '×' : '—', 'median 20-bar vol ' + SD.U.fmtVolume(vs.med));
    push('VWAP', SD.U.fmtPrice(vwap), (series.intervalSeconds >= 86400 ? '20-bar rolling' : 'session anchored') + (isFinite(vwap) && last.c > vwap ? ' · price above' : ' · price below'));
    push('Volume POC', SD.U.fmtPrice(vp.poc), 'highest-volume bin in window');
    push('Up-volume share', isFinite(upVolShare) ? R(100 * upVolShare, 1) + '%' : '—', upVolShare > 0.55 ? 'accumulating' : upVolShare < 0.45 ? 'distributing' : 'balanced');
    push('OBV slope', isFinite(obvSlope) ? R(obvSlope, 3) : '—', obvSlope > 0 ? 'buying pressure' : obvSlope < 0 ? 'selling pressure' : '');
    push('Range position', R(100 * posInRange, 0) + '%', 'of ' + SD.U.fmtPrice(structure.rangeLo || 0) + ' → ' + SD.U.fmtPrice(structure.rangeHi || 0));
    if (structure.resistance) push('Nearest resistance', SD.U.fmtPrice(structure.resistance.price),
      (isFinite(structure.distRes) ? R(structure.distRes, 2) + '% · ' + (isFinite(lastAtr) ? R((structure.resistance.price - last.c) / lastAtr, 1) + '× ATR' : '') : 'at price') + ' · ' + (structure.resistance.rel || 'H'));
    if (structure.support) push('Nearest support', SD.U.fmtPrice(structure.support.price),
      (isFinite(structure.distSup) ? R(structure.distSup, 2) + '% below · ' + (isFinite(lastAtr) ? R((last.c - structure.support.price) / lastAtr, 1) + '× ATR' : '') : 'at price') + ' · ' + (structure.support.rel || 'L'));
    push('Bars in current leg', String(structure.runBars || 0), '');
    pushTrend(trend, 'Trendline · highs');
    pushTrend(trend, 'Trendline · lows');
    push('Confirm bar', cfg.rvolThreshold + '× vol · ' + cfg.sustainBars + '-bar sustain · ' + cfg.breakMargin + '× ATR margin', cfg.requireVolume ? 'strict: no volume, no signal' : 'volume optional');

    function pushTrend(t, label) {
      const line = label.indexOf('highs') >= 0 ? t.high : t.low;
      if (!line) {
        const f = t.rejected[label.indexOf('highs') >= 0 ? 'high' : 'low'];
        push(label, 'none', isFinite(f) ? 'swing scatter fits a line at R2 ' + R(f, 2) + ' · too noisy to draw' : 'needs two close-backed swings');
        return;
      }
      const dir = line.slope > 0 ? 'rising' : line.slope < 0 ? 'falling' : 'flat';
      push(label, SD.U.fmtPrice(line.atLast), dir + ' · ' + (isFinite(line.slopeAtr) ? R(Math.abs(line.slopeAtr), 3) + ' ATR/bar' : 'slope n/a') +
        ' · ' + line.anchors + ' anchors · R2 ' + R(line.fit, 2));
    }
    return rows;
  }

  /* ------------------------------------------------------------------ dojis
     A doji is a bar whose body is a rounding error against its own range — it opened and closed at
     the same place after both sides tried to push. On its own that is indecision, not a signal, so
     every print is labelled with the structure state the engine knew *at that bar*, using only
     swings that had already confirmed (pivot width elapsed, no lookahead). The three numbers a book
     can act on come from the bar's own extremes plus the same break margin the engine demands of
     any level, and a stop taken from the same structural rule as buildPlan(). */

  const DOJI_BODY = 0.12;    // body as a fraction of the bar's range
  const DOJI_RANGE = 0.35;   // a doji on a bar narrower than this many ATR is a quiet tape, not a fight
  const DOJI_TOL = 0.25;     // swing-comparison tolerance, same as the structure state machine

  /* Shadow geometry decides the name. Body is already known to be small, so the two shadows
     together carry ~the whole range. */
  function dojiShape(b, rng, at) {
    const up = b.h - Math.max(b.o, b.c);
    const dn = Math.min(b.o, b.c) - b.l;
    if (dn >= 0.6 * rng && up <= 0.15 * rng) return { k: 'dragonfly', label: 'Dragonfly doji', note: 'the low was taken and none of it held' };
    if (up >= 0.6 * rng && dn <= 0.15 * rng) return { k: 'gravestone', label: 'Gravestone doji', note: 'the high was lifted out and buyers left holding' };
    if (up >= 0.3 * rng && dn >= 0.3 * rng && at > 0 && rng >= 1.2 * at) return { k: 'long-legged', label: 'Long-legged doji', note: 'both sides took liquidity over a full bar' };
    /* A body small against its own range can still be visible on the screen. The class draws that
       line at a quarter of a percent between the open and the close: at or under it the bar is a
       cross, above it the same bar is a spinning top — still indecision, still not a trade. */
    const ocFrac = b.o > 0 ? 100 * Math.abs(b.c - b.o) / b.o : 0;
    if (ocFrac > BOOK_OCF) return { k: 'spinning', label: 'Spinning top', note: 'open and close ' + R2(ocFrac) + '% apart — a doji with a visible body' };
    return { k: 'cross', label: 'Doji', note: Math.abs(b.o - b.c) <= 0.02 * rng ? 'open and close inside a tick' : 'indecision inside the bar' };
  }

  /* Same two distance rules buildPlan uses: a structural level hugging the entry is noise, and with
     no level on that side the stop falls back to 1.5× ATR. The boundary is the *nearer* of the bar's
     own extreme and the closest confirmed swing — a swing low 40 points under a doji is not the risk
     you took when you bought that doji's high. Shared by the doji and hammer books. */
  function patternStop(entry, side, pool, b, at) {
    if (!isFinite(at) || at <= 0) return { stop: NaN, src: 'no ATR on this feed' };
    if (side === 'long') {
      const s = pool.filter(p => p.price < entry).sort((a, c) => c.price - a.price)[0];
      const useSwing = s && s.price > b.l;
      const base = useSwing ? s.price : b.l;
      const src = useSwing ? 'below the confirmed swing low' : 'below the bar low';
      if (entry - base < 0.6 * at) return { stop: entry - 1.5 * at, src: '1.5× ATR below entry' };
      return { stop: base, src: src };
    }
    const s = pool.filter(p => p.price > entry).sort((a, c) => a.price - c.price)[0];
    const useSwing = s && s.price < b.h;
    const base = useSwing ? s.price : b.h;
    const src = useSwing ? 'above the confirmed swing high' : 'above the bar high';
    if (base - entry < 0.6 * at) return { stop: entry + 1.5 * at, src: '1.5× ATR above entry' };
    return { stop: base, src: src };
  }

  function patternTarget(entry, side, pool, edge) {
    const s = side === 'long'
      ? pool.filter(p => p.price > entry).sort((a, b) => a.price - b.price)[0]
      : pool.filter(p => p.price < entry).sort((a, b) => b.price - a.price)[0];
    if (s) return s.price;
    return isFinite(edge) && (side === 'long' ? edge > entry : edge < entry) ? edge : NaN;
  }

  function scanDojis(bars, cfg, atrArr, highs, lows) {
    const n = bars.length, w = cfg.pivotWidth;
    const bodyMax = isFinite(cfg.dojiBody) ? cfg.dojiBody : DOJI_BODY;
    const minRange = isFinite(cfg.dojiRange) ? cfg.dojiRange : DOJI_RANGE;
    const margin = isFinite(cfg.breakMargin) ? cfg.breakMargin : 0.15;
    const noVol = bars.every(b => !(b.v > 0));
    const res = { list: [], latest: null, armed: null, skipped: 0, warmup: 0, noAtr: 0, bodyMax, minRange, margin,
      counts: { up: 0, down: 0, other: 0 }, noVol: noVol };
    if (n < w * 2 + 4) return res;

    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const rng = b.h - b.l;
      if (!(rng > 0)) continue;                        // a locked bar is a feed artefact, not a doji
      if (Math.abs(b.c - b.o) > bodyMax * rng) continue;
      /* Warm-up bars are left blank rather than read: the first bars have no ATR window and no
         confirmed swing behind them, so anything printed there would be a fabricated context. */
      if (i < Math.max(cfg.atrPeriod, 2 * w)) { res.warmup++; continue; }
      const at = atrArr[i];
      if (!(at > 0)) { res.noAtr++; continue; }
      if (rng < minRange * at) { res.skipped++; continue; }

      /* Only swings that had already earned confirmation by bar i. A pivot at index p is not a fact
         until its right-hand window closes, so p + w <= i. */
      const knownH = highs.filter(s => s.closeBacked && s.i + w <= i);
      const knownL = lows.filter(s => s.closeBacked && s.i + w <= i);
      const overhead = knownH.filter(s => s.price > b.c).sort((a, c) => a.price - c.price)[0] || null;
      const floor = knownL.filter(s => s.price < b.c).sort((a, c) => c.price - a.price)[0] || null;
      const ctx = scoreStructure(bars.slice(0, i + 1), at, knownH, knownL, overhead, floor, DOJI_TOL);
      const bull = ctx.state === 'uptrend', bear = ctx.state === 'downtrend';
      const side = bull ? 'long' : bear ? 'short' : null;

      const buf = margin * at;
      const buyAbove = b.h + buf;
      const sellBelow = b.l - buf;
      const longStop = patternStop(buyAbove, 'long', knownL, b, at);
      const shortStop = patternStop(sellBelow, 'short', knownH, b, at);
      const entry = side === 'short' ? sellBelow : buyAbove;
      const stop = side === 'short' ? shortStop : longStop;
      const target = side ? patternTarget(entry, side, side === 'short' ? knownL : knownH,
        side === 'short' ? ctx.rangeLo : ctx.rangeHi) : NaN;
      const risk = isFinite(stop.stop) ? Math.abs(entry - stop.stop) : NaN;

      /* Did the tape ever accept one side? A single close through a level is a hypothesis, so the
         count of consecutive holds is reported next to it, and volume decides confirmed vs not. */
      let hit = null;
      for (let k = i + 1; k < n; k++) {
        const bk = bars[k];
        const dir = bk.c > buyAbove ? 'up' : bk.c < sellBelow ? 'down' : null;
        if (!dir) continue;
        let held = 0;
        for (let m2 = k; m2 < n; m2++) {
          const beyond = dir === 'up' ? bars[m2].c > buyAbove : bars[m2].c < sellBelow;
          if (!beyond) break;
          held++;
        }
        const vs = volumeStats(bars, k, cfg);
        hit = { dir: dir, i: k, t: bk.t, close: bk.c, held: held, rvol: vs.rvol,
          sustain: held >= cfg.sustainBars,
          confirmed: !cfg.requireVolume || (!noVol && isFinite(vs.rvol) && vs.rvol >= cfg.rvolThreshold) };
        break;
      }

      const shape = dojiShape(b, rng, at);
      const own = volumeStats(bars, i, cfg);
      const d = {
        i: i, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, closed: b.closed !== false,
        range: rng, body: Math.abs(b.c - b.o), rangeAtr: rng / at, atr: at,
        type: shape.k, label: shape.label, shapeNote: shape.note,
        state: ctx.state, stateTitle: ctx.title, tone: ctx.tone, side: side,
        trendLabel: bull ? 'uptrend' : bear ? 'downtrend' : ctx.state === 'insufficient' ? 'no structure' : 'range',
        buyAbove: buyAbove, sellBelow: sellBelow,
        stop: stop.stop, stopSrc: stop.src, stopSide: side === 'short' ? 'short' : 'long',
        longStop: longStop.stop, shortStop: shortStop.stop,
        entry: entry, target: target, risk: risk,
        riskPct: isFinite(risk) && entry > 0 ? 100 * risk / entry : NaN,
        rr: isFinite(risk) && risk > 0 && isFinite(target) ? Math.abs(target - entry) / risk : NaN,
        ago: n - 1 - i, rvol: own.rvol, hit: hit
      };
      d.suggestion = (side === 'short'
        ? 'Short acceptance below ' + SD.U.fmtPrice(sellBelow) + ' · stop ' + SD.U.fmtPrice(stop.stop) +
          ' · buy-back trigger above ' + SD.U.fmtPrice(buyAbove)
        : side === 'long'
          ? 'Long acceptance above ' + SD.U.fmtPrice(buyAbove) + ' · stop ' + SD.U.fmtPrice(stop.stop) +
            ' · sell-below trigger ' + SD.U.fmtPrice(sellBelow)
          : 'No trend to lean on — ' + ctx.title + '. Range plan: buy above ' + SD.U.fmtPrice(buyAbove) +
            ' / sell below ' + SD.U.fmtPrice(sellBelow) + ', both observation only.');
      d.book = classBook(bars, i, d, cfg, 'doji');
      res.list.push(d);
      if (bull) res.counts.up++; else if (bear) res.counts.down++; else res.counts.other++;
    }

    res.latest = res.list.length ? res.list[res.list.length - 1] : null;
    // Armed = the extremes still stand unset. Oldest-to-newest walk, so the newest holds.
    for (const d of res.list) if (!d.hit && d.closed) res.armed = d;
    /* How many of these prints would the class actually have taken, and is one of them still open?
       A level that never got tested can still be the live plan — the newest armed print that clears
       every gate, even when a later print failed the lesson's checklist. */
    res.trades = res.list.filter(d => d.book.tradeable).length;
    res.take = res.list.filter(d => !d.hit && d.closed && d.book.tradeable).slice(-1)[0] || null;
    return res;
  }

  /* ------------------------------------------------------------------ hammers
     The long-shadow family: a small real body with one shadow that dominates the bar. The shape on
     its own says nothing — it is the trend the bar sat in that turns it into a reversal attempt. The
     same geometry gets two opposite names: a lower shadow after a decline is a hammer (the low was
     taken and none of it held), the identical bar after a rise is a hanging man. Upper shadow
     mirrors it — inverted hammer in a decline, shooting star in a rise.

     One shape test, two shadow directions, and the structure state *at that bar* for the name, using
     only swings already confirmed (pivot width elapsed, no lookahead). A bar whose body is a
     rounding error belongs to the doji book (dragonfly, gravestone), so no candle is priced twice. */

  const HAMMER_BODY = 0.34;    // real body as a fraction of the bar's range
  const HAMMER_SHADOW = 2;     // the dominant shadow must be at least this many times the body
  const HAMMER_RANGE = 0.70;   // and the bar this wide in ATR — a thimble hammer is a rounding error

  /* Returns null when the bar is not in the family. The far shadow must be no bigger than the body:
     two large shadows is a long-legged doji, not a hammer. */
  function hammerShape(b, rng, bodyMax, shadowMin) {
    const body = Math.abs(b.c - b.o);
    if (!(body > 0) || body > bodyMax * rng) return null;
    const up = b.h - Math.max(b.o, b.c);
    const dn = Math.min(b.o, b.c) - b.l;
    const long = Math.max(up, dn), far = Math.min(up, dn);
    if (!(long >= shadowMin * body) || far > body) return null;
    return { family: dn > up ? 'lower' : 'upper', shadow: long, far: far, body: body };
  }

  function scanHammers(bars, cfg, atrArr, highs, lows) {
    const n = bars.length, w = cfg.pivotWidth;
    const bodyMax = isFinite(cfg.hammerBody) ? cfg.hammerBody : HAMMER_BODY;
    const shadowMin = isFinite(cfg.hammerShadow) ? cfg.hammerShadow : HAMMER_SHADOW;
    const minRange = isFinite(cfg.hammerRange) ? cfg.hammerRange : HAMMER_RANGE;
    const dojiMax = isFinite(cfg.dojiBody) ? cfg.dojiBody : DOJI_BODY;
    const margin = isFinite(cfg.breakMargin) ? cfg.breakMargin : 0.15;
    const noVol = bars.every(b => !(b.v > 0));
    const res = { list: [], latest: null, armed: null, reversal: null, skipped: 0, warmup: 0, noAtr: 0,
      bodyMax: bodyMax, shadowMin: shadowMin, minRange: minRange, margin: margin, noVol: noVol,
      counts: { bull: 0, bear: 0, other: 0 }, resolved: { reversed: 0, failed: 0 } };
    if (n < w * 2 + 4) return res;

    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const rng = b.h - b.l;
      if (!(rng > 0)) continue;
      const body = Math.abs(b.c - b.o);
      /* Hand the doji-shaped bars to the doji book rather than re-pricing them under another name. */
      if (body <= dojiMax * rng) continue;
      const shape = hammerShape(b, rng, bodyMax, shadowMin);
      if (!shape) continue;
      if (i < Math.max(cfg.atrPeriod, 2 * w)) { res.warmup++; continue; }
      const at = atrArr[i];
      if (!(at > 0)) { res.noAtr++; continue; }
      if (rng < minRange * at) { res.skipped++; continue; }

      const knownH = highs.filter(s => s.closeBacked && s.i + w <= i);
      const knownL = lows.filter(s => s.closeBacked && s.i + w <= i);
      const overhead = knownH.filter(s => s.price > b.c).sort((a, c) => a.price - c.price)[0] || null;
      const floor = knownL.filter(s => s.price < b.c).sort((a, c) => c.price - a.price)[0] || null;
      const ctx = scoreStructure(bars.slice(0, i + 1), at, knownH, knownL, overhead, floor, DOJI_TOL);
      const bull = ctx.state === 'uptrend', bear = ctx.state === 'downtrend';

      /* There has to be a trend to reverse. The trend picks the name, the name picks the side. */
      const nm = shape.family === 'lower'
        ? (bear ? { k: 'hammer', label: 'Hammer', impl: 'bull' }
          : bull ? { k: 'hanging-man', label: 'Hanging man', impl: 'bear' }
            : { k: 'hammer-shape', label: 'Hammer-shaped bar', impl: 'none' })
        : (bull ? { k: 'shooting-star', label: 'Shooting star', impl: 'bear' }
          : bear ? { k: 'inverted-hammer', label: 'Inverted hammer', impl: 'bull' }
            : { k: 'star-shape', label: 'Star-shaped bar', impl: 'none' });
      const side = nm.impl === 'bull' ? 'long' : nm.impl === 'bear' ? 'short' : null;

      const buf = margin * at;
      const buyAbove = b.h + buf;
      const sellBelow = b.l - buf;
      const longStop = patternStop(buyAbove, 'long', knownL, b, at);
      const shortStop = patternStop(sellBelow, 'short', knownH, b, at);
      const entry = side === 'short' ? sellBelow : buyAbove;
      const stop = side === 'short' ? shortStop : longStop;
      const target = side ? patternTarget(entry, side, side === 'short' ? knownL : knownH,
        side === 'short' ? ctx.rangeLo : ctx.rangeHi) : NaN;
      const risk = isFinite(stop.stop) ? Math.abs(entry - stop.stop) : NaN;

      /* A hammer means nothing away from a level — it is the *test* of a low that makes the shadow
         informative. Report which confirmed swing the dominant shadow reached for, in ATR. */
      const reach = shape.family === 'lower' ? floor : overhead;
      const reachPrice = shape.family === 'lower' ? b.l : b.h;
      const atEdge = !!(reach && isFinite(at) && at > 0 && Math.abs(reach.price - reachPrice) <= DOJI_TOL * at);

      let hit = null;
      for (let k = i + 1; k < n; k++) {
        const bk = bars[k];
        const dir = bk.c > buyAbove ? 'up' : bk.c < sellBelow ? 'down' : null;
        if (!dir) continue;
        let held = 0;
        for (let m2 = k; m2 < n; m2++) {
          const beyond = dir === 'up' ? bars[m2].c > buyAbove : bars[m2].c < sellBelow;
          if (!beyond) break;
          held++;
        }
        const vsk = volumeStats(bars, k, cfg);
        hit = { dir: dir, i: k, t: bk.t, close: bk.c, held: held, rvol: vsk.rvol,
          sustain: held >= cfg.sustainBars,
          confirmed: !cfg.requireVolume || (!noVol && isFinite(vsk.rvol) && vsk.rvol >= cfg.rvolThreshold) };
        break;
      }
      /* Did the reversal actually happen? Bullish print resolves up, bearish down. With no trend
         there is nothing to reverse, so the print stays unsettled however the tape moves. */
      let outcome = 'unsettled';
      if (hit && side) outcome = ((hit.dir === 'up') === (side === 'long')) ? 'reversed' : 'failed';
      if (outcome === 'reversed') res.resolved.reversed++; else if (outcome === 'failed') res.resolved.failed++;

      /* Follow-through is the Dow-theory half of the answer: the shape is a hypothesis, the next
         confirmed swing is the evidence. A hammer wants a higher low printed after it; a shooting
         star wants a lower high. Measured on swings confirmed inside the *current* window, so this
         column can say 'not yet' — it never invents a swing that has not earned its pivot width. */
      let follow = null;
      if (side === 'long') {
        const s = lows.filter(x => x.closeBacked && x.i > i && x.i + w <= n - 1 && x.price > b.l)
          .sort((a, c) => a.i - c.i)[0];
        if (s) follow = { i: s.i, t: s.t, price: s.price, kind: 'higher low', rvol: s.rvol };
      } else if (side === 'short') {
        const s = highs.filter(x => x.closeBacked && x.i > i && x.i + w <= n - 1 && x.price < b.h)
          .sort((a, c) => a.i - c.i)[0];
        if (s) follow = { i: s.i, t: s.t, price: s.price, kind: 'lower high', rvol: s.rvol };
      }

      const own = volumeStats(bars, i, cfg);
      const d = {
        i: i, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, closed: b.closed !== false,
        range: rng, body: body, rangeAtr: rng / at, atr: at,
        family: shape.family, shadow: shape.shadow, farShadow: shape.far,
        shadowBody: body > 0 ? shape.shadow / body : NaN,
        type: nm.k, label: nm.label, impl: nm.impl,
        shapeNote: (shape.family === 'lower' ? 'lower shadow ' : 'upper shadow ') +
          R2(shape.shadow / body) + '× the body, far side ' + R2(shape.far / body) + '×',
        state: ctx.state, stateTitle: ctx.title, tone: ctx.tone, side: side,
        trendLabel: bull ? 'uptrend' : bear ? 'downtrend' : ctx.state === 'insufficient' ? 'no structure' : 'range',
        buyAbove: buyAbove, sellBelow: sellBelow,
        stop: stop.stop, stopSrc: stop.src, stopSide: side === 'short' ? 'short' : 'long',
        longStop: longStop.stop, shortStop: shortStop.stop,
        entry: entry, target: target, risk: risk,
        riskPct: isFinite(risk) && entry > 0 ? 100 * risk / entry : NaN,
        rr: isFinite(risk) && risk > 0 && isFinite(target) ? Math.abs(target - entry) / risk : NaN,
        ago: n - 1 - i, rvol: own.rvol, hit: hit, atEdge: atEdge, edge: reach ? reach.price : NaN,
        outcome: outcome, follow: follow
      };
      d.suggestion = (side === 'short'
        ? 'Short acceptance below ' + SD.U.fmtPrice(sellBelow) + ' · stop ' + SD.U.fmtPrice(stop.stop) +
          ' · buy-back trigger above ' + SD.U.fmtPrice(buyAbove)
        : side === 'long'
          ? 'Long acceptance above ' + SD.U.fmtPrice(buyAbove) + ' · stop ' + SD.U.fmtPrice(stop.stop) +
            ' · sell-below trigger ' + SD.U.fmtPrice(sellBelow)
          : 'No trend for this shape to reverse — ' + ctx.title + '. Watch above ' + SD.U.fmtPrice(buyAbove) +
            ' / below ' + SD.U.fmtPrice(sellBelow) + ', observation only.');
      d.book = classBook(bars, i, d, cfg, 'hammer');
      res.list.push(d);
      if (nm.impl === 'bull') res.counts.bull++; else if (nm.impl === 'bear') res.counts.bear++; else res.counts.other++;
    }

    res.latest = res.list.length ? res.list[res.list.length - 1] : null;
    for (const d of res.list) if (!d.hit && d.closed) res.armed = d;
    res.trades = res.list.filter(d => d.book.tradeable).length;
    res.take = res.list.filter(d => !d.hit && d.closed && d.book.tradeable).slice(-1)[0] || null;
    /* The headline reversal is the newest print the tape resolved in the bar's favour, and a
       volume-accepted one outranks a bare close-through even when it is older. */
    const rev = res.list.filter(d => d.outcome === 'reversed');
    res.reversal = rev.filter(d => d.hit.confirmed).slice(-1)[0] || rev.slice(-1)[0] || null;
    return res;
  }

  /* ------------------------------------------------------------------ the plan book
     Week 2 Day 1 taught a mechanical reading of exactly these two prints, and the whole point of the
     lesson is that the shape is not the trade — the trade is the shape *plus* a checklist. So every
     doji and every hammer the engine prints is priced twice: once by the desk's own rules (levels
     padded by the break margin, stop from structure, target from the next confirmed swing) and once
     by the class's rules, in this function, from the bar's raw extremes.

     The class: a doji is an open and a close within a quarter of a percent; a dragonfly, gravestone,
     long-legged or visible-body (spinning top) bar is named but never traded; the plan only goes on
     the table after a 10-12% move ran into it; the entry is the NEXT candle through the pattern, the
     stop is its opposite extreme and on a daily it must cost no more than 3%; the reward is 1.5 times
     that risk and should arrive in two to three candles, held four or five. A hammer adds two more:
     no upper shadow, and volume heavier than the previous day. On an intraday tape the money rule
     changes — the pattern low is the stop and the aim is 1.5-1.75%, not 8-9%.

     Nothing here invents a level. A gate the tape cannot answer is reported 'na', never as a pass. */

  const BOOK_OCF = 0.25;        // class doji: |close - open| within this percent of the open
  const BOOK_RUNIN = 10;        // % move required before the pattern bar
  const BOOK_RUNIN_BARS = 12;   // the run the class watches is the couple of weeks into the bar
  const BOOK_STOP_PCT = 3;      // a daily stop may cost no more than this
  const BOOK_RR = 1.5;          // 1:1.5 reward, the class's own ratio
  const BOOK_HOLD = 5;          // candles the class holds after the fill
  const BOOK_FILL_BARS = 12;    // how long to wait for the next-candle entry
  const BOOK_FAR = 0.15;        // "no upper shadow": the far side within 15% of the body
  const BOOK_INTRA_PCT = 1.75;  // intraday aim, replacing the 8-9% daily expectation
  const BOOK_DECISIVE = 1;      // less than this and the tape did not run anywhere worth reversing
  const UNTRADED_SHAPE = { dragonfly: 1, gravestone: 1, 'long-legged': 1, spinning: 1 };

  function bookNum(v, dflt, lo, hi) {
    const x = Number(v);
    return isFinite(x) && x >= lo && x <= hi ? x : dflt;
  }

  /* Signed % move that ran into bar i over `back` bars, measured off the close *before* the pattern —
     a bar must never be counted as evidence for its own context. */
  function bookRunIn(bars, i, back) {
    if (i < 1) return NaN;
    const j = Math.max(0, i - back), from = bars[j].c;
    return from > 0 ? 100 * (bars[i - 1].c - from) / from : NaN;
  }

  function classBook(bars, i, d, cfg, kind) {
    const n = bars.length, b = bars[i];
    const side = d.side || null;
    const runInNeed = bookNum(cfg.runInPct, BOOK_RUNIN, 0, 100);
    const back = Math.round(bookNum(cfg.runInBars, BOOK_RUNIN_BARS, 2, 250));
    const stopCap = bookNum(cfg.stopPct, BOOK_STOP_PCT, 0.1, 25);
    const ocPct = b.o > 0 ? 100 * Math.abs(b.c - b.o) / b.o : NaN;
    const runIn = bookRunIn(bars, i, back);
    const noVol = !(b.v > 0) || !(bars[i - 1] && bars[i - 1].v > 0);
    const step = i > 0 ? b.t - bars[i - 1].t : 0;
    const intraday = step > 0 && step <= 16 * 60 * 1000;

    /* Which way this bar points. The desk's own `side` follows the structure — an uptrend doji is a
       continuation long — but the lesson is a reversal book: a doji that lands at the end of a fall
       is bought, one that lands at the end of a run-up is sold. So the plan takes its direction from
       the run the tape just made, and the structure is only asked when the bar sits in flat tape with
       nothing to reverse. For the long-shadow family the shadow itself decides: the class trades the
       lower shadow after a decline, and an upper-shadow bar can never be planned as a long. */
    const decisive = isFinite(runIn) && Math.abs(runIn) >= BOOK_DECISIVE;
    const reversal = runIn < 0 ? 'long' : 'short';
    const shapeBias = kind === 'hammer' ? (d.family === 'lower' ? 'long' : 'short') : null;
    const planSide = kind === 'hammer' ? shapeBias
      : decisive ? reversal : (side || null);
    const sideSrc = kind === 'hammer' ? 'the shadow side — the class trades the lower shadow'
      : decisive ? 'the ' + R1(Math.abs(runIn)) + '% ' + (runIn < 0 ? 'fall' : 'rise') + ' that ran in'
        : side ? 'the structure, because the tape ran nowhere worth reversing' : 'nothing — no run in, no trend to reverse';

    /* The class takes the raw extremes: buy above the doji HIGH, stop at the doji LOW. */
    const entry = planSide ? (planSide === 'short' ? b.l : b.h) : NaN;
    const stop = planSide ? (planSide === 'short' ? b.h : b.l) : NaN;
    const risk = planSide ? Math.abs(entry - stop) : NaN;
    const cost = planSide && entry > 0 ? 100 * risk / entry : NaN;
    const pay = intraday ? 0 : BOOK_RR * risk;
    const target = !planSide ? NaN
      : intraday ? (planSide === 'short' ? entry * (1 - BOOK_INTRA_PCT / 100) : entry * (1 + BOOK_INTRA_PCT / 100))
        : (planSide === 'short' ? entry - pay : entry + pay);
    const gainPct = planSide && entry > 0 ? Math.abs(100 * (target - entry) / entry) : NaN;
    const costTxt = isFinite(cost) ? cost.toFixed(2) : '—';
    const gainTxt = isFinite(gainPct) ? gainPct.toFixed(2) : '—';

    const gates = [];
    const g = (k, res, txt) => gates.push({ k: k, res: res, txt: txt });

    if (!planSide) g('direction', 'na', 'No side to plan: ' + sideSrc + '.');
    else if (kind !== 'hammer' && side && planSide !== side) g('direction', 'warn', 'The class reads this ' + planSide +
      ' (reversing the ' + R1(Math.abs(runIn)) + '% ' + (runIn < 0 ? 'fall' : 'rise') + ' into it) while the desk\'s structure read would lean ' +
      side + ' — both numbers are below, and the lesson takes the reversal.');

    /* 1 · is this a shape the class trades at all? */
    if (kind === 'doji') {
      if (UNTRADED_SHAPE[d.type]) g('shape', 'no', 'A ' + d.label.toLowerCase() + ' — the lesson names this shape and does not trade it.');
      else g('shape', 'ok', 'A cross doji: the only doji the class trades.');
      if (isFinite(ocPct)) g('open-close', ocPct <= BOOK_OCF ? 'ok' : 'no',
        'open and close ' + R2(ocPct) + '% apart — the class only calls ' + BOOK_OCF + '% or less a doji' +
        (ocPct > BOOK_OCF ? '; with a body this visible it is a spinning top, and a spinning top is indecision, not a trade' : ''));
    } else {
      if (d.family === 'lower') g('shape', 'ok', 'Lower-shadow bar: the hammer side of the family, which is the one the class trades.');
      else g('shape', 'warn', 'Upper-shadow bar — the lesson traded the lower-shadow hammer; an inverted hammer or shooting star is read the same way but was not in the syllabus.');
      const body = d.body || 0;
      const clean = body > 0 && d.farShadow <= BOOK_FAR * body;
      g('no-upper-shadow', clean ? 'ok' : 'no', 'far shadow ' + SD.U.fmtPrice(d.farShadow) + ' against a body of ' +
        SD.U.fmtPrice(body) + ' — the class wants none above the body');
      g('volume-vs-previous', noVol ? 'na' : b.v > bars[i - 1].v ? 'ok' : 'no', noVol
        ? 'This feed carries no volume on the pattern bar or the one before it — the rule cannot be measured.'
        : 'volume ' + SD.U.fmtVolume(b.v) + ' vs ' + SD.U.fmtVolume(bars[i - 1].v) + ' the day before (' +
          R2(b.v / bars[i - 1].v) + '×)');
    }

    /* 2 · did a real move run into it? A shape in the middle of nowhere is a rounding error. */
    const needSign = planSide === 'short' ? 1 : -1;   // a top needs a rise behind it, a bottom needs a fall
    if (!isFinite(runIn)) g('run-in', 'na', 'Not enough bars behind this one to measure the move that ran in.');
    else if (!planSide) g('run-in', 'na', 'No side to reverse, so there is no run-in to demand.');
    else if (runIn * needSign < 0) g('run-in', 'no',
      'The move ran ' + R1(Math.abs(runIn)) + '% WITH this plan (' + (runIn > 0 ? 'up' : 'down') + ' over ' + back +
      ' bars) — a reversal needs the tape coming from the other side, and the class reads this as a continuation.');
    else if (Math.abs(runIn) < runInNeed) g('run-in', 'no', 'Only ' + R1(Math.abs(runIn)) + '% ran into it over ' + back +
      ' bars; the class waits for ' + runInNeed + '-12%.');
    else g('run-in', 'ok', R1(Math.abs(runIn)) + '% ' + (needSign < 0 ? 'fall' : 'rise') + ' into the pattern over ' + back + ' bars');

    /* 3 · what does the stop cost, and does the pay justify sitting through it? */
    if (!planSide) g('stop-budget', 'na', 'No plan, so nothing is being risked.');
    else if (intraday) g('stop-budget', 'na', 'Intraday tape — the class uses the pattern low as the stop and aims at ' +
      BOOK_INTRA_PCT + '%, not the 3% daily budget. It also waits for 09:30 and never enters in the first fifteen minutes.');
    else g('stop-budget', cost <= stopCap ? 'ok' : 'no',
      (planSide === 'short' ? 'Sell' : 'Buy') + ' ' + SD.U.fmtPrice(entry) + ', stop ' + SD.U.fmtPrice(stop) +
      ' costs ' + costTxt + '%' + (cost <= stopCap ? ' — inside the ' + stopCap + '% daily budget.' : ' — over the ' + stopCap + '% the class allows on a daily.'));
    if (planSide && !intraday) g('reward', gainPct >= runInNeed ? 'ok' : 'warn', '1:' + BOOK_RR + ' on this stop pays ' + gainTxt +
      '%' + (gainPct < runInNeed ? ' — the 8-9% the lesson quotes only shows up when the pattern itself risks ~6%, so size the expectation off this bar.' : ''));

    /* 4 · two rules the engine enforces by construction, stated so the reader can see them. */
    g('next-candle', 'ok', 'The entry is taken on the bar after the pattern — never on the pattern bar itself.');
    if (d.closed === false) g('bar-closed', 'no', 'This bar is still forming. A doji is only a doji when it closes.');
    if (planSide === 'short') g('derivatives', 'warn', 'A short needs the F&O book. On the cash segment the honest version of this plan is "stay flat", not "sell".');

    const fails = gates.filter(x => x.res === 'no').length;
    const tradeable = !!planSide && d.closed !== false && fails === 0;

    /* 5 · did the next candle actually take the level, and what did the tape do inside the hold?
       Stop is checked before target within a bar: when one candle spans both, the class's own
       discipline is to be out at the stop. */
    const follow = { filled: 0, t: null, price: entry, outcome: 'not triggered', bars: 0, best: NaN, worst: NaN, gain5: NaN };
    if (planSide) {
      let f = -1;
      for (let k = i + 1; k < n && k - i <= BOOK_FILL_BARS; k++) {
        if (planSide === 'long' ? bars[k].h > entry : bars[k].l < entry) { f = k; break; }
      }
      if (f >= 0) {
        follow.filled = f - i; follow.t = bars[f].t; follow.outcome = 'live';
        for (let m = f; m < n && m - f <= BOOK_HOLD; m++) {
          const x = bars[m];
          const up = planSide === 'long' ? 100 * (x.h - entry) / entry : 100 * (entry - x.l) / entry;
          const dn = planSide === 'long' ? 100 * (x.l - entry) / entry : 100 * (entry - x.h) / entry;
          follow.best = isFinite(follow.best) ? Math.max(follow.best, up) : up;
          follow.worst = isFinite(follow.worst) ? Math.min(follow.worst, dn) : dn;
          const stopHit = planSide === 'long' ? x.l <= stop : x.h >= stop;
          const payHit = planSide === 'long' ? x.h >= target : x.l <= target;
          if (stopHit) { follow.outcome = 'stopped'; follow.bars = m - f; break; }
          if (payHit) { follow.outcome = 'paid'; follow.bars = m - f; break; }
          if (m === f + BOOK_HOLD || m === n - 1) follow.bars = m - f;
        }
        const c = bars[Math.min(n - 1, f + BOOK_HOLD)].c;
        follow.gain5 = planSide === 'long' ? 100 * (c - entry) / entry : 100 * (entry - c) / entry;
      } else follow.outcome = 'never triggered';
    }

    const verdict = !planSide ? 'no plan' : d.closed === false ? 'forming' : !tradeable ? 'skip'
      : follow.outcome === 'paid' ? 'paid' : follow.outcome === 'stopped' ? 'stopped'
        : follow.filled ? 'in trade' : 'armed';
    const reasons = gates.filter(x => x.res === 'no').map(x => x.txt);

    return { kind: kind, side: planSide, structureSide: side, sideSrc: sideSrc,
      entry: entry, stop: stop, risk: risk, cost: cost,
      target: target, gainPct: gainPct, rr: BOOK_RR, intraday: intraday, ocPct: ocPct,
      runIn: runIn, runInNeed: runInNeed, back: back, stopCap: stopCap,
      gates: gates, fails: fails, tradeable: tradeable, follow: follow, verdict: verdict,
      reasons: reasons,
      summary: (tradeable ? 'Class book: TAKE' : 'Class book: SKIP') + (reasons.length ? ' — ' + reasons[0] : '') +
        (reasons.length > 1 ? ' (+' + (reasons.length - 1) + ' more)' : '') +
        ' · ' + (planSide ? planSide + ' ' + SD.U.fmtPrice(entry) + ' / stop ' + SD.U.fmtPrice(stop) + ' / target ' + SD.U.fmtPrice(target) : 'no side') };
  }

  /* ------------------------------------------------------------------ call
     One number a book can rank on, built only from evidence the engine has already proven.
     Five weighted components, each signed on its own axis, so a bullish swing sequence and a
     falling trendline are allowed to disagree instead of being averaged into a fake middle.
     5/10 is "no edge"; the gates never downgrade to a sell — missing evidence means no position,
     not a short. */
  const CALL_W = { structure: 3, trend: 2.5, confirm: 2, risk: 1.5, flow: 1 };
  const SLOPE_FULL = 0.12;   // ATR per bar at which a fitted trendline counts as fully committed
  const BUY_ABOVE = 6.5, SELL_BELOW = 3.5;
  const STALE_BARS = 40;     // an accepted break older than this is history, not an entry

  function call(model, opts) {
    const o = opts || {};
    const h = SD.U.clamp(Math.round(o.horizon || 5), 1, 60);
    const st = model.structure, tr = model.trend, vol = model.volume, cfg = model.cfg;
    const bars = model.bars, n = bars.length, last = model.last, at = model.lastAtr;
    const C = SD.U.clamp;

    const noVolume = !isFinite(vol.med20) || vol.med20 <= 0 || bars.every(b => !(b.v > 0));

    /* A one-sided swing pool has no structure score at all. Anything built on top of it would be
       invented conviction, so this is reported as "no read" rather than a mid-range number. */
    if (!isFinite(st.bullScore)) {
      return {
        ok: false, score: NaN, action: 'NO READ', trend: 'no read', stance: 'unknown',
        confidence: NaN, gated: true, drivers: [], notes: [], projection: null,
        blockers: [confirmedCount(model) === 0
          ? 'Fewer than two close-backed swings on one side — there is no HH/HL or LH/LL pair to score.'
          : 'Structure pair is one-sided; the engine refuses to average a missing side against zero.']
      };
    }

    const sig = model.signals[0] || null;
    const drivers = [], blockers = [], notes = [];
    const p = (k, pts, txt) => drivers.push({ k, pts: SD.U.round(pts, 2), txt });

    // 1 · the swing sequence itself
    const cStruct = CALL_W.structure * (st.bullScore - 50) / 50;
    p('Structure', cStruct, st.title.replace('Structure · ', '') + ' — sequence score ' + st.bullScore + '/100, ' + st.runBars + ' bars since the last confirmed swing');

    // 2 · the fitted trendlines (null unless R2 >= TREND_FIT_MIN, so a noisy line can't vote)
    const slopes = [];
    if (tr.high && isFinite(tr.high.slopeAtr)) slopes.push(tr.high.slopeAtr);
    if (tr.low && isFinite(tr.low.slopeAtr)) slopes.push(tr.low.slopeAtr);
    const slope = slopes.length ? slopes.reduce((a, b) => a + b, 0) / slopes.length : NaN;
    const cTrend = isFinite(slope) ? CALL_W.trend * C(slope / SLOPE_FULL, -1, 1) : 0;
    p('Trendlines', cTrend, isFinite(slope)
      ? R3(slope) + ' ATR/bar across ' + slopes.length + ' fitted line(s), ' + anchorTxt(tr)
      : 'No line clears the R2 ' + TREND_FIT_MIN + ' floor — the swing scatter is noise, not a trend');

    // 3 · the last accepted break, scaled by how loudly volume printed it
    const thr = cfg.rvolThreshold || 1.5;
    let cConfirm = 0;
    if (sig) {
      const strength = isFinite(sig.rvol) ? C(sig.rvol / thr - 1, 0, 1) : 0;
      cConfirm = CALL_W.confirm * (0.6 + 0.4 * strength) * (sig.dir === 'up' ? 1 : -1);
    }
    const fail = model.events.filter(e => e.dir === 'fail').slice(-1)[0];
    const failFresh = !!fail && (n - 1 - fail.i) <= 3;
    if (failFresh) cConfirm = C(cConfirm - CALL_W.confirm * 0.75, -CALL_W.confirm, CALL_W.confirm);
    p('Confirmation', cConfirm, sig
      ? 'Accepted ' + (sig.dir === 'up' ? 'breakout' : 'breakdown') + ' of ' + SD.U.fmtPrice(sig.level) +
        ' at RVOL ' + R2(sig.rvol) + '× (' + (n - 1 - sig.i) + ' bars ago)' +
        (failFresh ? ' — then reclaimed: a trap print' : '')
      : 'No volume-accepted break in this window — ' + model.watch.length + ' unconfirmed test(s) only');

    // 4 · where price sits between the two binding levels
    let cRisk = 0, riskTxt;
    if (sig && isFinite(sig.rr)) {
      cRisk = CALL_W.risk * C(sig.rr / 3, 0, 1) * (sig.dir === 'up' ? 1 : -1);
      riskTxt = 'Plan pays ' + R2(sig.rr) + 'R to the measured move';
    } else {
      const up = st.resistance && isFinite(at) && at > 0 ? (st.resistance.price - last.c) / at : NaN;
      const dn = st.support && isFinite(at) && at > 0 ? (last.c - st.support.price) / at : NaN;
      cRisk = isFinite(up) && isFinite(dn) ? CALL_W.risk * C((up - dn) / 4, -1, 1) : 0;
      riskTxt = isFinite(up) && isFinite(dn)
        ? R1(up) + '× ATR of room up vs ' + R1(dn) + '× ATR down to the floor'
        : 'Only one binding level, so the reward-risk axis has nothing to measure against';
    }
    p('Reward-risk', cRisk, riskTxt);

    // 5 · participation: who is actually putting the money in
    const pUp = !noVolume && isFinite(vol.upVolShare) ? C((vol.upVolShare - 0.5) / 0.15, -1, 1) : 0;
    const pObv = !noVolume && isFinite(vol.obvSlope) ? C(vol.obvSlope / 0.25, -1, 1) : 0;
    const pDiv = model.divergence ? (model.divergence.kind === 'bearish' ? -1 : 1) : 0;
    const cFlow = CALL_W.flow * (0.4 * pUp + 0.4 * pObv + 0.2 * pDiv);
    p('Participation', cFlow, noVolume
      ? 'Volume-blind feed — the flow axis is deliberately scored flat'
      : 'Up-volume share ' + R1(vol.upVolShare * 100) + '%, OBV slope ' + R3(vol.obvSlope) +
        (model.divergence ? ', ' + model.divergence.kind + ' OBV/price divergence' : ', no OBV divergence'));

    const raw = cStruct + cTrend + cConfirm + cRisk + cFlow;
    const score = SD.U.round(C(5 + raw / 2, 0, 10), 1);

    /* Gates. Every one of these says the same thing in a different voice: the evidence for an
       entry is not there, and "not there" is a flat book, not a directional bet. */
    if (noVolume) blockers.push('No volume series on this feed — nothing printed here can be confirmed, so no break is tradeable.');
    if (n < 40) blockers.push('Only ' + n + ' bars in the window — swings are not two-sided evidence yet. Widen it.');
    if (cfg.requireVolume && !sig) blockers.push('Strict volume mode: ' + model.watch.length + ' break(s) tested, none accepted. An unconfirmed move is not a signal.');
    else if (!sig) blockers.push('No accepted break in this window, so there is no entry to recommend — the structure alone is a stance, not a position.');
    if (failFresh) blockers.push('The last accepted break was reclaimed within 3 bars — that print is a trap, not a trend.');
    /* Age only blocks while the move has been abandoned. Price still holding on the right side of
       the level the break created means the trend is intact, which is the trend-following case, not
       a chase. */
    if (sig && n - 1 - sig.i > STALE_BARS) {
      const holding = sig.dir === 'up' ? last.c > sig.level : last.c < sig.level;
      if (!holding) blockers.push('The accepted break is ' + (n - 1 - sig.i) + ' bars old and price has since come back through the level — that move is finished.');
      else notes.push('The break is ' + (n - 1 - sig.i) + ' bars old, but price has held its side of the level: a trend continuation, not a fresh entry.');
    }
    const gated = blockers.length > 0;

    const action = gated ? 'HOLD' : score >= BUY_ABOVE ? 'BUY' : score <= SELL_BELOW ? 'SELL' : 'HOLD';
    const stance = score >= 6.5 ? 'constructive' : score <= 3.5 ? 'defensive' : 'neutral';

    /* Projection walks the *close* forward at the fitted rate, not at the line's own level — a
       resistance line drawn above the tape is the target, not a forecast of where the close goes.
       The rate is capped where the trendline component itself saturates, so a parabolic fit can
       never print a 20% five-bar call, and the band grows with the square root of the horizon. */
    const dir = st.tone === 'bull' ? 'up' : st.tone === 'bear' ? 'down' : 'side';
    /* Prefer the line whose slope actually agrees with the read: a bullish sequence fitted with a
       falling support line must not be projected downward by that line. */
    const rising = x => !!x && isFinite(x.slope) && x.slope > 0;
    const falling = x => !!x && isFinite(x.slope) && x.slope < 0;
    const line = dir === 'up' ? (rising(tr.low) ? tr.low : rising(tr.high) ? tr.high : (tr.low || tr.high))
      : dir === 'down' ? (falling(tr.high) ? tr.high : falling(tr.low) ? tr.low : (tr.high || tr.low))
        : (tr.high || tr.low);
    if (line && dir === 'up' && line.slope < 0) notes.push('The structure is bullish but every fitted line is falling, so the forecast drifts down until a close takes out the level above.');
    if (line && dir === 'down' && line.slope > 0) notes.push('The structure is bearish but every fitted line is rising, so the forecast drifts up until a close loses the level below.');
    const unit = isFinite(at) && at > 0 ? at : last.c * 0.02;
    const rateCap = SLOPE_FULL * unit;
    let rate = 0, rateSrc = 'last close (no fitted line)';
    if (line) {
      rate = C(line.slope, -rateCap, rateCap);
      rateSrc = (line.side === 'high' ? 'high' : 'low') + ' trendline' +
        (Math.abs(line.slope) > rateCap ? ' (rate capped)' : '');
    }
    const to = last.c + rate * h;
    const band = unit * Math.sqrt(h);
    const invalid = dir === 'up'
      ? (st.support ? st.support.price : last.c - 2 * band)
      : dir === 'down'
        ? (st.resistance ? st.resistance.price : last.c + 2 * band)
        : (st.support ? st.support.price : last.c - band);
    /* A fitted support line that price is still standing above is the trend break; once the close
       has dropped under it, that line is no longer the invalidation — the swing floor is. */
    const lineFwd = line && isFinite(line.atLast) && isFinite(line.slope) ? line.atLast + line.slope * h : NaN;
    const invalidAt = dir === 'up'
      ? (isFinite(lineFwd) && lineFwd < last.c ? lineFwd : invalid)
      : dir === 'down'
        ? (isFinite(lineFwd) && lineFwd > last.c ? lineFwd : invalid)
        : invalid;
    const projection = {
      horizon: h, dir, from: last.c, to, lo: to - band, hi: to + band,
      pct: last.c > 0 ? 100 * (to - last.c) / last.c : NaN,
      source: rateSrc, rate,
      target: dir === 'up' ? (st.resistance ? st.resistance.price : NaN)
        : dir === 'down' ? (st.support ? st.support.price : NaN) : NaN,
      invalid, invalidAt
    };

    let conf = 35 + 30 * Math.abs(score - 5) / 5;
    if (sig) conf += 10;
    if (tr.high && tr.low) conf += 6;
    conf += n >= 120 ? 6 : n >= 60 ? 3 : 0;
    if (!noVolume) conf += 5;
    if (gated) conf -= 15;
    const confidence = SD.U.round(C(conf, 5, 92), 0);

    /* The plan book and the score answer different questions, so the verdict says both: the score is
       the stance the structure supports, the book is the entry a pattern would justify. A plan that
       points the other way from the stance is the interesting case and gets said out loud. */
    const plan = [model.dojis && model.dojis.take, model.hammers && model.hammers.take].filter(Boolean)
      .sort((a, b) => b.i - a.i)[0];
    if (plan) {
      const agrees = plan.book.side === (st.tone === 'bull' ? 'long' : st.tone === 'bear' ? 'short' : null);
      notes.push('Class book has a live ' + plan.label.toLowerCase() + ' entry from ' + plan.date +
        ' (' + plan.ago + ' bars ago): ' + plan.book.side + ' ' +
        SD.U.fmtPrice(plan.book.entry) + ', stop ' + SD.U.fmtPrice(plan.book.stop) + ' (' + R2(plan.book.cost) +
        '%), target ' + SD.U.fmtPrice(plan.book.target) + ' — ' + (agrees
          ? 'the same side the structure favours'
          : 'against the structure read, so the lesson would take it only if the level still breaks') + '.');
    }

    const trendLabel = dir === 'up' ? 'Higher' : dir === 'down' ? 'Lower' : 'Sideways';
    const trendTxt = trendLabel + (isFinite(slope)
      ? ' · ' + (slope > 0.0005 ? 'rising' : slope < -0.0005 ? 'falling' : 'flat') + ' trendline at ' + R3(slope) + ' ATR/bar'
      : ' · no fitted trendline');

    return {
      ok: true, score, action, gated, stance, trend: trendLabel, trendTxt,
      confidence, drivers, blockers, notes, projection, signal: sig ? { dir: sig.dir, level: sig.level, ago: n - 1 - sig.i, rr: sig.rr } : null,
      summary: trendLabel + ' · ' + score + '/10 · ' + action + (gated ? ' (gated)' : '') + ' · ' + confidence + '% confidence'
    };
  }

  function confirmedCount(model) { return model.confirmedHighs.length + model.confirmedLows.length; }
  function anchorTxt(tr) {
    const a = [];
    if (tr.high) a.push(tr.high.anchors + ' on the highs');
    if (tr.low) a.push(tr.low.anchors + ' on the lows');
    return a.length ? a.join(' + ') : 'zero usable lines';
  }
  function R1(v) { return isFinite(v) ? SD.U.round(v, 1) : '—'; }
  function R2(v) { return isFinite(v) ? SD.U.round(v, 2) : '—'; }
  function R3(v) { return isFinite(v) ? SD.U.round(v, 3) : '—'; }

  return { run, atr, findPivots, closeQuality, volumeProfile, scoreStructure, fitTrendline, trendlines, call,
    dojis: scanDojis, hammers: scanHammers, hammerShape: hammerShape, dojiShape: dojiShape,
    book: classBook, BOOK: { ocf: BOOK_OCF, runIn: BOOK_RUNIN, runInBars: BOOK_RUNIN_BARS, stopPct: BOOK_STOP_PCT,
      rr: BOOK_RR, hold: BOOK_HOLD, fill: BOOK_FILL_BARS, far: BOOK_FAR, intraPct: BOOK_INTRA_PCT,
      decisive: BOOK_DECISIVE, untraded: UNTRADED_SHAPE } };
})();
