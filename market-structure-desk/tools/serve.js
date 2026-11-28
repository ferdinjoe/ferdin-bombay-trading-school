/* Optional local static server — the app also opens straight from file://.
   node tools/serve.js [port] [rootDir]   → http://localhost:8931/
   rootDir defaults to this app's folder; the lectures launcher passes the repo root so the
   course decks are served too (they need an http:// origin for the live quote relays).

   It is also the desk's first-choice quote relay: GET /proxy?url=<yahoo endpoint> fetches server-side,
   where no CORS rule applies, and hands the body back. The free public relays are shared by everyone
   and return 429 under a 5-second tick; this machine's own path is not. It answers for two Yahoo hosts
   and nothing else, and the server listens on the loopback interface only, so it is not an open proxy. */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const port = Number(process.argv[2] || 8931);
const root = path.resolve(process.argv[3] || path.join(__dirname, '..'));
const index = fs.existsSync(path.join(root, 'index.html')) ? 'index.html' : 'lectures/week1-day2-dow-theory.html';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.csv': 'text/csv', '.bat': 'text/plain' };

const RELAY_HOSTS = new Set(['query1.finance.yahoo.com', 'query2.finance.yahoo.com']);
const RELAY_TIMEOUT = 9000;
const RELAY_MAX = 12 * 1024 * 1024;
/* Two tabs (or a scan and a tick) asking for the same tape in the same instant get one upstream call. */
const inflight = new Map();

/* Kept separate from the socket work so the allowlist can be asserted without a network call. */
function relayTarget(raw) {
  let where;
  try { where = new URL(raw); } catch (e) { return { code: 400, text: 'bad url' }; }
  if (where.protocol !== 'https:' || !RELAY_HOSTS.has(where.hostname)) {
    return { code: 403, text: 'host not allowed: this relay serves Yahoo quote endpoints only' };
  }
  return { href: where.href };
}

function relay(target, res) {
  const t = relayTarget(target);
  if (t.code) {
    res.writeHead(t.code, { 'Content-Type': 'text/plain' });
    return res.end(t.text);
  }
  const href = t.href;
  if (!inflight.has(href)) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), RELAY_TIMEOUT);
    inflight.set(href, fetch(href, { signal: ac.signal, redirect: 'follow', headers: { Accept: 'application/json' } })
      .then(r => r.text().then(txt => ({ status: r.status, type: r.headers.get('content-type') || 'application/json', txt })))
      .catch(e => ({ status: 502, type: 'text/plain', txt: 'upstream failed: ' + (e && e.message || String(e)) }))
      .finally(() => { clearTimeout(to); inflight.delete(href); }));
  }
  inflight.get(href).then(out => {
    const bytes = Buffer.byteLength(out.txt);
    if (bytes > RELAY_MAX) { res.writeHead(502, { 'Content-Type': 'text/plain' }); return res.end('upstream payload too large'); }
    res.writeHead(out.status, {
      'Content-Type': out.type, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*',
      'X-Desk-Relay': 'local'
    });
    res.end(out.txt);
  });
}

function handler(req, res) {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || index;
  if (rel === 'proxy') {
    if (req.method !== 'GET') { res.writeHead(405); return res.end('GET only'); }
    const target = new URLSearchParams((req.url.split('?')[1] || '')).get('url');
    if (!target) { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('missing ?url='); }
    return relay(target, res);
  }
  const file = path.join(root, rel);
  if (!file.startsWith(root)) { res.writeHead(403); return res.end('no'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

module.exports = { handler, relayTarget, RELAY_HOSTS };

/* Running the file starts the desk; requiring it only borrows the policy, so the relay harness can
   assert the allowlist without a socket or a quote. */
if (require.main === module) {
  const server = http.createServer(handler);
  server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
      console.log('Something already listens on ' + port + ' -- nothing to do here.');
      process.exit(0);
    }
    throw err;
  });
  /* Loopback only: the relay answers for this machine's own desk, not for the network it sits on. */
  server.listen(port, '127.0.0.1', () => console.log(root + ' -> http://127.0.0.1:' + port + '/'));
}
