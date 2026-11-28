/* Structure Desk — UI wiring, timeline control, live polling and output panels. */
SD = window.SD;
SD.boot = (function () {
  'use strict';

  const U = SD.U;
  const $ = U.$, $$ = U.$$;
  const BK = SD.Analysis.BOOK;   // so the rail quotes the same fixed constants the engine used

  const DEFAULTS = {
    pivotWidth: 3, closeWeight: 0.75, lookback: 4, atrPeriod: 14,
    rvolThreshold: 1.3, sustainBars: 2, breakMargin: 0.15, requireVolume: true,
    dojiBody: 0.12, dojiRange: 0.35,
    hammerBody: 0.34, hammerShadow: 2, hammerRange: 0.7,
    runInPct: 10, runInBars: 12, stopPct: 3,
    poll: 20, tick: 5,
    base: 'https://query1.finance.yahoo.com/v8/finance/chart/',
    proxy: '', chain: true, prePost: true,
    currency: 'native', home: 'US', wickPivots: true
  };

  const CUR_SYM = { INR: '₹', USD: '$', GBP: '£', EUR: '€', JPY: '¥', CNY: '¥', HKD: 'HK$', SGD: 'S$', AUD: 'A$', NZD: 'NZ$', CAD: 'C$', MYR: 'RM', IDR: 'Rp', KRW: '₩', TRY: '₺', CHF: 'CHF', BRL: 'R$', NOK: 'kr', SEK: 'kr', DKK: 'kr', PLN: 'zł', ILS: '₪', PHP: '₱', VND: '₫', MXN: 'MX$' };

  /* The indices a class actually compares a scrip against, in the order the desk reads them: home
     market first, then the benches the tape is priced off. Every symbol here answered the quote
     endpoint on 2026-10-26, and a chip costs one relay per click — it loads a tape, it does not poll.
     The label is what fits on a chip; the tooltip carries the venue's own name and currency. */
  const MARKET_CHIPS = [
    { sym: '^NSEI', label: 'NIFTY' },
    { sym: '^BSESN', label: 'SENSEX' },
    { sym: '^NSEBANK', label: 'BANK NIFTY' },
    { sym: '^CNXIT', label: 'NIFTY IT' },
    { sym: '^MIDCPNIFTY', label: 'MIDCAP' },
    { sym: '^INDIAVIX', label: 'INDIA VIX' },
    { sym: '^GSPC', label: 'S&P 500' },
    { sym: '^IXIC', label: 'NASDAQ' },
    { sym: '^DJI', label: 'DOW' },
    { sym: '^N225', label: 'NIKKEI' },
    { sym: '^HSI', label: 'HANG SENG' },
    { sym: '^STI', label: 'STI' }
  ];

  const S = {
    cfg: Object.assign({}, DEFAULTS),
    symbol: 'AAPL',
    series: null,
    model: null,
    timeline: { kind: 'live', label: 'Live (auto)' },
    liveTimer: null,
    tickTimer: null,
    tickSpec: null,
    tickBusy: false,
    tickFail: 0,
    tickNext: 0,
    pollSpec: null,
    inFlight: false,
    pollBusy: false,
    gen: 0,
    seeded: false,
    knownSignals: {},
    mouseY: undefined,
    hoverI: -1,
    lastHover: -1,
    view: 'desk',
    deskPanel: 'read',
    resumeLive: false,
    studies: [],
    studySel: [],
    replay: null,
    alerts: [],
    chartOpts: { mode: 'candles', volume: true, structure: true, dojis: true, hammers: true, levels: true, trend: true, log: false, vwap: true, poc: true, events: true, fib: false }
  };

  /* ------------------------------------------------------------------ boot */
  function boot() {
    SD.Chart.init($('#chart'));
    const glyphs = SD.Icons.hydrate(document);
    if (glyphs.missing) console.warn('Structure Desk: ' + glyphs.missing + ' tool slot(s) had no glyph — check the name in data-ic.');
    loadCfg();
    loadChartView();
    loadAlerts();
    hydrateCfgForm();
    buildMarketStrip();
    bindControls();
    restoreWindow();
    hydrateChartView();
    bindChart();
    SD.Draw.init({ redraw: () => draw() });
    SD.Sim.init({ redraw: () => { draw(); syncSimBar(); } });
    bindSettings();
    bindViews();
    bindDeskPanels();
    bindAlerts();
    renderStudyBar();
    paintAlerts();
    buildHelpNote();
    const remembered = U.store.get('symbol', null);
    S.symbol = remembered || 'AAPL';
    $('#symbolInput').value = S.symbol;
    if (remembered) loadCurrent({ first: true });
    else demoFallback('Loading a synthetic tape so the structure labeller is visible before the first quote.');
    const watchBridge = { cfg: () => S.cfg, chartOpts: () => S.chartOpts, studySel: () => S.studySel, fetchCfg: cfgForFetch, openSymbol };
    SD.Tickers.init();
    SD.Watch.init(watchBridge);
    // The book loads before the tabs that scope themselves to it, so they can see who is in it.
    SD.Holdings.init(watchBridge);
    // Trends reads the book the line above just loaded, so it comes after it.
    SD.Trend.init(watchBridge);
    SD.Scan.init(watchBridge);
    SD.Screen.init(watchBridge);
    SD.Books.init(watchBridge);
    setView(U.store.get('view', 'desk'), { quiet: true });
    U.toast('Structure Desk ready. Pick a timeline, or leave it on Live.', '', 5200);
  }

  /* ------------------------------------------------------------------ views */
  function bindViews() {
    $$('#viewTabs .vt-btn').forEach(b => U.on(b, 'click', () => setView(b.dataset.view)));
  }

  /* ------------------------------------------------------------------ desk panels
     The Desk used to show the chart, six ledgers and eight side cards at the same time. The panels
     below the tape are now one group at a time; the chart never hides, because every panel is a
     different reading of it. Counts ride along so a panel with nothing in it does not look broken —
     and does not look full of something either. */
  const DPANELS = ['read', 'patterns', 'trade', 'watch', 'tools'];

  function setDeskPanel(name, o) {
    o = o || {};
    const next = DPANELS.indexOf(name) >= 0 ? name : 'read';
    if (!o.quiet && next === S.deskPanel) return;
    S.deskPanel = next;
    $$('#deskTabs .dt-btn').forEach(b => {
      const on = b.dataset.dp === S.deskPanel;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $$('#deskPanels .dp').forEach(p => {
      p.hidden = p.dataset.dp !== S.deskPanel;
      p.classList.toggle('is-on', p.dataset.dp === S.deskPanel);
    });
    U.store.set('deskPanel', S.deskPanel);
  }

  /* A counter is written by several modules — the rail paints the signals, doji and hammer tallies,
     the drawing layer owns #drawCount and the simulator owns #simCount. Rather than teach each of
     them about this strip, one observer watches the panels themselves and re-reads whatever numbers
     are on the page. The chips it writes live outside the observed subtree, so it cannot loop. */
  function bindDeskPanels() {
    if (!document.getElementById('deskTabs')) return;
    setDeskPanel(U.store.get('deskPanel', 'read'), { quiet: true });
    $$('#deskTabs .dt-btn').forEach(b => U.on(b, 'click', () => setDeskPanel(b.dataset.dp)));
    paintPanelCounts();
    if (typeof MutationObserver !== 'function') return;
    let frame = 0;
    const target = document.getElementById('deskPanels');
    new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; paintPanelCounts(); });
    }).observe(target, { childList: true, subtree: true, characterData: true });
  }

  function leadNum(sel) {
    const el = $(sel);
    if (!el) return 0;
    const m = String(el.textContent).match(/\d+/);
    return m ? +m[0] : 0;
  }

  function paintPanelCounts() {
    const n = {
      read: leadNum('#signalCount'),
      patterns: leadNum('#dojiCount') + leadNum('#hammerCount'),
      trade: leadNum('#simCount'),
      watch: leadNum('#alertCount') + leadNum('#watchCount'),
      tools: leadNum('#drawCount')
    };
    Object.keys(n).forEach(k => {
      const el = $('#dp' + k.charAt(0).toUpperCase() + k.slice(1));
      if (!el) return;
      el.textContent = n[k] ? String(n[k]) : '';
      el.title = n[k] + ' item(s) in this panel';
    });
  }

  /* A glyph button keeps its words in the DOM; swapping an icon means rewriting the slot, not the
     button's text — textContent would delete the <svg> along with the label. Both writers live in
     util.js so the drawing layer and this one cannot drift into two different rules. */
  const setIcTxt = U.setBtnLabel;
  const swapIc = U.swapIc;

  const VIEWS = ['desk', 'watch', 'scan', 'screen', 'holdings', 'trends', 'books'];

  function setView(name, o) {
    o = o || {};
    const next = VIEWS.indexOf(name) >= 0 ? name : 'desk';
    if (!o.quiet && next === S.view) return;
    S.view = next;
    document.body.dataset.view = S.view;
    SD.Tickers.closeAll();                   // a fixed suggestion list must not float over the next tab
    $$('#viewTabs .vt-btn').forEach(b => {
      const on = b.dataset.view === S.view;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('#deskView').hidden = S.view !== 'desk';
    $('#watchView').hidden = S.view !== 'watch';
    $('#scanView').hidden = S.view !== 'scan';
    $('#screenView').hidden = S.view !== 'screen';
    $('#holdingsView').hidden = S.view !== 'holdings';
    $('#trendView').hidden = S.view !== 'trends';
    $('#booksView').hidden = S.view !== 'books';
    U.store.set('view', S.view);

    // One poller at a time — the Desk loop and a stack of rows would compete for the same relays.
    if (S.view !== 'desk' && S.liveTimer) { clearLive(); S.resumeLive = true; }
    if (S.view === 'watch') SD.Watch.activate(); else SD.Watch.deactivate();
    if (S.view === 'scan') SD.Scan.activate();
    /* Screen reads whole baskets off the relays, so it gets the same quiet treatment as Books: the
       price loops sleep while it is open, and closing the tab stops the queue mid-flight. */
    if (S.view === 'screen') SD.Screen.activate(); else SD.Screen.deactivate();
    if (S.view === 'holdings') SD.Holdings.activate(); else SD.Holdings.deactivate();
    /* Trends asks the relays for one daily tape per holding, the same load the Screen tab carries, so
       it gets the quiet treatment too: the price loops stay asleep and closing the tab stops the queue. */
    if (S.view === 'trends') SD.Trend.activate(); else SD.Trend.deactivate();
    // Books speaks to the relays once per company, so the price loops stay asleep while it is open.
    if (S.view === 'books') SD.Books.activate(); else SD.Books.deactivate();
    if (S.view === 'desk') {
      // Resume whatever window was polling — Live or a fixed range that reaches the present.
      if (S.resumeLive && S.pollSpec) { S.resumeLive = false; startPolling(S.pollSpec); }
      if (S.model) draw();                       // the canvas measured nothing while it was hidden
    }
  }

  /* Load a name on the single-symbol Desk, from wherever it was clicked. */
  function openSymbol(raw) {
    const d = SD.Data.describeSymbol(raw);
    if (!d.symbol) return;
    S.symbol = d.symbol;
    $('#symbolInput').value = d.symbol;
    U.store.set('symbol', d.symbol);
    showHint(d);
    resetBaseline();
    setView('desk');
    loadCurrent({ first: true });
  }

  function loadCfg() {
    const saved = U.store.get('cfg', {});
    Object.keys(DEFAULTS).forEach(k => { if (saved[k] !== undefined) S.cfg[k] = saved[k]; });
  }
  function saveCfg() { U.store.set('cfg', S.cfg); }

  /* ------------------------------------------------------------------ market strip */
  function buildMarketStrip() {
    const host = $('#marketChips');
    host.innerHTML = '';
    MARKET_CHIPS.forEach(c => {
      const v = SD.Data.INDEX_VENUES[c.sym.slice(1)] || {};
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip ms-chip';
      b.dataset.sym = c.sym;
      b.textContent = c.label;
      b.title = (v.name || c.sym) + ' · ' + c.sym + (v.cur ? ' · ' + v.cur : '') + (v.tz ? ' · ' + v.tz : '') +
        ' — load the market chart';
      U.on(b, 'click', () => openSymbol(c.sym));
      host.appendChild(b);
    });
  }

  // Highlighted off the tape actually on screen, not off what the box says: a name typed without its
  // caret still lands on ^NSEI, and the chip should light when it does.
  function paintMarketStrip() {
    const on = (S.series && S.series.symbol) || S.symbol;
    $$('#marketChips .ms-chip').forEach(b => b.classList.toggle('is-on', b.dataset.sym === on));
  }

  /* ------------------------------------------------------------------ controls */
  /* A chosen session window outlives a reload: someone reading one afternoon of hourly candles has
     no reason to be dropped back onto the live tape. A future date is refused by the box itself,
     because Yahoo returns an empty tape for a day that has not happened and the desk would have to
     guess whether that means "tomorrow" or "holiday". */
  function restoreWindow() {
    const today = U.isoDate(Date.now());
    $('#customFrom').max = today;
    $('#customTo').max = today;
    syncReach();
    U.on($('#customInterval'), 'change', syncReach);
    const w = U.store.get('window', null);
    if (!w || w.kind !== 'custom' || !Number.isFinite(w.period1) || !Number.isFinite(w.period2)) return;
    S.timeline = w;
    $('#customFrom').value = U.isoDate(Number.isFinite(w.windowFrom) ? w.windowFrom : w.period1);
    $('#customTo').value = w.days === 1 ? '' : U.isoDate(w.period2);
    $('#customInterval').value = w.interval || '60m';
    $('#customLead').value = String(w.leadDays || 0);
    $('#customGo').classList.add('is-on');
    syncReach();
  }

  /* The date boxes carry the feed's own floor for the interval chosen, so a 2024 hourly window is
     refused where it is typed rather than after seven relays have been walked. An interval the feed
     stores without limit gets no floor at all — inventing one would block a real date. */
  function syncReach() {
    const iv = $('#customInterval').value;
    const earliest = SD.Data.historyEarliestMs(iv);
    const floor = earliest === null ? '' : U.isoDate(earliest);
    $('#customFrom').min = floor;
    $('#customTo').min = floor;
    const words = SD.Data.intervalWords(iv);
    $('#winReach').textContent = earliest === null
      ? words + ' candles: no date limit on this feed'
      : words + ' candles reach back to ' + floor;
  }

  function bindControls() {
    $('#symbolForm').addEventListener('submit', e => {
      e.preventDefault();
      openSymbol($('#symbolInput').value);
    });

    $('#symbolInput').addEventListener('input', () => {
      const raw = $('#symbolInput').value.trim();
      if (raw.length < 2) { $('#symbolHint').hidden = true; return; }
      const d = SD.Data.describeSymbol(raw);
      showHint(d);
    });

    // Suggestions come from the directory the desk keeps filling as it reads tapes, seeded by the
    // NSE listing file; Enter only picks a row when the list is up, otherwise it loads as typed.
    SD.Tickers.attach($('#symbolInput'), {
      cfg: cfgForFetch,
      onPick: it => { $('#symbolInput').value = it.symbol; openSymbol(it.symbol); }
    });

    $$('#timelineBar .chip[data-tl]').forEach(btn => {
      btn.addEventListener('click', () => {
        $$('#timelineBar .chip[data-tl]').forEach(b => b.classList.remove('is-on'));
        $$('#tlPresets .chip').forEach(b => b.classList.remove('is-on'));
        $('#customGo').classList.remove('is-on');
        U.store.set('window', null);
        btn.classList.add('is-on');
        S.timeline = { kind: btn.dataset.tl, interval: btn.dataset.interval, range: btn.dataset.range, label: btn.textContent.trim() };
        clearLive();
        resetBaseline();
        loadCurrent();
      });
    });

    $('#liveGo').addEventListener('click', () => {
      $$('#timelineBar .chip[data-tl]').forEach(b => b.classList.remove('is-on'));
      $$('#tlPresets .chip').forEach(b => b.classList.remove('is-on'));
      $('#customGo').classList.remove('is-on');
      $('#customFrom').value = ''; $('#customTo').value = '';
      U.store.set('window', null);
      S.timeline = { kind: 'live', label: 'Live (auto)' };
      resetBaseline();
      loadCurrent();
    });

    $('#customGo').addEventListener('click', () => applyWindow());

    /* The presets only fill the two date boxes — the read itself always comes from what the fields
       say, so the window on the chart is the window on screen and not a hidden second definition. */
    $$('#tlPresets .chip[data-preset]').forEach(btn => {
      U.on(btn, 'click', () => {
        const w = SD.Data.sessionWindow(btn.dataset.preset);
        if (w.error) { U.toast(w.error, 'err'); return; }
        $('#customFrom').value = U.isoDate(w.from);
        $('#customTo').value = w.single ? '' : U.isoDate(w.to);
        $('#customInterval').value = '60m';
        $$('#tlPresets .chip').forEach(b => b.classList.toggle('is-on', b === btn));
        if (w.moved) {
          U.toast(U.isoDate(w.wantDate) + ' was a ' + w.wantDay + ' — showing ' +
            U.isoDate(w.from) + ' (' + w.landedDay + '), the last day the venue traded.', '', 6500);
        }
        applyWindow(w);
      });
    });

    function applyWindow(hint) {
      const w = SD.Data.windowFromDates($('#customFrom').value, $('#customTo').value);
      if (w.error) { U.toast(w.error, 'warn'); return; }
      const lead = Math.max(0, parseInt($('#customLead').value, 10) || 0);
      const interval = $('#customInterval').value;
      syncReach();          // a preset can move the interval without firing the select's change event
      /* Refuse only a window that lies entirely outside the interval's reach. A run that merely starts
         before it is worth loading — data.js clips the unreachable head and the desk says so. */
      const earliest = SD.Data.historyEarliestMs(interval);
      if (earliest !== null && w.to < earliest) {
        U.toast(SD.Data.historyRefusal(interval, w.from, w.to), 'warn', 10000);
        setStatus('Feed error: ' + SD.Data.historyRefusal(interval, w.from, w.to));
        return;
      }
      const from = lead ? SD.Data.dayStart(w.from - lead * 86400000) : w.from;
      $$('#timelineBar .chip[data-tl]').forEach(b => b.classList.remove('is-on'));
      $('#customGo').classList.add('is-on');
      let label = U.isoDate(w.from) + (w.single ? '' : ' → ' + U.isoDate(w.to)) + ' · ' + interval;
      if (lead) label += ' +' + lead + 'd context';
      if (hint && hint.moved) label += ' · ' + hint.wantDay + ' closed';
      S.timeline = { kind: 'custom', interval, period1: from, period2: w.to, label,
        days: w.days, windowFrom: w.from, leadDays: lead };
      U.store.set('window', S.timeline);
      clearLive();
      resetBaseline();
      loadCurrent();
    }

    U.on($('#chartType'), 'change', e => {
      S.chartOpts.mode = e.target.value;
      syncTypeGlyph();
      saveChartView();
      draw();
    });

    const toggles = { tglVolume: 'volume', tglStructure: 'structure', tglDoji: 'dojis', tglHammer: 'hammers', tglLevels: 'levels', tglTrend: 'trend', tglLog: 'log', tglFib: 'fib' };
    Object.keys(toggles).forEach(id => {
      U.on($('#' + id), 'change', e => { S.chartOpts[toggles[id]] = e.target.checked; saveChartView(); draw(); });
    });
    U.on($('#pngExport'), 'click', exportPng);
    U.on($('#replayToggle'), 'click', replayStart);
    // The Replay panel starts the same session the tape's own button does — two ways in, one state.
    U.on($('#dpReplayGo'), 'click', () => { setDeskPanel('trade'); if (!S.replay) replayStart(); });
    U.on($('#dpReplayExit'), 'click', replayStop);
    U.on($('#replayBack'), 'click', () => replaySeek(RP_MIN));
    U.on($('#replayPrev'), 'click', () => replayStep(-1));
    U.on($('#replayPlay'), 'click', replayTogglePlay);
    U.on($('#replayNext'), 'click', () => replayStep(1));
    U.on($('#replayEnd'), 'click', () => { if (S.replay) replaySeek(S.replay.total); });
    U.on($('#replayExit'), 'click', replayStop);
    U.on($('#replaySpeed'), 'change', e => replaySpeed(e.target.value));
    /* The thumb is the tape: it moves on every pixel of the drag, but the engine only re-reads once
       per frame — scrubbing 300 bars should not run 300 analyses. */
    let rpFrame = 0;
    U.on($('#replaySeek'), 'input', e => {
      const v = +e.target.value;
      if (rpFrame) return;
      rpFrame = requestAnimationFrame(() => { rpFrame = 0; replaySeek(v); });
    });
    U.on($('#replaySeek'), 'change', e => replaySeek(+e.target.value));   // the release position always lands
    U.on($('#tglCloseWeight'), 'change', e => {
      S.cfg.closeWeight = e.target.checked ? U.store.get('closeWeightSlider', 0.75) : 0.5;
      saveCfg(); refresh();
    });

    U.on($('#settingsBtn'), 'click', () => { $('#settingsDrawer').hidden = false; });
    U.on($('#settingsClose'), 'click', closeDrawer);
    U.on($('#settingsDrawer'), 'click', e => { if (e.target.id === 'settingsDrawer') closeDrawer(); });
    document.addEventListener('keydown', e => {
      // Undo, redo, Delete and Esc belong to the drawing layer first — but never steal a caret.
      if (SD.Draw.keys(e)) { e.stopPropagation(); return; }
      if (S.replay && !inField(e.target)) {
        if (e.key === 'ArrowRight') { e.preventDefault(); replayStep(1); return; }
        if (e.key === 'ArrowLeft') { e.preventDefault(); replayStep(-1); return; }
        // A focused button takes Space as its own click, so only the bare page drives play here.
        if (e.key === ' ' && !isButton(e.target)) { e.preventDefault(); replayTogglePlay(); return; }
      }
      if (e.key === 'Escape') { $('#settingsDrawer').hidden = true; $('#symbolHint').hidden = true; }
      if (e.key === '/' && document.activeElement !== $('#symbolInput')) { e.preventDefault(); $('#symbolInput').focus(); $('#symbolInput').select(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') { /* let reload happen */ }
    });

    $$('[data-export]').forEach(b => U.on(b, 'click', () => exportAs(b.dataset.export)));
    $$('[data-copy]').forEach(b => U.on(b, 'click', () => copyTable(b.dataset.copy)));

    U.on($('#csvApply'), 'click', () => {
      try {
        const bars = SD.Data.parseCsv($('#csvBox').value);
        useManual(bars, 'manual/paste');
      } catch (e) { U.toast('Could not parse: ' + e.message, 'err', 6000); }
    });
    U.on($('#csvFileBtn'), 'click', () => $('#csvFile').click());
    U.on($('#csvFile'), 'change', async e => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const bars = SD.Data.parseCsv(await f.text());
        $('#csvBox').value = '';
        useManual(bars, f.name);
      } catch (err) { U.toast('CSV error: ' + err.message, 'err', 6000); }
    });
    U.on($('#csvSample'), 'click', () => demoFallback('Demo tape — deterministic, so the labels are reproducible.'));

    window.addEventListener('resize', () => { if (S.model) draw(); });
  }

  function closeDrawer() { $('#settingsDrawer').hidden = true; collectCfg(); saveCfg(); refresh(); }

  /* ------------------------------------------------------------------ chart view & studies */
  const VIEW_KEYS = ['mode', 'volume', 'structure', 'dojis', 'hammers', 'levels', 'trend', 'log', 'fib'];

  function loadChartView() {
    const v = U.store.get('chartView', null) || {};
    VIEW_KEYS.forEach(k => { if (v[k] !== undefined) S.chartOpts[k] = v[k]; });
    const saved = Array.isArray(v.studies) ? v.studies.filter(id => SD.Ind.byId(id)) : [];
    // A saved selection may predate the two-pane cap; keep the order and drop only what cannot draw.
    let panes = 0;
    S.studySel = saved.filter(id => SD.Ind.byId(id).kind !== 'pane' || ++panes <= SD.Chart.MAX_PANES);
  }
  function saveChartView() { U.store.set('chartView', Object.assign({}, S.chartOpts, { studies: S.studySel })); }

  /* The Type lead is the tape's own shape, so it draws the mode that is selected — a candle icon next
     to "Heikin Ashi" would be the one lie the toolbar could tell. */
  const TYPE_IC = { candles: 'candles', hollow: 'hollow', bars: 'ohlc', heikin: 'heikin', area: 'area', line: 'linechart', both: 'both' };
  function syncTypeGlyph() {
    swapIc($('#chartTypeIc'), TYPE_IC[S.chartOpts.mode] || 'candles');
  }

  function hydrateChartView() {
    $('#chartType').value = S.chartOpts.mode;
    syncTypeGlyph();
    const map = { tglVolume: 'volume', tglStructure: 'structure', tglDoji: 'dojis', tglHammer: 'hammers', tglLevels: 'levels', tglTrend: 'trend', tglLog: 'log', tglFib: 'fib' };
    Object.keys(map).forEach(id => { $('#' + id).checked = !!S.chartOpts[map[id]]; });
  }

  function renderStudyBar() {
    const host = $('#studyBar');
    if (!host) return;
    host.innerHTML = '<span class="sb-label">Studies</span>' + SD.Ind.LIBRARY.map(s => {
      const on = S.studySel.indexOf(s.id) >= 0;
      return '<button class="study-chip' + (on ? ' is-on' : '') + '" type="button" data-study="' + s.id +
        '" aria-pressed="' + on + '" title="' + (s.kind === 'pane' ? 'Own pane under the price' : 'Overlay on the price') + '">' +
        U.escapeHtml(s.label) + '</button>';
    }).join('') + '<button class="study-chip sb-clear" type="button" data-study="none" title="Hide every study">none</button>';
    $$('#studyBar .study-chip').forEach(b => U.on(b, 'click', () => toggleStudy(b.dataset.study)));
  }

  function toggleStudy(id) {
    if (id === 'none') { S.studySel = []; saveChartView(); renderStudyBar(); draw(); return; }
    const spec = SD.Ind.byId(id);
    if (!spec) return;
    const at = S.studySel.indexOf(id);
    if (at >= 0) S.studySel.splice(at, 1);
    else {
      const paneSel = S.studySel.filter(x => (SD.Ind.byId(x) || {}).kind === 'pane');
      if (spec.kind === 'pane' && paneSel.length >= SD.Chart.MAX_PANES) {
        U.toast('Two study panes is the cap on this canvas — switch one off first.', 'warn', 6000);
        return;
      }
      S.studySel.push(id);
    }
    saveChartView(); renderStudyBar(); draw();
  }

  /* ------------------------------------------------------------------ snapshot */
  function exportPng() {
    if (!S.series) return;
    const src = $('#chart');
    const out = document.createElement('canvas');
    out.width = src.width; out.height = src.height;
    const g = out.getContext('2d');
    // The canvas itself is transparent; a PNG dropped into a deck needs the panel behind it.
    g.fillStyle = getComputedStyle(document.body).backgroundColor || '#0a0d12';
    g.fillRect(0, 0, out.width, out.height);
    g.drawImage(src, 0, 0);
    out.toBlob(blob => {
      if (!blob) { U.toast('The browser could not encode this chart.', 'err'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = (S.series.symbol || 'chart').replace(/[^\w.]/g, '-') + '_' + S.series.granularity + '_' + U.isoDate(Date.now()) + '.png';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 900);
      U.toast('Chart image downloaded.', 'ok');
    }, 'image/png');
  }

  /* ------------------------------------------------------------------ bar replay
     Replay truncates the tape and re-runs the engine on the truncated series, so the verdict, the
     swing labels and the tooltip are all computed from what was knowable at that bar — not a
     marker sliding over a finished chart. Polling stops for the duration. */
  const RP_MIN = 30;                  // bars the engine needs before it has a swing worth reading
  const RP_MS = 400;                  // one bar every 400 ms at 1× — fast to watch, slow enough to read
  /* Measured on this tape: engine 35 ms, canvas 32 ms, the rail tables 92 ms. At 4× the cadence is
     100 ms per bar, so a rebuild of the panels every bar would make 4× a label on a slower thing.
     Fast playback repaints the tape and the quote every bar and rebuilds the rail when it stops. */
  const RP_PANEL_OFF = 4;
  let rpPanelsStale = false;

  function inField(el) {
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable === true);
  }
  function isButton(el) { return !!el && el.tagName === 'BUTTON'; }

  function replayStart() {
    if (S.replay) { replayStop(); return; }          // the toolbar chip is a toggle
    if (!S.series || !S.model) { U.toast('Load a tape first.', 'warn'); return; }
    if (S.demo) { U.toast('Replay needs a real tape — the demo series is synthetic.', 'warn', 6000); return; }
    const n = S.series.bars.length;
    if (n < 45) { U.toast('Replay needs at least 45 bars; this window has ' + n + '.', 'warn', 6000); return; }
    clearLive();
    S.isLive = false;
    /* Pressing Replay on the tape is also an instruction to show the trade surface: the bar cursor,
       the simulator readout and the book belong together, and hiding them one panel away made the
       feature look like it did nothing. */
    setDeskPanel('trade');
    /* Starting where the crosshair last stood is the whole point of the lecture flow: point at the
       break you want to watch develop, then press Replay. */
    const from = S.lastHover >= RP_MIN ? S.lastHover + 1 : Math.max(RP_MIN, n - 20);
    S.replay = {
      k: U.clamp(from, RP_MIN, n), total: n, full: S.series,
      playing: false, speed: U.clamp(+U.store.get('replaySpeed', 1) || 1, 0.25, 4), timer: null
    };
    replayApply();
    U.toast('Replay started at bar ' + S.replay.k + ' of ' + n + ' · ◀ ▶ step, Space plays, B and S deal at the cursor.', '', 7000);
  }

  function replayTimeText() {
    const r = S.replay, b = r && S.series.bars[r.k - 1];
    return b ? U.fmtBarTime(b.t, S.series.granularity, S.series.timezone) : '—';
  }

  function replayApply(panels) {
    const r = S.replay;
    if (!r) return;
    S.series = Object.assign({}, r.full, { bars: r.full.bars.slice(0, r.k) });
    S.model = SD.Analysis.run(S.series, S.cfg);
    /* The tape advances, so the simulator advances with it: the bracket armed on the open position is
       tested against this bar before the frame is painted, and a fill says what closed it and at what
       price. A level is never tested on the bar the trade was entered on. */
    SD.Sim.attach(simView());
    const fills = SD.Sim.onBar();
    renderQuote(); draw();
    fills.forEach(f => U.toast((f.reason === 'stop' ? 'Stop loss filled' : 'Target filled') + ' at ' +
      U.fmtPrice(f.exitAvg, S.model.dec) + ' · net ' + SD.Sim.money(f.net) + (f.r === null ? '' : ' · ' + SD.Sim.money(f.r, 2) + 'R'),
      f.net >= 0 ? 'ok' : 'err', 6000));
    if (panels === false) rpPanelsStale = true;
    else { renderPanels(); rpPanelsStale = false; }
    syncReplayUi();
    setStatus('Replay · bar ' + r.k + ' of ' + r.total + ' · ' + replayTimeText() + ' · polling paused');
  }

  function replaySeek(k, cheap) {
    const r = S.replay;
    if (!r) return;
    const to = U.clamp(Math.round(k), RP_MIN, r.total);
    if (to !== r.k) { r.k = to; replayApply(!(cheap && r.speed >= RP_PANEL_OFF)); }
    // The tape has nothing left to reveal; playing on would just spin.
    if (r.playing && r.k >= r.total) replayPause();
  }

  function replayStep(d, cheap) { if (S.replay) replaySeek(S.replay.k + d, cheap); }

  /* A self-rescheduling timeout, not setInterval: at 8× a step that overruns the gap would otherwise
     pile frames up and the tape would jump past bars the trader never saw. */
  function replayArm() {
    const r = S.replay;
    if (!r || !r.playing || r.timer) return;
    r.timer = setTimeout(() => {
      r.timer = null;
      if (!S.replay || !S.replay.playing) return;
      replayStep(1, true);
      replayArm();
    }, Math.max(60, Math.round(RP_MS / r.speed)));
  }

  function replayPlay() {
    const r = S.replay;
    if (!r || r.playing) return;
    if (r.k >= r.total) r.k = RP_MIN;                // playing from the end replays the run
    r.playing = true;
    syncReplayUi();
    replayArm();
  }

  function replayPause() {
    const r = S.replay;
    if (!r) return;
    r.playing = false;
    if (r.timer) { clearTimeout(r.timer); r.timer = null; }
    /* Whatever the rail missed while the tape was running fast is rebuilt the moment it stops. */
    if (rpPanelsStale) { renderPanels(); rpPanelsStale = false; }
    syncReplayUi();
  }

  function replayTogglePlay() {
    if (!S.replay) { replayStart(); return; }
    if (S.replay.playing) replayPause(); else replayPlay();
  }

  function replaySpeed(v) {
    const r = S.replay;
    if (!r) return;
    r.speed = U.clamp(+v || 1, 0.25, 4);
    U.store.set('replaySpeed', r.speed);
    if (r.playing) { if (r.timer) { clearTimeout(r.timer); r.timer = null; } replayArm(); }
    syncReplayUi();
  }

  function replayStop() {
    const r = S.replay;
    if (!r) return;
    replayPause();
    S.replay = null;
    S.series = r.full;
    S.model = SD.Analysis.run(S.series, S.cfg);
    S.isLive = !!S.pollSpec;
    renderQuote(); draw(); renderPanels();
    setStatus(tapeStatus(S.isLive ? tapeLead() : (S.manual ? 'Manual feed. ' : 'Loaded ')));
    if (S.pollSpec && S.view === 'desk') startPolling(S.pollSpec);
    syncReplayUi();
    U.toast('Back to the full tape' + (S.pollSpec ? ' — polling resumed.' : '.'), 'ok');
  }

  // A new symbol or timeline replaces the tape, so replay has nothing left to rewind.
  function dropReplay() {
    if (!S.replay) return;
    if (S.replay.timer) clearTimeout(S.replay.timer);
    S.replay = null;
    syncReplayUi();
  }

  function syncReplayUi() {
    const r = S.replay;
    const row = $('#replayBar');
    if (row) row.hidden = !r;
    syncSimBar();
    const btn = $('#replayToggle');
    if (btn) { btn.classList.toggle('is-on', !!r); setIcTxt(btn, r ? 'Replay on' : 'Replay'); }
    const chip = $('#dpReplayState');
    if (chip) chip.textContent = r ? (r.playing ? 'playing · bar ' + r.k + ' of ' + r.total : 'paused · bar ' + r.k + ' of ' + r.total) : 'off';
    const go = $('#dpReplayGo'), out = $('#dpReplayExit');
    if (go) go.disabled = !!r;
    if (out) out.disabled = !r;
    if (!r) return;
    const seek = $('#replaySeek');
    if (seek) { seek.min = String(RP_MIN); seek.max = String(r.total); seek.value = String(r.k); }
    const play = $('#replayPlay');
    if (play) { setIcTxt(play, r.playing ? 'Pause' : 'Play'); swapIc(play, r.playing ? 'pause' : 'play'); play.classList.toggle('is-on', r.playing); }
    const sp = $('#replaySpeed');
    if (sp && sp.value !== String(r.speed)) sp.value = String(r.speed);
    const atEnd = r.k >= r.total, atStart = r.k <= RP_MIN;
    [['#replayPrev', atStart], ['#replayBack', atStart], ['#replayNext', atEnd], ['#replayEnd', atEnd]]
      .forEach(p => { const e = $(p[0]); if (e) e.disabled = p[1]; });
    if ($('#replayPos')) $('#replayPos').textContent = 'bar ' + r.k + ' / ' + r.total;
    if ($('#replayTime')) $('#replayTime').textContent = replayTimeText();
  }

  /* The simulator row is replay's companion, but a book that has trades in it must stay readable after
     the run ends — otherwise exiting replay hides the evidence the lecture just produced. */
  function syncSimBar() {
    const bar = $('#simBar');
    if (!bar) return;
    bar.hidden = !(S.replay || (SD.Sim && SD.Sim.count() > 0));
  }

  /* ------------------------------------------------------------------ alerts
     Evaluated on every load and poll, so they only fire while this tab is open — the keyless
     relays have no server-side watcher. A price alert fires on the crossing, never on a level
     that was already behind the price when it was armed. */
  function loadAlerts() {
    const saved = U.store.get('alerts', []);
    S.alerts = (Array.isArray(saved) ? saved : []).filter(a => a && a.id && a.symbol &&
      (a.kind === 'price' ? isFinite(a.price) && (a.op === 'above' || a.op === 'below')
                          : a.kind === 'structure' && (a.op === 'breakout' || a.op === 'breakdown')));
  }
  function saveAlerts() {
    S.alerts = S.alerts.slice(-20);
    U.store.set('alerts', S.alerts);
  }

  function bindAlerts() {
    U.on($('#alertAdd'), 'click', armAlert);
    U.on($('#alertOp'), 'change', () => {
      const structural = $('#alertOp').value === 'breakout' || $('#alertOp').value === 'breakdown';
      $('#alertPrice').disabled = structural;
      if (structural) $('#alertPrice').value = '';
    });
    U.on($('#alertClear'), 'click', () => {
      S.alerts = S.alerts.filter(a => !a.fired);
      saveAlerts(); paintAlerts();
    });
    const notify = $('#alertNotify');
    if (!('Notification' in window)) { notify.disabled = true; notify.title = 'This browser has no Notification API.'; }
    else notify.checked = !!U.store.get('alertNotify', false);
    U.on(notify, 'change', () => {
      U.store.set('alertNotify', notify.checked);
      if (!notify.checked || !('Notification' in window) || Notification.permission === 'granted') return;
      try {
        Notification.requestPermission().then(p => {
          if (p === 'granted') return;
          notify.checked = false; U.store.set('alertNotify', false);
          U.toast('Desktop notifications were blocked — in-app alerts still fire.', 'warn');
        });
      } catch (e) { notify.checked = false; }
    });
  }

  function armAlert() {
    if (!S.model || !S.series) { U.toast('Load a symbol before arming an alert.', 'warn'); return; }
    const op = $('#alertOp').value;
    const kind = op === 'above' || op === 'below' ? 'price' : 'structure';
    const price = parseFloat($('#alertPrice').value);
    if (kind === 'price' && (!isFinite(price) || price <= 0)) { U.toast('Enter a price for the alert to cross.', 'warn'); return; }
    const m = S.model;
    S.alerts.push({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      symbol: S.series.symbol, kind, op,
      price: kind === 'price' ? price : null,
      note: kind === 'price' ? '' : 'waits for volume-confirmed acceptance',
      armedAt: Date.now(), fired: null,
      since: m.bars[m.bars.length - 1].t,
      known: m.signals.filter(x => x.dir === (op === 'breakout' ? 'up' : 'down')).map(x => x.t + '|' + x.dir),
      was: kind === 'price' ? (op === 'above' ? m.last.c >= price : m.last.c <= price) : false
    });
    saveAlerts(); paintAlerts();
    $('#alertPrice').value = '';
    U.toast('Armed: ' + S.series.symbol + ' ' + (kind === 'price' ? op + ' ' + U.fmtPrice(price, m.dec) : op) +
      '. Fires while this tab is open.', 'ok', 6000);
  }

  function evalAlerts() {
    if (!S.model || S.replay || !S.alerts.length) return;
    const m = S.model, sym = S.series && S.series.symbol;
    let dirty = false;
    for (const a of S.alerts) {
      if (a.fired || a.symbol !== sym) continue;
      if (a.kind === 'price') {
        const pos = a.op === 'above' ? m.last.c >= a.price : m.last.c <= a.price;
        if (pos && a.was === false) fireAlert(a, m.last.c, m);
        if (a.was !== pos) { a.was = pos; dirty = true; }
      } else {
        const want = a.op === 'breakout' ? 'up' : 'down';
        // The signals present when the alert was armed are the baseline; a break that completes
        // later on the *same* bar is a new event and must fire.
        const sig = m.signals.find(x => x.dir === want && !(a.known || []).includes(x.t + '|' + x.dir));
        if (sig) fireAlert(a, sig.level, m, sig);
      }
    }
    if (dirty) saveAlerts();
  }

  function fireAlert(a, price, m, sig) {
    a.fired = Date.now();
    saveAlerts(); paintAlerts();
    const head = a.symbol + ' ' + (a.kind === 'price'
      ? (a.op === 'above' ? 'crossed above ' : 'crossed below ') + U.fmtPrice(a.price, m.dec)
      : 'confirmed ' + a.op + (sig ? ' @ ' + U.fmtPrice(price, m.dec) + ' · RVOL ' + rvolTxt(sig.rvol) : ''));
    const bearish = a.op === 'below' || a.op === 'breakdown';
    U.toast('Alert · ' + head, bearish ? 'err' : 'ok', 12000);
    if (U.store.get('alertNotify', false) && 'Notification' in window && Notification.permission === 'granted') {
      try { new Notification('Structure Desk · ' + a.symbol, { body: head }); } catch (e) { /* constructor can throw on some platforms */ }
    }
  }

  function paintAlerts() {
    const host = $('#alertList');
    if (!host) return;
    const sym = S.series && S.series.symbol;
    $('#alertCount').textContent = S.alerts.filter(a => !a.fired).length;
    if (!S.alerts.length) { host.innerHTML = '<p class="muted">No alerts armed.</p>'; return; }
    host.innerHTML = S.alerts.slice().reverse().map(a => {
      const what = a.kind === 'price'
        ? (a.op === 'above' ? '↑ above ' : '↓ below ') + U.fmtPrice(a.price, 2)
        : (a.op === 'breakout' ? '↑ confirmed breakout' : '↓ confirmed breakdown');
      const when = a.fired ? 'fired ' + U.fmtClock(a.fired, 'UTC') + 'Z'
        : 'armed ' + U.fmtClock(a.armedAt, 'UTC') + 'Z' + (a.symbol !== sym ? ' · not on screen' : '');
      return '<div class="alert-row' + (a.fired ? ' fired' : '') + '">' +
        '<div class="ar-main"><b>' + U.escapeHtml(a.symbol) + '</b> ' + U.escapeHtml(what) +
        (a.note ? '<div class="ar-when">' + U.escapeHtml(a.note) + '</div>' : '') +
        '<div class="ar-when">' + when + '</div></div>' +
        '<button class="ar-x" type="button" aria-label="Remove alert" data-rm="' + a.id + '">×</button></div>';
    }).join('');
    $$('#alertList [data-rm]').forEach(b => U.on(b, 'click', () => {
      S.alerts = S.alerts.filter(a => String(a.id) !== b.dataset.rm);
      saveAlerts(); paintAlerts();
    }));
  }


  function showHint(d) {
    const el = $('#symbolHint');
    /* Name first, and the venue the listing file actually implies — a bare "TATACHEM" is an NSE scrip,
       not whatever a suffix-less guess would default to. */
    const board = SD.Tickers.boardSymbol(d.symbol);
    const view = board && board !== d.symbol ? SD.Data.describeSymbol(board) : d;
    const full = SD.Tickers.nameOf(view.symbol);
    el.textContent = (full ? full + ' — ' : '') + view.hint;
    el.hidden = false;
    clearTimeout(showHint.t);
    showHint.t = setTimeout(() => { el.hidden = true; }, 5200);
  }

  /* ------------------------------------------------------------------ settings form */
  function hydrateCfgForm() {
    $('#setPivotWidth').value = S.cfg.pivotWidth;
    $('#setCloseWeight').value = Math.round(S.cfg.closeWeight * 100);
    $('#setLookback').value = S.cfg.lookback;
    $('#setAtrPeriod').value = S.cfg.atrPeriod;
    $('#setRvol').value = S.cfg.rvolThreshold;
    $('#setSustain').value = S.cfg.sustainBars;
    $('#setMargin').value = S.cfg.breakMargin;
    $('#setDojiBody').value = Math.round(S.cfg.dojiBody * 100);
    $('#setDojiRange').value = S.cfg.dojiRange;
    $('#setHammerBody').value = Math.round(S.cfg.hammerBody * 100);
    $('#setHammerShadow').value = S.cfg.hammerShadow;
    $('#setHammerRange').value = S.cfg.hammerRange;
    $('#setRunIn').value = S.cfg.runInPct;
    $('#setRunInBars').value = S.cfg.runInBars;
    $('#setStopPct').value = S.cfg.stopPct;
    $('#setRequireVol').checked = S.cfg.requireVolume;
    $('#setPoll').value = S.cfg.poll;
    $('#setTick').value = S.cfg.tick;
    $('#setBase').value = S.cfg.base;
    $('#setProxy').value = S.cfg.proxy;
    $('#setChain').checked = S.cfg.chain;
    $('#setPrePost').checked = S.cfg.prePost;
    $('#setCurrency').value = S.cfg.currency;
    $('#setHome').value = S.cfg.home;
    $('#setWickPivots').checked = S.cfg.wickPivots;
    syncOutputs();
  }

  function bindSettings() {
    const live = ['setPivotWidth', 'setCloseWeight', 'setLookback', 'setAtrPeriod', 'setRvol', 'setSustain', 'setMargin', 'setDojiBody', 'setDojiRange', 'setHammerBody', 'setHammerShadow', 'setHammerRange', 'setRunIn', 'setRunInBars', 'setStopPct', 'setPoll', 'setTick'];
    live.forEach(id => {
      U.on($('#' + id), 'input', syncOutputs);
      U.on($('#' + id), 'change', () => {
        collectCfg(); saveCfg(); refresh();
        // A new cadence takes effect on the next beat, not after the next page load.
        if (id === 'setTick' && S.tickTimer) startTicking(S.pollSpec);
      });
    });
    ['setRequireVol', 'setChain', 'setPrePost', 'setCurrency', 'setHome', 'setWickPivots', 'setBase', 'setProxy'].forEach(id => {
      U.on($('#' + id), 'change', () => { collectCfg(); saveCfg(); refresh(); });
    });
    U.on($('#setClearSym'), 'click', () => {
      SD.Data.clearResolutions();
      U.toast('Ticker matches forgotten. The next lookup probes every venue again.', 'ok', 6000);
    });
    U.on($('#setReset'), 'click', () => {
      S.cfg = Object.assign({}, DEFAULTS);
      hydrateCfgForm(); saveCfg(); refresh();
      U.toast('Engine settings reset.', 'ok');
    });
  }

  function syncOutputs() {
    $('#setPivotWidth').nextElementSibling.textContent = $('#setPivotWidth').value;
    $('#setCloseWeight').nextElementSibling.textContent = $('#setCloseWeight').value + '%';
    $('#setLookback').nextElementSibling.textContent = $('#setLookback').value;
  }

  function collectCfg() {
    S.cfg.pivotWidth = +$('#setPivotWidth').value;
    S.cfg.closeWeight = +$('#setCloseWeight').value / 100;
    S.cfg.lookback = +$('#setLookback').value;
    S.cfg.atrPeriod = +$('#setAtrPeriod').value;
    S.cfg.rvolThreshold = +$('#setRvol').value;
    S.cfg.sustainBars = +$('#setSustain').value;
    S.cfg.breakMargin = +$('#setMargin').value;
    S.cfg.dojiBody = U.clamp(+$('#setDojiBody').value / 100, 0.01, 0.4);
    S.cfg.dojiRange = U.clamp(+$('#setDojiRange').value, 0, 2);
    S.cfg.hammerBody = U.clamp(+$('#setHammerBody').value / 100, 0.05, 0.6);
    S.cfg.hammerShadow = U.clamp(+$('#setHammerShadow').value, 1, 6);
    S.cfg.hammerRange = U.clamp(+$('#setHammerRange').value, 0, 2);
    S.cfg.runInPct = U.clamp(+$('#setRunIn').value, 0, 50);
    S.cfg.runInBars = U.clamp(Math.round(+$('#setRunInBars').value), 2, 250);
    S.cfg.stopPct = U.clamp(+$('#setStopPct').value, 0.1, 25);
    S.cfg.requireVolume = $('#setRequireVol').checked;
    S.cfg.poll = U.clamp(+$('#setPoll').value || 20, 5, 300);
    S.cfg.tick = U.clamp(+$('#setTick').value || 5, 3, 120);
    S.cfg.base = $('#setBase').value.trim() || DEFAULTS.base;
    S.cfg.proxy = $('#setProxy').value.trim();
    S.cfg.chain = $('#setChain').checked;
    S.cfg.prePost = $('#setPrePost').checked;
    S.cfg.currency = $('#setCurrency').value;
    S.cfg.home = $('#setHome').value;
    S.cfg.wickPivots = $('#setWickPivots').checked;
    U.store.set('closeWeightSlider', S.cfg.closeWeight);
  }

  /* ------------------------------------------------------------------ loading */
  function specForTimeline() {
    const t = S.timeline;
    const pre = t.kind === 'intraday' || t.kind === 'live' ? S.cfg.prePost : false;
    // A half-set custom window has no period1/period2 to ask for, and a request with neither a range nor
    // a pair of periods gets whatever Yahoo feels like answering — one bar, labelled Live. Fall back to
    // the preset branch so an incomplete window reads as the default window instead of a broken one.
    const whole = t.kind === 'custom' && Number.isFinite(t.period1) && Number.isFinite(t.period2);
    if (whole) return { symbol: S.symbol, interval: t.interval, period1: t.period1, period2: t.period2, prePost: false };
    return { symbol: S.symbol, interval: t.interval || '1d', range: t.range || '6mo', prePost: pre };
  }

  function resetBaseline() { S.seeded = false; S.knownSignals = {}; }

  /* Every preset range is fetched up to the present, so its newest bar is still forming and the
     chart has to keep asking for it — that is what makes a fixed 6-month window move like Live.
     A custom window that ends in the past is history: polling it would re-read a closed record
     every few seconds and never change a pixel. */
  function reachesNow(spec) {
    if (!spec) return false;
    if (spec.period2) {
      const start = new Date(); start.setHours(0, 0, 0, 0);
      return spec.period2 >= start.getTime();
    }
    return true;
  }

  async function loadCurrent(opts) {
    opts = opts || {};
    dropReplay();                              // a new tape has nothing left to rewind
    S.gen++;                                   // any intentional load invalidates in-flight work
    if (S.timeline.kind === 'live') return loadLive(opts);
    const spec = specForTimeline();
    return fetchAndBuild(spec, { live: false });
  }

  /* Live = no timeline chosen. Poll the tape, repaint when the traded value moves. */
  async function loadLive(opts) {
    clearLive();
    const prefs = [['1m', '1d'], ['5m', '1d'], ['15m', '5d'], ['1d', '6mo']];
    let lastErr = null;
    showVeil(true, 'Requesting ' + S.symbol + ' live tape…');
    for (let p = 0; p < prefs.length; p++) {
      const spec = { symbol: S.symbol, interval: prefs[p][0], range: prefs[p][1], prePost: S.cfg.prePost };
      try {
        const series = await SD.Data.fetchSeries(spec, cfgForFetch());
        if (!series.bars || series.bars.length < 12) { lastErr = new Error(prefs[p][0] + ' window too thin'); continue; }
        S.timeline = Object.assign(S.timeline, { interval: spec.interval, range: spec.range });
        applySeries(series, { live: true, spec });
        startPolling(spec);
        showVeil(false);
        return;
      } catch (e) {
        lastErr = e;
      }
    }
    showVeil(false);
    liveFailed(lastErr || new Error('no window returned enough bars'));
  }

  function liveFailed(err) {
    if (S.cfg.demoFallback !== false) {
      demoFallback('Live feed unavailable (' + shortErr(err) + '). Showing a synthetic tape — load a timeline chip or paste OHLCV for real data.');
    } else {
      setStatus('Live feed failed: ' + shortErr(err));
      U.toast('Live feed failed: ' + shortErr(err), 'err', 7000);
    }
  }

  function cfgForFetch() {
    return {
      base: S.cfg.base,
      proxy: S.cfg.proxy,
      // A hand-typed proxy is still somebody else's server, so the desk's own route goes in front of
      // it too. `chain: true` means the built-in failover list, which already leads with the local one.
      chain: S.cfg.chain ? SD.Data.DEFAULT_PROXY_CHAIN : SD.Data.localFirst([S.cfg.proxy]),
      home: S.cfg.home,
      timeout: 15000
    };
  }

  async function fetchAndBuild(spec, o) {
    if (S.inFlight) return;
    S.inFlight = true;
    const gen = S.gen;
    showVeil(true, 'Requesting ' + spec.symbol + ' · ' + spec.interval + ' · ' + (spec.range || 'window'));
    try {
      const series = await SD.Data.fetchSeries(spec, cfgForFetch());
      if (gen !== S.gen) return;                       // superseded by a newer load or a manual feed
      // Preset ranges always span weeks; a near-empty payload is a relay fault, not a market.
      if (spec.range && (!series.bars || series.bars.length < 12)) throw new Error('relay returned only ' + (series.bars ? series.bars.length : 0) + ' bars');
      /* The feed kept less history than the typed window, so the chart starts later than the box says.
         Put that on the window label — a clipped tape that reads as the full run is a silent lie. */
      if (series.windowClipped) {
        S.timeline.label += ' · tape starts ' + U.isoDate(series.windowClipped.to);
        U.toast(SD.Data.intervalWords(spec.interval) + ' history begins ' + U.isoDate(series.windowClipped.to) +
          ', so the desk clipped your start date ' + U.isoDate(series.windowClipped.from) + ' to it. ' +
          'Those earlier days read as ' + SD.Data.reachableIntervals(series.windowClipped.from).join(', ') + '.', 'warn', 9000);
      }
      applySeries(series, { live: reachesNow(spec), spec });
      // A window that reaches the present is a live window, whatever chip produced it.
      if (reachesNow(spec)) startPolling(spec);
      else { S.pollSpec = null; clearLive(); }
    } catch (e) {
      if (gen !== S.gen) return;
      const msg = shortErr(e);
      setStatus('Feed error: ' + msg);
      /* An empty session window is a date problem, so the advice is the date boxes — telling someone
         to change the relay because they picked a Sunday sends them to the wrong control. */
      const dated = /no bars returned for/.test(msg);
      const history = /older than the tape exists/.test(msg);
      const advice = history ? ' — change the interval to 1 day, 1 week or 1 month and apply again.'
        : dated ? ' — pick a day the venue traded, or widen the run of days.'
        : ' — try a timeline chip, change the relay in Settings, or paste OHLCV.';
      U.toast('Feed error: ' + msg + advice, 'err', 8000);
      /* A date the trader can fix must not be papered over with synthetic bars; that is how a wrong
         window turns into a chart that looks like data. */
      if (!S.model && !dated && !history) demoFallback('No live data. Demo tape loaded so the engine stays inspectable.');
    } finally {
      if (gen === S.gen) { S.inFlight = false; showVeil(false); }
    }
  }

  function useManual(bars, label) {
    const cur = SD.Data.venueFor(S.symbol).meta.cur;
    const series = SD.Data.fromBars(bars, S.symbol, { interval: guessInterval(bars), cur });
    series.symbol = S.symbol;
    S.gen++;                                   // a pasted tape outranks whatever the feed is doing
    S.pollSpec = null;
    dropReplay();
    clearLive();
    S.timeline = { kind: 'manual', interval: series.granularity, label: 'Manual OHLCV' };
    applySeries(series, { live: false, manual: true, spec: { symbol: S.symbol, interval: series.granularity } });
    U.toast('Using ' + bars.length + ' bars from ' + label + '.', 'ok');
  }

  function guessInterval(bars) {
    if (bars.length < 2) return '1d';
    const d = bars[1].t - bars[0].t;
    if (d < 120000) return '1m';
    if (d < 30 * 60000) return '5m';
    if (d < 4 * 3600000) return '60m';
    if (d < 4 * 86400000) return '1d';
    if (d < 20 * 86400000) return '1wk';
    return '1mo';
  }

  function demoFallback(msg) {
    clearLive();
    S.pollSpec = null;
    dropReplay();
    const iv = S.timeline.interval || '1d';
    const series = SD.Data.demoSeries(S.symbol, 260, iv === '1mo' || iv === '1wk' || iv === '1d' ? iv : '1d');
    series.symbol = S.symbol;
    S.timeline = { kind: 'demo', interval: series.granularity, label: 'Demo tape' };
    applySeries(series, { live: false, demo: true, spec: { symbol: S.symbol, interval: series.granularity } });
    U.toast(msg, 'warn', 7000);
  }

  function tapeStatus(prefix) {
    return prefix + S.series.symbol + ' · ' + S.series.granularity + ' · ' + S.series.bars.length + ' bars.';
  }

  /* A window that ends today really does tick, but calling it "Live" alone hides that the trader is
     reading a chosen set of days, so the lead names both facts. */
  function tapeLead() { return S.timeline.kind === 'custom' ? 'Live window · ' : 'Live · '; }

  function applySeries(series, o) {
    S.series = series;
    S.spec = o.spec;
    S.isLive = !!o.live;
    S.demo = !!o.demo;
    S.manual = !!o.manual;
    paintMarketStrip();
    // A clean tape read proves the relays are answering, so the tick's backoff can lift.
    if (o.live && S.tickTimer) {
      S.tickFail = 0; S.tickNext = 0;
      const dot = $('#qsDot');
      dot.classList.add('is-on'); dot.classList.remove('is-wait'); dot.title = 'Price tick is live';
    }
    S.model = SD.Analysis.run(series, S.cfg);
    // Drawings belong to a tape, not to a canvas: same symbol and interval, same shapes.
    SD.Draw.load(series.symbol, series.granularity);
    // So does a trade book: switching the tape switches the bloter, and switching back restores it.
    SD.Sim.load(series.symbol, series.granularity);
    syncSimBar();
    renderQuote();
    draw();
    renderPanels();
    setStatus(tapeStatus(o.demo ? 'Demo tape. ' : o.manual ? 'Manual feed. ' : o.live ? tapeLead() : 'Loaded '));
    $('#liveBadge').classList.toggle('is-off', !S.isLive);
    $('#updatedText').textContent = 'updated ' + U.fmtClock(Date.now(), 'UTC') + 'Z';
    // Only a live repaint mid-session announces; the first pass just seeds the known set.
    const announce = S.isLive && S.seeded;
    noteNewSignals(!announce);
    S.seeded = true;
    // Alerts read the same model the panels do, so an armed level fires on the bar that crosses it.
    if (!o.demo) evalAlerts();
    $('#alertPrice').placeholder = U.fmtPrice(S.model.last.c, S.model.dec);
    paintAlerts();
  }

  function refresh() {
    // Rows share the engine settings and cached series; the scan table scores off those same rows.
    if (SD.Watch) SD.Watch.reload();
    if (SD.Scan) SD.Scan.reload();
    if (SD.Screen) SD.Screen.refresh();
    if (SD.Holdings) SD.Holdings.reload();
    // Trend windows are re-classified from tapes already on this desk — no relay request.
    if (SD.Trend) SD.Trend.refresh();
    if (!S.series) return;
    S.model = SD.Analysis.run(S.series, S.cfg);
    draw();
    renderPanels();
  }

  /* ------------------------------------------------------------------ polling */
  function startPolling(spec) {
    clearLive();
    S.pollSpec = spec;
    const ms = Math.max(5, S.cfg.poll) * 1000;
    const gen = S.gen;
    S.liveTimer = setInterval(async () => {
      if (S.inFlight || S.pollBusy || document.hidden) return;
      if (gen !== S.gen) { clearInterval(S.liveTimer); S.liveTimer = null; return; }
      S.pollBusy = true;
      try {
        const series = await SD.Data.fetchSeries(spec, cfgForFetch());
        if (gen !== S.gen) return;             // superseded by a chip load or a pasted tape
        /* A relay that truncates the payload must never replace a good tape with a stub — but how many
           bars are "good" depends on the window that was asked for, and that rule is SD.Data's. */
        const n = series.bars ? series.bars.length : 0;
        const prevN = S.series && S.series.bars ? S.series.bars.length : 0;
        if (SD.Data.isThinPayload(spec, n, prevN)) throw new Error('relay returned only ' + n + ' bars');
        const prev = S.series && S.series.bars.length ? S.series.bars[S.series.bars.length - 1] : null;
        const last = series.bars[series.bars.length - 1];
        const changed = !prev || last.t !== prev.t || last.c !== prev.c;
        if (!changed) { $('#updatedText').textContent = 'unchanged ' + U.fmtClock(Date.now(), 'UTC') + 'Z'; return; }
        applySeries(series, { live: true, spec, silent: false });
      } catch (e) {
        setStatus('Poll failed: ' + shortErr(e));
        $('#liveBadge').classList.add('is-off');
      } finally {
        S.pollBusy = false;
      }
    }, ms);
    $('#liveBadge').classList.remove('is-off');
    startTicking(spec);
  }

  function clearLive() {
    if (S.liveTimer) { clearInterval(S.liveTimer); S.liveTimer = null; }
    stopTicking();
    $('#liveBadge').classList.add('is-off');
  }

  /* ------------------------------------------------------------ price tick
     The tape poll rebuilds the whole model, so it is deliberately slow. The price a moomoo
     screen moves on is a much smaller read: the quote endpoint's own last price against the
     previous close. That read runs on its own clock, repaints the quote, the forming bar and
     the chart's last-price tag, and never touches the verdict — the structure engine still
     only re-reads the tape on the poll, so a tick can move the price but cannot invent a signal. */
  function startTicking(spec) {
    stopTicking();
    if (!S.series || S.demo || S.manual) return;
    S.tickSpec = {
      symbol: S.series.symbol,
      interval: '5m', range: '1d',
      prePost: !!(spec && spec.prePost)
    };
    const ms = U.clamp(+S.cfg.tick || 5, 3, 120) * 1000;
    S.tickFail = 0; S.tickNext = 0;
    S.tickTimer = setInterval(tickQuote, ms);
    const dot = $('#qsDot');
    dot.classList.add('is-on');
    dot.title = 'Price tick is live';
    tickQuote();
  }

  function stopTicking() {
    if (S.tickTimer) { clearInterval(S.tickTimer); S.tickTimer = null; }
    S.tickSpec = null;
    S.tickBusy = false;
    S.tickFail = 0;
    S.tickNext = 0;
    const dot = $('#qsDot');
    if (dot) { dot.classList.remove('is-on', 'is-wait'); dot.title = 'Price tick is idle'; }
  }

  async function tickQuote() {
    if (!S.tickSpec || S.tickBusy || S.inFlight || S.pollBusy) return;
    if (Date.now() < S.tickNext) return;
    if (document.hidden || S.view !== 'desk' || S.replay || !S.isLive || !S.series || !S.model) return;
    // A watchlist scan already owns the relays; a price tick must not compete with it.
    const prog = SD.Watch && SD.Watch.scanProgress ? SD.Watch.scanProgress() : null;
    if (prog && prog.busy) return;
    const gen = S.gen, sym = S.series.symbol, tickSpec = S.tickSpec;
    S.tickBusy = true;
    try {
      const series = await SD.Data.fetchSeries(tickSpec, cfgForFetch());
      if (gen !== S.gen || !S.series || S.series.symbol !== sym || S.replay) return;
      if (S.view !== 'desk' || !S.isLive) return;
      const px = isFinite(series.lastPrice) && series.lastPrice > 0
        ? series.lastPrice
        : (series.bars && series.bars.length ? series.bars[series.bars.length - 1].c : NaN);
      if (!isFinite(px) || px <= 0) return;
      S.tickFail = 0; S.tickNext = 0;
      const dot = $('#qsDot');
      dot.classList.add('is-on'); dot.classList.remove('is-wait'); dot.title = 'Price tick is live';
      applyTick(px, series.prevClose, series.marketState, series.regularMarketTime);
    } catch (e) {
      // Free relays rate-limit. Back off instead of hammering the chain: a quiet tick is
      // better than a locked-out feed, and the tape poll still owns the error badge.
      const base = U.clamp(+S.cfg.tick || 5, 3, 120);
      S.tickFail = Math.min(4, S.tickFail + 1);
      const wait = Math.min(120, base * Math.pow(3, S.tickFail - 1));
      S.tickNext = Date.now() + wait * 1000;
      const dot = $('#qsDot');
      if (dot) {
        dot.classList.remove('is-on'); dot.classList.add('is-wait');
        dot.title = 'Relay cooling down — next price tick in ~' + Math.round(wait) + 's';
      }
    } finally {
      S.tickBusy = false;
    }
  }

  function applyTick(px, prevClose, marketState, marketTime) {
    const s = S.series, m = S.model;
    if (!s || !m) return;
    const prev = isFinite(s.lastPrice) && s.lastPrice > 0 ? s.lastPrice : m.last.c;
    // A slow tick must not overwrite a newer print the tape poll already applied.
    if (marketTime && s.regularMarketTime && marketTime < s.regularMarketTime - 1000) return;
    const base = prevClose && prevClose > 0 ? prevClose : s.prevClose;
    s.lastPrice = px;
    if (base > 0) s.prevClose = base;
    if (marketState) s.marketState = marketState;
    if (marketTime) s.regularMarketTime = marketTime;

    m.last = Object.assign({}, m.last, { c: px });
    const lastBar = m.bars[m.bars.length - 1];
    // Put the print on the forming bar only when that bar really covers this moment; a new
    // session's first print must not move yesterday's candle while the tape poll catches up.
    if (lastBar && barCovers(lastBar.t, marketTime || Date.now())) {
      lastBar.c = px;
      if (px > lastBar.h) lastBar.h = px;
      if (px < lastBar.l) lastBar.l = px;
    }
    paintTick(px, prev, base);
    S._studyModel = null;                    // overlays read closes, and the last close just moved
    draw();
    $('#updatedText').textContent = 'ticked ' + U.fmtClock(Date.now(), 'UTC') + 'Z';
    $('#alertPrice').placeholder = U.fmtPrice(px, m.dec);
    // A crossed price level is a fact of this print, not of the next tape rebuild.
    evalAlerts();
  }

  function barCovers(barT, t) {
    const gran = S.series && S.series.granularity;
    const sec = (SD.Data.INTERVAL_SECONDS && SD.Data.INTERVAL_SECONDS[gran]) || 0;
    if (!sec) return false;
    if (sec >= 86400) {
      if (gran === '1d') return U.dayKey(t, S.series.timezone) === U.dayKey(barT, S.series.timezone);
      return true;                                  // weekly/monthly bars hold today's print
    }
    return t - barT < sec * 1000 * 1.5;
  }

  function paintTick(px, prev, base) {
    const el = $('#qsLast');
    const cur = CUR_SYM[S.series.currency] || (S.series.currency + ' ');
    const dir = px > prev ? 'up' : px < prev ? 'down' : '';
    tweenPrice(el, prev, px, cur, S.model.dec);
    el.classList.toggle('pos', base > 0 && px >= base);
    el.classList.toggle('neg', base > 0 && px < base);
    el.dataset.dir = dir || 'flat';
    el.dataset.ticks = String((+el.dataset.ticks || 0) + 1);
    if (dir) {
      const cell = el.closest('.qs-cell');
      cell.classList.remove('tick-up', 'tick-down');
      void cell.offsetWidth;                        // restart the flash on back-to-back prints
      cell.classList.add(dir === 'up' ? 'tick-up' : 'tick-down');
      clearTimeout(paintTick.timer);
      paintTick.timer = setTimeout(() => cell.classList.remove('tick-up', 'tick-down'), 900);
    }
    if (base > 0) {
      const pct = 100 * (px - base) / base;
      const chg = $('#qsChg');
      chg.textContent = U.fmtPct(pct) + ' (' + U.fmtPrice(px - base, S.model.dec) + ')';
      chg.className = 'qs-v ' + (pct >= 0 ? 'pos' : 'neg');
    }
    setSession(sessionText(S.series));
  }

  /* The session cell truncates at 148px on a desktop, so the full string goes on its tooltip. */
  function setSession(txt) {
    const el = $('#qsSession');
    el.textContent = txt;
    el.title = txt;
  }

  function tweenPrice(el, from, to, prefix, dec) {
    if (el._tweenRaf) cancelAnimationFrame(el._tweenRaf);
    clearTimeout(el._tweenTimer);
    const settle = () => {
      clearTimeout(el._tweenTimer);
      el.textContent = prefix + U.fmtPrice(to, dec);
      el._tweenRaf = 0;
    };
    if (!isFinite(from) || from === to || document.hidden || !window.requestAnimationFrame) { settle(); return; }
    const t0 = performance.now(), dur = 420;
    const step = now => {
      const k = Math.min(1, (now - t0) / dur);
      const v = from + (to - from) * (1 - Math.pow(1 - k, 3));
      el.textContent = prefix + U.fmtPrice(v, dec);
      if (k < 1) el._tweenRaf = requestAnimationFrame(step);
      else settle();
    };
    el._tweenRaf = requestAnimationFrame(step);
    // A throttled tab can starve rAF; the number must still land on the real print.
    el._tweenTimer = setTimeout(settle, dur + 160);
  }

  function noteNewSignals(silent) {
    if (!S.model) return;
    const keys = {};
    for (const s of S.model.signals) {
      const k = s.t + '|' + s.dir + '|' + U.round(s.level, 4);
      keys[k] = true;
      if (!S.knownSignals[k] && !silent) {
        U.toast((s.dir === 'up' ? 'Confirmed breakout' : 'Confirmed breakdown') + ' on ' + S.model.series.symbol + ' @ ' + U.fmtPrice(s.level) + ' · RVOL ' + rvolTxt(s.rvol), s.dir === 'up' ? 'ok' : 'err', 9000);
      }
    }
    S.knownSignals = keys;
  }

  /* ------------------------------------------------------------------ drawing */
  /* The simulator paints through this renderer's layout but stores bar timestamps, so it has to be told
     which tape is on the canvas *before* the frame is drawn — otherwise a fill on the newest replay step
     would be resolved against the previous bar set and would miss its own marker. */
  function simView() {
    return { model: S.model, dec: S.model.dec, interval: S.series.granularity, tz: S.series.timezone };
  }

  function draw() {
    if (!S.model) return;
    S.studies = studiesFor(S.model);
    SD.Sim.attach(simView());
    const lay = SD.Chart.render(S.model, Object.assign({}, S.chartOpts, {
      tz: S.series.timezone,
      interval: S.series.granularity,
      live: S.isLive && !S.replay,
      mouseY: S.mouseY,
      studies: S.studies,
      replay: S.replay ? { total: S.replay.total } : null,
      draw: SD.Draw.layer(),
      sim: SD.Sim.layer()
    }));
    /* The renderer owns the scale, so the drawing layer is told what it was — every anchor under the
       cursor is converted back through the same frame that just painted the bars. */
    if (lay) SD.Draw.attach({ geom: lay, model: S.model, dec: S.model.dec, interval: S.series.granularity, tz: S.series.timezone });
    renderLegend();
  }

  /* The same tape and the same selection always produce the same study arrays, and this runs on
     every hover frame — so resolve once per (model, selection) instead of once per mouse move. */
  function studiesFor(model) {
    const sel = S.studySel.join(',');
    if (S._studyModel === model && S._studySel === sel) return S._studies;
    S._studyModel = model; S._studySel = sel;
    S._studies = SD.Ind.studies(model, S.studySel);
    return S._studies;
  }

  /* The legend is the read-out for whatever studies are switched on: the value at the hovered
     bar while the cursor is over the chart, the latest value otherwise. It also says when the
     series is a display transform (Heikin Ashi) or when a Fib grid is drawn over the price. */
  function renderLegend() {
    const host = $('#chartLegend');
    if (!host) return;
    const i = S.hoverI >= 0 ? S.hoverI : S.model.bars.length - 1;
    const items = S.studies.map(s => {
      const v = s.line && isFinite(s.line[i]) ? s.line[i] : NaN;
      const txt = isFinite(v) ? (s.scale ? v.toFixed(1) : U.fmtPrice(v, 2)) : '—';
      return '<span class="lg"><i style="background:' + s.color + '"></i>' + U.escapeHtml(s.label) + ' <b>' + txt + '</b></span>';
    });
    if (S.chartOpts.mode === 'heikin') {
      items.push('<span class="lg"><i style="background:#8c9cb0"></i>Heikin Ashi <b>marks raw tape</b></span>');
    }
    if (S.chartOpts.fib) {
      const leg = SD.Ind.fibLeg(S.model);
      if (leg) {
        items.push('<span class="lg"><i style="background:#f2b53c"></i>Fib <b>' + leg.dir + ' ' +
          U.fmtPrice(leg.lo, S.model.dec) + '→' + U.fmtPrice(leg.hi, S.model.dec) + '</b></span>');
      }
    }
    if (!items.length) { host.hidden = true; host.innerHTML = ''; return; }
    host.innerHTML = items.join('');
    host.hidden = false;
  }

  function bindChart() {
    // The rail can change height and steal width back, so track the box, not just the window.
    if (window.ResizeObserver) new ResizeObserver(() => { if (S.model) draw(); }).observe($('#chartWrap'));

    const cv = $('#chart');
    const tip = $('#tooltip');
    let raf = 0;
    cv.addEventListener('mousemove', e => {
      if (!S.model) return;
      const rect = cv.getBoundingClientRect();
      S.mouseY = e.clientY - rect.top;
      const i = SD.Chart.indexAt(e.clientX, S.model);
      SD.Chart.setHover(i);
      S.hoverI = i;
      S.lastHover = i;
      /* The drawing layer sees the same move: it keeps the draft under the cursor and decides the
         cursor glyph, so a shape being dragged never has to guess where the chart thinks it is. */
      cv.style.cursor = SD.Draw.pointer('move', e.clientX - rect.left, e.clientY - rect.top, { shift: e.shiftKey, alt: e.altKey });
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        draw();
        // A tooltip floating under a shape being drawn hides the anchor, so it stands aside.
        if (SD.Draw.busy()) tip.hidden = true;
        else paintTip(i, e.clientX - rect.left, e.clientY - rect.top, rect);
      });
    });
    cv.addEventListener('mousedown', e => {
      if (!S.model || e.button !== 0) return;
      if (e.target !== cv) return;
      e.preventDefault();
      const rect = cv.getBoundingClientRect();
      cv.style.cursor = SD.Draw.pointer('down', e.clientX - rect.left, e.clientY - rect.top, { shift: e.shiftKey, alt: e.altKey });
    });
    // The button can be released outside the canvas; the shape must still close.
    window.addEventListener('mouseup', e => {
      if (!S.model) return;
      const rect = cv.getBoundingClientRect();
      const cur = SD.Draw.pointer('up', e.clientX - rect.left, e.clientY - rect.top, { shift: e.shiftKey, alt: e.altKey });
      if (cur !== 'default') cv.style.cursor = cur;
    });
    cv.addEventListener('dblclick', e => {
      const rect = cv.getBoundingClientRect();
      SD.Draw.editHit(e.clientX - rect.left, e.clientY - rect.top);
    });
    cv.addEventListener('mouseleave', () => {
      SD.Chart.setHover(-1); S.mouseY = undefined; S.hoverI = -1;
      SD.Draw.pointer('leave');
      tip.hidden = true; draw();
    });

    function paintTip(i, x, y, rect) {
      const m = S.model, b = m.bars[i];
      if (!b || SD.Draw.busy()) { tip.hidden = true; return; }
      const prev = m.bars[i - 1];
      const chg = prev ? 100 * (b.c - prev.c) / prev.c : 0;
      const swing = m.swings.find(s => s.i === i);
      const ev = m.events.find(e2 => e2.i === i);
      const rows = [
        ['O', U.fmtPrice(b.o, m.dec)], ['H', U.fmtPrice(b.h, m.dec)],
        ['L', U.fmtPrice(b.l, m.dec)], ['C', U.fmtPrice(b.c, m.dec)],
        ['Chg', U.fmtPct(chg)], ['Vol', U.fmtVolume(b.v)],
        ['RVOL', rvolTxt(rvolAt(m, i))],
        ['ATR', U.fmtPrice(m.atr[i], 3)]
      ];
      let html = '<div class="tt-h">' + U.fmtBarTime(b.t, m.series.granularity, m.series.timezone) + (b.closed ? '' : ' · forming') + '</div>';
      html += rows.map(r => '<div class="r"><span>' + r[0] + '</span><b>' + r[1] + '</b></div>').join('');
      if (swing) html += '<div class="note">' + swing.rel + ' ' + (swing.closeBacked ? 'close-backed' : 'wick only') + '</div>';
      if (ev) html += '<div class="note">' + eventLabel(ev) + (ev.confirmed ? '' : ' · ' + ev.reasons[0]) + '</div>';
      tip.innerHTML = html;
      tip.hidden = false;
      const tw = tip.offsetWidth || 190, th = tip.offsetHeight || 140;
      tip.style.left = U.clamp(x + 14, 4, rect.width - tw - 6) + 'px';
      tip.style.top = U.clamp(y - th - 10, 4, rect.height - th - 6) + 'px';
    }
  }

  function rvolAt(m, i) {
    const med = U.median(m.bars.slice(Math.max(0, i - 20), i).map(b => b.v));
    return med > 0 ? m.bars[i].v / med : NaN;
  }

  /* ------------------------------------------------------------------ panels */
  function renderQuote() {
    const s = S.series, m = S.model;
    /* The class reads a ticker aloud, so the company it belongs to must be on the screen next to it. */
    const full = SD.Tickers.nameOf(s.symbol) || SD.Tickers.nameOf(s.resolvedFrom || '');
    const matched = s.resolvedFrom ? '  ← ' + s.resolvedFrom +
      (s.triedSymbols && s.triedSymbols.length > 1 ? ' (tried ' + s.triedSymbols.join(', ') + ')' : '') : '';
    /* One line, ellipsised: the strip's height is the header's height, and a name that wrapped took
       the whole quote row with it. The tooltip carries the full string. */
    $('#qsName').innerHTML = (full ? '<span class="qs-full">' + U.escapeHtml(full) + '</span> · ' : '') +
      U.escapeHtml(s.symbol) + ' <span class="muted">· ' + U.escapeHtml(s.exchange) + '</span>' +
      (s.resolvedFrom ? '<span class="qs-sub">' + U.escapeHtml(matched) + '</span>' : '');
    $('#qsName').title = (full ? full + ' · ' : '') + s.symbol + ' · ' + s.exchange + matched + ' · ' + s.timezone;
    const cur = CUR_SYM[s.currency] || (s.currency + ' ');
    const lastEl = $('#qsLast');
    if (lastEl._tweenRaf) { cancelAnimationFrame(lastEl._tweenRaf); lastEl._tweenRaf = 0; }
    lastEl.textContent = cur + U.fmtPrice(m.last.c, m.dec);
    const base = s.prevClose && s.prevClose > 0 ? s.prevClose : m.bars[Math.max(0, m.bars.length - 2)].c;
    const pct = base ? 100 * (m.last.c - base) / base : 0;
    lastEl.classList.toggle('pos', pct > 0);
    lastEl.classList.toggle('neg', pct < 0);
    const chgEl = $('#qsChg');
    chgEl.textContent = U.fmtPct(pct) + ' (' + U.fmtPrice(m.last.c - base, m.dec) + ')';
    chgEl.className = 'qs-v ' + (pct >= 0 ? 'pos' : 'neg');
    setSession(sessionText(s));
    $('#qsRvol').textContent = rvolTxt(m.volume.rvol);
    $('#barCount').textContent = m.bars.length + ' bars';
    $('#spanLabel').textContent = S.timeline.label + ' · ' + s.granularity + ' · via ' + (s.via || '—') + ' · ' + s.currency;
    $('#liveBadge').classList.toggle('is-off', !S.isLive);
    $('#liveBadge').textContent = S.isLive ? 'LIVE' : 'STATIC';
  }

  function sessionText(s) {
    const venue = s.venue ? s.venue.meta : { sessions: [[0, 1440]] };
    if (s.marketState === 'MANUAL' || (venue.sessions && venue.sessions[0][0] === 0 && venue.sessions[0][1] === 1440)) return 'manual feed';
    const tz = s.timezone || venue.tz;
    const local = U.inZone(new Date(), tz);
    const dow = local.getUTCDay();
    const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
    const hhmm = m2 => String(Math.floor(m2 / 60)).padStart(2, '0') + ':' + String(m2 % 60).padStart(2, '0');
    for (const [a, b] of venue.sessions) {
      if (mins >= a && mins < b) return 'open · ' + hhmm(mins) + ' → ' + hhmm(b) + ' ' + tz.split('/').pop();
    }
    let next = null;
    for (const [a] of venue.sessions) if (a > mins) { next = a; break; }
    if (dow === 0 || dow === 6) return 'weekend · reopens ' + (next !== null ? hhmm(venue.sessions[0][0]) : '09:15') + ' ' + tz.split('/').pop();
    const first = venue.sessions[0];
    if (mins < first[0]) return 'pre-open · ' + (S.cfg.prePost ? 'ext. hours on' : 'regular only') + ' · opens ' + hhmm(first[0]);
    return 'closed · reopens ' + hhmm(first[0]) + ' ' + tz.split('/').pop();
  }

  function renderPanels() {
    const m = S.model;
    renderVerdict(m);
    renderSignals(m);
    renderWatch(m);
    renderDojis(m);
    renderDojiTable(m);
    renderHammers(m);
    renderHammerTable(m);
    renderLevels(m);
    renderSwingTable(m);
    renderEventTable(m);
    renderQuality(m);
  }

  function renderVerdict(m) {
    const st = m.structure;
    const card = $('#verdictCard');
    card.className = 'verdict-card ' + (st.tone === 'bull' ? 't-bull' : st.tone === 'bear' ? 't-bear' : st.tone === 'range' ? 't-range' : '');
    $('#vcTitle').textContent = st.title;
    $('#vcSub').textContent = st.sub + (m.divergence ? ' ' + m.divergence.txt : '');
    const sc = $('#vcScore');
    const readable = isFinite(st.bullScore);
    sc.textContent = readable ? st.bullScore + '/100' : 'n/a';
    sc.style.color = !readable ? 'var(--ink-mute)'
      : st.bullScore > 62 ? 'var(--up)' : st.bullScore < 38 ? 'var(--down)' : 'var(--accent)';
    sc.title = readable ? 'close-weighted swing deltas, bounded' : 'needs two close-backed swings on each side';
    const res = st.resistance, sup = st.support;
    $('#vcHighs').textContent = res ? U.fmtPrice(res.price, m.dec) + (isFinite(st.distRes) ? '  +' + U.round(st.distRes, 1) + '%' : '') : 'above range';
    $('#vcLows').textContent = sup ? U.fmtPrice(sup.price, m.dec) + (isFinite(st.distSup) ? '  −' + U.round(st.distSup, 1) + '%' : '') : 'below range';
    $('#vcRun').textContent = st.runBars + ' bars';
    $('#vcBias').textContent = U.round(100 * m.posInRange, 0) + '% of range';
    $('#vcRun').title = 'last confirmed swing was ' + st.runBars + ' bars ago';

    const plan = $('#vcPlan');
    const sig = m.signals[0];
    if (sig) {
      plan.hidden = false;
      plan.innerHTML =
        '<div class="h">' + (sig.dir === 'up' ? 'Long plan · accepted breakout' : 'Short plan · accepted breakdown') + '</div>' +
        kvRow('Entry', U.fmtPrice(sig.entry, m.dec)) +
        kvRow('Stop (' + sig.stopSrc + ')', U.fmtPrice(sig.stop, m.dec)) +
        kvRow('Risk', U.round(sig.riskPct, 2) + '% of price') +
        kvRow('T1 (1.5R)', U.fmtPrice(sig.t1, m.dec)) +
        kvRow('T2 (measured)', U.fmtPrice(sig.t2, m.dec)) +
        kvRow('R:R to T2', U.round(sig.rr, 2) + ' : 1' + (sig.rr < 1.5 ? ' · thin, skip' : '')) +
        '<div style="margin-top:5px;color:var(--ink-dim)">' + U.escapeHtml(sig.plan) + '</div>';
    } else {
      plan.hidden = true;
      plan.innerHTML = '';
    }
  }

  function kvRow(k, v) {
    return '<div style="display:flex;justify-content:space-between;gap:10px"><span style="color:var(--ink-mute)">' + k + '</span><b>' + v + '</b></div>';
  }

  function renderSignals(m) {
    const host = $('#signalList');
    $('#signalCount').textContent = m.signals.length;
    if (!m.signals.length) { host.innerHTML = '<p class="muted">No confirmed signals. A break needs volume, a close on the right side of the bar and sustained acceptance.</p>'; return; }
    host.innerHTML = m.signals.slice(0, 8).map(sig => {
      const bull = sig.dir === 'up';
      return '<div class="sig ' + (bull ? 'bull' : 'bear') + '" data-i="' + sig.i + '">' +
        '<div class="sig-h">' + (bull ? '▲ Breakout accepted' : '▼ Breakdown accepted') +
        ' <span class="pill ' + (bull ? 'up' : 'down') + '">' + U.fmtPrice(sig.level, m.dec) + '</span>' +
        '<time>' + U.fmtBarTime(sig.t, m.series.granularity, m.series.timezone) + '</time></div>' +
        '<div class="sig-b">' + U.escapeHtml(sig.plan) + '</div>' +
        '<div class="sig-m"><span>RVOL <b>' + rvolTxt(sig.rvol) + '</b></span>' +
        '<span>sustain <b>' + sig.sustain + '</b></span>' +
        '<span>stop <b>' + U.fmtPrice(sig.stop, m.dec) + '</b></span>' +
        '<span>R:R <b>' + U.round(sig.rr, 2) + '</b></span>' +
        (sig.wickOnly ? '<span style="color:var(--accent)">level from a wick</span>' : '') +
        '</div></div>';
    }).join('');
    $$('#signalList .sig').forEach(el => U.on(el, 'click', () => focusBar(+el.dataset.i)));
  }

  function renderWatch(m) {
    const host = $('#watchList');
    const list = m.watch.filter(e => !e.failed);
    const fails = m.watch.filter(e => e.failed);
    $('#watchCount').textContent = list.length + fails.length;
    let html = '';
    html += fails.map(ev =>
      '<div class="sig warn" data-i="' + ev.i + '"><div class="sig-h">⚠ Failed break — trap' +
      '<time>' + U.fmtBarTime(ev.t, m.series.granularity, m.series.timezone) + '</time></div>' +
      '<div class="sig-b">' + U.escapeHtml(ev.reasons[0]) + ' at ' + U.fmtPrice(ev.level, m.dec) + '. That level is now a target, not a floor/ceiling.</div></div>'
    ).join('');
    html += list.map(ev =>
      '<div class="sig ' + (ev.pending ? 'warn' : ev.dir === 'up' ? 'bull' : 'bear') + '" data-i="' + ev.i + '">' +
      '<div class="sig-h">' + (ev.pending ? '○ Pressing level' : ev.dir === 'up' ? '○ High taken' : '○ Low taken') +
      ' <span class="pill flat">' + U.fmtPrice(ev.level, m.dec) + '</span>' +
      '<time>' + U.fmtBarTime(ev.t, m.series.granularity, m.series.timezone) + '</time></div>' +
      '<div class="sig-b">' + U.escapeHtml(ev.reasons.join('; ')) + '</div>' +
      '<div class="sig-m"><span>RVOL ' + rvolTxt(ev.rvol) + '</span>' +
      '<span>close ' + U.fmtPrice(ev.price, m.dec) + '</span>' +
      '<span>accept ' + (ev.acceptance ? 'yes' : 'no') + '</span>' +
      '<span style="color:var(--accent)">not a signal</span></div></div>'
    ).join('');
    host.innerHTML = html || '<p class="muted">Nothing pending.</p>';
    $$('#watchList .sig').forEach(el => U.on(el, 'click', () => focusBar(+el.dataset.i)));
  }

  /* ------------------------------------------------------------------ dojis */
  /* The three numbers the class asks for, in one place: buy above, sell below, stop. Trend comes
     from the engine's own state at that bar, so an uptrend doji and a downtrend doji never print the
     same plan. "armed" means neither extreme has been accepted yet — the level is still live. */
  function dojiStatusTxt(d, m) {
    if (!d.hit) return d.closed ? '<span class="pill warn">unset · armed</span>' : '<span class="pill flat">forming</span>';
    const dir = d.hit.dir === 'up' ? 'accepted above' : 'accepted below';
    const vol = d.hit.confirmed ? (d.hit.sustain ? 'volume + ' + d.hit.held + ' holds' : 'volume, ' + d.hit.held + ' hold' + (d.hit.held === 1 ? '' : 's'))
      : (m.dojis.noVol ? 'no volume series' : 'quiet — volume ' + rvolTxt(d.hit.rvol));
    return '<span class="pill ' + (d.hit.dir === 'up' ? 'up' : 'down') + '">' + dir + '</span>' +
      '<span class="muted">' + vol + (d.hit.date ? ' · accepted on ' + d.hit.date : '') +
        (d.hit.sustain && d.hit.confirmed ? ' → signal-grade' : ' → observation') + '</span>';
  }

  function trendPill(d) {
    const cls = d.trendLabel === 'uptrend' ? 'up' : d.trendLabel === 'downtrend' ? 'down' : 'flat';
    const arrow = d.trendLabel === 'uptrend' ? '↑' : d.trendLabel === 'downtrend' ? '↓' : '→';
    return '<span class="pill ' + cls + '">' + arrow + ' ' + d.trendLabel + '</span>';
  }

  /* Week 2's checklist, printed under the desk's own numbers. The class prices the same candle off
     its raw extremes — buy above the high, stop at the low, 1:1.5 target — and only takes it when
     every rule passes. Both books sit side by side because they answer different questions: the desk
     asks what the structure supports, the lesson asks whether this one candle is a trade. */
  function bookLine(d, m) {
    const b = d.book;
    if (!b) return '';
    const cls = b.tradeable ? (b.side === 'short' ? 'bear' : 'bull') : 'warn';
    const why = b.reasons.length ? U.escapeHtml(b.reasons[0]) : U.escapeHtml(b.sideSrc);
    return '<div class="book ' + cls + '">' +
      '<span class="book-tag">Class book · ' + b.verdict + '</span>' +
      (b.side ? '<span>' + b.side + ' <b>' + U.fmtPrice(b.entry, m.dec) + '</b> · stop <b>' + U.fmtPrice(b.stop, m.dec) +
        '</b> (' + U.round(b.cost, 2) + '% ' + (b.intraday ? 'cost — the ' + b.stopCap + '% budget is a daily rule'
          : 'of a ' + b.stopCap + '% budget') + ') · target <b>' + U.fmtPrice(b.target, m.dec) +
        '</b> (' + U.round(b.gainPct, 2) + '%)</span>' : '<span>no side to plan</span>') +
      '<span class="muted">' + why + (b.reasons.length > 1 ? ' (+' + (b.reasons.length - 1) + ' more)' : '') + '</span>' +
      '<span class="muted">run-in ' + (isFinite(b.runIn) ? U.round(b.runIn, 1) + '% / ' + b.back + ' bars' : 'n/a') +
        ' · needs ' + b.runInNeed + '%</span>' +
      (b.follow.filled ? '<span class="muted">next candle took it on ' + b.follow.date + ', +' + b.follow.filled + ' bar(s) · ' + b.follow.outcome +
        (b.follow.bars ? ' after ' + b.follow.bars : '') + ' · best ' + U.round(b.follow.best, 2) + '% · worst ' +
        U.round(b.follow.worst, 2) + '% · close after ' + BK.hold + ' ' + U.round(b.follow.gain5, 2) + '%</span>'
        : b.side ? '<span class="muted">the level was never taken in the next ' + BK.fill + ' candles</span>' : '') +
      '</div>';
  }

  function renderDojis(m) {
    const host = $('#dojiList');
    const d = m.dojis;
    if (!host) return;
    const counts = d.counts;
    $('#dojiCount').textContent = d.list.length + (d.skipped ? ' · ' + d.skipped + ' quiet' : '');
    if (!d.list.length) {
      host.innerHTML = '<p class="muted">No bar on this tape has a body under ' + U.round(d.bodyMax * 100, 0) +
        '% of its range' + (d.skipped ? ' that also traded a ' + U.round(d.minRange, 2) + '× ATR range' : '') + '. Widen the window, or lower the thresholds in Settings.</p>';
      return;
    }
    const show = d.list.slice().reverse().slice(0, 6);
    host.innerHTML = show.map(x =>
      '<div class="sig ' + (x.trendLabel === 'uptrend' ? 'bull' : x.trendLabel === 'downtrend' ? 'bear' : 'warn') + '" data-i="' + x.i + '">' +
      '<div class="sig-h">' + U.escapeHtml(x.label) + ' ' + trendPill(x) +
      '<time>' + U.fmtBarTime(x.t, m.series.granularity, m.series.timezone) + '</time></div>' +
      '<div class="doji-nums">' +
      '<div><span>Buy above</span><b>' + U.fmtPrice(x.buyAbove, m.dec) + '</b></div>' +
      '<div><span>Sell below</span><b>' + U.fmtPrice(x.sellBelow, m.dec) + '</b></div>' +
      '<div><span>Stop ' + (x.stopSide === 'short' ? '(short)' : '(long)') + '</span><b>' + U.fmtPrice(x.stop, m.dec) + '</b></div>' +
      '</div>' +
      '<div class="sig-b">' + U.escapeHtml(x.shapeNote) + ' · ' + U.escapeHtml(x.stopSrc) +
      (isFinite(x.riskPct) ? ' · risk ' + U.round(x.riskPct, 2) + '%' : '') +
      (isFinite(x.rr) ? ' · ' + U.round(x.rr, 2) + 'R to ' + U.fmtPrice(x.target, m.dec) : '') + '</div>' +
      bookLine(x, m) +
      '<div class="sig-m"><span>' + dojiStatusTxt(x, m) + '</span><span>' + x.ago + ' bars ago</span>' +
      '<span>ATR ' + U.fmtPrice(x.atr, m.dec) + '</span><span>range ' + U.round(x.rangeAtr, 2) + '× ATR</span>' +
      '<span>RVOL ' + rvolTxt(x.rvol) + '</span></div></div>'
    ).join('');
    $$('#dojiList .sig').forEach(el => U.on(el, 'click', () => focusBar(+el.dataset.i)));
  }

  function bookCellTxt(d, m) {
    const b = d.book;
    if (!b) return '—';
    return b.verdict + (b.side ? ' · ' + b.side + ' ' + U.fmtPrice(b.entry, m.dec) + ' → stop ' + U.fmtPrice(b.stop, m.dec) +
      ' (' + U.round(b.cost, 2) + '%) → T ' + U.fmtPrice(b.target, m.dec) : '');
  }

  function renderDojiTable(m) {
    const table = $('#dojiTable');
    if (!table) return;
    const cols = ['Bar', 'Type', 'Trend', 'Doji high', 'Doji low', 'Buy above', 'Sell below', 'Stop', 'Risk %', 'R:R', 'RVOL', 'Class book', 'Status'];
    table.querySelector('thead').innerHTML = '<tr>' + cols.map(c => '<th>' + c + '</th>').join('') + '</tr>';
    const list = m.dojis.list.slice().reverse().slice(0, 40);
    if (!list.length) {
      table.querySelector('tbody').innerHTML = '<tr><td colspan="' + cols.length +
        '" class="muted">No doji passes the body/range test on this tape.</td></tr>';
      return;
    }
    table.querySelector('tbody').innerHTML = list.map(x => {
      const status = x.hit
        ? (x.hit.dir === 'up' ? 'accepted above' : 'accepted below') + (x.hit.confirmed ? ' · confirmed' : ' · quiet') +
          (x.hit.date ? ' on ' + x.hit.date : '')
        : (x.closed ? 'armed — neither side taken' : 'forming bar');
      return '<tr data-i="' + x.i + '"><td>' + U.fmtBarTime(x.t, m.series.granularity, m.series.timezone) + '</td>' +
        '<td>' + U.escapeHtml(x.label) + '</td>' +
        '<td>' + trendPill(x) + '</td>' +
        '<td class="num">' + U.fmtPrice(x.h, m.dec) + '</td><td class="num">' + U.fmtPrice(x.l, m.dec) + '</td>' +
        '<td class="num up">' + U.fmtPrice(x.buyAbove, m.dec) + '</td>' +
        '<td class="num down">' + U.fmtPrice(x.sellBelow, m.dec) + '</td>' +
        '<td class="num">' + U.fmtPrice(x.stop, m.dec) + '</td>' +
        '<td class="num">' + (isFinite(x.riskPct) ? U.round(x.riskPct, 2) + '%' : '—') + '</td>' +
        '<td class="num">' + (isFinite(x.rr) ? U.round(x.rr, 2) : '—') + '</td>' +
        '<td class="num">' + rvolTxt(x.rvol) + '</td>' +
        '<td class="muted" style="white-space:normal">' + U.escapeHtml(bookCellTxt(x, m)) + '</td>' +
        '<td class="muted" style="white-space:normal">' + U.escapeHtml(status) + ' · ' + U.escapeHtml(x.stopSrc) + '</td></tr>';
    }).join('');
    $$('#dojiTable tbody tr').forEach(tr => { if (tr.dataset.i) U.on(tr, 'click', () => focusBar(+tr.dataset.i)); });
  }

  /* ------------------------------------------------------------------ hammers */
  /* The long-shadow family, named by the trend it tried to reverse. Every print keeps its outcome:
     a hammer whose low was later taken is reported as a failed print, not deleted — a reversal book
     that only shows its wins cannot be graded in class. */
  function hammerStatusTxt(d, m) {
    if (!d.hit) {
      return d.closed ? '<span class="pill info">armed · unset</span><span class="muted">neither extreme accepted yet</span>'
        : '<span class="pill flat">forming</span><span class="muted">bar still open</span>';
    }
    const vol = d.hit.confirmed ? 'volume ' + rvolTxt(d.hit.rvol) + ' · ' + d.hit.held + ' hold' + (d.hit.held === 1 ? '' : 's')
      : (m.hammers.noVol ? 'no volume series' : 'quiet — volume ' + rvolTxt(d.hit.rvol));
    if (d.outcome === 'reversed') {
      return '<span class="pill ' + (d.impl === 'bull' ? 'up' : 'down') + '">reversal held</span>' +
        '<span class="muted">' + (d.hit.dir === 'up' ? 'accepted above' : 'accepted below') +
        (d.hit.date ? ' on ' + d.hit.date : '') + ' · ' + vol +
        (d.follow ? ' · ' + d.follow.kind + (d.follow.date ? ' on ' + d.follow.date : '') +
          (d.hit.confirmed ? ' → signal-grade' : ' → observation') : '') + '</span>';
    }
    if (d.outcome === 'failed') {
      return '<span class="pill warn">print failed</span>' +
        '<span class="muted">' + (d.hit.dir === 'up' ? 'accepted above' : 'accepted below') +
        (d.hit.date ? ' on ' + d.hit.date : '') + ' against the ' +
        d.trendLabel + ' read · ' + vol + (d.follow ? ' · ' + d.follow.kind +
          (d.follow.date ? ' on ' + d.follow.date : '') + ' printed later' : '') + '</span>';
    }
    return '<span class="pill flat">no trend to reverse</span>' +
      '<span class="muted">' + (d.hit.dir === 'up' ? 'accepted above' : 'accepted below') +
      (d.hit.date ? ' on ' + d.hit.date : '') + ' · ' + vol + '</span>';
  }

  function renderHammers(m) {
    const host = $('#hammerList');
    const d = m.hammers;
    if (!host) return;
    $('#hammerCount').textContent = d.list.length +
      (d.resolved.reversed + d.resolved.failed ? ' · ' + d.resolved.reversed + ' held / ' + d.resolved.failed + ' failed' : '');
    if (!d.list.length) {
      host.innerHTML = '<p class="muted">No bar on this tape has a body under ' + U.round(d.bodyMax * 100, 0) +
        '% of its range with a shadow ' + U.round(d.shadowMin, 1) + '× that body' +
        (d.skipped ? ', or every print was quieter than ' + U.round(d.minRange, 2) + '× ATR' : '') +
        '. Widen the window, or loosen the thresholds in Settings.</p>';
      return;
    }
    const show = d.list.slice().reverse().slice(0, 6);
    host.innerHTML = show.map(x =>
      '<div class="sig ' + (x.impl === 'bull' ? 'bull' : x.impl === 'bear' ? 'bear' : 'warn') + '" data-i="' + x.i + '">' +
      '<div class="sig-h">' + U.escapeHtml(x.label) + ' ' + trendPill(x) +
      (x.atEdge ? '<span class="pill info">at a swing</span>' : '') +
      '<time>' + U.fmtBarTime(x.t, m.series.granularity, m.series.timezone) + '</time></div>' +
      '<div class="doji-nums">' +
      '<div><span>Buy above</span><b>' + U.fmtPrice(x.buyAbove, m.dec) + '</b></div>' +
      '<div><span>Sell below</span><b>' + U.fmtPrice(x.sellBelow, m.dec) + '</b></div>' +
      '<div><span>Stop ' + (x.stopSide === 'short' ? '(short)' : '(long)') + '</span><b>' + U.fmtPrice(x.stop, m.dec) + '</b></div>' +
      '</div>' +
      '<div class="sig-b">' + U.escapeHtml(x.shapeNote) + ' · ' + U.escapeHtml(x.stopSrc) +
      (isFinite(x.riskPct) ? ' · risk ' + U.round(x.riskPct, 2) + '%' : '') +
      (isFinite(x.rr) ? ' · ' + U.round(x.rr, 2) + 'R to ' + U.fmtPrice(x.target, m.dec) : '') + '</div>' +
      bookLine(x, m) +
      '<div class="sig-m"><span>' + hammerStatusTxt(x, m) + '</span><span>' + x.ago + ' bars ago</span>' +
      '<span>ATR ' + U.fmtPrice(x.atr, m.dec) + '</span><span>range ' + U.round(x.rangeAtr, 2) + '× ATR</span>' +
      '<span>RVOL ' + rvolTxt(x.rvol) + '</span></div></div>'
    ).join('');
    $$('#hammerList .sig').forEach(el => U.on(el, 'click', () => focusBar(+el.dataset.i)));
  }

  function renderHammerTable(m) {
    const table = $('#hammerTable');
    if (!table) return;
    const cols = ['Bar', 'Print', 'Trend', 'Shadow', 'Bar high', 'Bar low', 'Buy above', 'Sell below', 'Stop', 'Risk %', 'R:R', 'RVOL', 'Class book', 'Outcome'];
    table.querySelector('thead').innerHTML = '<tr>' + cols.map(c => '<th>' + c + '</th>').join('') + '</tr>';
    const list = m.hammers.list.slice().reverse().slice(0, 40);
    if (!list.length) {
      table.querySelector('tbody').innerHTML = '<tr><td colspan="' + cols.length +
        '" class="muted">No bar passes the hammer shape test on this tape.</td></tr>';
      return;
    }
    table.querySelector('tbody').innerHTML = list.map(x => {
      const on = x.hit && x.hit.date ? ' on ' + x.hit.date : '';
      const outcome = !x.hit ? (x.closed ? 'armed — neither side taken' : 'forming bar')
        : x.outcome === 'reversed' ? 'reversal held · ' + (x.hit.confirmed ? 'volume-accepted' : 'quiet close-through') + on
          : x.outcome === 'failed' ? 'failed — resolved against the ' + x.trendLabel + on
            : 'no trend to reverse' + (x.hit.date ? ' · accepted on ' + x.hit.date : '');
      return '<tr data-i="' + x.i + '"><td>' + U.fmtBarTime(x.t, m.series.granularity, m.series.timezone) + '</td>' +
        '<td>' + U.escapeHtml(x.label) + (x.atEdge ? ' <span class="pill info">edge</span>' : '') + '</td>' +
        '<td>' + trendPill(x) + '</td>' +
        '<td class="num">' + (x.family === 'lower' ? 'lower' : 'upper') + ' ' + U.round(x.shadowBody, 1) + '×</td>' +
        '<td class="num">' + U.fmtPrice(x.h, m.dec) + '</td><td class="num">' + U.fmtPrice(x.l, m.dec) + '</td>' +
        '<td class="num up">' + U.fmtPrice(x.buyAbove, m.dec) + '</td>' +
        '<td class="num down">' + U.fmtPrice(x.sellBelow, m.dec) + '</td>' +
        '<td class="num">' + U.fmtPrice(x.stop, m.dec) + '</td>' +
        '<td class="num">' + (isFinite(x.riskPct) ? U.round(x.riskPct, 2) + '%' : '—') + '</td>' +
        '<td class="num">' + (isFinite(x.rr) ? U.round(x.rr, 2) : '—') + '</td>' +
        '<td class="num">' + rvolTxt(x.rvol) + '</td>' +
        '<td class="muted" style="white-space:normal">' + U.escapeHtml(bookCellTxt(x, m)) + '</td>' +
        '<td class="muted" style="white-space:normal">' + U.escapeHtml(outcome) + ' · ' + U.escapeHtml(x.stopSrc) + '</td></tr>';
    }).join('');
    $$('#hammerTable tbody tr').forEach(tr => { if (tr.dataset.i) U.on(tr, 'click', () => focusBar(+tr.dataset.i)); });
  }

  function renderLevels(m) {
    const rows = m.readouts.map(r =>
      '<tr><td>' + U.escapeHtml(r.k) + '</td><td>' + U.escapeHtml(r.v) + '</td></tr>' +
      (r.note ? '<tr><td></td><td class="muted" style="font-family:var(--sans);font-size:10.5px">' + U.escapeHtml(r.note) + '</td></tr>' : '')
    ).join('');
    $('#levelTable').querySelector('tbody').innerHTML = rows;
  }

  function renderSwingTable(m) {
    const cols = ['Label', 'Side', 'Price', 'Bar', 'RVOL', 'Close accept', 'Weight'];
    const list = m.swings.slice().filter(s => s.rel).reverse().slice(0, 40);
    $('#swingTable').querySelector('thead').innerHTML = '<tr>' + cols.map(c => '<th>' + c + '</th>').join('') + '</tr>';
    $('#swingTable').querySelector('tbody').innerHTML = list.map(s => {
      const cls = s.rel === 'HH' || s.rel === 'HL' ? 'up' : s.rel === 'LH' || s.rel === 'LL' ? 'down' : s.rel[0] === 'E' ? 'warn' : 'flat';
      return '<tr data-i="' + s.i + '"><td><span class="pill ' + cls + '">' + s.rel + '</span></td>' +
        '<td>' + s.side + '</td><td class="num">' + U.fmtPrice(s.price, m.dec) + '</td>' +
        '<td>' + U.fmtBarTime(s.t, m.series.granularity, m.series.timezone) + '</td>' +
        '<td class="num">' + rvolTxt(s.rvol) + '</td>' +
        '<td class="num">' + U.round(100 * s.quality, 0) + '%</td>' +
        '<td class="num">' + (s.closeBacked ? '<span class="pill up">close</span>' : '<span class="pill flat">wick</span>') + ' ' + U.round(s.strength, 2) + '</td></tr>';
    }).join('');
    $$('#swingTable tbody tr').forEach(tr => U.on(tr, 'click', () => focusBar(+tr.dataset.i)));
  }

  function eventLabel(ev) {
    if (ev.failed) return 'Failed break';
    if (ev.pending) return 'Level under test';
    return (ev.dir === 'up' ? 'High taken' : 'Low taken') + (ev.confirmed ? ' — confirmed' : ' — unconfirmed');
  }

  function renderEventTable(m) {
    const cols = ['Bar', 'Event', 'Level', 'Close', 'RVOL', 'Sustain', 'Status', 'Why'];
    $('#eventTable').querySelector('thead').innerHTML = '<tr>' + cols.map(c => '<th>' + c + '</th>').join('') + '</tr>';
    const list = m.events.slice().reverse().slice(0, 60);
    $('#eventTable').querySelector('tbody').innerHTML = list.map(ev => {
      const status = ev.confirmed ? '<span class="pill up">signal</span>' : ev.failed ? '<span class="pill warn">trap</span>' : '<span class="pill flat">watch</span>';
      return '<tr data-i="' + ev.i + '"><td>' + U.fmtBarTime(ev.t, m.series.granularity, m.series.timezone) + '</td>' +
        '<td>' + eventLabel(ev) + '</td><td class="num">' + U.fmtPrice(ev.level, m.dec) + '</td>' +
        '<td class="num">' + U.fmtPrice(ev.price, m.dec) + '</td>' +
        '<td class="num">' + (isFinite(ev.rvol) ? U.round(ev.rvol, 2) + '×' : '—') + '</td>' +
        '<td class="num">' + ev.sustain + '</td><td>' + status + '</td>' +
        '<td class="muted" style="white-space:normal">' + U.escapeHtml(ev.reasons.join('; ') || (ev.confirmed ? 'volume + acceptance + sustain' : '')) + '</td></tr>';
    }).join('') || '<tr><td colspan="8" class="muted">No level events in this window.</td></tr>';
    $$('#eventTable tbody tr').forEach(tr => { if (tr.dataset.i) U.on(tr, 'click', () => focusBar(+tr.dataset.i)); });
  }

  function renderQuality(m) {
    const host = $('#qualityNotes');
    const notes = m.quality.slice();
    if (m.series.resolvedFrom) notes.unshift({ lvl: 'info', txt: m.series.resolvedFrom + ' carries no series on this feed; loaded as ' + m.series.symbol + ' instead. That mapping is cached, so later polls ask it directly.' });
    if (m.cfg.requireVolume) notes.push({ lvl: 'info', txt: 'Strict mode ON: unconfirmed breaks are never promoted to signals.' });
    if (S.demo) notes.unshift({ lvl: 'warn', txt: 'Synthetic demo tape — structure logic is real, prices are not.' });
    if (S.manual) notes.unshift({ lvl: 'info', txt: 'Manual OHLCV in use. Live polling is off until a timeline chip is picked.' });
    if (S.replay) notes.unshift({ lvl: 'info', txt: 'Bar replay stops at ' + U.fmtBarTime(m.bars[m.bars.length - 1].t, m.series.granularity, m.series.timezone) + ' — swings, trend labels and the verdict are computed from that truncated tape, i.e. from what was knowable then.' });
    host.innerHTML = notes.map(x => '<li class="' + (x.lvl === 'warn' ? 'warn' : '') + '">' + U.escapeHtml(x.txt) + '</li>').join('') || '<li class="muted">Feed clean.</li>';
  }

  function buildHelpNote() {
    $('#axisNote').innerHTML =
      '<b>Read:</b> filled triangle = close-backed swing (drives the trend label) · hollow = wick-only probe (level, never a trend leg) · ' +
      'filled arrow = volume-confirmed acceptance · outline + <code>?</code> = unconfirmed break, observation only · dashed amber = level under test · ' +
      'dotted grey = VWAP · amber dotted = POC · dashed box = bar still forming. ' +
      '<b>Studies</b> are descriptive: an MA or an oscillator never overrides the structure gate, and warm-up bars are left blank rather than faked. ' +
      'Fibonacci is measured across the two newest confirmed swings. Replay re-runs the whole engine on a truncated tape. ' +
      '<b>Quote tick:</b> the last price is re-read on its own fast clock and repaints the forming bar; the verdict, signals and score only move when the full tape is re-read, so a tick can move the price but never mint a signal. ' +
      '<b>Doji:</b> a bar whose body is under ' + U.round(S.cfg.dojiBody * 100, 0) + '% of its own range gets three numbers — buy above its high, sell below its low, both padded by the break margin, and a stop at the nearer of its own extreme or the closest confirmed swing. ' +
      'Each print is labelled with the structure the engine knew <i>at that bar</i>, so an uptrend doji and a downtrend doji never share a plan; a doji is indecision, and only a later close beyond the level with volume makes it a signal. ' +
      '<b>Hammer family:</b> one shape test — body under ' + U.round(S.cfg.hammerBody * 100, 0) + '% of the range, dominant shadow at least ' + U.round(S.cfg.hammerShadow, 1) + '× the body, far shadow no bigger than the body — and the <i>trend at that bar</i> names it: lower shadow in a decline is a hammer, in a rise a hanging man; upper shadow in a decline an inverted hammer, in a rise a shooting star. A body-less bar stays in the doji book, so nothing is priced twice. Every print keeps its verdict: <b>reversed</b> only when a later bar closes beyond the level with volume, <b>failed</b> when it resolves against the trend it was trading in, and follow-through needs a confirmed higher low (bullish) or lower high (bearish) after the bar. ' +
      '<b>Market row:</b> a chip loads that index\'s own tape, and the same names work typed in the box — NIFTY, SENSEX, BANKNIFTY, SPX — each reaching its series before any scrip guess is tried.';
  }

  /* ------------------------------------------------------------------ misc ui */
  function focusBar(i) {
    SD.Chart.setHover(i);
    S.hoverI = i;
    S.mouseY = undefined;
    draw();
    const m = S.model;
    U.toast('Bar ' + U.fmtBarTime(m.bars[i].t, m.series.granularity, m.series.timezone) + ' · C ' + U.fmtPrice(m.bars[i].c, m.dec) +
      ' · RVOL ' + rvolTxt(rvolAt(m, i)), '', 5000);
  }

  function showVeil(on, txt) {
    $('#loadingVeil').hidden = !on;
    if (on && txt) $('#loadingTxt').textContent = txt;
  }

  function setStatus(t) { $('#statusText').textContent = t; $('#feedText').textContent = 'feed: ' + (S.series ? S.series.via : '—'); }

  function shortErr(e) {
    const m = String(e && e.message || e);
    return m.length > 160 ? m.slice(0, 160) + '…' : m;
  }

  // Indices and thin venues report near-zero volume; '0.00×' reads as a bug, so show it honestly.
  function rvolTxt(v) {
    if (!isFinite(v) || v <= 0) return '—';
    if (v < 0.01) return '<0.01×';
    return U.round(v, 2) + '×';
  }

  function bookCsv(d) {
    const b = d.book;
    return {
      book_verdict: b.verdict, book_tradeable: b.tradeable ? 'YES' : 'no', book_side: b.side || '',
      book_entry: isFinite(b.entry) ? U.round(b.entry, 6) : '',
      book_stop: isFinite(b.stop) ? U.round(b.stop, 6) : '',
      book_target: isFinite(b.target) ? U.round(b.target, 6) : '',
      book_stop_cost_pct: isFinite(b.cost) ? U.round(b.cost, 3) : '',
      book_target_gain_pct: isFinite(b.gainPct) ? U.round(b.gainPct, 3) : '',
      book_run_in_pct: isFinite(b.runIn) ? U.round(b.runIn, 3) : '',
      book_run_in_bars: b.back, book_run_in_needed_pct: b.runInNeed, book_stop_budget_pct: b.stopCap,
      book_open_close_pct: isFinite(b.ocPct) ? U.round(b.ocPct, 4) : '',
      book_failed_gates: b.reasons.join(' | '),
      book_next_candle: b.follow.filled ? 'filled +' + b.follow.filled : b.follow.outcome,
      book_next_candle_date: b.follow.date || '',
      book_result: b.follow.outcome + (b.follow.bars ? ' after ' + b.follow.bars + ' bar(s)' : '')
    };
  }

  function exportAs(kind) {
    if (!S.model) return;
    const m = S.model;
    if (kind === 'doji-csv') {
      const rows = m.dojis.list.map(d => Object.assign({
        symbol: m.series.symbol, interval: m.series.granularity,
        bar_utc: new Date(d.t).toISOString(), bar_date: d.date || '', type: d.label, trend: d.trendLabel, structure: d.state,
        doji_high: U.round(d.h, 6), doji_low: U.round(d.l, 6),
        buy_above: U.round(d.buyAbove, 6), sell_below: U.round(d.sellBelow, 6),
        stop: isFinite(d.stop) ? U.round(d.stop, 6) : '', stop_source: d.stopSrc,
        risk_pct: isFinite(d.riskPct) ? U.round(d.riskPct, 3) : '',
        rvol: isFinite(d.rvol) ? U.round(d.rvol, 3) : '',
        status: d.hit ? (d.hit.dir + '_accepted' + (d.hit.confirmed ? '_confirmed' : '_quiet')) : (d.closed ? 'armed' : 'forming'),
        status_bar_date: d.hit ? (d.hit.date || '') : ''
      }, bookCsv(d)));
      if (!rows.length) { U.toast('No doji passes the test on this tape.', 'warn'); return; }
      U.download(m.series.symbol.replace(/[^\w.]/g, '-') + '_dojis.csv', U.toCsv(rows), 'text/csv');
    } else if (kind === 'hammer-csv') {
      const rows = m.hammers.list.map(d => Object.assign({
        symbol: m.series.symbol, interval: m.series.granularity,
        bar_utc: new Date(d.t).toISOString(), bar_date: d.date || '', print: d.label, shadow: d.family, trend: d.trendLabel, structure: d.state,
        implication: d.impl, shadow_body: U.round(d.shadowBody, 3), far_shadow_body: U.round(d.farShadow / d.body, 3),
        bar_high: U.round(d.h, 6), bar_low: U.round(d.l, 6),
        buy_above: U.round(d.buyAbove, 6), sell_below: U.round(d.sellBelow, 6),
        stop: isFinite(d.stop) ? U.round(d.stop, 6) : '', stop_source: d.stopSrc,
        risk_pct: isFinite(d.riskPct) ? U.round(d.riskPct, 3) : '',
        at_edge: d.atEdge ? 'YES' : 'no', rvol: isFinite(d.rvol) ? U.round(d.rvol, 3) : '',
        outcome: d.outcome, status: d.hit ? (d.hit.dir + '_accepted' + (d.hit.confirmed ? '_confirmed' : '_quiet')) : (d.closed ? 'armed' : 'forming'),
        status_bar_date: d.hit ? (d.hit.date || '') : '',
        follow_through: d.follow ? (d.follow.kind + ' @ ' + U.round(d.follow.price, 6) + (d.follow.date ? ' on ' + d.follow.date : '')) : ''
      }, bookCsv(d)));
      if (!rows.length) { U.toast('No hammer passes the shape test on this tape.', 'warn'); return; }
      U.download(m.series.symbol.replace(/[^\w.]/g, '-') + '_hammers.csv', U.toCsv(rows), 'text/csv');
    } else if (kind === 'events-csv') {
      const rows = m.events.map(ev => ({
        symbol: m.series.symbol, interval: m.series.granularity,
        bar_utc: new Date(ev.t).toISOString(), event: eventLabel(ev), side: ev.side,
        level: U.round(ev.level, 6), close: U.round(ev.price, 6),
        rvol: isFinite(ev.rvol) ? U.round(ev.rvol, 3) : '', sustain: ev.sustain,
        confirmed: ev.confirmed ? 'YES' : 'no', reasons: ev.reasons.join(' | ')
      }));
      if (!rows.length) { U.toast('No events to export.', 'warn'); return; }
      U.download(m.series.symbol.replace(/[^\w.]/g, '-') + '_events.csv', U.toCsv(rows), 'text/csv');
    } else if (kind === 'draw-csv') {
      if (!SD.Draw.count()) { U.toast('No drawings on this tape.', 'warn'); return; }
      U.download(m.series.symbol.replace(/[^\w.]/g, '-') + '_drawings.csv', SD.Draw.csv(), 'text/csv');
    } else if (kind === 'sim-csv') {
      if (!SD.Sim.count()) { U.toast('No trades on this tape yet.', 'warn'); return; }
      U.download(m.series.symbol.replace(/[^\w.]/g, '-') + '_trades.csv', SD.Sim.csv(), 'text/csv');
    } else if (kind === 'sim-json') {
      if (!SD.Sim.count()) { U.toast('No trades on this tape yet.', 'warn'); return; }
      U.download(m.series.symbol.replace(/[^\w.]/g, '-') + '_trades.json', SD.Sim.exportJson(), 'application/json');
    } else {
      const snap = {
        generated_utc: new Date().toISOString(),
        symbol: m.series.symbol, exchange: m.series.exchange, currency: m.series.currency,
        timezone: m.series.timezone, interval: m.series.granularity, timeline: S.timeline.label,
        bars: m.bars.length, settings: S.cfg,
        structure: {
          state: m.structure.state, title: m.structure.title, bullScore: m.structure.bullScore,
          lastConfirmedHigh: m.structure.lastHigh ? { price: m.structure.lastHigh.price, bar_utc: new Date(m.structure.lastHigh.t).toISOString() } : null,
          lastConfirmedLow: m.structure.lastLow ? { price: m.structure.lastLow.price, bar_utc: new Date(m.structure.lastLow.t).toISOString() } : null,
          trendlines: {
            highs: m.trend.high ? trendOut(m.trend.high) : null,
            lows: m.trend.low ? trendOut(m.trend.low) : null
          },
          divergence: m.divergence
        },
        signals: m.signals.map(s => ({ bar_utc: new Date(s.t).toISOString(), dir: s.dir, level: s.level, entry: s.entry, stop: s.stop, t1: s.t1, t2: s.t2, rvol: s.rvol, rr: s.rr })),
        unconfirmed: m.watch.map(e => ({ bar_utc: new Date(e.t).toISOString(), dir: e.dir, level: e.level, reasons: e.reasons })),
        dojis: {
          thresholds: { bodyRatio: m.dojis.bodyMax, minRangeAtr: m.dojis.minRange, breakMarginAtr: m.dojis.margin },
          counts: m.dojis.counts, skippedQuiet: m.dojis.skipped,
          armed: m.dojis.armed ? dojiOut(m.dojis.armed) : null,
          list: m.dojis.list.map(dojiOut)
        },
        hammers: {
          thresholds: { bodyRatio: m.hammers.bodyMax, shadowToBody: m.hammers.shadowMin, minRangeAtr: m.hammers.minRange, breakMarginAtr: m.hammers.margin },
          counts: m.hammers.counts, resolved: m.hammers.resolved, skippedQuiet: m.hammers.skipped,
          armed: m.hammers.armed ? hammerOut(m.hammers.armed) : null,
          reversal: m.hammers.reversal ? hammerOut(m.hammers.reversal) : null,
          list: m.hammers.list.map(hammerOut)
        },
        readouts: m.readouts,
        /* The user's own shapes travel with the analysis: anchors are (bar, price), so a drawing
           exported here re-lands on the same candles whoever opens it. */
        drawings: SD.Draw.list(),
        /* A replayed book belongs in the same export as the structure that produced it: this is the
           evidence a lecture claims, so it should travel with the tape it came from. */
        simulator: {
          stats: SD.Sim.stats(),
          position: SD.Sim.position(),
          trades: SD.Sim.trades()
        }
      };
      U.download(m.series.symbol.replace(/[^\w.]/g, '-') + '_structure.json', JSON.stringify(snap, null, 2), 'application/json');
    }
    U.toast('Export written.', 'ok');

    function trendOut(t) {
      return {
        side: t.side, anchors: t.anchors, r2: U.round(t.fit, 3),
        slope_price_per_bar: U.round(t.slope, 6),
        slope_atr_per_bar: isFinite(t.slopeAtr) ? U.round(t.slopeAtr, 4) : null,
        value_at_last_bar: U.round(t.atLast, 6)
      };
    }

    function dojiOut(d) {
      return {
        bar_utc: new Date(d.t).toISOString(), type: d.label, trend: d.trendLabel, structure: d.state,
        high: U.round(d.h, 6), low: U.round(d.l, 6), close: U.round(d.c, 6),
        buy_above: U.round(d.buyAbove, 6), sell_below: U.round(d.sellBelow, 6),
        stop: isFinite(d.stop) ? U.round(d.stop, 6) : null, stop_side: d.stopSide, stop_source: d.stopSrc,
        long_stop: isFinite(d.longStop) ? U.round(d.longStop, 6) : null,
        short_stop: isFinite(d.shortStop) ? U.round(d.shortStop, 6) : null,
        risk_pct: isFinite(d.riskPct) ? U.round(d.riskPct, 3) : null,
        r_to_target: isFinite(d.rr) ? U.round(d.rr, 3) : null,
        bars_ago: d.ago,
        class_book: { verdict: d.book.verdict, tradeable: d.book.tradeable, side: d.book.side,
          side_from: d.book.sideSrc, entry: isFinite(d.book.entry) ? U.round(d.book.entry, 6) : null,
          stop: isFinite(d.book.stop) ? U.round(d.book.stop, 6) : null,
          target: isFinite(d.book.target) ? U.round(d.book.target, 6) : null,
          cost_pct: isFinite(d.book.cost) ? U.round(d.book.cost, 3) : null,
          gain_pct: isFinite(d.book.gainPct) ? U.round(d.book.gainPct, 3) : null,
          run_in_pct: isFinite(d.book.runIn) ? U.round(d.book.runIn, 3) : null, run_in_bars: d.book.back,
          run_in_needed: d.book.runInNeed, stop_budget_pct: d.book.stopCap,
          open_close_pct: isFinite(d.book.ocPct) ? U.round(d.book.ocPct, 4) : null,
          failed_gates: d.book.reasons,
          gates: d.book.gates.map(x => ({ k: x.k, res: x.res, txt: x.txt })),
          follow: { filled_bars: d.book.follow.filled, outcome: d.book.follow.outcome,
            bars_after_fill: d.book.follow.bars, best_pct: isFinite(d.book.follow.best) ? U.round(d.book.follow.best, 3) : null,
            worst_pct: isFinite(d.book.follow.worst) ? U.round(d.book.follow.worst, 3) : null,
            close_after_hold_pct: isFinite(d.book.follow.gain5) ? U.round(d.book.follow.gain5, 3) : null } },
        accepted: d.hit ? { bar_utc: new Date(d.hit.t).toISOString(), dir: d.hit.dir, holds: d.hit.held,
          rvol: isFinite(d.hit.rvol) ? U.round(d.hit.rvol, 3) : null, confirmed: d.hit.confirmed } : null
      };
    }
    function hammerOut(d) {
      const o = dojiOut(d);
      o.print = d.label; o.shadow_side = d.family; o.implication = d.impl;
      o.shadow_to_body = U.round(d.shadowBody, 3);
      o.far_shadow_to_body = U.round(d.farShadow / d.body, 3);
      o.at_edge = d.atEdge; o.edge_level = isFinite(d.edge) ? U.round(d.edge, 6) : null;
      o.outcome = d.outcome;
      o.follow_through = d.follow ? { bar_utc: new Date(d.follow.t).toISOString(), kind: d.follow.kind,
        price: U.round(d.follow.price, 6) } : null;
      return o;
    }
  }

  function copyTable(kind) {
    const table = kind === 'swings' ? $('#swingTable') : kind === 'dojis' ? $('#dojiTable')
      : kind === 'hammers' ? $('#hammerTable') : kind === 'drawings' ? $('#drawTable')
        : kind === 'trades' ? $('#simTable') : $('#eventTable');
    const txt = Array.from(table.querySelectorAll('tr')).map(tr =>
      Array.from(tr.children).map(td => td.textContent.trim()).join('\t')
    ).join('\n');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(() => U.toast('Copied to clipboard.', 'ok'), () => U.toast('Clipboard blocked by the browser.', 'err'));
    } else {
      U.toast('Clipboard API unavailable over file://.', 'warn');
    }
  }

  return boot;
})();
