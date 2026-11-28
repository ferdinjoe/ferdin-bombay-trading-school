/* Structure Desk — Scan view: every name on all three watch lists in one ranked table.
   Nothing here is a second opinion; it is the same engine as the Desk, read across the whole book,
   compressed into one 0-10 number plus the evidence behind it. Rows are shared with the Watchlist
   tab, so a tape fetched for the scan is already warm when that list is opened, and vice versa. */
SD.Scan = (function () {
  'use strict';

  const U = SD.U;
  const $ = U.$, $$ = U.$$;
  const BK = SD.Analysis.BOOK;
  const CUR_SYM = { INR: '₹', USD: '$', GBP: '£', EUR: '€', JPY: '¥', CHF: 'CHF', SGD: 'S$', AUD: 'A$', MYR: 'RM', THB: '฿', IDR: 'Rp', HKD: 'HK$', KRW: '₩', CAD: 'C$', NZD: 'NZ$' };
  /* The book's currency decides which list an unwatched position belongs to, so the List filter keeps
     working on rows that came from Holdings rather than a watch basket. */
  const LIST_OF = { INR: 'IN', USD: 'US', SGD: 'SG' };
  const LIST_NAME = { IN: 'India', US: 'United States', SG: 'Singapore' };

  /* Columns are declared once and reused by the sorter, so a header click can never disagree with
     the value the cell prints. */
  const COLS = [
    { k: 'sym', label: 'Symbol', num: false },
    { k: 'hold', label: 'Holding · qty / cost / P&L', num: true },
    { k: 'last', label: 'Last', num: true },
    { k: 'chg', label: 'Chg %', num: true },
    { k: 'rvol', label: 'RVOL', num: true },
    { k: 'trend', label: 'Trend', num: false },
    { k: 'doji', label: 'Doji · buy / sell / stop', num: true },
    { k: 'hammer', label: 'Hammer · buy / sell / stop', num: true },
    { k: 'proj', label: 'Projection', num: true },
    { k: 'score', label: 'Score /10', num: true },
    { k: 'action', label: 'Action', num: false },
    { k: 'why', label: 'Why', num: false }
  ];
  const ACT_RANK = { BUY: 0, HOLD: 1, SELL: 2, 'NO READ': 3 };

  let api = null;
  let entries = [];                       // one per row across all lists, with its call attached
  let bookOnly = [];                      // positions that are on no watch list, so this tab owns their tape
  let open = {};                          // key -> true while its evidence row is expanded
  const st = { sort: 'score', dir: -1, market: 'ALL', action: 'ALL', tech: 'ALL', doji: 'ALL', hammer: 'ALL', horizon: 5, scope: 'HLD' };

  function init(bridge) {
    api = bridge;
    const saved = U.store.get('scan', {});
    st.horizon = saved.horizon || st.horizon;
    st.sort = saved.sort || st.sort;
    st.dir = saved.dir === 1 ? 1 : -1;
    st.market = saved.market || st.market;
    st.action = saved.action || st.action;
    st.tech = saved.tech || st.tech;
    st.doji = saved.doji || st.doji;
    st.hammer = saved.hammer || st.hammer;
    st.scope = saved.scope === 'ALL' ? 'ALL' : 'HLD';
    bind();
  }

  function bind() {
    U.on($('#scanRun'), 'click', () => run(true));
    U.on($('#scanScope'), 'change', e => {
      st.scope = e.target.value === 'ALL' ? 'ALL' : 'HLD';
      save(); build(); paint();
      // Scoping to the book can expose positions nobody watches, and a row without a tape is not a read.
      if (unpricedBook()) run(false);
    });
    U.on($('#scanHorizon'), 'change', e => { st.horizon = Number(e.target.value) || 5; save(); build(); paint(); });
    U.on($('#scanMarket'), 'change', e => { st.market = e.target.value; save(); paint(); });
    U.on($('#scanAction'), 'change', e => { st.action = e.target.value; save(); paint(); });
    U.on($('#scanTech'), 'change', e => { st.tech = e.target.value; save(); paint(); });
    U.on($('#scanDoji'), 'change', e => { st.doji = e.target.value; save(); paint(); });
    U.on($('#scanHammer'), 'change', e => { st.hammer = e.target.value; save(); paint(); });
    // Bars and window live on the Watch list; the Scan mirrors them and re-reads through it.
    const specChange = () => {
      const changed = SD.Watch.setSpec({ interval: $('#scanInterval').value, range: $('#scanRange').value });
      if (changed) run(true);
    };
    U.on($('#scanInterval'), 'change', specChange);
    U.on($('#scanRange'), 'change', specChange);
    U.on($('#scanHead'), 'click', e => {
      const th = e.target.closest && e.target.closest('th[data-sk]');
      if (!th) return;
      const k = th.dataset.sk;
      if (st.sort === k) st.dir = -st.dir; else { st.sort = k; st.dir = (COLS.filter(c => c.k === k)[0] || {}).num ? -1 : 1; }
      save(); paint();
    });
    // One delegated click handler: rows are rebuilt on every paint, so per-row listeners leak.
    U.on($('#scanBody'), 'click', e => {
      const tr = e.target.closest && e.target.closest('tr.sc-row');
      if (!tr) return;
      const key = tr.dataset.key;
      if (e.target.closest('button.sc-desk')) { const en = find(key); if (en) api.openSymbol(en.row.key); return; }
      open[key] = !open[key];
      paint();
    });
    U.on($('#scanBody'), 'keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest && e.target.closest('tr.sc-row');
      if (!tr) return;
      e.preventDefault();
      open[tr.dataset.key] = !open[tr.dataset.key];
      paint();
    });
    U.on(window, 'resize', () => { if (isVisible()) paint(); });
  }

  function save() { U.store.set('scan', { horizon: st.horizon, sort: st.sort, dir: st.dir, market: st.market, action: st.action, tech: st.tech, doji: st.doji, hammer: st.hammer, scope: st.scope }); }
  function find(key) { return entries.filter(e => e.row.key === key)[0] || null; }
  function isVisible() { const v = $('#scanView'); return v && !v.hidden; }

  /* ------------------------------------------------------------------ collecting */
  /* ------------------------------------------------------------------ holdings scope
     "My holdings" is the default: the desk exists to decide what to do with money that is already in
     play, and a ranking of 29 names you do not own is trivia. A name outside the book is filtered out
     of this table only — the watch list, its rows and its tapes are untouched. */
  function holdOf(row) {
    if (!SD.Holdings) return null;
    return SD.Holdings.position((row.series && row.series.symbol) || row.key, row.series && row.series.currency);
  }
  function isHeld(row) { return !!holdOf(row); }
  function bookSize() { return SD.Holdings ? SD.Holdings.book().length : 0; }
  function scoped() { return st.scope === 'HLD' && bookSize() > 0; }

  /* Recompute every call from the cached models. Cheap enough to redo on each paint, and it keeps
     the table in step with engine settings changed on the Desk without a second cache to stale. */
  function build() {
    entries = [];
    bookOnly = [];
    const ranked = {};
    SD.Watch.lists().forEach(list => {
      list.rows.forEach(row => {
        const en = { row, market: list.name, mid: list.id, series: row.series, model: row.model,
          call: null, chg: NaN, tech: null, doji: null, hammer: null, hold: holdOf(row) };
        if (en.hold) ranked[en.hold.id] = true;
        fill(en);
        entries.push(en);
      });
    });
    /* The book is the wider set: a position nobody watches still has to be ranked, and its tape is
       the one the Holdings tab already read, so this costs a request only if that tab never ran. */
    if (SD.Holdings) SD.Holdings.book().forEach(q => {
      if (ranked[q.id]) return;
      bookOnly.push(q);
      const mid = LIST_OF[q.cur] || 'HLD';
      const en = { row: { key: q.sym, error: '' }, market: LIST_NAME[mid] || 'Holdings book',
        mid, series: q.series, model: q.model, call: null, chg: NaN, tech: null, doji: null, hammer: null, hold: q };
      fill(en);
      entries.push(en);
    });
  }

  function fill(en) {
    if (!en.model) return;
    en.chg = pctChange(en.model, en.series);
    en.tech = tech(en.model);
    en.doji = en.model.dojis || null;
    en.hammer = en.model.hammers || null;
    try { en.call = SD.Analysis.call(en.model, { horizon: st.horizon }); }
    catch (e) { en.call = null; en.fail = String(e && e.message || e); }
  }

  async function run(force) {
    if (SD.Watch.scanProgress().busy) { setStatus('A scan is already running.'); return; }
    const only = scoped() ? isHeld : null;
    const prog = SD.Watch.scanProgress(only ? { only } : null);
    const unpriced = unpricedBook();
    if (!prog.all && !unpriced) { setStatus('Every list is empty — add names on the Watchlist tab, or positions on the Holdings tab.'); return; }
    const spec = SD.Watch.spec();
    setStatus((force ? 'requesting all ' : 'filling ' + (prog.all - prog.ready) + ' of ') + prog.all +
      ' name(s) · ' + spec.interval + ' bars · ' + spec.range + ' window' +
      (unpriced ? ' · plus ' + unpriced + ' held name(s) on no list' : '') + '…');
    $('#scanRun').disabled = true;
    let done = 0;
    const tick = (row, i, total) => {
      done = i;
      setStatus('scanning ' + i + '/' + total + ' · ' + row.key + (row.error ? ' — no data' : '') +
        (unpriced ? ' · plus ' + unpriced + ' book name(s)' : ''));
      build(); paint();
    };
    try {
      const r = await SD.Watch.scanAll({ force: !!force, onRow: tick, only });
      /* Names in the book that nobody watches are priced by the Holdings queue, which owns their
         tapes; ask it for exactly the missing ones so the relay is not spent twice on one company. */
      if (unpriced) await SD.Holdings.run(false, unpricedBookSyms());
      build(); paint();
      const t = U.fmtClock(Date.now(), 'UTC');
      const tape = spec.interval + ' bars · ' + spec.range + ' window';
      if (!r) setStatus('Scan skipped — the Watchlist tab is using the relays. Press Refresh there, then try again.');
      else if (!r.total) setStatus(prog.all + ' names ranked from cache · ' + U.fmtClock(Date.now(), 'UTC') + 'Z · nothing re-requested, every tape already covers the ' + tape);
      /* The Watch tally counts only the names on the lists; a position nobody watches is ranked from
         the Holdings tape and would otherwise read as a row that appeared out of nowhere. */
      else setStatus(r.ok + ' of ' + r.total + ' names read' +
        (bookOnly.length ? ' · plus ' + bookOnly.length + ' in your book on no list' : '') +
        ' · ' + t + 'Z · ' + tape +
        (r.bad ? ' · ' + r.bad + ' failed on the free relays — press Scan again to retry just those' : ''));
    } finally {
      $('#scanRun').disabled = false;
    }
  }

  function unpricedBook() { return scoped() ? bookOnly.filter(q => !q.model).length : 0; }
  function unpricedBookSyms() { return bookOnly.filter(q => !q.model && !SD.Holdings.tapes[q.sym]).map(q => q.sym); }

  function activate() {
    const spec = SD.Watch.spec();
    $('#scanInterval').value = spec.interval;
    $('#scanRange').value = spec.range;
    $('#scanScope').value = st.scope;
    $('#scanMarket').value = st.market;
    $('#scanAction').value = st.action;
    $('#scanTech').value = st.tech;
    $('#scanDoji').value = st.doji;
    $('#scanHammer').value = st.hammer;
    // The book is priced off the same bars the rest of the desk ranks, so it adopts this spec first.
    if (SD.Holdings) SD.Holdings.syncSpec();
    const prog = SD.Watch.scanProgress(scoped() ? { only: isHeld } : null);
    build(); paint();
    // Fill only the gaps: names the Watchlist tab already read are ranked from that same tape.
    if (prog.ready < prog.all || unpricedBook()) run(false);
    else setStatus(prog.ready + ' of ' + prog.all + ' names cached · ' + spec.interval + ' bars · ' + spec.range + ' window' +
      (scoped() ? ' · scoped to your ' + bookSize() + ' position(s), every one priced from a tape already on this desk' : ''));
  }
  function deactivate() { /* the Watch module owns the only timers; nothing to stop here */ }

  /* Desk settings changed: models were rebuilt by Watch.reload(), so just re-score and repaint. */
  function reload() { if (isVisible()) { build(); paint(); } }

  /* ------------------------------------------------------------------ painting */
  function valueOf(en, k) {
    const s = en.series, m = en.model, c = en.call;
    switch (k) {
      case 'sym': return (s && s.symbol || en.row.key).toLowerCase();
      case 'hold':
        /* Names you carry rank above names you do not, and among them by what the position is
           actually doing. An unpriced holding sorts last: there is no P&L to rank, and inventing a
           zero would read as "flat" rather than "this desk has no quote for it". */
        if (!en.hold) return -Infinity;
        return isFinite(en.hold.pnlPct) ? en.hold.pnlPct : -1e6;
      case 'last': return m ? m.last.c : -Infinity;
      case 'chg': return en.chg === undefined ? -Infinity : en.chg;
      case 'rvol': return m && isFinite(m.volume.rvol) ? m.volume.rvol : -Infinity;
      case 'trend': return c && isFinite(c.score) ? c.score : -Infinity;
      case 'doji': {
        /* Rank by what is still live: an armed doji in a trend beats one already taken, and a
           no-trend doji ranks last because the engine refuses to give it a direction. */
        const a = m && m.dojis ? m.dojis.armed : null;
        if (!a) return -Infinity;
        return a.trendLabel === 'uptrend' ? 3 : a.trendLabel === 'downtrend' ? 2 : 1;
      }
      case 'hammer': {
        /* Rank by evidence, newest window first: a print the tape already resolved in its favour
           outranks one still armed, and a failed print sits above "nothing at all" so the class can
           see the miss rather than a blank cell. */
        const h = m && m.hammers ? m.hammers : null;
        if (!h || !h.list.length) return -Infinity;
        if (h.reversal) return h.reversal.hit.confirmed ? 5 : 4;
        if (h.armed) return h.armed.impl === 'none' ? 2 : 3;
        return 1;
      }
      case 'proj': return c && c.projection && isFinite(c.projection.pct) ? c.projection.pct : -Infinity;
      case 'score': return c && isFinite(c.score) ? c.score : -Infinity;
      case 'action': return c ? (ACT_RANK[c.action] === undefined ? 9 : ACT_RANK[c.action]) : 9;
      default: return c ? String(c.summary || '') : '';
    }
  }

  /* The caption is the one line that always states what this table is scoped to: six rows and
     twenty-nine rows otherwise look identical, and a reader who cannot tell them starts trusting the
     wrong one. */
  function caption(shown) {
    const head = shown + '/' + entries.length;
    if (!scoped()) return head + ' · every name on the three watch lists, ranked by the Desk engine';
    const s = SD.Holdings.summary || {}, q = SD.Holdings.book();
    return head + ' · scoped to your Holdings book: ' + bookSize() + ' position(s), ' +
      entries.filter(e => e.hold).length + ' of them in this table, ' +
      q.filter(x => isFinite(x.pnlPct)).length + ' priced · ' +
      (isFinite(s.valueInr) ? '₹' + U.fmtNum(U.round(s.valueInr, 0), 0) + ' converted to INR'
        : 'no INR conversion yet — press Refresh FX on the Holdings tab');
  }

  function paint() {
    const body = $('#scanBody');
    const rows = entries.filter(passes);
    rows.sort((a, b) => {
      const va = valueOf(a, st.sort), vb = valueOf(b, st.sort);
      if (va === vb) return String(a.row.key).localeCompare(String(b.row.key));
      return va > vb ? st.dir : -st.dir;
    });
    $$('#scanHead th').forEach(th => {
      const on = th.dataset.sk === st.sort;
      th.classList.toggle('is-sort', on);
      th.setAttribute('aria-sort', on ? (st.dir < 0 ? 'descending' : 'ascending') : 'none');
    });

    if (!rows.length) {
      body.innerHTML = '<tr class="sc-none"><td colspan="' + COLS.length + '">' +
        (entries.length ? 'No name matches this filter' + (scoped() ? ' inside your Holdings book — set Scope to Every watched name to rank the rest.' : '.')
          : 'Nothing to scan yet — add tickers on the Watchlist tab, or positions on the Holdings tab, then press Scan every list.') +
        '</td></tr>';
      $('#scanCount').textContent = caption(0);
      return;
    }

    const html = [];
    rows.forEach(en => { html.push(rowHtml(en)); if (open[en.row.key]) html.push(detHtml(en)); });
    body.innerHTML = html.join('');
    $('#scanCount').textContent = caption(rows.length);
    /* The tally counts the rows on screen, not the whole book behind the filter — a reader comparing
       the two has to be able to add the columns up. */
    const buys = rows.filter(e => e.call && e.call.action === 'BUY').length;
    const sells = rows.filter(e => e.call && e.call.action === 'SELL').length;
    $('#scanTally').textContent = buys + ' BUY · ' + sells + ' SELL · ' + (rows.length - buys - sells) + ' HOLD / no read';
  }

  function passes(en) {
    if (scoped() && !en.hold) return false;
    if (st.market !== 'ALL' && en.mid !== st.market) return false;
    if (st.action !== 'ALL' && (!en.call || en.call.action !== st.action)) return false;
    const t = en.tech;
    if (st.tech === 'rsi-os') return !!t && t.rsi <= 30;
    if (st.tech === 'rsi-ob') return !!t && t.rsi >= 70;
    if (st.tech === 'macd-bull') return !!t && t.hist > 0;
    if (st.tech === 'macd-bear') return !!t && t.hist < 0;
    if (st.doji !== 'ALL') {
      const dj = en.doji;
      if (st.doji === 'none') return !!dj && dj.list.length === 0;
      if (!dj || !dj.list.length) return false;
      if (st.doji === 'any') return true;
      if (st.doji === 'armed') return !!dj.armed;
      const want = st.doji === 'up' ? 'uptrend' : 'downtrend';
      return dj.list.some(d => d.trendLabel === want);
    }
    if (st.hammer !== 'ALL') {
      const hm = en.hammer;
      if (st.hammer === 'none') return !!hm && hm.list.length === 0;
      if (!hm || !hm.list.length) return false;
      if (st.hammer === 'any') return true;
      if (st.hammer === 'armed') return !!hm.armed;
      if (st.hammer === 'reversed') return !!hm.reversal;
      if (st.hammer === 'failed') return hm.list.some(d => d.outcome === 'failed');
      return hm.list.some(d => d.impl === st.hammer);
    }
    return true;
  }

  /* The Week 2 checklist, one line under the desk's own numbers: the class prices this same candle off
     its raw extremes and only takes it when every rule passes. Printed even when the answer is "skip",
     because the reason is the lesson — a name that skips on the run-in is a name to keep watching, and
     one that skips on a 4% stop is a name that cannot be traded at the size the class uses. */
  function bookTail(x, m) {
    const b = x && x.book;
    if (!b) return '';
    const cls = b.tradeable ? 'pos' : 'neg';
    const nums = b.side ? ' · ' + U.fmtPrice(b.entry, m.dec) + ' / ' + U.fmtPrice(b.stop, m.dec) +
      ' / T ' + U.fmtPrice(b.target, m.dec) + ' (' + U.round(b.cost, 2) + '%)' : '';
    const why = b.reasons.length ? ' · ' + gateShort(b.reasons[0]) : (b.side ? ' · every rule clears' : '');
    const didIt = b.follow.filled ? ' · next candle took it on ' + b.follow.date + ', ' + b.follow.outcome + (b.follow.bars ? ' after ' + b.follow.bars : '') : '';
    return '<span class="muted sc-sub"><b class="' + cls + '">class book: ' + b.verdict + '</b>' +
      U.escapeHtml(nums + why + didIt) + '</span>';
  }

  /* The gate texts are written for a full-width card; in a ledger cell they get the rule's own name so
     the reader sees "run-in" and not a sentence. */
  function gateShort(txt) {
    const k = /run-in/i.test(txt) ? 'run-in too small'
      : /stop-budget/i.test(txt) ? 'stop over budget'
        : /shape|does not trade it/.test(txt) ? 'shape not traded'
          : /upper shadow/.test(txt) ? 'upper shadow present'
            : /volume/.test(txt) ? 'volume below previous day'
              : /open and close/.test(txt) ? 'body over 0.25%'
                : /forming/.test(txt) ? 'bar still forming' : txt.slice(0, 42);
    return k;
  }

  /* Every gate the Week 2 checklist puts on this candle. The row cell only has room for the verdict;
     the ledger has room for the sentence, and the sentence is what gets taught. */
  function bookHtml(x, m) {
    const b = x && x.book;
    if (!b) return '';
    const plan = b.side ? b.side + ' ' + U.fmtPrice(b.entry, m.dec) + ' · stop ' + U.fmtPrice(b.stop, m.dec) +
      ' (' + U.round(b.cost, 2) + '% ' + (b.intraday ? 'cost — the ' + b.stopCap + '% budget is a daily rule'
        : 'of a ' + b.stopCap + '% budget') + ') · target ' + U.fmtPrice(b.target, m.dec) +
      ' (' + U.round(b.gainPct, 2) + '%) · ' + U.escapeHtml(b.sideSrc)
      : 'no side to plan — ' + U.escapeHtml(b.sideSrc);
    const f = b.follow;
    return '<div class="dj-line"><b class="' + (b.tradeable ? 'pos' : 'neg') + '">class book: ' + b.verdict +
      '</b> · ' + plan + '</div>' +
      b.gates.map(g => '<div class="dj-line book-g g-' + g.res + '">' + U.escapeHtml(g.k + ' — ' + g.txt) + '</div>').join('') +
      (f.filled ? '<div class="dj-line muted">' + U.escapeHtml('the next candle took it on ' + f.date + ', +' + f.filled + ' bar(s) · ' +
        f.outcome + (f.bars ? ' after ' + f.bars : '') + ' · best ' + U.round(f.best, 2) + '% · worst ' + U.round(f.worst, 2) +
        '% · close after ' + BK.hold + ' bars ' + U.round(f.gain5, 2) + '%') + '</div>'
        : b.side ? '<div class="dj-line muted">' + U.escapeHtml('the level was never taken in the next ' + BK.fill + ' candles') + '</div>' : '');
  }

  /* One compact cell per stock: the level the class trades, not the whole pattern history.
     Armed (neither extreme taken yet) is the only state with a live plan; once a side is accepted
     the cell says so, because the engine has already promoted that break into its own signal list. */
  function dojiCell(m) {
    const d = m.dojis;
    if (!d) return '<span class="muted">—</span>';
    if (!d.list.length) return '<span class="muted">none' + (d.skipped ? ' · ' + d.skipped + ' quiet' : '') + '</span>';
    const x = d.armed || d.latest;
    if (!x) return '<span class="muted">none armed</span>';
    const arrow = x.trendLabel === 'uptrend' ? '↑' : x.trendLabel === 'downtrend' ? '↓' : '→';
    const cls = x.trendLabel === 'uptrend' ? 'pos' : x.trendLabel === 'downtrend' ? 'neg' : 'muted';
    /* No currency here on purpose — the Last column already carries it and this cell repeats three
       more prices from the same tape. The stop is tagged with its side: a range doji has no trend to
       pick for you, and its printed number is the long plan's stop, not a shared one. */
    const nums = '<span class="dj-nums"><i>buy</i> ' + U.fmtPrice(x.buyAbove, m.dec) +
      ' · <i>sell</i> ' + U.fmtPrice(x.sellBelow, m.dec) +
      ' · <i>stop ' + x.stopSide + '</i> ' + U.fmtPrice(x.stop, m.dec) + '</span>';
    const tail = x.hit
      ? '<span class="muted sc-sub">' + U.escapeHtml(x.label) + ' ' + x.date + ' — ' + (x.hit.dir === 'up' ? 'accepted above' : 'accepted below') +
        (x.hit.confirmed ? '' : ' quietly') + ' on ' + x.hit.date + '</span>'
      : '<span class="muted sc-sub">' + U.escapeHtml(x.label) + ' ' + x.date + (x.closed ? ' · armed' : ' · forming') +
        ' · ' + x.ago + ' bars ago' + (isFinite(x.riskPct) ? ' · risk ' + U.round(x.riskPct, 2) + '%' : '') + '</span>';
    return '<span class="' + cls + '">' + arrow + ' ' + x.trendLabel + '</span>' + nums + tail + bookTail(x, m) +
      (d.list.length > 1 ? '<span class="muted sc-sub">' + d.counts.up + ' up · ' + d.counts.down + ' down in window' +
        (d.trades ? ' · ' + d.trades + ' clear(s) the class book' : ' · none clear the class book') + '</span>' : '');
  }

  /* Same three numbers as the doji cell, but this book carries a verdict: the whole point of a
     hammer is the reversal, so "held" and "failed" are printed rather than quietly dropped. */
  function hammerCell(m) {
    const h = m.hammers;
    if (!h) return '<span class="muted">—</span>';
    if (!h.list.length) return '<span class="muted">none' + (h.skipped ? ' · ' + h.skipped + ' quiet' : '') + '</span>';
    const x = h.armed || h.reversal || h.latest;
    const cls = x.impl === 'bull' ? 'pos' : x.impl === 'bear' ? 'neg' : 'muted';
    const arrow = x.impl === 'bull' ? '↑' : x.impl === 'bear' ? '↓' : '→';
    const nums = '<span class="dj-nums"><i>buy</i> ' + U.fmtPrice(x.buyAbove, m.dec) +
      ' · <i>sell</i> ' + U.fmtPrice(x.sellBelow, m.dec) +
      ' · <i>stop ' + x.stopSide + '</i> ' + U.fmtPrice(x.stop, m.dec) + '</span>';
    const verdict = !x.hit ? (x.closed ? 'armed' : 'forming')
      : x.outcome === 'reversed' ? (x.hit.confirmed ? 'reversal held · volume' : 'reversal held · quiet')
        : x.outcome === 'failed' ? 'failed' : 'no trend to reverse';
    const tail = '<span class="muted sc-sub">' + U.escapeHtml(x.label) + ' ' + x.date + ' · ' + verdict +
      ' · ' + x.ago + ' bars ago' + (x.atEdge ? ' · at a swing' : '') +
      (isFinite(x.riskPct) ? ' · risk ' + U.round(x.riskPct, 2) + '%' : '') + '</span>';
    return '<span class="' + cls + '">' + arrow + ' ' + U.escapeHtml(x.label) + '</span>' + nums + tail + bookTail(x, m) +
      (h.list.length > 1 ? '<span class="muted sc-sub">' + h.counts.bull + ' bull · ' + h.counts.bear + ' bear · ' +
        h.resolved.reversed + ' held / ' + h.resolved.failed + ' failed in window' +
        (h.trades ? ' · ' + h.trades + ' clear(s) the class book' : ' · none clear the class book') + '</span>' : '');
  }

  /* RSI/MACD context, computed once per row per build. Deliberately outside the score: the score is
     the structure engine's own evidence, and an oscillator reading is not a second opinion on it. */
  function tech(m) {
    if (!m || m.bars.length < 34) return null;
    const closes = m.bars.map(b => b.c);
    return {
      rsi: SD.Ind.lastVal(SD.Ind.rsi(closes, 14)),
      hist: SD.Ind.lastVal(SD.Ind.macd(closes, 12, 26, 9).hist)
    };
  }

  /* One row of the money, in the currency the position is actually carried in. Weight is only printed
     when the book converted this leg to INR — a foreign leg with no rate has no share of an INR total. */
  function holdCell(q) {
    const cs = CUR_SYM[q.cur] || (q.cur + ' ');
    const cost = (q.costAuto ? '≈' : '') + U.fmtPrice(q.cost, 2);
    const val = isFinite(q.valueInr) ? '₹' + U.fmtNum(U.round(q.valueInr, 0), 0)
      : isFinite(q.value) ? U.fmtNum(U.round(q.value, 0), 0) + ' ' + q.cur : '—';
    const pl = isFinite(q.pnlPct)
      ? '<span class="' + (q.pnlPct >= 0 ? 'pos' : 'neg') + '">' + U.fmtPct(q.pnlPct) + '</span>'
      : '<span class="muted">' + (isFinite(q.value) ? 'no cost basis' : 'no tape') + '</span>';
    return '<div>' + U.fmtNum(q.qty, 0) + ' @ ' + cs + cost + '</div>' +
      '<div class="sc-sub">' + val + ' · ' + pl + '</div>' +
      (isFinite(q.weight) ? '<div class="muted sc-sub">' + U.round(q.weight, 1) + '% of the book</div>' : '') +
      (q.costAuto ? '<div class="muted sc-sub">cost read from the latest quote</div>' : '');
  }

  /* The ledger carries the whole position, including the two numbers the Holdings tab is most careful
     about: which rate converted it, and whether the cost was typed in or borrowed from a quote. */
  function holdHtml(en) {
    const q = en.hold;
    if (!q) return '<div class="sc-col"><h4>Your position</h4><ul>' +
      '<li class="muted">Not in the Holdings book. Add it on the Holdings tab and this name carries its size, cost and P&amp;L into every read on this desk.</li></ul></div>';
    const cs = CUR_SYM[q.cur] || (q.cur + ' ');
    const li = [];
    li.push('<li>size <b>' + U.fmtNum(q.qty, 0) + '</b> ' + U.escapeHtml(q.sym) +
      ' at ' + cs + (q.costAuto ? '≈' : '') + U.fmtPrice(q.cost, 2) + ' a unit</li>');
    li.push('<li>basis <b>' + cs + U.fmtNum(U.round(q.basis, 2), 2) + '</b></li>');
    if (isFinite(q.value)) li.push('<li>value now <b>' + cs + U.fmtNum(U.round(q.value, 2), 2) + '</b></li>');
    else li.push('<li class="sc-b">no tape on this desk yet, so the position is unpriced — press Scan every list</li>');
    if (q.fx !== null && isFinite(q.valueInr)) li.push(q.fxFrom === 'definitional'
      ? '<li>priced in rupees already: <b>₹' + U.fmtNum(U.round(q.valueInr, 2), 2) + '</b></li>'
      : '<li>converted at <b>' + q.fx + '</b> ' + U.escapeHtml(q.cur) + '/INR · ' +
        (q.fxFrom === 'typed in' ? 'a rate you typed in' : 'read by this desk') + ' = <b>₹' + U.fmtNum(U.round(q.valueInr, 2), 2) + '</b></li>');
    else if (isFinite(q.value)) li.push('<li class="sc-b">' + U.escapeHtml(q.cur) + '/INR has no rate on this desk, so this leg is left out of the ₹ totals — press Refresh FX on the Holdings tab, or type the rate there</li>');
    if (isFinite(q.pnl)) li.push('<li>P&amp;L <b class="' + (q.pnl >= 0 ? 'pos' : 'neg') + '">' + (q.pnl >= 0 ? '+' : '') +
      cs + U.fmtNum(U.round(q.pnl, 2), 2) + (isFinite(q.pnlPct) ? ' · ' + U.fmtPct(q.pnlPct) : '') + '</b></li>');
    if (isFinite(q.weight)) li.push('<li>weight in the book <b>' + U.round(q.weight, 2) + '%</b> of the converted value</li>');
    if (isFinite(q.stop)) li.push('<li>structure stop <b>' + U.fmtPrice(q.stop, en.model ? en.model.dec : 2) + '</b> · ' +
      (isFinite(q.room) ? U.round(q.room, 2) + '% of room below the last close' : 'no room measured') + '</li>');
    if (q.costAuto) li.push('<li class="sc-b">the cost was taken from the latest quote, not from your broker — edit it on the Holdings tab for a true P&amp;L</li>');
    if (q.note) li.push('<li class="muted">' + U.escapeHtml(q.note) + '</li>');
    return '<div class="sc-col"><h4>Your position · ' + U.escapeHtml(q.sym) + '</h4><ul>' + li.join('') + '</ul></div>';
  }

  function rowHtml(en) {
    const m = en.model, c = en.call, s = en.series;
    const key = U.escapeHtml(s ? (s.resolvedFrom || en.row.key) : en.row.key);
    const venue = s ? U.escapeHtml(s.symbol) : '';
    const cur = s && CUR_SYM[s.currency] ? CUR_SYM[s.currency] : '';
    const hold = en.hold ? holdCell(en.hold) : '<span class="muted">not held</span>';

    const chg = en.chg;

    let last = '—', chgTd = '—', rvol = '—', trend = 'no read', doji = '<span class="muted">—</span>', hammer = '<span class="muted">—</span>', proj = '—', score = '—', action = '<span class="pill flat">waiting</span>', why = '';

    if (en.row.error) { why = '<span class="sc-err">' + U.escapeHtml(en.row.error) + '</span>'; trend = '—'; }
    else if (!m) why = '<span class="muted">not requested yet</span>';

    if (m) {
      doji = dojiCell(m);
      hammer = hammerCell(m);
      last = cur + U.fmtPrice(m.last.c, m.dec);
      chgTd = isFinite(chg) ? '<span class="' + (chg >= 0 ? 'pos' : 'neg') + '">' + U.fmtPct(chg) + '</span>' : '—';
      const noVol = !isFinite(m.volume.med20) || m.volume.med20 <= 0;
      /* An index tape often carries a volume series with the newest bar blank; a literal 0× reads
         as "the market was dead", when what happened is the feed said nothing. */
      rvol = noVol || !(m.volume.rvol > 0)
        ? '<span class="muted">no vol' + (noVol ? ' series' : ' this bar') + '</span>'
        : U.round(m.volume.rvol, 2) + '×';
    }
    if (c) {
      trend = trendTxt(c, m, en.tech);
      proj = projTxt(c, m);
      score = isFinite(c.score)
        ? '<span class="sc-num ' + scoreClass(c.score) + '">' + c.score.toFixed(1) + '</span>' +
          '<span class="sc-bar"><i class="' + scoreClass(c.score) + '" style="width:' + (c.score * 10) + '%"></i></span>'
        : '<span class="muted">no read</span>';
      action = '<span class="pill ' + actPill(c.action) + '" title="' + U.escapeHtml(c.gated ? 'Gated: evidence missing, so the book stays flat' : c.summary) + '">' +
        c.action + (c.gated && isFinite(c.score) ? ' *' : '') + '</span>' +
        '<span class="sc-conf">' + (isFinite(c.confidence) ? c.confidence + '%' : '—') + '</span>';
      why = whyTxt(c);
    }

    const scName = SD.Tickers.nameOf((en.row.series && en.row.series.symbol) || en.row.key);
    const main = '<tr class="sc-row' + (open[en.row.key] ? ' is-open' : '') + (en.hold ? ' is-held' : '') + '" data-key="' + U.escapeHtml(en.row.key) + '" tabindex="0">' +
      '<td class="sc-sym"><button class="sc-desk" type="button" title="Open ' + U.escapeHtml(en.row.key) + ' on the Desk tab">' + key + '</button>' +
      (scName ? '<span class="sc-name">' + U.escapeHtml(scName) + '</span>' : '') +
      (venue && venue !== key ? '<span class="muted sc-venue">' + venue + '</span>' : '') +
      '<span class="muted sc-mkt">' + U.escapeHtml(en.market) + '</span></td>' +
      '<td class="sc-hold">' + hold + '</td>' +
      '<td class="num">' + last + '</td><td class="num">' + chgTd + '</td><td class="num">' + rvol + '</td>' +
      '<td>' + trend + '</td><td class="sc-doji">' + doji + '</td><td class="sc-doji">' + hammer + '</td><td class="num">' + proj + '</td><td class="sc-score">' + score + '</td>' +
      '<td>' + action + '</td><td class="sc-why">' + why + '</td></tr>';
    return main;
  }

  function detHtml(en) {
    const c = en.call, m = en.model;
    if (!m) return '<tr class="sc-det"><td colspan="' + COLS.length + '"><span class="muted">' +
      (en.row.error ? U.escapeHtml(en.row.error) : 'No tape for this name yet — press Scan every list.') + '</span></td></tr>';
    if (!c) return '<tr class="sc-det"><td colspan="' + COLS.length + '"><span class="muted">The scorer refused this tape: ' + U.escapeHtml(en.fail || 'no read') + '</span></td></tr>';
    if (!c.ok) return noReadHtml(en);
    let h = '<tr class="sc-det"><td colspan="' + COLS.length + '"><div class="sc-grid">';
    h += holdHtml(en);
    h += '<div class="sc-col"><h4>Evidence, weighted out of ten</h4><ul>' +
      c.drivers.map(d => '<li><b class="' + (d.pts >= 0 ? 'pos' : 'neg') + '">' + (d.pts >= 0 ? '+' : '') + d.pts + '</b> <span class="sc-dk">' + U.escapeHtml(d.k) + '</span> — ' + U.escapeHtml(d.txt) + '</li>').join('') +
      '</ul></div>';
    h += '<div class="sc-col"><h4>Projection over the next ' + c.projection.horizon + ' bars</h4><ul>' +
      '<li><b>' + U.fmtPrice(c.projection.to, m.dec) + '</b> — ' + U.fmtPct(c.projection.pct) + ' from ' + U.fmtPrice(c.projection.from, m.dec) + ', carried by the ' + U.escapeHtml(c.projection.source) + '</li>' +
      '<li>plausible band ' + U.fmtPrice(c.projection.lo, m.dec) + ' → ' + U.fmtPrice(c.projection.hi, m.dec) + ' (1 ATR scaled by the square root of time)</li>' +
      (isFinite(c.projection.target) ? '<li>level the read is aimed at: ' + U.fmtPrice(c.projection.target, m.dec) + '</li>' : '') +
      '<li>thesis invalid on a close past ' + U.fmtPrice(c.projection.invalidAt, m.dec) + '</li>' +
      (c.signal ? '<li>last accepted break: ' + c.signal.dir + ' through ' + U.fmtPrice(c.signal.level, m.dec) + ', ' + c.signal.ago + ' bars ago' + (isFinite(c.signal.rr) ? ', ' + U.round(c.signal.rr, 2) + 'R to target' : '') + '</li>' : '<li>no accepted break in this window</li>') +
      '</ul></div>';
    h += '<div class="sc-col"><h4>' + (c.blockers.length ? 'What blocks a position' : 'Nothing is blocking this') + '</h4><ul>' +
      (c.blockers.length ? c.blockers.map(b => '<li class="sc-b">' + U.escapeHtml(b) + '</li>').join('') : '<li class="muted">Every gate cleared — the action below is taken on the score alone.</li>') +
      c.notes.map(x => '<li class="muted">' + U.escapeHtml(x) + '</li>').join('') +
      '</ul>' + (c.blockers.length ? '<p class="sc-gate">Gates force Hold. A missing tape, a missing volume series or an unconfirmed break is a flat book, never a short.</p>' : '') + '</div>';
    h += '<div class="sc-col"><h4>Structure notes</h4><ul>' +
      '<li>' + U.escapeHtml(m.structure.title) + ' — ' + U.escapeHtml(m.structure.sub) + '</li>' +
      '<li>confidence ' + (isFinite(c.confidence) ? c.confidence + '%' : '—') + ' · ' + m.bars.length + ' bars · ' + U.escapeHtml(en.series.granularity) + ' · via ' + U.escapeHtml(en.series.via || '—') + '</li>' +
      m.quality.map(q => '<li class="' + (q.lvl === 'warn' ? 'sc-b' : 'muted') + '">' + U.escapeHtml(q.txt) + '</li>').join('') +
      '</ul></div>';
    h += dojiHtml(m) + hammerHtml(m);
    h += techHtml(m);
    return h + '</div></td></tr>';
  }

  /* The oscillator group TV prints under "Technicals". Shown with the votes spelled out so it can
     be argued with — and labelled as context, because it never moves the action pill. */
  function techHtml(m) {
    const r = SD.Ind.rating(m);
    if (!r) return '<div class="sc-col"><h4>Technical context</h4><ul>' +
      '<li class="muted">Too few bars for the oscillator group — it needs 30.</li></ul></div>';
    return '<div class="sc-col"><h4>Technical context · ' + U.escapeHtml(r.label) + '</h4><ul>' +
      r.votes.map(v => '<li><b class="' + (v.bull ? 'pos' : 'neg') + '">' + (v.bull ? '↑' : '↓') + '</b> ' +
        U.escapeHtml(v.k) + ' <span class="sc-dk">' + U.escapeHtml(v.txt) + '</span></li>').join('') +
      '<li class="muted">' + r.bull + ' of ' + r.count + ' oscillator votes are bullish. Context only — structure, gates and the score decide the action.</li>' +
      '</ul></div>';
  }

  /* A one-sided swing pool gets no score at all, and that refusal is the whole read. It needs its
     own ledger: the shared columns would quote an empty driver list and a null projection. */
  function noReadHtml(en) {
    const c = en.call, m = en.model;
    const nh = m.confirmedHighs.length, nl = m.confirmedLows.length;
    let h = '<tr class="sc-det"><td colspan="' + COLS.length + '"><div class="sc-grid">';
    h += holdHtml(en);
    h += '<div class="sc-col"><h4>Why there is no read</h4><ul>' +
      c.blockers.map(b => '<li class="sc-b">' + U.escapeHtml(b) + '</li>').join('') +
      '<li class="muted">No score, no projection and no action — a missing side is not a zero, and averaging it against one would invent conviction the tape does not support.</li>' +
      '</ul></div>';
    h += '<div class="sc-col"><h4>What the tape does show</h4><ul>' +
      '<li>' + nh + ' confirmed swing high' + (nh === 1 ? '' : 's') + ' · ' + nl + ' confirmed swing low' + (nl === 1 ? '' : 's') + '</li>' +
      '<li>' + m.bars.length + ' bars · ' + U.escapeHtml(m.lastAtr > 0 ? 'ATR ' + U.fmtPrice(m.lastAtr, m.dec) : 'no usable ATR') + '</li>' +
      '<li>last close ' + U.fmtPrice(m.last.c, m.dec) + '</li>' +
      '</ul></div>';
    h += '<div class="sc-col"><h4>Structure notes</h4><ul>' +
      '<li>' + U.escapeHtml(m.structure.title) + ' — ' + U.escapeHtml(m.structure.sub) + '</li>' +
      (en.series ? '<li>' + U.escapeHtml(en.series.granularity) + ' bars · via ' + U.escapeHtml(en.series.via || '—') + '</li>' : '') +
      m.quality.map(q => '<li class="' + (q.lvl === 'warn' ? 'sc-b' : 'muted') + '">' + U.escapeHtml(q.txt) + '</li>').join('') +
      '</ul></div>';
    h += '<div class="sc-col"><h4>What would create a read</h4><ul>' +
      '<li>' + (nh < 2 ? 'A second close-backed swing high.' : 'A second close-backed swing low.') + '</li>' +
      '<li>Widening the window on the Scan bar re-reads every name, which is usually what adds the missing side.</li>' +
      '</ul></div>';
    h += dojiHtml(m) + hammerHtml(m);
    h += techHtml(m);
    return h + '</div></td></tr>';
  }

  /* ------------------------------------------------------------------ cells */
  function pctChange(m, s) {
    const base = s.prevClose && s.prevClose > 0 ? s.prevClose : (m.bars.length > 1 ? m.bars[m.bars.length - 2].c : 0);
    return base > 0 ? 100 * (m.last.c - base) / base : NaN;
  }

  function trendTxt(c, m, t) {
    const arrow = c.trend === 'Higher' ? '↑' : c.trend === 'Lower' ? '↓' : c.trend === 'no read' ? '·' : '→';
    const tone = c.trend === 'Higher' ? 'pos' : c.trend === 'Lower' ? 'neg' : 'muted';
    const slope = m.trend.high || m.trend.low;
    const osc = t && (isFinite(t.rsi) || isFinite(t.hist))
      ? '<span class="muted sc-sub">RSI ' + (isFinite(t.rsi) ? t.rsi.toFixed(1) : '—') +
        (isFinite(t.hist) ? ' · MACD ' + (t.hist >= 0 ? '+' : '') + t.hist.toFixed(2) : '') + '</span>'
      : '';
    return '<span class="' + tone + '">' + arrow + ' ' + U.escapeHtml(c.trend) + '</span>' +
      (isFinite(m.structure.bullScore) ? '<span class="muted sc-sub">' + m.structure.bullScore + '/100 seq</span>' : '<span class="muted sc-sub">one-sided</span>') +
      (slope ? '<span class="muted sc-sub">' + (slope.slope > 0 ? 'rising' : 'falling') + ' line R2 ' + U.round(slope.fit, 2) + '</span>' : '') +
      osc;
  }

  function projTxt(c, m) {
    if (!c.projection || !isFinite(c.projection.pct)) return '<span class="muted">—</span>';
    const p = c.projection;
    return '<span class="' + (p.pct >= 0 ? 'pos' : 'neg') + '">' + U.fmtPct(p.pct) + '</span>' +
      '<span class="muted sc-sub">to ' + U.fmtPrice(p.to, m.dec) + ' in ' + p.horizon + ' bars</span>';
  }

  function scoreClass(v) { return v >= 6.5 ? 'pos' : v <= 3.5 ? 'neg' : 'mid'; }
  function actPill(a) { return a === 'BUY' ? 'up' : a === 'SELL' ? 'down' : a === 'NO READ' ? 'flat' : 'warn'; }

  function whyTxt(c) {
    const top = c.drivers.slice().sort((a, b) => Math.abs(b.pts) - Math.abs(a.pts))[0];
    const bits = [];
    if (top && isFinite(top.pts)) bits.push(U.escapeHtml(top.k + ': ' + top.txt));
    if (c.blockers.length) bits.push('<span class="sc-b">' + c.blockers.length + ' blocker' + (c.blockers.length > 1 ? 's' : '') + ' — ' + U.escapeHtml(c.blockers[0]) + '</span>');
    if (!bits.length) bits.push('<span class="muted">no evidence either way</span>');
    const hint = c.drivers.length ? 'click the row for all five components' : 'click the row for what the tape does show';
    return bits.join(' · ') + '<span class="muted sc-sub">' + hint + '</span>';
  }

  /* The per-stock ledger: every doji in the window with its three numbers, newest first. Printed in
     full here because the row cell only has room for the one that is still live. */
  function dojiHtml(m) {
    const d = m.dojis;
    const head = '<h4>Doji levels · buy above / sell below / stop</h4>';
    if (!d || !d.list.length) return '<div class="sc-col">' + head + '<ul><li class="muted">No bar on this tape has a body under ' +
      U.round((d ? d.bodyMax : 0.12) * 100, 0) + '% of its own range' +
      (d && d.skipped ? ' that also traded a ' + U.round(d.minRange, 2) + '× ATR range' : '') + '.</li></ul></div>';
    const list = d.list.slice().reverse().slice(0, 6);
    return '<div class="sc-col">' + head + '<ul>' +
      '<li class="muted">' + d.counts.up + ' in an uptrend · ' + d.counts.down + ' in a downtrend · ' + d.counts.other +
        ' outside a trend · ' + (d.armed ? 'newest armed print is ' + d.armed.date + ' (' + d.armed.ago + ' bars old)' : 'every level already taken') + '</li>' +
      list.map(x => '<li><b class="' + (x.trendLabel === 'uptrend' ? 'pos' : x.trendLabel === 'downtrend' ? 'neg' : 'muted') + '">' +
        U.escapeHtml(x.label) + ' · ' + x.date + ' · ' + x.trendLabel + '</b>' +
        '<div class="dj-line">buy above <b>' + U.fmtPrice(x.buyAbove, m.dec) + '</b> · sell below <b>' + U.fmtPrice(x.sellBelow, m.dec) +
        '</b> · stop <b>' + U.fmtPrice(x.stop, m.dec) + '</b></div>' +
        '<div class="dj-line muted">' + U.escapeHtml(x.stopSrc) +
        (isFinite(x.riskPct) ? ' · risk ' + U.round(x.riskPct, 2) + '%' : '') +
        (isFinite(x.rr) ? ' · ' + U.round(x.rr, 2) + 'R toward ' + U.fmtPrice(x.target, m.dec) : '') +
        ' · ' + x.ago + ' bars ago · RVOL ' + (isFinite(x.rvol) && x.rvol > 0 ? U.round(x.rvol, 2) + '×' : '—') + '</div>' +
        '<div class="dj-line muted">' + (x.hit
          ? 'accepted ' + (x.hit.dir === 'up' ? 'above' : 'below') + ' on ' + x.hit.date + ' · ' + x.hit.held + ' hold' + (x.hit.held === 1 ? '' : 's') +
            ' · ' + (x.hit.confirmed ? 'volume-backed — this one is a signal' : 'quiet — observation only')
          : (x.closed ? 'neither side taken — still armed' : 'bar still forming')) + '</div>' +
          bookHtml(x, m) + '</li>').join('') +
      (d.noVol ? '<li class="sc-b">This feed carries no volume series, so acceptance can never be confirmed — every level here stays an observation.</li>' : '') +
      '</ul></div>';
  }

  /* The reversal ledger. Named by the trend at the bar, priced off the bar's own extremes, and every
     print carries what the tape did afterwards — including the ones that did not work. */
  function hammerHtml(m) {
    const h = m.hammers;
    const head = '<h4>Hammer prints · reversal book</h4>';
    if (!h || !h.list.length) return '<div class="sc-col">' + head + '<ul><li class="muted">No bar on this tape has a body under ' +
      U.round((h ? h.bodyMax : 0.34) * 100, 0) + '% of its range with a dominant shadow ' +
      U.round((h ? h.shadowMin : 2), 1) + '× that body' +
      (h && h.skipped ? ', or every shape printed quieter than ' + U.round(h.minRange, 2) + '× ATR' : '') + '.</li></ul></div>';
    const list = h.list.slice().reverse().slice(0, 6);
    return '<div class="sc-col">' + head + '<ul>' +
      '<li class="muted">' + h.counts.bull + ' bullish · ' + h.counts.bear + ' bearish · ' + h.counts.other +
        ' outside a trend · ' + h.resolved.reversed + ' reversed, ' + h.resolved.failed + ' failed in this window</li>' +
      list.map(x => '<li><b class="' + (x.impl === 'bull' ? 'pos' : x.impl === 'bear' ? 'neg' : 'muted') + '">' +
        U.escapeHtml(x.label) + ' · ' + x.date + ' · ' + x.trendLabel + '</b>' +
        '<div class="dj-line">buy above <b>' + U.fmtPrice(x.buyAbove, m.dec) + '</b> · sell below <b>' + U.fmtPrice(x.sellBelow, m.dec) +
        '</b> · stop <b>' + U.fmtPrice(x.stop, m.dec) + '</b></div>' +
        '<div class="dj-line muted">' + U.escapeHtml(x.shapeNote) + ' · ' + U.escapeHtml(x.stopSrc) +
        (x.atEdge ? ' · shadow at a confirmed swing' : ' · shadow mid-range') +
        (isFinite(x.riskPct) ? ' · risk ' + U.round(x.riskPct, 2) + '%' : '') +
        (isFinite(x.rr) ? ' · ' + U.round(x.rr, 2) + 'R toward ' + U.fmtPrice(x.target, m.dec) : '') +
        ' · ' + x.ago + ' bars ago</div>' +
        '<div class="dj-line muted">' + (x.hit
          ? x.outcome === 'reversed'
            ? 'reversal held — accepted ' + (x.hit.dir === 'up' ? 'above' : 'below') + ' on ' + x.hit.date +
              ' · ' + x.hit.held + ' hold' + (x.hit.held === 1 ? '' : 's') + ' · ' +
              (x.hit.confirmed ? 'volume-backed' : 'quiet, observation only')
            : x.outcome === 'failed'
              ? 'failed — the tape accepted ' + (x.hit.dir === 'up' ? 'above' : 'below') + ' on ' + x.hit.date + ' against the ' + x.trendLabel + ' read'
              : 'no trend to reverse, so the break resolves nothing'
          : (x.closed ? 'neither extreme taken — still armed' : 'bar still forming')) +
          (x.follow ? ' · follow-through: ' + x.follow.kind + ' at ' + U.fmtPrice(x.follow.price, m.dec) + ' on ' + x.follow.date : '') + '</div>' +
          bookHtml(x, m) + '</li>').join('') +
      (h.noVol ? '<li class="sc-b">This feed carries no volume series, so a reversal can never be confirmed here — the shape and the level still print.</li>' : '') +
      '</ul></div>';
  }

  function setStatus(t) { const el = $('#scanStatus'); if (el) el.textContent = t; }

  return { init, activate, deactivate, reload, run, build };
})();
