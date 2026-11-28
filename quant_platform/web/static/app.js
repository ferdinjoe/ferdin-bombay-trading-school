/* The desk's whole front end. No framework and no CDN: the page must open the same way on a
   machine where package installation is blocked, and a data desk should not need a build step.
   Every number on screen comes from a route in web/api.py; nothing here computes a price. */
"use strict";

const els = {};
const state = { overview: null, instruments: [], tape: null, book: null, busy: false };

const el = (id) => document.getElementById(id);
["chips", "tiles", "coverage", "providers", "latest_run", "first_run_placeholder", "instrument-filter",
 "instrument-select", "days", "tape-note", "chart", "chart-head", "tape-table", "quality-table",
 "codes-table", "runs-table", "issues-table", "result", "result-meta", "foot-left", "foot-right",
 "live-days", "symbols", "universe", "universe-limit", "csv", "live-note", "probe-now",
 "book-account", "book-asof", "book-note", "book-tiles", "book-table", "book-excluded",
 "book-instrument", "book-quantity", "book-cost", "book-account-set", "book-opened",
 "book-position-note", "book-csv", "book-refused", "book-template", "book-last-write",
 "load-book"].forEach((k) => {
  els[k] = el(k.replace(/_/g, "-"));
});

const fmt = (n, digits) => n === null || n === undefined || Number.isNaN(Number(n))
  ? "—" : Number(n).toLocaleString("en-IN", { maximumFractionDigits: digits === undefined ? 2 : digits,
                                               minimumFractionDigits: 0 });
const esc = (s) => String(s === null || s === undefined ? "" : s)
  .replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function getJSON(path) {
  const where = path.startsWith("/") ? location.origin + path : path;
  const answer = await fetch(where, { headers: { Accept: "application/json" } });
  const body = await answer.json().catch(() => ({}));
  if (!answer.ok) throw new Error((body.error && body.error.message) || answer.status + " " + answer.statusText);
  return body;
}

async function postAction(action, params) {
  const answer = await fetch("/api/action", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, params: params || {} }),
  });
  const body = await answer.json().catch(() => ({}));
  if (!answer.ok) throw new Error((body.error && body.error.message) || "HTTP " + answer.status);
  return body;
}

/* ------------------------------------------------------------------ header */
function renderChips(overview) {
  const db = (overview.database || "").split(/[\\/]/).pop() || "?";
  const flags = overview.counts && overview.counts.bar ? `${overview.counts.bar} bars` : "no tape";
  els.chips.innerHTML = [
    chip("base", overview.base_currency),
    chip("database", db),
    chip("rows", flags),
    chip("config", (overview.config_fingerprint || "").slice(0, 8)),
    chip("built", new Date(overview.generated_at).toLocaleTimeString("en-IN")),
  ].join("");
}
const chip = (k, v) => `<span class="chip">${esc(k)} <b>${esc(v)}</b></span>`;

function renderTiles(overview, flagged) {
  const c = overview.counts || {};
  const tiles = [
    ["instruments", c.instrument, ""], ["bars", c.bar, ""],
    ["flagged bars", flagged || 0, flagged ? "hot" : ""],
    ["positions declared", c.holding, ""],
    ["corporate actions", c.corporate_action, ""], ["fx rates", c.fx_rate, ""],
    ["facts", c.fundamental_fact, ""], ["sessions observed", c.observed_session, ""],
    ["raw receipts", c.raw_response, ""], ["universe members", c.universe_member, ""],
    ["runs", c.ingest_run, ""],
  ];
  els.tiles.innerHTML = tiles.map(([k, v, cls]) =>
    `<div class="tile ${cls}"><div class="k">${esc(k)}</div><div class="v">${fmt(v)}</div></div>`).join("");
}

function renderCoverage(overview) {
  const rows = [];
  Object.entries(overview.coverage || {}).forEach(([market, exchanges]) =>
    Object.entries(exchanges).forEach(([exchange, n]) =>
      rows.push(`<tr><td>${esc(market)}</td><td>${esc(exchange)}</td><td class="num">${fmt(n)}</td></tr>`)));
  els.coverage.tBodies[0].innerHTML = rows.join("") ||
    '<tr><td colspan="3" class="note">no venue has stored data yet</td></tr>';
  els["coverage-note"] = el("coverage-note");
  els["coverage-note"].textContent = overview.providers_used && Object.keys(overview.providers_used).length
    ? "sources: " + Object.entries(overview.providers_used).map(([p, n]) => `${p} ${fmt(n)}`).join(", ")
    : "no source has written a bar yet";
}

function renderLatest(overview) {
  const run = overview.latest_run;
  els.latest_run.innerHTML = run
    ? `run ${esc(run.id)} · ${esc(run.kind)} · <b>${esc(run.status)}</b> · ${esc(run.started_at)}`
      + ` · ${esc(JSON.stringify(run.counts))}${run.error ? " · error " + esc(run.error) : ""}`
    : '<span class="note">no run recorded yet</span>';
  el("first-run").classList.toggle("hidden", overview.ready !== false);
  if (overview.ready === false) el("first-run-why").textContent = overview.hint || "";
}

/* ------------------------------------------------------------------ providers */
async function probeProviders() {
  els.providers.tBodies[0].innerHTML = '<tr><td colspan="3" class="note">probing…</td></tr>';
  try {
    const out = await getJSON("/api/probe");
    els.providers.tBodies[0].innerHTML = out.providers.map((p) => `
      <tr><td><span class="pill ${p.available ? "ok" : "err"}">${p.available ? "ok" : "no"}</span></td>
      <td>${esc(p.name)}</td><td class="small">${esc(p.detail)}<br>
      <span class="note">${esc((p.capabilities || []).join(", "))}</span></td></tr>`).join("");
  } catch (error) {
    els.providers.tBodies[0].innerHTML =
      `<tr><td colspan="3" class="note">probe failed: ${esc(error.message)}</td></tr>`;
  }
}

/* ------------------------------------------------------------------ tape */
function fillInstrumentList() {
  const filter = (els["instrument-filter"].value || "").toUpperCase();
  const known = state.instruments.filter((i) => !filter
    || i.id.toUpperCase().includes(filter) || (i.name || "").toUpperCase().includes(filter));
  // A background refresh must not move what the reader is looking at: keep the selection when the
  // rebuilt list still contains it, and say so in the note when it no longer does.
  const previous = els["instrument-select"].value || (state.tape && state.tape.instrument.id);
  els["instrument-select"].innerHTML = known.map((i) =>
    `<option value="${esc(i.id)}">${esc(i.id)} · ${esc(i.name || "")} · ${fmt(i.bars, 0)} bars`
    + `${i.flagged ? " · " + fmt(i.flagged, 0) + " flagged" : ""}</option>`).join("")
    || '<option value="">nothing matches</option>';
  if (previous && known.some((i) => i.id === previous)) els["instrument-select"].value = previous;
}

async function loadTape() {
  const instrument = els["instrument-select"].value;
  if (!instrument) { els["tape-note"].textContent = "pick an instrument"; return; }
  els["tape-note"].textContent = "reading…";
  try {
    state.tape = await getJSON(`/api/tape?instrument=${encodeURIComponent(instrument)}`
      + `&days=${els.days.value}`);
    renderTape(state.tape);
    els["tape-note"].textContent = `${state.tape.bars.length} sessions since ${state.tape.since}`;
  } catch (error) {
    els["tape-note"].textContent = "read failed: " + error.message;
  }
}

function renderTape(tape) {
  const i = tape.instrument;
  els["chart-head"].innerHTML = `<span class="sym">${esc(i.id)}</span>
    <span class="note">${esc(i.name || "")} · ${esc(i.market)}/${esc(i.exchange)} ·
    ${esc(i.instrument_type)} · ${esc(i.currency)} · ${esc(i.timezone)}</span>`;
  drawChart(tape.bars);
  const rows = tape.bars.slice(-60).reverse().map((b) => `
    <tr><td>${esc(b.session)}</td><td class="num">${fmt(b.open)}</td><td class="num">${fmt(b.high)}</td>
    <td class="num">${fmt(b.low)}</td><td class="num">${fmt(b.close)}</td>
    <td class="num">${b.volume === null ? "—" : fmt(b.volume, 0)}</td>
    <td>${esc(b.provider)}</td>
    <td>${b.quality ? `<span class="pill q${b.quality} ${b.quality === 2 ? "err" : "warn"}`
        + `">${esc(b.codes.join(" "))}</span>` : '<span class="note">clean</span>'}</td></tr>`).join("");
  els["tape-table"].tBodies[0].innerHTML = rows ||
    '<tr><td colspan="8" class="note">no sessions in this window</td></tr>';
}

function drawChart(bars) {
  const canvas = els.chart, ctx = canvas.getContext("2d");
  const width = canvas.width, height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  if (!bars.length) {
    ctx.fillStyle = "#8b98a9"; ctx.font = "14px system-ui";
    ctx.fillText("no sessions stored for this window", 20, height / 2);
    return;
  }
  const pad = { l: 8, r: 66, t: 12, b: 22 };
  const lows = bars.map((b) => b.low ?? b.close), highs = bars.map((b) => b.high ?? b.close);
  let lo = Math.min(...lows.filter((v) => v !== null && v !== undefined));
  let hi = Math.max(...highs.filter((v) => v !== null && v !== undefined));
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
  const room = (hi - lo) * 0.06 || hi * 0.02 || 1;
  lo -= room; hi += room;
  const plotW = width - pad.l - pad.r, plotH = height - pad.t - pad.b;
  const y = (v) => pad.t + plotH - ((v - lo) / (hi - lo)) * plotH;
  const step = plotW / bars.length;
  const bodyW = Math.max(1.5, Math.min(14, step * 0.62));

  ctx.strokeStyle = "#1c232d"; ctx.fillStyle = "#7c8898"; ctx.font = "10.5px " + "monospace";
  for (let g = 0; g <= 4; g += 1) {
    const value = lo + ((hi - lo) * g) / 4, yy = y(value);
    ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(pad.l + plotW, yy); ctx.stroke();
    ctx.fillText(fmt(value, value > 1000 ? 0 : 2), pad.l + plotW + 6, yy + 3);
  }
  bars.forEach((b, k) => {
    const x = pad.l + step * (k + 0.5);
    const open = b.open ?? b.close, close = b.close, high = b.high ?? close, low = b.low ?? close;
    const up = close >= open;
    ctx.strokeStyle = up ? "#26a26b" : "#d1556b"; ctx.fillStyle = up ? "#26a26b" : "#d1556b";
    ctx.beginPath(); ctx.moveTo(x, y(high)); ctx.lineTo(x, y(low)); ctx.stroke();
    const top = y(Math.max(open, close)), span = Math.max(1.5, Math.abs(y(open) - y(close)));
    ctx.fillRect(x - bodyW / 2, top, bodyW, span);
    if (b.quality) {
      ctx.fillStyle = b.quality === 2 ? "#e2673f" : "#d7a93b";
      const yy = y(high) - 7;
      ctx.beginPath(); ctx.moveTo(x, yy - 5); ctx.lineTo(x + 4, yy + 2); ctx.lineTo(x - 4, yy + 2);
      ctx.closePath(); ctx.fill();
    }
  });
  ctx.fillStyle = "#7c8898";
  const labelEvery = Math.max(1, Math.ceil(bars.length / 9));
  bars.forEach((b, k) => {
    if (k % labelEvery) return;
    ctx.fillText(b.session.slice(2), pad.l + step * k, height - 7);
  });
}

/* ------------------------------------------------------------------ book */
function fillBookAccounts(book) {
  const previous = els["book-account"].value;
  // Counted from the account tally, not from the rows on screen: once a filter is applied the rows
  // carry only that account, and a picker that reports 1 / 0 / 0 would be describing the filter.
  const names = book.accounts || [];
  els["book-account"].innerHTML = '<option value="">all accounts</option>'
    + names.map((a) => `<option value="${esc(a.account)}">${esc(a.account)} · ${fmt(a.positions, 0)}`
      + " positions</option>").join("");
  if (names.some((a) => a.account === previous)) els["book-account"].value = previous;
}

async function loadBook() {
  els["book-note"].textContent = "reading…";
  try {
    const query = new URLSearchParams();
    if (els["book-account"].value) query.set("account", els["book-account"].value);
    const asOf = (els["book-asof"].value || "").trim();
    if (asOf) query.set("as_of", asOf);
    state.book = await getJSON("/api/holdings" + (query.toString() ? "?" + query : ""));
    renderBook(state.book);
    els["book-note"].textContent = state.book.ready === false
      ? state.book.hint
      : `${state.book.rows.length} declared position(s) as at ${state.book.as_of} · `
        + (els["book-account"].value || "all accounts");
  } catch (error) {
    els["book-note"].textContent = "read failed: " + error.message;
  }
}

function renderBook(book) {
  const totals = book.totals || {};
  fillBookAccounts(book);
  const cell = (k, v, cls) => `<div class="tile ${cls || ""}"><div class="k">${esc(k)}</div>`
    + `<div class="v">${v}</div></div>`;
  els["book-tiles"].innerHTML = [
    cell("positions", `${fmt(totals.priced)} / ${fmt(totals.positions)}`, ""),
    cell("value in " + esc(totals.base || book.base_currency), fmt(totals.value_base), ""),
    cell("cost", fmt(totals.cost_base), ""),
    cell("unrealised", fmt(totals.unrealised_base),
      totals.unrealised_base === null ? "" : totals.unrealised_base >= 0 ? "up" : "down"),
    cell("return", totals.return_pct === null || totals.return_pct === undefined
      ? "—" : fmt(totals.return_pct) + "%", totals.return_pct === null || totals.return_pct === undefined
        ? "" : totals.return_pct >= 0 ? "up" : "down"),
  ].join("");
  els["book-template"].textContent = (book.template || []).join("\n");
  els["book-table"].tBodies[0].innerHTML = (book.rows || []).map((r) => `
    <tr><td class="mono">${esc(r.instrument)}</td><td>${esc(r.name || "")}</td>
    <td>${esc(r.account)}</td><td class="num">${fmt(r.quantity, 0)}</td>
    <td class="num">${r.average_cost === null ? '<span class="note">unknown</span>' : fmt(r.average_cost)}</td>
    <td class="num">${r.mark === null ? '<span class="note">no tape</span>' : fmt(r.mark)}</td>
    <td>${esc(r.mark_session || "—")}${r.mark_provider ? " <span class='note'>"
        + esc(r.mark_provider) + "</span>" : ""}</td>
    <td class="num">${fmt(r.value)}</td>
    <td class="num ${r.unrealised === null ? "" : r.unrealised >= 0 ? "q0" : "q2"}">${fmt(r.unrealised)}</td>
    <td class="num">${fmt(r.value_base)}</td>
    <td>${r.fx ? `${esc(r.currency)}→${esc(book.base_currency)} ${fmt(r.fx.rate, 4)}`
        + `${r.fx.direction === "inverse" ? ' <span class="pill warn">inverse</span>' : ""}`
        + `${r.fx.session ? `<br><span class="note">${esc(r.fx.session)} ${esc(r.fx.provider || "")}</span>` : ""}`
        : `<span class="pill err">no ${esc(r.currency)} rate</span>`}</td>
    <td>${r.mark_quality ? `<span class="pill ${r.mark_quality === 2 ? "err" : "warn"}">`
        + `${esc(r.mark_codes.join(" "))}</span>` : '<span class="note">clean</span>'}</td>
    <td><button class="ghost" data-action="holding_remove" data-instrument="${esc(r.instrument)}"
        data-account="${esc(r.account)}">forget</button></td></tr>`).join("")
    || `<tr><td colspan="13" class="note">${book.ready === false
      ? esc(book.hint || "no database yet") : "no position declared yet - use the form below"}</td></tr>`;
  els["book-excluded"].innerHTML = (totals.excluded || []).length
    ? "<b>left out of the totals:</b> " + totals.excluded.map((x) =>
        `${esc(x.instrument)} [${esc(x.account)}] — ${esc(x.why)}`).join("<br>")
    : (book.rows || []).length ? "every declared position is priced: the totals add all of them."
      : "no positions, so the totals above are of an empty book.";
}

/* ------------------------------------------------------------------ quality / runs / ledger */
async function loadQuality(known) {
  const out = known || await getJSON("/api/quality?limit=60");
  renderTiles(state.overview, out.flagged_bars);
  els["quality-table"].tBodies[0].innerHTML = out.instruments.map((r) => `
    <tr><td>${esc(r.id)}</td><td>${esc(r.name || "")}</td><td class="num">${fmt(r.bars, 0)}</td>
    <td>${esc(r.first_session)}</td><td>${esc(r.last_session)}</td>
    <td class="num ${r.flagged ? "q" + (r.flagged > 2 ? 2 : 1) : ""}">${fmt(r.flagged, 0)}</td>
    <td>${esc(r.providers || "")}</td></tr>`).join("")
    || '<tr><td colspan="7" class="note">nothing stored</td></tr>';
  els["codes-table"].tBodies[0].innerHTML = out.codes.map((c) => `
    <tr><td>${esc(c.code)}</td>
    <td><span class="pill ${c.severity === "error" ? "err" : "warn"}">${esc(c.severity)}</span></td>
    <td class="num">${fmt(c.n, 0)}</td></tr>`).join("")
    || '<tr><td colspan="3" class="note">no rule has fired</td></tr>';
}

async function loadRuns() {
  const out = await getJSON("/api/runs?limit=25");
  els["runs-table"].tBodies[0].innerHTML = out.runs.map((r) => `
    <tr><td class="small">${esc(r.id)}</td><td>${esc(r.kind)}</td>
    <td><span class="pill ${r.status === "completed" ? "ok" : r.status === "running" ? "warn" : "abandon"}">
      ${esc(r.status)}</span></td><td class="small">${esc(r.started_at)}</td>
    <td>${esc(r.provider || "")}</td><td class="small mono">${esc(JSON.stringify(r.counts || {}))}</td>
    <td class="small">${esc(r.error || "")}</td></tr>`).join("")
    || '<tr><td colspan="7" class="note">no run yet</td></tr>';
}

async function loadIssues() {
  const out = await getJSON("/api/issues?limit=80");
  els["issues-table"].tBodies[0].innerHTML = out.issues.map((q) => `
    <tr><td class="small">${esc((q.created_at || "").slice(0, 19))}</td>
    <td><span class="pill ${q.severity === "error" ? "err" : "warn"}">${esc(q.severity)}</span></td>
    <td>${esc(q.code)}</td><td>${esc(q.instrument_id || "")}</td><td>${esc(q.session_date || "—")}</td>
    <td class="small mono">${esc(JSON.stringify(q.detail || {}))}</td></tr>`).join("")
    || '<tr><td colspan="6" class="note">the ledger is empty, which means nothing has been flagged</td></tr>';
}

/* ------------------------------------------------------------------ actions */
const ACTIONS = {
  replay_tapes: () => postAction("replay_tapes", {}),
  validate: () => postAction("validate", { days: 400 }),
  migrate: () => postAction("migrate", {}),
  live: () => postAction("ingest_symbols", {
    symbols: els.symbols.value.split(/[,\s]+/).filter(Boolean), days: Number(els["live-days"].value) }),
  universe: () => postAction("ingest_universe", {
    universes: [els.universe.value.trim()], limit: Number(els["universe-limit"].value), days: 90 }),
  manual_csv: () => postAction("manual_csv", { file: els.csv.value.trim() }),
  holding_set: () => postAction("holding_set", {
    instrument: els["book-instrument"].value.trim(),
    quantity: els["book-quantity"].value.trim(),
    average_cost: els["book-cost"].value.trim(),
    account: els["book-account-set"].value.trim(),
    opened_on: els["book-opened"].value.trim(),
    note: els["book-position-note"].value.trim(),
  }).then((out) => {
    els["book-last-write"].textContent = `${out.status} ${out.position.instrument}`
      + ` [${out.position.account}] · mark `
      + (out.mark && out.mark.mark !== null ? `${fmt(out.mark.mark)} (${out.mark.mark_session})`
        : "none: " + (out.mark && out.mark.why ? out.mark.why : "no tape stored for it"));
    els["book-opened"].value = els["book-position-note"].value = "";
    return out;
  }),
  holding_import: () => postAction("holding_import", { file: els["book-csv"].value.trim() })
    .then((out) => {
      els["book-refused"].innerHTML = (out.refused || []).length
        ? `<b>${out.refused.length} row(s) refused:</b> ` + out.refused.map((r) =>
            `line ${esc(r.line)} ${esc(r.code)} — ${esc(r.detail)}`).join("<br>")
        : `${esc(out.positions_stored)} row(s) stored, none refused.`;
      return out;
    }),
  holding_remove: (button) => postAction("holding_remove", {
    instrument: button.dataset.instrument, account: button.dataset.account,
  }).then((out) => {
    els["book-last-write"].textContent = `${out.status} ${out.instrument} [${out.account}]`
      + " — the tape it was marked from stays in the repository";
    return out;
  }),
};

async function runAction(name, button) {
  if (state.busy) return;
  state.busy = true;
  document.querySelectorAll("button").forEach((b) => { b.disabled = true; });
  els["result-meta"].textContent = "running " + name + "…";
  const started = performance.now();
  try {
    const out = await (ACTIONS[name] || (() => { throw new Error("unknown action " + name); }))(button);
    els.result.textContent = JSON.stringify(out, null, 1);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    els["result-meta"].textContent = `${name} finished in ${seconds}s`
      + (out.exit_code === undefined ? "" : ` · exit shape ${out.exit_code}`);
    await refreshAll();
    if (state.instruments.length) await loadTape();
    els["foot-left"].textContent = `${location.host} · loopback · last read ${new Date().toLocaleTimeString("en-IN")}`;
  } catch (error) {
    els["result-meta"].textContent = name + " refused";
    els.result.textContent = "refused: " + error.message;
    if (name.startsWith("holding_")) els["book-last-write"].textContent = "refused: " + error.message;
  } finally {
    state.busy = false;
    document.querySelectorAll("button").forEach((b) => { b.disabled = false; });
  }
}

/* ------------------------------------------------------------------ wiring */
async function refreshAll() {
  const overview = await getJSON("/api/overview");
  state.overview = overview;
  renderChips(overview); renderCoverage(overview); renderLatest(overview);
  els["foot-right"].textContent = overview.ready === false
    ? "the database does not exist yet: " + overview.database
    : `sources ${Object.keys(overview.providers_used || {}).length} · interval(s) `
      + `${(overview.intervals || []).join(", ") || "none"}`;
  state.instruments = await getJSON("/api/instruments").then((o) => o.instruments);
  fillInstrumentList();
  const quality = await getJSON("/api/quality?limit=60");
  renderTiles(overview, quality.flagged_bars);
  await Promise.all([loadQuality(quality), loadRuns(), loadIssues(), loadBook()]);
}

document.querySelectorAll(".tab").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".pane").forEach((p) => p.classList.remove("active"));
  button.classList.add("active");
  el("pane-" + button.dataset.tab).classList.add("active");
  if (button.dataset.tab === "tape" && !state.tape) loadTape();
  if (button.dataset.tab === "book" && !els["book-instrument"].value && state.tape)
    els["book-instrument"].value = state.tape.instrument.id;
}));

document.querySelectorAll("[data-action]").forEach((button) =>
  button.addEventListener("click", () => runAction(button.dataset.action, button)));
// The forget buttons are drawn by renderBook, so the table listens once for all of them.
els["book-table"].addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (button) runAction(button.dataset.action, button);
});
els["book-account"].addEventListener("change", loadBook);
els["book-asof"].addEventListener("change", loadBook);
el("load-book").addEventListener("click", loadBook);
els["instrument-filter"].addEventListener("input", fillInstrumentList);
el("instrument-select").addEventListener("change", loadTape);
els.days.addEventListener("change", loadTape);
el("load-tape").addEventListener("click", loadTape);
els["probe-now"].addEventListener("click", probeProviders);
els["foot-left"].textContent = `${location.host} · loopback · no telemetry, nothing leaves this page`;

refreshAll().then(() => probeProviders()).catch((error) => {
  els["foot-right"].textContent = "the desk could not read its own database: " + error.message;
});
/* A data desk should look alive: re-read the repository every 20s. No provider call, no fetch. */
setInterval(() => { refreshAll().catch(() => {}); }, 20000);
