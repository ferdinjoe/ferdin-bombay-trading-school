/* Relay harness — the failover walk is the only part of the desk that talks to the internet, so
   every rule it follows has to be provable against a stubbed fetch (node test/relay-harness.js).
   Covers: the desk's own route leading the chain, what each path is called in the `feed:` chip, a
   relay that 429s, 404s or refuses resting instead of being re-paid on every name, an unusable answer
   NOT resting, an all-resting chain still being probed, the budget spread across paths, the warning a
   server older than the /proxy route leaves in every later failure, and the allowlist that
   tools/serve.js enforces. No live quote is touched. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

global.window = global;
const store = {};
global.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; }
};

/* data.js reads `location` to decide whether the desk's own relay is reachable, so the page
   protocol has to exist before the module is evaluated. */
global.location = { protocol: 'http:', href: 'http://127.0.0.1:8931/index.html' };
['js/util.js', 'js/data.js'].forEach(f => {
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f });
});
const D = global.SD.Data;
global.location = undefined;

const SERVE = require('../tools/serve.js');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart/TCS.NS?range=1y&interval=1d';

/* ---- 1. which path the chain starts on ---- */
console.log('\n[1] The desk relays its own quotes first');
{
  const chain = D.DEFAULT_PROXY_CHAIN;
  check('served over http, the first path is the desk itself', chain[0] === '/proxy?url={url}', chain[0]);
  check('the public relays keep their order behind it',
    eq(chain.slice(1, 3), ['https://r.jina.ai/{url}', 'https://api.allorigins.win/raw?url={url}']),
    JSON.stringify(chain.slice(1, 3)));
  check('direct is still the last resort', chain[chain.length - 1] === '', JSON.stringify(chain.slice(-2)));
  check('the chain is the public list plus the desk and direct',
    chain.length === D.PUBLIC_RELAYS.length + 2, chain.length + ' vs ' + D.PUBLIC_RELAYS.length);

  global.location = { protocol: 'file:' };
  check('opened from file:// the same route is reached at the launcher port',
    D.localRelay() === 'http://127.0.0.1:8931/proxy?url={url}', D.localRelay());
  global.location = { protocol: 'about:' };
  check('a protocol with no server to talk to gets no local route', D.localRelay() === '', D.localRelay());
  global.location = undefined;
  check('with no local route a bare chain still ends at direct',
    eq(D.localFirst(undefined), ['']), JSON.stringify(D.localFirst(undefined)));

  global.location = { protocol: 'http:' };
  check('a hand-typed proxy sits behind the desk, not in front of it',
    eq(D.localFirst(['https://mine.example/{url}']), ['/proxy?url={url}', 'https://mine.example/{url}']),
    JSON.stringify(D.localFirst(['https://mine.example/{url}'])));
  check('a relative route encodes the quote URL exactly once',
    D.proxied(YAHOO, '/proxy?url={url}') === '/proxy?url=' + encodeURIComponent(YAHOO),
    D.proxied(YAHOO, '/proxy?url={url}'));
  global.location = undefined;
}

/* ---- 2. what the feed chip prints ---- */
console.log('\n[2] Naming the path that answered');
{
  check('no template is direct', D.relayName('') === 'direct', D.relayName(''));
  check('a same-origin route has no host, so it is called desk',
    D.relayName('/proxy?url={url}') === 'desk', D.relayName('/proxy?url={url}'));
  check('a local server on another origin still shows its host',
    D.relayName('http://127.0.0.1:8931/proxy?url={url}') === '127.0.0.1:8931',
    D.relayName('http://127.0.0.1:8931/proxy?url={url}'));
  check('a public relay shows its host as it always did',
    D.relayName('https://r.jina.ai/{url}') === 'r.jina.ai', D.relayName('https://r.jina.ai/{url}'));
}

/* ---- 3. a rate-limited or missing relay rests ---- */
async function rateTests() {
  console.log('\n[3] A failed relay is rested, not re-paid for every name');
  const BODY = JSON.stringify({ chart: { result: [{ quote: {} }] } });
  const rate = 'https://limited-3a.test/{url}';
  const good = 'https://healthy-3b.test/{url}';
  const calls = [];
  global.fetch = async url => {
    calls.push(url);
    if (url.indexOf('limited-3a') >= 0) throw new Error('HTTP 429');
    return { ok: true, status: 200, text: async () => BODY };
  };
  const CFG = { chain: [rate, good], timeout: 400, budget: 90000 };

  const first = await D.fetchJson('https://q.test/a', CFG);
  check('the first request walks the rate-limited path and then lands',
    calls.length === 2 && first.via === 'healthy-3b.test', JSON.stringify(calls));
  calls.length = 0;
  const second = await D.fetchJson('https://q.test/b', CFG);
  check('the next name skips the path that just 429d',
    calls.length === 1 && second.via === 'healthy-3b.test', JSON.stringify(calls));
  check('the rested path is the rate-limited one', calls[0].indexOf('limited-3a') < 0, String(calls[0]));

  calls.length = 0;
  let alone = null;
  try { await D.fetchJson('https://q.test/c', { chain: [rate], timeout: 400, budget: 90000 }); }
  catch (e) { alone = e; }
  check('a chain made only of resting paths is probed anyway',
    calls.length === 1 && calls[0].indexOf('limited-3a') >= 0, JSON.stringify(calls));
  check('and it does not claim a path was skipped',
    !!alone && /1 of 1 paths failed/.test(alone.message) && !/resting/.test(alone.message), alone && alone.message);

  /* The situation a desk left on an old server is in: the route does not exist, so it must be paid for
     once, not for every one of thirty names. */
  const stale = 'https://stale-3c.test/{url}';
  calls.length = 0;
  global.fetch = async url => {
    calls.push(url);
    if (url.indexOf('stale-3c') >= 0) throw new Error('HTTP 404');
    return { ok: true, status: 200, text: async () => BODY };
  };
  const staleCfg = { chain: [stale, good], timeout: 400, budget: 90000 };
  const s1 = await D.fetchJson('https://q.test/k', staleCfg);
  check('a route that returns 404 is walked once', calls.length === 2 && s1.via === 'healthy-3b.test', JSON.stringify(calls));
  calls.length = 0;
  const s2 = await D.fetchJson('https://q.test/l', staleCfg);
  check('and rested for the next name', calls.length === 1 && s2.via === 'healthy-3b.test', JSON.stringify(calls));
  calls.length = 0;
  global.fetch = async () => { throw new Error('Failed to fetch'); };
  let staleAlone = null;
  try { await D.fetchJson('https://q.test/m', { chain: [stale, 'https://down-3d.test/{url}'], timeout: 400, budget: 90000 }); }
  catch (e) { staleAlone = e; }
  check('a rested route is named in the report as rested, not as failed',
    /1 of 2 paths failed/.test(staleAlone.message) && /more resting after a recent failure/.test(staleAlone.message)
      && /stale-3c.test/.test(staleAlone.message), staleAlone.message);
  return rate;
}

/* ---- 4. an unusable answer is not a rest ---- */
async function missTests() {
  console.log('\n[4] An unusable answer is a path failure, not a rest');
  const seen = [];
  global.fetch = async url => { seen.push(url); return { ok: true, status: 200, text: async () => '<html>nope</html>' }; };
  const reject = txt => (txt && txt.indexOf('quote') >= 0 ? true : 'relay returned no quote payload');
  const CFG = { chain: ['https://html-4a.test/{url}'], timeout: 400, budget: 90000 };
  let err = null;
  try { await D.fetchJson('https://q.test/d', CFG, reject); } catch (e) { err = e; }
  try { await D.fetchJson('https://q.test/e', CFG, reject); } catch (e) { /* expected */ }
  check('a relay that answers HTML is tried again for the next name', seen.length === 2, String(seen.length));
  check('a rejected body is still reported as no relay data',
    !!err && /no relay returned data/.test(err.message), err && err.message);
  check('the validator message is what the log records',
    !!err && /relay returned no quote payload/.test(err.relayAttempts[0]), err && err.relayAttempts[0]);
}

/* ---- 5. every path resting ---- */
async function deadTests() {
  console.log('\n[5] A chain where every path has rested');
  const seen = [];
  global.fetch = async url => { seen.push(url); throw new Error('Failed to fetch'); };
  const chain = ['https://down-5a.test/{url}', 'https://down-5b.test/{url}'];
  const CFG = { chain: chain, timeout: 400, budget: 90000 };
  let e1 = null, e2 = null;
  try { await D.fetchJson('https://q.test/f', CFG); } catch (e) { e1 = e; }
  check('both dead paths are walked on the first request',
    seen.length === 2 && /2 of 2 paths failed/.test(e1.message), JSON.stringify(seen));
  seen.length = 0;
  try { await D.fetchJson('https://q.test/g', CFG); } catch (e) { e2 = e; }
  check('a chain where every path rested still gets walked', seen.length === 2, JSON.stringify(seen));
  check('and the report stays a plain chain failure', !/resting/.test(e2.message), e2.message);
  return chain[0];
}

/* ---- 6. the failure names what rested ---- */
async function mixedTests(cooledRate) {
  console.log('\n[6] The failure report names what rested');
  global.fetch = async () => { throw new Error('Failed to fetch'); };
  let err = null;
  try {
    await D.fetchJson('https://q.test/i', { chain: [cooledRate, 'https://down-6a.test/{url}'], timeout: 400, budget: 90000 });
  } catch (e) { err = e; }
  check('a partially rested chain says what was not tried',
    /1 of 2 paths failed/.test(err.message) && /more resting after a recent failure/.test(err.message)
      && err.message.indexOf('limited-3a.test') > 0, err.message);
  check('the attempt log holds only the path actually probed',
    err.relayAttempts.length === 1 && err.relayAttempts[0].indexOf('down-6a.test') >= 0,
    JSON.stringify(err.relayAttempts));
}

/* ---- 7. a slow relay cannot eat the budget ---- */
async function budgetTests() {
  console.log('\n[7] A slow relay cannot eat the budget');
  const budget = 4000;
  const t0 = Date.now();
  const starts = [];
  global.fetch = (url, o) => {
    starts.push(Date.now() - t0);
    return new Promise((resolve, reject) => {
      o.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  };
  const chain = ['https://slow-7a.test/{url}', 'https://slow-7b.test/{url}',
                 'https://slow-7c.test/{url}', 'https://slow-7d.test/{url}'];
  let err = null;
  try { await D.fetchJson('https://q.test/j', { chain: chain, timeout: 10000, budget: budget }); }
  catch (e) { err = e; }
  const elapsed = Date.now() - t0;
  /* The bug this section holds shut: one path with a 10 s timeout inside a 4 s budget used to spend
     the whole budget and then report the other three as never tried. */
  check('a hanging relay gets a share of the budget, not all of it', starts.length === 2, JSON.stringify(starts));
  check('the next path still starts while there is time left',
    starts[1] >= 1400 && starts[1] <= 1900, 'second path started at ' + starts[1] + 'ms');
  check('the walk finishes inside the budget', elapsed <= budget, elapsed + 'ms of a ' + budget + 'ms budget');
  check('the report counts the paths that ran out of budget',
    /no relay returned data \(2 of 4 paths failed/.test(err.message), err.message);
  check('and a cut-off path is called a timeout',
    /timeout after 1500ms/.test(err.relayAttempts[0]), err.relayAttempts[0]);
}

/* ---- 8. the server-side allowlist ---- */
function allowlistTests() {
  console.log('\n[8] What the desk relay will fetch');
  check('a Yahoo chart endpoint is allowed', SERVE.relayTarget(YAHOO).href === YAHOO,
    JSON.stringify(SERVE.relayTarget(YAHOO)));
  check('the second Yahoo host is allowed too',
    SERVE.relayTarget('https://query2.finance.yahoo.com/v1/finance/search?q=TCS').code === undefined,
    JSON.stringify(SERVE.relayTarget('https://query2.finance.yahoo.com/v1/finance/search?q=TCS')));
  const foreign = SERVE.relayTarget('https://example.com/secret');
  check('any other host is refused before a request leaves',
    foreign.code === 403 && /host not allowed/.test(foreign.text), JSON.stringify(foreign));
  check('the relay will not fetch over plain http',
    SERVE.relayTarget('http://query1.finance.yahoo.com/v8/finance/chart/X').code === 403,
    JSON.stringify(SERVE.relayTarget('http://query1.finance.yahoo.com/v8/finance/chart/X')));
  check('a lookup that is not a URL is refused',
    SERVE.relayTarget('nonsense').code === 400, JSON.stringify(SERVE.relayTarget('nonsense')));
  check('a relative path is refused too',
    SERVE.relayTarget('/etc/passwd').code === 400, JSON.stringify(SERVE.relayTarget('/etc/passwd')));
  check('a lookalike host is not on the list',
    SERVE.relayTarget('https://query1.finance.yahoo.com.attacker.test/x').code === 403,
    JSON.stringify(SERVE.relayTarget('https://query1.finance.yahoo.com.attacker.test/x')));
  check('the allowlist is two hosts and nothing else',
    SERVE.RELAY_HOSTS.has('query1.finance.yahoo.com') && SERVE.RELAY_HOSTS.size === 2,
    JSON.stringify(Array.from(SERVE.RELAY_HOSTS)));
}

/* ---- 9. the desk route missing is a fact only the server can settle ---- */
/* data.js keeps the relay memo in its own closure, so each scenario needs a fresh module. */
function freshData() {
  ['js/util.js', 'js/data.js'].forEach(f => {
    vm.runInThisContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), { filename: f });
  });
  return global.SD.Data;
}

async function deskMissingTests() {
  console.log('\n[9] A 404 through the desk relay is Yahoo’s, not the relay’s');
  const DESK = '/proxy?url={url}';
  const PAY = JSON.stringify({ chart: { result: [{ quote: {} }] } });
  const good = async () => ({ ok: true, status: 200, text: async () => PAY });

  /* The desk answers a no-argument /proxy with 400 and a usage line; that is what proves the route
     exists. A Yahoo miss for one symbol must not accuse the server or bench the fastest path. */
  global.location = { protocol: 'http:', href: 'http://127.0.0.1:8931/index.html' };
  let D = freshData();
  const ok = await (async () => { global.fetch = good; return D.fetchJson('https://q.test/p', { chain: [DESK], timeout: 400, budget: 90000 }); })();
  check('a desk route that answers is named desk', ok.via === 'desk', ok.via);
  check('and the missing-relay warning is off while it answers', D.deskRouteMissing === false, String(D.deskRouteMissing));

  D = freshData();
  let deskAsked = 0, firstCall = true;
  global.fetch = async url => {
    if (url === '/proxy') { deskAsked++; throw new Error('HTTP 400'); }   // the relay is there, it wants a url
    if (url.indexOf('/proxy?') === 0) {
      if (firstCall) { firstCall = false; throw new Error('HTTP 404'); }  // Yahoo missed this symbol
      return { ok: true, status: 200, text: async () => PAY };
    }
    return { ok: true, status: 200, text: async () => PAY };              // a public relay covers it
  };
  const fell = await D.fetchJson('https://q.test/unknown', { chain: [DESK, 'https://gone-9a.test/{url}'], timeout: 400, budget: 90000 });
  check('a symbol that 404s through a working relay does not blame the relay',
    D.deskRouteMissing === false, String(D.deskRouteMissing));
  check('the read still succeeds over the next path', fell.via === 'gone-9a.test', fell.via);
  check('and the server is asked once for the page, not once per name', deskAsked === 1, String(deskAsked));
  const nextVia = await D.fetchJson('https://q.test/next', { chain: [DESK, 'https://gone-9a.test/{url}'], timeout: 400, budget: 90000 });
  check('the desk route is not rested after somebody else’s 404',
    nextVia.via === 'desk', nextVia.via);

  /* The case the warning was written for: the page is served by a process older than the relay, so
     the route itself answers 404. */
  D = freshData();
  global.fetch = async url => {
    if (url === '/proxy') throw new Error('HTTP 404');             // static handler: no such route
    if (url.indexOf('/proxy?') === 0) throw new Error('HTTP 404');
    throw new Error('Failed to fetch');
  };
  let err = null;
  try { await D.fetchJson('https://q.test/q', { chain: [DESK, 'https://gone-9b.test/{url}'], timeout: 400, budget: 90000 }); }
  catch (e) { err = e; }
  check('a 404 from the route itself is remembered', D.deskRouteMissing === true, String(D.deskRouteMissing));
  check('and the failure names the command that fixes it',
    !!err && /no \/proxy relay/.test(err.message) && /node tools\/serve\.js/.test(err.message), err && err.message);

  /* The route rests after that and stops appearing in the walk, so a later failure over the public
     relays alone must still carry the reason — otherwise the reader sees only "HTTP 429" forever. */
  let later = null;
  global.fetch = async () => { throw new Error('HTTP 429'); };
  try { await D.fetchJson('https://q.test/r', { chain: ['https://gone-9c.test/{url}'], timeout: 400, budget: 90000 }); }
  catch (e) { later = e; }
  check('the warning survives the desk route being rested',
    !!later && /no \/proxy relay/.test(later.message), later && later.message);

  global.fetch = good;
  await D.fetchJson('https://q.test/s', { chain: [DESK], timeout: 400, budget: 90000 });
  check('and clears the moment the relay answers again', D.deskRouteMissing === false, String(D.deskRouteMissing));

  /* Nothing listening at all is the same advice: the desk server has to be started. */
  D = freshData();
  global.fetch = async () => { throw new Error('Failed to fetch'); };
  let down = null;
  try { await D.fetchJson('https://q.test/t', { chain: [DESK, 'https://gone-9d.test/{url}'], timeout: 400, budget: 90000 }); }
  catch (e) { down = e; }
  check('a desk with no server answering is reported as no relay',
    D.deskRouteMissing === true && /no \/proxy relay/.test(down.message), down && down.message);

  /* A timeout is the one failure that must not accuse the relay: a machine under load loses a slow
     path, not the route's existence. */
  D = freshData();
  global.fetch = async () => { throw new Error('timeout after 400ms'); };
  let slow = null;
  try { await D.fetchJson('https://q.test/u', { chain: [DESK, 'https://gone-9e.test/{url}'], timeout: 400, budget: 90000 }); }
  catch (e) { slow = e; }
  check('a slow desk is not called a missing relay',
    D.deskRouteMissing === false && !!slow && !/no \/proxy relay/.test(slow.message), slow && slow.message);
  global.location = undefined;
}

/* ---- 10. a session window is a run of local calendar days ---- */
function windowTests() {
  console.log('\n[10] The window the desk fetches is built from local dates');
  const one = D.windowFromDates('2026-10-30', '');
  check('one date box means that day alone', one.single === true && one.days === 1, JSON.stringify(one));
  check('the window opens at local midnight', one.from === new Date(2026, 9, 30).getTime(), new Date(one.from).toString());
  check('and closes inside the same local day',
    new Date(one.to).getDate() === 30 && new Date(one.to).getHours() === 23, new Date(one.to).toString());
  const run = D.windowFromDates('2026-10-26', '2026-10-30');
  check('two dates are a continuous run of days', run.days === 5 && !run.single, JSON.stringify(run));
  const flip = D.windowFromDates('2026-10-30', '2026-10-26');
  check('a reversed pair is swapped, not refused', flip.from === run.from && flip.to === run.to, JSON.stringify(flip));
  check('with no start date the desk names the box it wants',
    /start date/.test(D.windowFromDates('', '').error || ''), D.windowFromDates('', '').error);
  check('a box that is not a date is called out',
    /not a date/.test(D.windowFromDates('31st of October', '').error || ''), D.windowFromDates('31st of October', '').error);

  const sun = new Date(2026, 10, 1, 12).getTime();          // Sunday
  const today = D.sessionWindow('today', sun);
  check('"Today" on a Sunday asks for Friday',
    today.single && today.moved === true && new Date(today.from).getDay() === 5, JSON.stringify(today));
  check('"Today" midweek does not move', D.sessionWindow('today', new Date(2026, 10, 4, 9).getTime()).moved === false);
  const yest = D.sessionWindow('yesterday', new Date(2026, 10, 2, 9).getTime());   // Monday
  check('"Yesterday" from a Monday is the Friday before',
    new Date(yest.from).getMonth() === 9 && new Date(yest.from).getDate() === 30, new Date(yest.from).toString());
  const five = D.sessionWindow('5d', sun);
  check('a 5-day run ends today and starts four days earlier',
    five.days === 5 && new Date(five.from).getDate() === 28 && new Date(five.to).getDate() === 1, JSON.stringify(five));
  check('an unknown preset is an error, never a silent live tape', !!D.sessionWindow('nope', sun).error);

  check('a seven-bar hourly session is not read as a truncated relay',
    D.isThinPayload({ period1: 1, period2: 2 }, 7, 7) === false);
  check('a first read of a one-day window is accepted',
    D.isThinPayload({ period1: 1, period2: 2 }, 7, 0) === false);
  check('a fixed window that loses bars it already had is not',
    D.isThinPayload({ period1: 1, period2: 2 }, 5, 7) === true);
  check('an empty answer for a window is always thin',
    D.isThinPayload({ period1: 1, period2: 2 }, 0, 7) === true);
  check('a preset range under twelve bars is still a truncation',
    D.isThinPayload({ range: '6mo' }, 7, 300) === true);
}

/* ---- 11. a window the venue never traded says which window that was ---- */
async function emptyWindowTests() {
  const D2 = freshData();
  const EMPTY = JSON.stringify({ chart: { result: [{ timestamp: [], meta: { symbol: 'TCS.NS' }, indicators: { quote: [{ close: [] }] } }] } });
  global.location = { protocol: 'http:', href: 'http://127.0.0.1:8931/index.html' };
  global.fetch = async () => ({ ok: true, status: 200, text: async () => EMPTY });
  let err = null;
  try {
    await D2.fetchSeries({ symbol: 'TCS.NS', interval: '60m', period1: new Date(2026, 10, 1).getTime(),
      period2: new Date(2026, 10, 1, 23, 59, 59).getTime() }, { chain: ['/proxy?url={url}'], timeout: 400, budget: 90000 });
  } catch (e) { err = e; }
  const m = (err && err.message) || '';
  check('an empty window quotes the dates it asked for', /2026-11-01/.test(m), m);
  check('and names the weekday, so a weekend is obvious', /Sunday/.test(m), m);
  check('it says the venue traded nothing instead of losing the symbol', /traded nothing/.test(m), m);
  check('a Sunday read is not reported as a dead relay', !/no relay returned data/.test(m), m);
  global.location = undefined;
}

/* ---- 12. how far back each interval really goes ---- */
function historyTests() {
  console.log('\n[12] A date older than the feed\'s memory is named, not blamed on the relay');
  const DAY = 86400000;
  // Measured through the desk relay on 2026-11-03 (TCS.NS walked back from today).
  check('1 minute bars hold 30 days', D.historyDays('1m') === 30, String(D.historyDays('1m')));
  check('5 and 15 minute bars hold 60 days', D.historyDays('5m') === 60 && D.historyDays('15m') === 60);
  check('hourly bars hold 730 days', D.historyDays('60m') === 730 && D.historyDays('1h') === 730);
  check('daily bars have no stated floor', D.historyDays('1d') === Infinity && D.historyEarliestMs('1d') === null);
  const now = Date.UTC(2026, 10, 3);
  check('the hourly floor keeps a day of margin — period1 exactly 730 days back is refused, 729 answers',
    D.historyEarliestMs('60m', now) === now - 729 * DAY, new Date(D.historyEarliestMs('60m', now)).toISOString());
  check('and the thin intervals keep the same margin',
    D.historyEarliestMs('1m', now) === now - 29 * DAY && D.historyEarliestMs('5m', now) === now - 59 * DAY);

  check('a 422 reason is read as a history limit',
    D.isHistoryRefusal('HTTP 422 — 1h data not available for startTime=1704153600. The requested range must be within the last 730 days.') === true);
  check('a bare 404 is not', D.isHistoryRefusal('HTTP 404') === false);
  check('an empty session is not either', D.isHistoryRefusal('no bars returned for 2026-11-01 (a Sunday)') === false);

  const jan24 = Date.UTC(2024, 0, 2);
  const reach = D.reachableIntervals(jan24);
  check('2024 is readable as daily but not hourly', reach.indexOf('1d') >= 0 && reach.indexOf('60m') < 0, reach.join(','));
  const said = D.historyRefusal('60m', jan24, Date.UTC(2024, 0, 31));
  check('the refusal quotes the date the trader typed', /2024-01-02/.test(said), said);
  check('and the interval it can serve', /\b1d\b/.test(said) && /\b1wk\b/.test(said), said);
  check('with the feed\'s own reach in days', /730 days/.test(said), said);

  const inside = D.clipToHistory({ symbol: 'X', interval: '60m', period1: now - 5 * DAY, period2: now });
  check('a window inside the reach is fetched exactly as typed',
    inside.clipped === null && inside.spec.period1 === now - 5 * DAY, JSON.stringify(inside.clipped));
  const floor = D.historyEarliestMs('60m');
  const head = D.clipToHistory({ symbol: 'X', interval: '60m', period1: floor - 170 * DAY, period2: Date.now() });
  check('a window that only starts too early is clipped, not refused',
    head.beyond === false && head.clipped && head.spec.period1 === floor, JSON.stringify(head.clipped));
  check('the clip remembers the date the trader wanted', head.clipped.from === floor - 170 * DAY, String(head.clipped.from));
  const tail = D.clipToHistory({ symbol: 'X', interval: '60m', period1: jan24, period2: jan24 + 20 * DAY });
  check('a window wholly outside the reach is a refusal', tail.beyond === true && !tail.clipped);
  check('daily candles are never clipped', D.clipToHistory({ symbol: 'X', interval: '1d', period1: Date.UTC(2000, 0, 1), period2: now }).clipped === null);

  const L = freshData();
  check('a stated limit overwrites the table', L.learnHistory('90m', 'must be within the last 100 days') === 100
    && L.historyDays('90m') === 100, String(L.historyDays('90m')));
  check('a refusal that states no number leaves the table alone',
    L.learnHistory('2m', 'some other fault') === null && L.historyDays('2m') === 60);
}

/* ---- 13. the live answer a 2024 hourly window gets ---- */
async function historyFetchTests() {
  const REASON = { chart: { error: { code: 'Bad Request', description: '1h data not available for startTime=1704153600 and endTime=1706745600. The requested range must be within the last 730 days.' } } };
  global.location = { protocol: 'http:', href: 'http://127.0.0.1:8931/index.html' };
  const tapeFor = u => {
    const p1 = parseInt((u.match(/period1=(\d+)/) || [0, 0])[1], 10) || 1700000000;
    const ts = [p1, p1 + 86400];
    return JSON.stringify({ chart: { result: [{ timestamp: ts, meta: { symbol: 'TCS.NS' },
      indicators: { quote: [{ open: [10, 11], high: [11, 12], low: [9, 10], close: [10.5, 11.5], volume: [1, 1] }] } }] } });
  };

  /* A window wholly outside the reach is settled from the table alone — no relay is paid for an
     answer the desk already knows. */
  const D0 = freshData();
  let hits = [];
  global.fetch = async url => { hits.push(decodeURIComponent(String(url))); return { ok: false, status: 422, text: async () => JSON.stringify(REASON) }; };
  let err = null;
  try {
    await D0.fetchSeries({ symbol: 'TCS.NS', interval: '60m', period1: Date.UTC(2024, 0, 2), period2: Date.UTC(2024, 0, 31) },
      { chain: ['/proxy?url={url}', 'https://r.test/{url}'], timeout: 400, budget: 90000 });
  } catch (e) { err = e; }
  const m = (err && err.message) || '';
  check('a 2024 hourly read names the hourly reach, not the relay', /hourly candles reach back only to/.test(m), m);
  check('and never accuses a relay that answered', !/no relay returned data/.test(m), m);
  check('a window outside the reach is refused without spending a request', hits.length === 0, String(hits.length));
  check('it quotes the typed dates and the days the feed holds', /2024-01-02/.test(m) && /730 days/.test(m), m);
  check('and points at the interval that can serve them', /\b1d\b/.test(m) && /\b1mo\b/.test(m), m);

  /* When the table is wrong the feed corrects it: the request goes out, one path answers, and the
     desk stops there instead of walking the chain for the same 422. */
  const D1 = freshData();
  D1.learnHistory('60m', 'must be within the last 3000 days');       // a table too generous by 4 years
  hits = [];
  global.fetch = async url => { hits.push(decodeURIComponent(String(url))); return { ok: false, status: 422, text: async () => JSON.stringify(REASON) }; };
  let err1 = null;
  try {
    await D1.fetchSeries({ symbol: 'TCS.NS', interval: '60m', period1: Date.UTC(2025, 0, 2), period2: Date.UTC(2025, 0, 31) },
      { chain: ['/proxy?url={url}', 'https://r.test/{url}'], timeout: 400, budget: 90000 });
  } catch (e) { err1 = e; }
  check('a 422 reason stops the chain after the path that read it', hits.length === 1, String(hits.length));
  check('the refusal the feed taught is the one printed', /reach back only to 2024-11-0\d/.test((err1 && err1.message) || ''), (err1 || {}).message);
  check('and the interval table is corrected for the next read', D1.historyDays('60m') === 730, String(D1.historyDays('60m')));

  /* Same dates on an interval the feed stores that far back must go out unclipped and come back. */
  const D2 = freshData();
  hits = [];
  global.fetch = async url => { const u = decodeURIComponent(String(url)); hits.push(u); return { ok: true, status: 200, text: async () => tapeFor(u) }; };
  const dailyFrom = Date.UTC(2024, 0, 2);
  const series = await D2.fetchSeries({ symbol: 'TCS.NS', interval: '1d', period1: dailyFrom, period2: Date.UTC(2024, 0, 31) },
    { chain: ['/proxy?url={url}'], timeout: 400, budget: 90000 });
  check('2024 loads on the daily interval', series.bars.length === 2, String(series.bars.length));
  check('the daily request carries the typed start date',
    hits.length === 1 && hits[0].indexOf('period1=' + Math.floor(dailyFrom / 1000)) >= 0, hits[0]);
  check('and reports no clipping', !series.windowClipped, JSON.stringify(series.windowClipped));

  // A run that starts before the hourly floor keeps the part the feed can serve.
  hits = [];
  const typedFrom = Date.now() - 900 * 86400000;
  const s2 = await D2.fetchSeries({ symbol: 'TCS.NS', interval: '60m', period1: typedFrom, period2: Date.now() },
    { chain: ['/proxy?url={url}'], timeout: 400, budget: 90000 });
  const asked = Math.min.apply(null, hits.map(u => parseInt((u.match(/period1=(\d+)/) || [0, 0])[1], 10) * 1000));
  /* buildUrl floors to whole seconds, so the request can read up to a second earlier than the floor. */
  check('a clipped run never asks the feed for the unreachable head',
    asked >= D2.historyEarliestMs('60m') - 1000, new Date(asked).toISOString());
  check('the clipped head is still fetched in whole chunks', hits.length >= 2, String(hits.length));
  check('and it carries the clip the desk has to print', s2.windowClipped && s2.windowClipped.from === typedFrom,
    JSON.stringify(s2.windowClipped));
  global.location = undefined;
}

(async () => {
  const cooled = await rateTests();
  await missTests();
  await deadTests();
  await mixedTests(cooled);
  await budgetTests();
  await deskMissingTests();
  allowlistTests();
  windowTests();
  await emptyWindowTests();
  historyTests();
  await historyFetchTests();
  console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('harness crashed:', e.stack); process.exit(1); });
