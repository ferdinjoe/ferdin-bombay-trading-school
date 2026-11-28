/* Structure Desk — market data access.
   Public no-key quote endpoint (Yahoo v8 chart) reached through a CORS-proxy failover chain,
   plus manual CSV override so the desk never goes dark when a feed is rate-limited. */
SD.Data = (function () {
  'use strict';

  /* ---------------------------------------------------------------- venues
     Exchange is inferred from the ticker suffix/prefix so one input covers NSE, BSE,
     US listings and the major global venues. Session clocks drive "is this bar closed?". */
  const VENUES = {
    NS:  { name: 'NSE India',        tz: 'Asia/Kolkata',     cur: 'INR', sessions: [[555, 930]],   tag: 'in' },
    BO:  { name: 'BSE India',        tz: 'Asia/Kolkata',     cur: 'INR', sessions: [[555, 930]],   tag: 'in' },
    DEFAULT_US: { name: 'US equities', tz: 'America/New_York', cur: 'USD', sessions: [[570, 960]], prePost: true, tag: 'us' },
    L:   { name: 'London SE',        tz: 'Europe/London',    cur: 'GBP', sessions: [[480, 990]],   tag: 'eu' },
    DE:  { name: 'Xetra Frankfurt',  tz: 'Europe/Berlin',    cur: 'EUR', sessions: [[540, 1050]],  tag: 'eu' },
    MU:  { name: 'Tradegate',        tz: 'Europe/Berlin',    cur: 'EUR', sessions: [[510, 1230]],  tag: 'eu' },
    PA:  { name: 'Euronext Paris',   tz: 'Europe/Paris',     cur: 'EUR', sessions: [[540, 1020]],  tag: 'eu' },
    AS:  { name: 'Euronext Amsterdam', tz: 'Europe/Amsterdam', cur: 'EUR', sessions: [[540, 1020]], tag: 'eu' },
    MI:  { name: 'Borsa Milano',     tz: 'Europe/Rome',      cur: 'EUR', sessions: [[540, 960]],   tag: 'eu' },
    MC:  { name: 'BME Madrid',       tz: 'Europe/Madrid',    cur: 'EUR', sessions: [[540, 990]],   tag: 'eu' },
    SW:  { name: 'SIX Switzerland',  tz: 'Europe/Zurich',    cur: 'CHF', sessions: [[540, 1170]],  tag: 'eu' },
    HE:  { name: 'Helsinki',         tz: 'Europe/Helsinki',  cur: 'EUR', sessions: [[600, 1020]],  tag: 'eu' },
    ST:  { name: 'Stockholm',        tz: 'Europe/Stockholm', cur: 'SEK', sessions: [[540, 1020]],  tag: 'eu' },
    OL:  { name: 'Oslo',             tz: 'Europe/Oslo',      cur: 'NOK', sessions: [[540, 1020]],  tag: 'eu' },
    CO:  { name: 'Copenhagen',       tz: 'Europe/Copenhagen',cur: 'DKK', sessions: [[540, 1020]],  tag: 'eu' },
    TB:  { name: 'Borsa Istanbul',   tz: 'Europe/Istanbul',  cur: 'TRY', sessions: [[570, 1080]],  tag: 'eu' },
    TA:  { name: 'Tel Aviv',         tz: 'Asia/Jerusalem',   cur: 'ILS', sessions: [[600, 930]],   tag: 'me' },
    SI:  { name: 'Singapore (SGX)',  tz: 'Asia/Singapore',   cur: 'SGD', sessions: [[540, 750], [825, 1035]], tag: 'as' },
    HK:  { name: 'HKEX',             tz: 'Asia/Hong_Kong',   cur: 'HKD', sessions: [[570, 720], [780, 960]], tag: 'as' },
    T:   { name: 'Tokyo (TSE)',      tz: 'Asia/Tokyo',       cur: 'JPY', sessions: [[540, 690], [750, 900]], tag: 'as' },
    KS:  { name: 'KRX Korea',        tz: 'Asia/Seoul',       cur: 'KRW', sessions: [[540, 930]],   tag: 'as' },
    SS:  { name: 'Shanghai',         tz: 'Asia/Shanghai',    cur: 'CNY', sessions: [[555, 690], [780, 900]], tag: 'as' },
    SZ:  { name: 'Shenzhen',         tz: 'Asia/Shanghai',    cur: 'CNY', sessions: [[555, 690], [780, 900]], tag: 'as' },
    JK:  { name: 'IDX Jakarta',      tz: 'Asia/Jakarta',     cur: 'IDR', sessions: [[510, 720]],   tag: 'as' },
    BK:  { name: 'SET Bangkok',      tz: 'Asia/Bangkok',     cur: 'THB', sessions: [[600, 750], [870, 990]], tag: 'as' },
    KL:  { name: 'Bursa Malaysia',   tz: 'Asia/Kuala_Lumpur',cur: 'MYR', sessions: [[540, 720], [855, 1110]], tag: 'as' },
    AX:  { name: 'ASX Sydney',       tz: 'Australia/Sydney', cur: 'AUD', sessions: [[600, 960]],   tag: 'oc' },
    NZ:  { name: 'NZX',              tz: 'Pacific/Auckland', cur: 'NZD', sessions: [[600, 960]],   tag: 'oc' },
    SA:  { name: 'B3 São Paulo',     tz: 'America/Sao_Paulo',cur: 'BRL', sessions: [[570, 960]],   tag: 'am' },
    MX:  { name: 'BMV Mexico',       tz: 'America/Mexico_City', cur: 'MXN', sessions: [[545, 1055]], tag: 'am' },
    TO:  { name: 'Toronto',          tz: 'America/Toronto',  cur: 'CAD', sessions: [[570, 960]],   tag: 'na' },
    VN:  { name: 'HOSE',             tz: 'Asia/Ho_Chi_Minh', cur: 'VND', sessions: [[510, 660], [780, 900]], tag: 'as' },
    PH:  { name: 'Philippine SE',    tz: 'Asia/Manila',      cur: 'PHP', sessions: [[540, 960]],   tag: 'as' }
  };

  /* `alias` is every other spelling a trader uses for the same series — Yahoo stores BANKNIFTY as
     ^NSEBANK and SPX as ^GSPC, so without a table the desk would 404 through scrip guesses while the
     chart the class actually needs sits one caret away. Only names answered by the feed are here. */
  const INDEX_VENUES = {
    NSEI: { name: 'NIFTY 50', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY', 'CNX NIFTY'] },
    BSESN: { name: 'SENSEX', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['SENSEX', 'BSENSEX', 'BSE 30', 'BSE SENSEX'] },
    NIFTYNXT50: { name: 'NIFTY NEXT 50', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY NEXT 50', 'NEXT 50'] },
    MIDCPNIFTY: { name: 'NIFTY Midcap', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY MIDCAP'] },
    INDIAVIX: { name: 'INDIA VIX', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['INDIA VIX'] },
    'S&PX': { name: 'S&P CNX', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['S&P CNX'] },
    /* Sectoral + broad NSE indices. Each entry here was confirmed live against the quote
       endpoint on 2026-10-26; anything not listed is labelled "Global index" and will 404. */
    NSEBANK: { name: 'NIFTY BANK', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['BANKNIFTY', 'BANK NIFTY', 'NIFTY BANK'] },
    CNXIT: { name: 'NIFTY IT', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY IT'] },
    CNXAUTO: { name: 'NIFTY AUTO', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY AUTO'] },
    CNXFMCG: { name: 'NIFTY FMCG', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY FMCG'] },
    CNXPHARMA: { name: 'NIFTY PHARMA', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY PHARMA'] },
    CNXMETAL: { name: 'NIFTY METAL', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY METAL'] },
    CNXENERGY: { name: 'NIFTY ENERGY', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY ENERGY'] },
    CNXMEDIA: { name: 'NIFTY MEDIA', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY MEDIA'] },
    CNX100: { name: 'NIFTY 100', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY 100'] },
    NSEMDCP50: { name: 'NIFTY Midcap 50', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['NIFTY MIDCAP 50', 'MIDCAP 50'] },
    STI: { name: 'Straits Times Index', tz: 'Asia/Singapore', cur: 'SGD', sessions: [[540, 750], [825, 1035]], tag: 'as',
      alias: ['STI', 'Straits Times'] },
    GSPC: { name: 'S&P 500', tz: 'America/New_York', cur: 'USD', sessions: [[510, 960]], tag: 'us',
      alias: ['SPX', 'S&P 500'] },
    IXIC: { name: 'Nasdaq Composite', tz: 'America/New_York', cur: 'USD', sessions: [[510, 960]], tag: 'us',
      alias: ['NASDAQ', 'NASCOM', 'NASDAQ COMPOSITE'] },
    NDX: { name: 'Nasdaq 100', tz: 'America/New_York', cur: 'USD', sessions: [[510, 960]], tag: 'us',
      alias: ['NASDAQ 100', 'NAS100'] },
    DJI: { name: 'Dow Jones', tz: 'America/New_York', cur: 'USD', sessions: [[570, 960]], tag: 'us',
      /* No bare "DOW" — that is Dow Inc., a listed equity, and the desk must not steal it. */
      alias: ['DOW JONES', 'DJIA', 'DOW 30'] },
    RUT: { name: 'Russell 2000', tz: 'America/New_York', cur: 'USD', sessions: [[570, 960]], tag: 'us',
      alias: ['RUSSELL', 'RUSSELL 2000'] },
    VIX: { name: 'CBOE VIX', tz: 'America/Chicago', cur: 'USD', sessions: [[510, 960]], tag: 'us',
      alias: ['CBOE VIX', 'FEAR GAUGE'] },
    FTSE: { name: 'FTSE 100', tz: 'Europe/London', cur: 'GBP', sessions: [[480, 990]], tag: 'eu',
      alias: ['FTSE 100', 'FOOTSE'] },
    STOXX50E: { name: 'EURO STOXX 50', tz: 'Europe/Paris', cur: 'EUR', sessions: [[540, 1020]], tag: 'eu',
      alias: ['EURO STOXX 50', 'STOXX 50'] },
    N225: { name: 'Nikkei 225', tz: 'Asia/Tokyo', cur: 'JPY', sessions: [[540, 690], [750, 900]], tag: 'as',
      alias: ['NIKKEI', 'NIKKEI 225'] },
    HSI: { name: 'Hang Seng', tz: 'Asia/Hong_Kong', cur: 'HKD', sessions: [[570, 720], [780, 960]], tag: 'as',
      alias: ['HANG SENG', 'HSI'] },
    KOSPI: { name: 'KOSPI', tz: 'Asia/Seoul', cur: 'KRW', sessions: [[540, 930]], tag: 'as',
      alias: ['KOSPI'] },
    AS51: { name: 'ASX 200', tz: 'Australia/Sydney', cur: 'AUD', sessions: [[600, 960]], tag: 'oc',
      alias: ['ASX 200'] },
    '000300.SS': { name: 'CSI 300', tz: 'Asia/Shanghai', cur: 'CNY', sessions: [[555, 690], [780, 900]], tag: 'as',
      alias: ['CSI 300'] },
    STOI: { name: 'STOXX India', tz: 'Asia/Kolkata', cur: 'INR', sessions: [[555, 930]], tag: 'in',
      alias: ['STOXX INDIA'] }
  };

  /* Flat lookup: every alias and every display name, spaces and punctuation removed, so "NIFTY 50",
     "nifty50" and "NIFTY-50" all reach ^NSEI. First writer wins — NSEI is listed before the others
     because "NIFTY" alone means the 50, not the sectoral or the midcap. */
  const INDEX_ALIASES = (function () {
    const m = {};
    Object.keys(INDEX_VENUES).forEach(k => {
      const v = INDEX_VENUES[k];
      [v.name].concat(v.alias || []).forEach(a => {
        const flat = String(a).toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (flat && !m[flat]) m[flat] = '^' + k;
      });
    });
    return m;
  })();

  const INDIA_HINTS = /^(RELIANCE|TATA|INFY|HCLTECH|SBIN|HDFC|ICICIBANK|AXISBANK|ITC|LT|BHARTIARTL|ASIANPAINT|MARUTI|SUNPHARMA|TITAN|WIPRO|BAJFINANCE|ADANIENT|ZOMATO|PAYTM|DLF|JSWSTEEL|TATAMOTORS|NTPC|POWERGRID|ONGC|COALINDIA|HAL|BEL|IRCTC|VEDL|TATASTEEL|JINDALSTEL|HINDALCO|URBANCLAVE|PAGEIND|ZOMATO)/i;

  const INTERVAL_SECONDS = {
    '1m': 60, '2m': 120, '5m': 300, '15m': 900, '30m': 1800, '60m': 3600, '1h': 3600,
    '90m': 5400, '2h': 7200, '4h': 14400, '1d': 86400, '5d': 432000, '1wk': 604800,
    '1mo': 2592000, '3mo': 7776000
  };

  /* The desk's own server (tools/serve.js) exposes GET /proxy?url= for the Yahoo hosts only, so a
     page served from it never spends a shared public quota. Opened straight from file:// the same
     route is still reachable at the launcher's fixed port; with no server running the path fails
     like any dead relay and the chain moves on. In a Node harness there is no `location`, so the
     entry drops out and the chain below is exactly the old one. */
  function localRelay() {
    if (typeof location === 'undefined') return '';
    if (location.protocol === 'http:' || location.protocol === 'https:') return '/proxy?url={url}';
    if (location.protocol === 'file:') return 'http://127.0.0.1:8931/proxy?url={url}';
    return '';
  }

  /* The desk's own route goes in front of any public path, including a hand-typed proxy: same
     machine, no quota, and when the server is not running it fails in a millisecond. */
  function localFirst(list) {
    const local = localRelay();
    const rest = [].concat(list && list.length ? list : ['']);
    return (local ? [local] : []).concat(rest);
  }

  /* Free, key-less public CORS relays, kept as fallbacks. Verified live on 2026-10-26: r.jina.ai
     answers keyless; corsproxy.io now demands an API key (401) and allorigins/codetabs/cors.lol were
     down or rate-limited. They share one quota between every user on the internet, which is why the
     desk's own relay goes first. Direct is last: the quote endpoint sends no
     Access-Control-Allow-Origin, so a browser call to it always fails. */
  const PUBLIC_RELAYS = [
    'https://r.jina.ai/{url}',
    'https://api.allorigins.win/raw?url={url}',
    'https://api.codetabs.com/v1/proxy?quest={url}',
    'https://api.cors.lol/?url={url}',
    'https://thingproxy.freeboard.io/fetch/{url}',
    'https://corsproxy.io/?url={url}'
  ];

  const DEFAULT_PROXY_CHAIN = localFirst(PUBLIC_RELAYS.concat(['']));

  /* ---------------------------------------------------------------- symbols
     Yahoo has no way to tell from a bare name which Indian venue carries the scrip —
     CROPSTER exists only as CROPSTER.BO while RELIANCE is live on both .NS and .BO — so a
     bare name becomes an ordered candidate list and the loader tries them until one answers. */
  const EXCHANGE_TOKENS = { NSE: '.NS', NSEI: '.NS', NS: '.NS', BSE: '.BO', BO: '.BO', NYSE: '', NASDAQ: '' };
  const RES_TTL = 12 * 3600 * 1000;

  function isBareName(s) {
    return s[0] !== '^' && s.indexOf('.') < 0 && s.indexOf('-') < 0 && s.indexOf('=') < 0 && /^[A-Z0-9&]{2,10}$/.test(s);
  }

  function symbolCandidates(raw, cfg) {
    const s = normaliseSymbol(raw);
    if (!s) return [];
    // BSE script codes are numeric (500325); NSE never uses them, so BSE goes first.
    if (/^\d{5,6}$/.test(s)) return [s + '.BO', s + '.NS', s];
    /* A spoken index name is not a scrip guess: "NIFTY" means ^NSEI, and trying NIFTY.NS first
       would spend three relays and land on an unrelated equity if one ever took the name.
       Only a bare, unpunctuated word qualifies — a typed caret or suffix already says the venue. */
    if (isBareName(s)) {
      const ix = INDEX_ALIASES[s.replace(/[^A-Z0-9]/g, '')];
      if (ix) {
        const known = cachedResolution(s);
        // A resolution this machine already read beats a name match — it is evidence, not a guess.
        return (known ? [known, ix, s] : [ix, s]).filter((v, i, a) => a.indexOf(v) === i);
      }
    }
    if (!isBareName(s)) return [s];
    /* A bare name carries no venue, and Yahoo splits India across two suffixes with no rule that
       predicts either: CROPSTER lives on BSE only, RELIANCE is live on both, AAPL on neither. So try the
       ordered guesses and keep whichever answered — including the plain name, which is cached the
       same way, so a US ticker under an Indian home costs the extra 404s exactly once. */
    const indiaFirst = INDIA_HINTS.test(s) || (cfg && cfg.home === 'IN');
    const order = indiaFirst ? ['.NS', '.BO', ''] : ['', '.NS', '.BO'];
    const out = order.map(sfx => s + sfx);
    const cached = cachedResolution(s);
    if (cached) out.unshift(cached);
    return out.filter((v, i, a) => a.indexOf(v) === i);
  }

  function resCache() {
    const c = SD.U.store.get('symResolution', {});
    const now = Date.now();
    Object.keys(c).forEach(k => { if (!c[k] || !c[k].s || now - c[k].t > RES_TTL) delete c[k]; });
    return c;
  }
  function cachedResolution(raw) {
    const s = normaliseSymbol(raw);
    const hit = s && resCache()[s];
    return hit ? hit.s : null;
  }
  function rememberResolution(raw, resolved) {
    if (!raw || !resolved) return;
    const c = resCache();
    c[normaliseSymbol(raw)] = { s: resolved, t: Date.now() };
    SD.U.store.set('symResolution', c);
  }
  function forgetResolution(raw) {
    const c = resCache();
    delete c[normaliseSymbol(raw)];
    SD.U.store.set('symResolution', c);
  }
  function clearResolutions() { SD.U.store.set('symResolution', {}); }

  function orderedSymbols(raw, cfg) {
    return symbolCandidates(raw, cfg);
  }

  /* A dead relay and a missing scrip need opposite handling: the first must abort the whole
     poll, the second only disqualify the one candidate that answered 404. */
  function isNotFound(e) {
    return /404|not found|no bars returned|unrecognised payload|chart api v8|no data found|may be delisted|invalid symbol/i.test(String(e && e.message || e));
  }

  function normaliseSymbol(raw) {
    const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!s) return null;
    if (s.startsWith('^') || s.startsWith('=') || s.startsWith('USDINR') || s.indexOf('-') > 0) return s;
    // "NSE:RELIANCE", "RELIANCE:NSE", "CROPSTER:BO" — the exchange word can sit on either side
    const colon = s.split(':');
    if (colon.length === 2) {
      const head = EXCHANGE_TOKENS[colon[0]];
      const tail = EXCHANGE_TOKENS[colon[1]];
      if (head !== undefined) return colon[1] + head;
      if (tail !== undefined) return colon[0] + tail;
    }
    // ".NSE"/".BSE" are how brokers write it, ".NS"/".BO" is how Yahoo stores it
    return s.replace(/\.(NSE|BSE)$/, m => m === '.NSE' ? '.NS' : '.BO');
  }

  function venueFor(symbol) {
    if (!symbol) return { id: 'DEFAULT_US', meta: VENUES.DEFAULT_US, resolved: symbol };
    if (symbol[0] === '^') {
      const key = symbol.slice(1);
      const dot = symbol.lastIndexOf('.');
      const k2 = dot > 1 ? symbol.slice(1, dot) + symbol.slice(dot) : key;
      const hit = INDEX_VENUES[k2] || INDEX_VENUES[key];
      if (hit) return { id: key, meta: hit, resolved: symbol };
      // ^XYZ.DE etc
      const suf = symbol.split('.').pop();
      if (VENUES[suf]) return { id: suf, meta: VENUES[suf], resolved: symbol };
      return { id: 'GLOBAL', meta: { name: 'Global index', tz: 'UTC', cur: 'USD', sessions: [[0, 1440]], tag: 'ix' }, resolved: symbol };
    }
    const parts = symbol.split('.');
    if (parts.length > 1) {
      const suf = parts[parts.length - 1].toUpperCase();
      if (VENUES[suf]) return { id: suf, meta: VENUES[suf], resolved: symbol };
    }
    /* A name this table already knows is an index reads as that index before a quote ever confirms
       it, so the hint under the typing box says "NIFTY 50 · INR" instead of a US default. */
    if (isBareName(symbol)) {
      const ix = INDEX_ALIASES[symbol.replace(/[^A-Z0-9]/g, '')];
      if (ix) return venueFor(ix);
    }
    // Bare names are resolved by the candidate chain in fetchSeries, not guessed here.
    return { id: 'US', meta: VENUES.DEFAULT_US, resolved: symbol };
  }

  function describeSymbol(raw, cfg) {
    const n = normaliseSymbol(raw);
    const cached = cachedResolution(n);
    const v = venueFor(cached || n);
    const intraday = v.meta.cur + ' · ' + v.meta.name + ' · ' + v.meta.tz;
    const from = cached || (n !== v.resolved ? n : null);
    const parts = [v.meta.name, v.meta.tz, v.meta.cur];
    if (from && from !== v.resolved) parts.unshift(from + ' → ' + v.resolved);
    else if (cached) parts.unshift(v.resolved);
    return { symbol: v.resolved, venue: v.meta, hint: parts.join(' · '), cached: cached, candidates: symbolCandidates(n, cfg) };
  }

  function intervalSeconds(iv, bars) {
    if (bars && bars.length > 2) {
      // Trust the feed's own cadence over the requested label (weekly/monthly buckets vary).
      const deltas = [];
      for (let i = 1; i < Math.min(bars.length, 30); i++) deltas.push(bars[i].t - bars[i - 1].t);
      const med = SD.U.median(deltas) / 1000;
      if (isFinite(med) && med >= 30) return med;
    }
    return INTERVAL_SECONDS[iv] || 86400;
  }

  /* ---------------------------------------------------------------- relay walk
     The chain, the per-request budget and the JSON extraction are the same job whatever endpoint
     is behind the relay, so the fundamentals loader reuses this instead of re-implementing
     failover. `validator` decides whether a body is worth parsing — a relay that answers HTML for
     a JSON URL is a failed path, not a response. A validator returns `true` to accept a body or a
     message to record for that path, so each endpoint keeps its own wording in the attempt log. */

  /* A 429 from a shared relay does not clear in the next two seconds, and a relay that refused the
     last request will refuse this one too — but a scan asks for thirty names, so paying for either
     on every request is what turns one noisy neighbour into "indian stocks are not loading". A
     failed path rests while the others are tried. If every path is resting the chain runs anyway:
     reporting no data is worse than one more probe. */
  const COOL_MS = { rate: 90000, dead: 25000 };
  const cooling = new Map();

  function coolFor(msg) {
    if (/429|too many|rate.?limit/i.test(msg)) return COOL_MS.rate;
    /* A 404 from a relay template means the route is not there — a server started before the desk had
       a relay, or a proxy that never answered this shape. It will not start mid-scan, so rest it like
       a dead path and let the rest of the chain through. */
    if (/HTTP (404|405|501)/.test(msg)) return COOL_MS.dead;
    if (/timeout|abort|Failed to fetch|NetworkError|ECONN|ENOTFOUND|EAI_AGAIN|network/i.test(msg)) return COOL_MS.dead;
    return 0;                                  // a venue miss or an HTML page is not a dead relay
  }

  function resting(tpl, now) {
    const until = cooling.get(tpl);
    if (!until) return false;
    if (until > now) return true;
    cooling.delete(tpl);
    return false;
  }

  /* One 15 s timeout inside a 22 s budget means two slow relays eat the whole chain and the other
     five are never probed — that is the "3 of 7 paths failed" report. Each path gets its own cap
     plus a share of what is left, so a slow relay gives up early and the walk keeps moving. A path
     that answers quickly only takes what it needs, so a healthy desk never notices. */
  const MIN_PATH_MS = 1500;
  function pathTimeout(cfg, left, pathsLeft) {
    const share = Math.ceil(left / Math.max(1, Math.min(3, pathsLeft)));
    return Math.max(MIN_PATH_MS, Math.min(cfg.timeout || 8000, left, share));
  }

  /* Set when the desk's own server has no /proxy route — a process that started before the relay was
     added still serves the page, and every name then falls onto the throttled public list. The chain
     rests that route and stops naming it, so the one fact the reader needs would otherwise vanish from
     the report; it is kept for as long as the desk route has not answered.

     A 404 on the desk route does not prove that. It has two opposite meanings: the route is absent, or
     the route works and Yahoo 404'd this symbol through it. Both printed "no /proxy relay on this
     server", so one unreadable name accused a fixed server — and benched the fastest path for the rest
     of the book, which is how the same complaint came to sit on every holding in Trends. Ask the server
     instead of guessing: this desk answers a no-argument /proxy with 400 and a usage line, while a
     symbol's status. A route that refuses the connection outright is the same question answered the
     other way — nothing is listening, and the same command fixes that. A timeout is not: a busy
     machine must not lose its innocent relay. */
  let deskRouteMissing = false;
  let deskRouteAsked = null;                  // null until asked, then true (relay there) or false
  function deskProbeUrl() { return localRelay().replace(/\?url=\{url\}$/, ''); }

  async function probeDeskRoute() {
    const url = deskProbeUrl();
    if (!url) return false;                   // not served by this desk at all — nothing to accuse
    if (deskRouteAsked !== null) return deskRouteAsked;
    let present;
    try { await fetchText(url, 2500); present = true; }
    catch (e) {
      const m = (e && e.message) || '';
      /* Any HTTP answer except "not here" means the route exists and only refused the missing url.
         No answer at all means nothing is listening — the same command fixes that, so call it missing. */
      present = /^HTTP \d{3}$/.test(m) && !/^HTTP (404|405|501)$/.test(m);
    }
    deskRouteAsked = present;
    deskRouteMissing = !present;
    /* A Yahoo miss must not bench a healthy relay for 25 s: that is what turns one bad symbol into
       every later name paying a shared public quota. */
    if (present) cooling.delete(localRelay());
    return present;
  }

  async function fetchThroughChain(url, cfg, validator, attempts) {
    const log = attempts || [];
    const chain = Array.isArray(cfg.chain) && cfg.chain.length ? cfg.chain : (cfg.proxy ? [cfg.proxy] : ['']);
    const budget = cfg.budget || 22000;
    const t0 = Date.now();
    const now = Date.now();
    const ready = [], skipped = [];
    chain.forEach(tpl => (resting(tpl, now) ? skipped : ready).push(tpl));
    const order = ready.length ? ready : chain;      // all resting? probe them anyway
    if (!ready.length) skipped.length = 0;           // nothing was actually skipped
    let lastErr = null;
    for (let i = 0; i < order.length; i++) {
      const tpl = order[i];
      const left = budget - (Date.now() - t0);
      if (left < MIN_PATH_MS) break;
      const full = proxied(url, tpl);
      try {
        const txt = await fetchText(full, pathTimeout(cfg, left, order.length - i));
        if (validator) {
          const ok = validator(txt);
          if (ok !== true) throw new Error(ok || 'relay returned no payload');
        }
        cooling.delete(tpl);
        if (relayName(tpl) === 'desk') { deskRouteAsked = true; deskRouteMissing = false; }
        return { payload: extractJson(txt), via: relayName(tpl) };
      } catch (e) {
        lastErr = e;
        log.push((tpl || 'direct') + ': ' + e.message);
        const m = e.message || '';
        /* A refusal the feed wrote about the request itself is authoritative — every path forwards the
           same Yahoo answer, so walking seven of them to learn that hourly bars stop 730 days back only
           burns the budget and ends in "no relay returned data". Name the limit instead. */
        if (isHistoryRefusal(m)) { const hard = new Error(m); hard.feedRefusal = true; throw hard; }
        /* Ask the server itself the moment its own route looks absent, and believe that answer rather
           than the symbol's status code. A Yahoo 404 that benches the desk relay for 25 s sends every
           later name in the book onto the shared public quota — one bad symbol becoming "all holdings
           fail". A relay that turns out to be present is not rested at all. */
        const ambiguous = relayName(tpl) === 'desk' &&
          (/HTTP (404|405|501)/.test(m) || /Failed to fetch|NetworkError|ECONN|ENOTFOUND|EAI_AGAIN/.test(m));
        let ms = coolFor(m);
        if (ambiguous && await probeDeskRoute()) ms = 0;
        if (ms) cooling.set(tpl, Date.now() + ms);
      }
    }
    let scope = log.length + ' of ' + chain.length + ' paths failed: ' + log.slice(0, 3).join('; ');
    if (skipped.length) scope += '; ' + skipped.length + ' more resting after a recent failure (' + skipped.slice(0, 2).join(', ') + ')';
    if (deskRouteMissing) {
      scope += ' · no /proxy relay on this server (it predates the fix), so every read is spending the ' +
        'shared public relays — run node tools/serve.js again and the feed chip reads "desk"';
    }
    const err = new Error('no relay returned data (' + scope + ')');
    err.relayAttempts = log;
    err.lastErr = lastErr;
    throw err;
  }

  /* ---------------------------------------------------------------- request */
  function buildUrl(base, symbol, spec) {
    const q = [];
    if (spec.period1 && spec.period2) {
      q.push('period1=' + Math.floor(spec.period1 / 1000));
      q.push('period2=' + Math.ceil(spec.period2 / 1000));
    } else if (spec.range) {
      q.push('range=' + encodeURIComponent(spec.range));
    }
    q.push('interval=' + encodeURIComponent(spec.interval));
    q.push('events=div%2Csplit');
    if (spec.prePost) q.push('includePrePost=true');
    return base + encodeURIComponent(symbol) + '?' + q.join('&');
  }

  function proxied(url, template) {
    if (!template) return url;
    return template.replace('{url}', encodeURIComponent(url));
  }

  /* What to call the path that answered, for the `feed:` chip. A template with no host is the
     desk's own server on the page's origin, so it has no hostname to print. */
  function relayName(tpl) {
    if (!tpl) return 'direct';
    const host = String(tpl).split('/')[2];
    return host || 'desk';
  }

  /* The chart endpoint explains a refusal in its error body — "The requested range must be within the
     last 730 days" is a different fact from "HTTP 422", and dropping it is what turned a 2024 hourly
     window into "no relay returned data". Read the reason off a failed response, but keep only a short
     single line: an HTML error page from a public relay must not become the status message. */
  async function feedReason(res) {
    try {
      const txt = await res.text();
      const m = txt && txt.match(/"description"\s*:\s*"([^"]{4,200})"/);
      return m ? ' — ' + m[1].replace(/\s+/g, ' ').slice(0, 180) : '';
    } catch (e) { return ''; }               // a body that will not come is not the trader's problem
  }

  async function fetchText(url, ms) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), ms || 8000);
    try {
      const res = await fetch(url, { signal: ac.signal, redirect: 'follow', headers: { 'Accept': 'application/json,text/plain;q=0.9,*/*;q=0.8' } });
      if (!res.ok) throw new Error('HTTP ' + res.status + await feedReason(res));
      return await res.text();
    } catch (e) {
      if (e && (e.name === 'AbortError')) throw new Error('timeout after ' + ms + 'ms');
      throw e;
    } finally {
      clearTimeout(to);
    }
  }

  function looksLikeChartPayload(txt) {
    if (!txt) return false;
    return txt.indexOf('"chart"') >= 0 || txt.indexOf('"indicators"') >= 0 || txt.indexOf('quote') >= 0;
  }

  /* Yahoo answers with a JSON body, but some relays wrap it in HTML or prefix it with noise. */
  function extractJson(txt) {
    if (!txt) throw new Error('empty response');
    const t = txt.trim();
    try { return JSON.parse(t); } catch (e) { /* fall through */ }
    const start = t.indexOf('{"chart"');
    const s2 = start >= 0 ? start : t.indexOf('{');
    if (s2 < 0) throw new Error('non-JSON relay response');
    // Balanced-brace scan beats a greedy regex on wrapped bodies.
    let depth = 0, end = -1, inStr = false, esc = false;
    for (let i = s2; i < t.length; i++) {
      const c = t[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{') { depth++; }
      else if (c === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) throw new Error('truncated payload');
    return JSON.parse(t.slice(s2, end + 1));
  }

  /* ---------------------------------------------------------------- parse */
  function parseChart(payload, spec, venue) {
    // r.jina.ai answers an Accept: application/json request by wrapping the body in data.content.
    if (payload && payload.data && typeof payload.data.content === 'string') {
      try { payload = JSON.parse(payload.data.content); } catch (e) { /* leave as-is */ }
    }
    const chart = payload && payload.chart ? payload.chart : payload;
    if (chart && chart.error) {
      // A wrong venue suffix can come back as an error body ("No data found, symbol may be
      // delisted") rather than a bare 404. The candidate chain must read that as "this scrip is
      // not here" and keep probing, never as a dead relay.
      const desc = chart.error.description || chart.error.code;
      throw new Error('Feed: ' + (chart.error.code ? chart.error.code + ' — ' : '') + desc);
    }
    const result = chart && chart.result ? chart.result[0] : null;
    if (!result) throw new Error('unrecognised payload shape');
    const ts = result.timestamp || [];
    const q = (result.indicators && result.indicators.quote) ? result.indicators.quote[0] : {};
    const adj = (result.indicators && result.indicators.adjclose) ? (result.indicators.adjclose[0] && result.indicators.adjclose[0].adjclose) : null;
    const meta = result.meta || {};
    const bars = [];
    const now = Date.now();
    const stepSec = INTERVAL_SECONDS[spec.interval] || 86400;
    for (let i = 0; i < ts.length; i++) {
      const c = q.close ? q.close[i] : null;
      if (c === null || c === undefined || !(c > 0)) continue;
      const t = ts[i] * 1000;
      const o = q.open ? (q.open[i] == null ? c : q.open[i]) : c;
      const h = q.high ? (q.high[i] == null ? Math.max(o, c) : q.high[i]) : Math.max(o, c);
      const l = q.low ? (q.low[i] == null ? Math.min(o, c) : q.low[i]) : Math.min(o, c);
      const v = q.volume ? (q.volume[i] == null ? 0 : q.volume[i]) : 0;
      bars.push({
        t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v,
        adj: adj && adj[i] != null ? adj[i] : c,
        closed: (t + stepSec * 1000) <= now
      });
    }
    if (!bars.length) {
      /* A window inside the interval's reach that prints nothing is a date problem; one outside it is a
         history problem, and the weekend sentence would be a lie about 2024 at hourly granularity. */
      const earliest = historyEarliestMs(spec.interval);
      if (earliest !== null && spec.period1 && spec.period1 < earliest) {
        throw new Error(historyRefusal(spec.interval, spec.period1, spec.period2));
      }
      throw new Error('no bars returned for ' + windowNamed(spec.period1, spec.period2) +
        ' — the venue traded nothing in it: weekends and exchange holidays print no tape');
    }
    /* In a user-specified window chartPreviousClose is the close *before* period1, not the bar
       the last print follows, so "Chg" would read as the whole-window move. Use the prior bar. */
    const ranged = !!(spec.period1 && spec.period2);
    const priorBar = bars.length > 1 ? bars[bars.length - 2].c : null;
    return {
      bars, meta, venue,
      symbol: meta.symbol || spec.symbol,
      currency: meta.currency || venue.meta.cur,
      exchange: meta.fullExchangeName || meta.exchangeName || venue.meta.name,
      timezone: meta.exchangeTimezoneName || venue.meta.tz,
      lastPrice: meta.regularMarketPrice != null ? meta.regularMarketPrice : bars[bars.length - 1].c,
      prevClose: ranged ? priorBar
        : meta.chartPreviousClose != null ? meta.chartPreviousClose
        : meta.previousClose != null ? meta.previousClose : priorBar,
      marketState: meta.regularMarketState || meta.marketState || '',
      regularMarketTime: meta.regularMarketTime ? meta.regularMarketTime * 1000 : null,
      granularity: meta.dataGranularity || spec.interval,
      span: bars[bars.length - 1].t - bars[0].t,
      events: result.events || null
    };
  }

  /* Every interval has a reach, and a window older than it is answered with 422 plus a reason — it is
     not an empty tape. Measured through this desk's relay on 2026-11-03 (TCS.NS, period1 walked back
     from today): 1m holds 30 days, 2m/5m/15m/30m/90m hold 60, 60m and 1h hold 730, and 1d/1wk/1mo
     answered for year 2000. The refusal quotes its own limit, so a 422 overwrites the entry it names. */
  const HISTORY_DAYS = { '1m': 30, '2m': 60, '5m': 60, '15m': 60, '30m': 60, '90m': 60,
    '60m': 730, '1h': 730, '2h': 730, '4h': 730 };
  const IV_WORDS = { '1m': '1 minute', '2m': '2 minute', '5m': '5 minute', '15m': '15 minute',
    '30m': '30 minute', '60m': 'hourly', '1h': 'hourly', '90m': '90 minute', '2h': '2 hour',
    '4h': '4 hour', '1d': 'daily', '1wk': 'weekly', '1mo': 'monthly' };
  const historyKnown = new Map();

  function historyDays(interval) {
    if (historyKnown.has(interval)) return historyKnown.get(interval);
    const d = HISTORY_DAYS[interval];
    return Number.isFinite(d) ? d : Infinity;
  }

  /* null means the feed names no floor for this interval, so no date can be refused for age.
     The floor keeps one day of margin: measured on 2026-11-03, period1 exactly 730 days back is refused
     and 729 days back answers, so the boundary is exclusive and the desk must ask inside it. */
  const HISTORY_MARGIN_MS = 86400000;
  function historyEarliestMs(interval, nowMs) {
    const d = historyDays(interval);
    return Number.isFinite(d) ? (nowMs == null ? Date.now() : nowMs) - d * 86400000 + HISTORY_MARGIN_MS : null;
  }

  function intervalWords(interval) { return IV_WORDS[interval] || interval; }

  function isHistoryRefusal(e) {
    const m = String(e && e.message || e || '');
    return /must be within the last \d+ days/i.test(m) || /data not available for startTime/i.test(m);
  }

  /* Learn the limit the feed just stated, so a desk whose table is stale corrects itself once. */
  function learnHistory(interval, msg) {
    const m = String(msg || '').match(/must be within the last (\d+) days/i);
    if (m) historyKnown.set(interval, parseInt(m[1], 10));
    return m ? parseInt(m[1], 10) : null;
  }

  /* Say which boxes could serve the date instead of leaving the trader to guess the next one. */
  function reachableIntervals(fromMs) {
    return ['15m', '30m', '60m', '90m', '1d', '1wk', '1mo'].filter(iv => {
      const e = historyEarliestMs(iv);
      return e === null || e <= fromMs;
    });
  }

  function historyRefusal(interval, fromMs, toMs) {
    const earliest = historyEarliestMs(interval);
    if (earliest === null) return 'no ' + intervalWords(interval) + ' history reaches ' + windowNamed(fromMs, toMs);
    const reach = reachableIntervals(fromMs);
    return intervalWords(interval) + ' candles reach back only to ' + SD.U.isoDate(earliest) +
      ' (' + historyDays(interval) + ' days on this feed), so ' + windowNamed(fromMs, toMs) +
      ' is older than the tape exists. ' +
      (reach.length ? 'Read those dates as ' + reach.join(', ') + '.' : 'No interval on this feed reaches that far back.');
  }

  /* Fetch what the feed can actually give rather than refusing a long run outright: a 2024 → today
     window at 1h loads the 730 days it can, and the desk says the window started later than typed.
     A window that lies entirely outside the reach has nothing to clip, so that one is a refusal. */
  function clipToHistory(spec) {
    if (!spec.period1 || !spec.period2) return { spec, clipped: null, beyond: false };
    const earliest = historyEarliestMs(spec.interval);
    if (earliest === null || spec.period1 >= earliest) return { spec, clipped: null, beyond: false };
    if (spec.period2 <= earliest) return { spec, clipped: null, beyond: true, earliest };
    return { spec: Object.assign({}, spec, { period1: earliest }),
      clipped: { from: spec.period1, to: earliest }, earliest, beyond: false };
  }

  /* 1m data is capped at ~7 days per call, 5m–90m at ~60 days. Long intraday
     custom windows therefore need chunked requests stitched back together. */
  function chunkLimitSec(interval) {    if (interval === '1m') return 7 * 86400;
    if (interval === '2m' || interval === '5m' || interval === '15m' || interval === '30m' || interval === '60m' || interval === '90m' || interval === '1h' || interval === '2h' || interval === '4h') return 60 * 86400;
    return Infinity;
  }

  /* BSE publishes its own quote API, but it is not reachable from a browser (no CORS headers,
     and it blocks non-browser agents), so BSE-only instruments come through Yahoo's .BO series. */
  async function fetchSeries(spec, cfg) {
    cfg = cfg || {};
    const requested = normaliseSymbol(spec.symbol);
    const tries = orderedSymbols(requested, cfg);
    const misses = [];
    for (let i = 0; i < tries.length; i++) {
      try {
        const merged = await fetchOne(Object.assign({}, spec, { symbol: tries[i] }), cfg);
        merged.requestedSymbol = requested;
        merged.resolvedFrom = tries[i] === requested ? null : requested;
        // Remember what the bare name actually resolved to — including itself, so a US ticker
        // found on the first probe never repeats the search on the next poll.
        if (tries.length > 1) rememberResolution(requested, tries[i]);
        merged.triedSymbols = tries.slice(0, i + 1);
        if (SD.Tickers) SD.Tickers.rememberSeries(merged);   // every tape read teaches the dropdown
        return merged;
      } catch (e) {
        if (!isNotFound(e)) throw e;
        misses.push(tries[i] + ': ' + shortMsg(e));
        if (i === 0 && tries.length > 1 && cachedResolution(requested)) forgetResolution(requested);
      }
    }
    throw new Error(nothFoundMessage(requested, tries, misses));
  }

  function shortMsg(e) {
    const m = String(e && e.message || e);
    if (/no bars returned/.test(m)) return m.slice(0, 240);   // it already names the window — keep that
    const code = m.match(/HTTP \d\d\d|Not Found|no data found|may be delisted|no bars returned|timeout|fetch failed|relay returned no quote payload/i);
    return code ? code[0] : m.slice(0, 48);
  }

  /* Say what was actually ruled out. A ^BSE* symbol is the common trap: the venue exists,
     the series does not, and only SENSEX is carried. */
  function nothFoundMessage(raw, tries, misses) {
    const s = normaliseSymbol(raw);
    let lead = '';
    if (/^\^BSE(?!SN)/.test(s)) {
      lead = 'This feed carries no BSE sectoral index series — only ^BSESN (SENSEX) exists on Yahoo, and BSE\'s own API is not browser-reachable. ';
    } else if (/^\d{5,6}$/.test(s)) {
      lead = 'Yahoo does not index BSE numeric script codes; use the scrip name with .BO (or .NS). ';
    }
    const scope = tries.length > 1 ? 'any of ' + tries.join(', ') : s;
    /* Every series answered and none of them traded inside the window: the symbol is real, the dates
       are a weekend or a holiday. That is a different sentence from "no data for X", and the only
       failure the trader can act on by changing the date box. */
    const blanks = misses.filter(m => m.indexOf('no bars returned for') >= 0);
    if (blanks.length && blanks.length === misses.length) {
      const said = blanks[0].slice(blanks[0].indexOf('no bars returned for'));
      return said + (tries.length > 1 ? ' (asked of ' + tries.join(', ') + ')' : '');
    }
    return lead + 'no data for ' + scope + ' (' + misses.join('; ') + ')';
  }

  async function fetchOne(spec, cfg) {
    const venue = venueFor(spec.symbol);
    const base = cfg.base || 'https://query1.finance.yahoo.com/v8/finance/chart/';
    const chain = Array.isArray(cfg.chain) && cfg.chain.length ? cfg.chain : (cfg.proxy ? [cfg.proxy] : ['']);
    // One attempt log for the whole spec: a chunked window is one request stream, not N unrelated
    // ones, and the failure message has to say how many paths the desk actually walked.
    const attempts = [];

    /* A window older than this interval can hold is not a relay fault. Clip what partially overlaps so
       the trader still gets the candles that exist, and refuse the whole thing only when nothing does. */
    const typed = { from: spec.period1, to: spec.period2 };
    const clip = clipToHistory(spec);
    if (clip.beyond) throw new Error(historyRefusal(spec.interval, typed.from, typed.to));
    spec = clip.spec;

    const needsChunks = spec.period1 && spec.period2 && isFinite(chunkLimitSec(spec.interval));
    const windows = [];
    if (needsChunks) {
      let p = spec.period1;
      while (p < spec.period2) {
        const end = Math.min(p + chunkLimitSec(spec.interval) * 1000, spec.period2);
        windows.push({ period1: p, period2: end });
        p = end + 1000;
      }
    } else {
      windows.push({ range: spec.range });
    }

    const out = [];
    let metaRef = null;
    let src = null;
    let lastVia = null;
    for (const w of windows) {
      const one = Object.assign({}, spec, w);
      const url = buildUrl(base, venue.resolved, one);
      let hop;
      try {
        hop = await fetchThroughChain(url, cfg, txt => looksLikeChartPayload(txt) || 'relay returned no quote payload', attempts);
      } catch (e) {
        /* The feed stated its own reach mid-request. Learn it, correct the table, and stop: every other
           chunk of this interval hits the same wall, and swallowing it here is what produced the
           "no relay returned data" accusation against a relay that was answering fine. */
        if (isHistoryRefusal(e)) {
          learnHistory(spec.interval, e.message);
          throw new Error(historyRefusal(spec.interval, typed.from || spec.period1, typed.to || spec.period2));
        }
        continue;                                  // this window got nothing; the others may still fill
      }
      const parsed = parseChart(hop.payload, one, venue);
      metaRef = parsed.meta || metaRef;
      for (const b of parsed.bars) if (!out.length || b.t > out[out.length - 1].t) out.push(b);
      // Later chunks are the most recent window, so their meta carries the live price.
      src = parsed;
      if (hop.via) lastVia = hop.via;
    }

    if (!out.length) {
      const where = attempts.slice(0, 3).join('; ');
      throw new Error('no relay returned data (' + attempts.length + ' of ' + chain.length + ' paths failed: ' + where + ')');
    }
    // Re-derive closed flags over the merged series and return the richest envelope.
    const step = intervalSeconds(spec.interval, out);
    const now = Date.now();
    for (const b of out) b.closed = (b.t + step * 1000) <= now;
    const merged = {
      bars: out,
      meta: metaRef,
      venue,
      windowClipped: clip.clipped,
      symbol: (src && src.symbol) || venue.resolved,
      currency: (src && src.currency) || venue.meta.cur,
      exchange: (src && src.exchange) || venue.meta.name,
      timezone: (src && src.timezone) || venue.meta.tz,
      lastPrice: src ? src.lastPrice : out[out.length - 1].c,
      prevClose: src ? src.prevClose : null,
      marketState: src ? src.marketState : '',
      regularMarketTime: src ? src.regularMarketTime : null,
      granularity: (src && src.granularity) || spec.interval,
      span: out[out.length - 1].t - out[0].t,
      via: lastVia || 'unknown',
      events: src ? src.events : null,
      intervalSeconds: step
    };
    return merged;
  }

  /* ---------------------------------------------------------------- timeline specs */
  function specFromTimeline(interval, range, prePost) {
    return { symbol: null, interval, range: range || null, prePost: !!prePost };
  }

  function specFromRange(interval, fromMs, toMs, prePost) {
    return { symbol: null, interval, period1: fromMs, period2: toMs, prePost: !!prePost };
  }

  /* ---------------------------------------------------------------- session windows
     A desk window is a run of local calendar days: the date boxes are typed, not zoned, and the venue
     decides which of those days it traded. Two rules live here because the UI got both wrong once —
     the end date is optional (a particular day is one box, not the same date typed twice), and a
     reversed pair is swapped rather than refused, since the desk cannot know which box was filled
     first. */
  const DAY_MS = 86400000;
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  function dayStart(ms) { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function dayEnd(ms) { const d = new Date(ms); d.setHours(23, 59, 59, 999); return d.getTime(); }
  function weekdayOf(ms) { return WEEKDAYS[new Date(ms).getDay()]; }

  /* Name a window the way the trader typed it: one date for a single day, a pair for a run, and the
     weekday because "it printed nothing" is only believable when you can see it was a Sunday. */
  function windowNamed(fromMs, toMs) {
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 'this range';
    const run = dayStart(toMs) !== dayStart(fromMs);
    return SD.U.isoDate(fromMs) + (run ? ' → ' + SD.U.isoDate(toMs) : '') +
      ' (a ' + weekdayOf(fromMs) + (run ? ' to a ' + weekdayOf(toMs) : '') + ')';
  }

  /* How few bars count as a truncated answer. A fixed window is judged against the tape it would
     overwrite — one session of hourly candles really is seven bars — while a preset range always spans
     weeks, so anything under twelve there is a relay cutting the payload short. */
  function isThinPayload(spec, n, prevN) {
    if (spec && Number.isFinite(spec.period1) && Number.isFinite(spec.period2)) return n === 0 || (prevN >= 6 && n < prevN);
    return n < 12;
  }

  /* Sat/Sun is the only calendar fact this machine owns — there is no holiday list to read offline, so
     a holiday window comes back with no bars and the feed names that instead of guessing one. */
  function lastSession(ms) {
    const d = new Date(dayStart(ms));
    while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
    return d.getTime();
  }

  function windowFromDates(fromStr, toStr) {
    if (!fromStr) return { error: 'Pick a start date — one box is a single day, two are a run of days.' };
    const a = Date.parse(fromStr + 'T00:00:00');
    if (!Number.isFinite(a)) return { error: '"' + fromStr + '" is not a date.' };
    let b = a;
    if (toStr) {
      const t = Date.parse(toStr + 'T00:00:00');
      if (!Number.isFinite(t)) return { error: '"' + toStr + '" is not a date.' };
      b = t;
    }
    const lo = dayStart(Math.min(a, b)), hi = dayStart(Math.max(a, b));
    return { from: lo, to: dayEnd(hi), days: Math.round((hi - lo) / DAY_MS) + 1, single: hi === lo };
  }

  /* Quick windows name the day the trader means. "Today" on a Sunday is Friday's tape, and the desk
     says it moved rather than silently painting an empty chart. */
  function sessionWindow(preset, nowMs) {
    const today = dayStart(nowMs == null ? Date.now() : nowMs);
    if (preset === 'today' || preset === 'yesterday') {
      const want = preset === 'today' ? today : dayStart(today - DAY_MS);
      const back = lastSession(want);
      return { from: back, to: dayEnd(back), days: 1, single: true, moved: back !== want,
        wantDate: want, wantDay: weekdayOf(want), landedDay: weekdayOf(back) };
    }
    const n = parseInt(preset, 10);
    if (!(n >= 1 && n <= 365)) return { error: 'Unknown quick window "' + preset + '".' };
    return { from: dayStart(today - (n - 1) * DAY_MS), to: dayEnd(today), days: n, single: n === 1 };
  }

  /* ---------------------------------------------------------------- manual CSV */
  function parseCsv(text) {
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lines.length) throw new Error('nothing to parse');
    let start = 0;
    const head = lines[0].toLowerCase();
    const hasHeader = /(date|time|open|high|low|close|volume)/.test(head) && isNaN(parseFloat(lines[0].replace(/[-\/]/g, '').split(',')[0] || 'x'));
    const idx = { date: 0, open: 1, high: 2, low: 3, close: 4, volume: 5 };
    if (hasHeader) {
      const cols = lines[0].split(/[,;\t]/).map(c => c.trim().toLowerCase());
      const find = names => { for (let i = 0; i < cols.length; i++) if (names.some(n => cols[i].indexOf(n) === 0)) return i; return -1; };
      ['date', 'open', 'high', 'low', 'close', 'volume'].forEach((k, n) => {
        const names = k === 'date' ? ['date', 'time', 'dt'] : [k, k.slice(0, 3), 'adj ' + k];
        const f = find(names);
        if (f >= 0) idx[k] = f; else if (cols.length > n) idx[k] = n;
      });
      start = 1;
    }
    const bars = [];
    for (let i = start; i < lines.length; i++) {
      const p = lines[i].split(/[,;\t]/);
      if (p.length < 4) continue;
      const t = Date.parse((p[idx.date] || '').trim());
      if (isNaN(t)) continue;
      const num = j => {
        const v = parseFloat(String(p[j] == null ? '' : p[j]).replace(/[^0-9.\-]/g, ''));
        return isFinite(v) ? v : null;
      };
      const c = num(idx.close);
      if (c === null || !(c > 0)) continue;
      const o = num(idx.open) === null ? c : num(idx.open);
      const h = num(idx.high) === null ? Math.max(o, c) : num(idx.high);
      const l = num(idx.low) === null ? Math.min(o, c) : num(idx.low);
      const v = num(idx.volume) === null ? 0 : num(idx.volume);
      bars.push({ t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v, adj: c, closed: true });
    }
    bars.sort((a, b) => a.t - b.t);
    if (!bars.length) throw new Error('no valid OHLC rows');
    return bars;
  }

  function fromBars(bars, label, opts) {
    const o = opts || {};
    return {
      bars, meta: null, venue: { id: 'MANUAL', meta: { name: o.exchange || 'Manual feed', tz: o.tz || 'UTC', cur: o.cur || 'USD', sessions: [[0, 1440]], tag: 'mn' } },
      symbol: label, currency: o.cur || 'USD', exchange: o.exchange || 'Manual / uploaded',
      timezone: o.tz || 'UTC', lastPrice: bars[bars.length - 1].c,
      prevClose: bars.length > 1 ? bars[bars.length - 2].c : null,
      marketState: 'MANUAL', regularMarketTime: bars[bars.length - 1].t,
      granularity: o.interval || '1d', span: bars[bars.length - 1].t - bars[0].t,
      via: 'manual', intervalSeconds: intervalSeconds(o.interval || '1d', bars)
    };
  }

  /* ---------------------------------------------------------------- demo data
     A deterministic GBM + regime switch so the structure labeller can be eyeballed
     offline (seeded: the same ticker always paints the same tape). */
  function demoSeries(symbol, bars_wanted, interval) {
    let seed = 0;
    for (let i = 0; i < (symbol || 'DEMO').length; i++) seed = (seed * 131 + symbol.charCodeAt(i)) % 2147483647;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
    const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); while (!v) v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    const stepMs = (INTERVAL_SECONDS[interval] || 86400) * 1000;
    const n = bars_wanted || 260;
    const now = Date.now();
    let price = 240 * (0.6 + rnd());
    let drift = 0.0012;
    const bars = [];
    for (let i = 0; i < n; i++) {
      if (i % 45 === 0) drift = (rnd() - 0.42) * 0.005;
      const vol = 0.011 * (0.6 + rnd());
      const o = price;
      const ret = drift + gauss() * vol;
      const c = Math.max(0.5, o * (1 + ret));
      const h = Math.max(o, c) * (1 + Math.abs(gauss()) * vol * 0.6);
      const l = Math.min(o, c) * (1 - Math.abs(gauss()) * vol * 0.6);
      const baseV = 900000;
      const v = Math.round(baseV * (0.55 + Math.abs(ret) / vol) * (0.6 + rnd() * 1.5) * (rnd() > 0.9 ? 2.4 : 1));
      bars.push({ t: now - (n - i) * stepMs, o, h, l, c, v, adj: c, closed: true });
      price = c;
    }
    return fromBars(bars, (symbol || 'DEMO') + ' (demo)', { interval: interval || '1d', cur: 'INR', exchange: 'Synthetic demo tape' });
  }

  return {
    VENUES, INDEX_VENUES, INDEX_ALIASES, INTERVAL_SECONDS, DEFAULT_PROXY_CHAIN,
    PUBLIC_RELAYS, localRelay, localFirst, relayName, COOL_MS,
    normaliseSymbol, venueFor, describeSymbol, intervalSeconds,
    symbolCandidates, orderedSymbols, cachedResolution, rememberResolution, forgetResolution, clearResolutions, isNotFound,
    buildUrl, fetchSeries, parseChart, parseCsv, fromBars, demoSeries,
    specFromTimeline, specFromRange,
    windowFromDates, sessionWindow, lastSession, dayStart, dayEnd, weekdayOf, windowNamed, isThinPayload,
    // What each interval can actually reach, so a date box can refuse a past the feed never stored.
    HISTORY_DAYS, historyDays, historyEarliestMs, reachableIntervals, intervalWords,
    isHistoryRefusal, learnHistory, historyRefusal, clipToHistory,
    fetchJson: fetchThroughChain, extractJson, proxied,
    // Read by the tabs that fold a whole scan's failures into one status line, so the reason a book
    // came back empty is stated once instead of pasted into every row.
    get deskRouteMissing() { return deskRouteMissing; }
  };
})();
