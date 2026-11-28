/* Icon harness — runs headless: node test/icons-harness.js
   The desk replaced nine overlay words and fifteen tool words with glyphs. A glyph that resolves to
   nothing paints an empty square, which is worse than the word it replaced: the user cannot tell the
   broken one from the intact ones. So this file proves three things statically (every name the page
   and the modules ask for exists) and one thing dynamically (hydrate() fills a real set of slots and
   reports no miss), plus the rules that keep the swap safe — a button keeps its words in the DOM, and
   a state change must rewrite the slot, never textContent.
   The name lists are read from the source because icons are referenced from three places (index.html
   slots, draw.js tool kinds, ui.js play/pause swap) and only two of them are data. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

global.window = global;
global.document = undefined;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  → ' + detail : '')); }
}

const HTML = read('index.html');
const DRAW = read('js/draw.js');
const UI = read('js/ui.js');
const TREND = read('js/trend.js');
const CSS = read('css/app.css');

/* ---------------------------------------------------------------- load the glyph library */
vm.runInThisContext(read('js/util.js'), { filename: 'js/util.js' });
vm.runInThisContext(read('js/icons.js'), { filename: 'js/icons.js' });
const I = global.window.SD.Icons;

console.log('\n[1] the library answers its own contract');
check('the library registers on SD.Icons', !!I && typeof I.svg === 'function');
check('has() rejects an unknown name', I.has('not-a-glyph') === false);
check('has() accepts a real one', I.has('replay') === true);
check('glyphs are listed, not hidden', Array.isArray(I.glyphs) && I.glyphs.length > 40, I.glyphs.length);
const one = I.svg('volume');
check('a glyph is a 16×16 stroke box', /^<svg class="ic" viewBox="0 0 16 16"/.test(one));
check('a glyph never claims to be read', one.indexOf('aria-hidden="true"') > 0);
check('an unknown name falls back to a dot instead of an empty string', I.svg('not-a-glyph').indexOf('circle') > 0);

/* ---------------------------------------------------------------- every name in use */
function names(src, re) {
  const out = [];
  let m;
  while ((m = re.exec(src))) { for (let g = 1; g < m.length; g++) if (m[g]) out.push(m[g]); }
  return out;
}

/* Where a glyph name is written: an <i data-ic> slot in the page or in a JS-built strip, the `ic:`
   key of a drawing tool, the third argument of an icBtn() call, any name passed to swapIc(), the
   values of the chart-type map and the words the call layer can put in front of. Each list is
   derived from the source, not typed into this file, so a new button cannot be added unnoticed. */
const GLYPH_NAME = /^[a-z][a-z0-9]*$/;
/* swapIc() can be called with a ternary over names, so take the whole call and keep the tokens that
   look like a glyph — 'eyeoff' yes, '#replayPlay' and 'data-ic' no. */
function swapNames(src) {
  return (src.match(/swapIc\([^;]{0,200}\)/g) || [])
    .reduce((acc, call) => acc.concat((call.match(/'([^']*)'/g) || []).map(s => s.slice(1, -1))), [])
    .filter(n => GLYPH_NAME.test(n));
}
/* Both maps are literals whose values are glyph names, so read them the same way: the chart-type
   lead draws the selected mode, and ACT_IC pairs a Trends call word with its shape. */
function mapValues(src, name) {
  return names((src.match(new RegExp('const ' + name + ' = \\{[^}]*\\}')) || [''])[0], /:\s*'([a-z0-9]+)'/g);
}
const ACTS = mapValues(TREND, 'ACT_IC');

const USED = {
  htmlSlots: names(HTML, /data-ic="([a-z0-9]+)"/g),
  jsSlots: names(DRAW + UI + TREND, /data-ic="([a-z0-9]+)"/g),
  drawKinds: names(DRAW, /ic: '([a-z0-9]+)'/g),
  drawCalls: names(DRAW, /icBtn\('[^']*', '[^']*', '([a-z0-9]+)'/g),
  swaps: swapNames(UI + DRAW),
  chartTypes: mapValues(UI, 'TYPE_IC'),
  trendActs: ACTS
};
const allUsed = Object.keys(USED).reduce((acc, k) => acc.concat(USED[k]), []);

console.log('\n[2] nothing asks for a glyph that was never drawn');
check('the page references glyphs', USED.htmlSlots.length >= 20, USED.htmlSlots.length);
check('a strip built in JS carries slots too', USED.jsSlots.length >= 3, USED.jsSlots.join(','));
check('every drawing tool kind carries a glyph', USED.drawKinds.length >= 15, USED.drawKinds.length);
check('every icBtn() call names a glyph', USED.drawCalls.length >= 5, USED.drawCalls.length);
check('a state swap names a glyph too', USED.swaps.length >= 3, USED.swaps.join(','));
check('the chart-type map points at real shapes', USED.chartTypes.length === 7, USED.chartTypes.join(','));
check('the call layer has a word per direction', ACTS.length >= 3, ACTS.join(','));
const missing = allUsed.filter(n => !I.has(n));
check('no referenced name is missing', missing.length === 0, missing);
check('no referenced name is an empty geometry', I.glyphs.every(g => I.svg(g).length > 90),
  I.glyphs.filter(g => I.svg(g).length <= 90));

/* The reverse direction is a dead-code test, not a correctness one: a glyph nobody points at is a
   shape waiting for a meaning, so it must be used or removed. `dot` is the exception the library
   owns: it is what an unknown name falls back to, so nothing points at it by name. */
const unused = I.glyphs.filter(g => allUsed.indexOf(g) < 0 && g !== 'dot');
console.log('\n[3] every glyph in the library is pointed at by something');
check('no glyph is defined and never used', unused.length === 0, unused.join(', ') || 'none');

/* ---------------------------------------------------------------- hydrate against the real page */
console.log('\n[4] hydrate() fills the slots the page actually ships');
/* Rebuild the shipped <i data-ic> elements as the plain objects hydrate() touches, so the fill runs
   against the real page rather than a fixture that could drift from it. */
const slotRaw = (HTML.match(/<i[^>]*data-ic="[^"]+"[^>]*>/g) || []);
const slots = slotRaw.map(raw => {
  const el = { attrs: {}, html: '', classes: [] };
  let m;
  const re = /([a-zA-Z-]+)="([^"]*)"/g;
  while ((m = re.exec(raw))) el.attrs[m[1]] = m[2];
  el.getAttribute = k => (Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null);
  el.setAttribute = (k, v) => { el.attrs[k] = v; };
  el.classList = { add: c => el.classes.push(c) };
  return el;
});
global.document = { querySelectorAll: () => slots };
const res = I.hydrate(global.document);
check('every slot on the page was offered to the library', res.count === slots.length && slots.length > 20, res.count);
check('hydrate() reports no missing glyph on the shipped page', res.missing === 0, res.missing);
check('a filled slot gets an <svg>', slots.every(s => String(s.innerHTML).indexOf('<svg class="ic"') === 0));
check('a filled slot is marked so a re-hydrate can see it', slots.every(s => s.classes.indexOf('ic-slot') >= 0));
const bad = slots.filter(s => !s.innerHTML);
check('no slot was silently skipped', bad.length === 0, bad.map(s => s.getAttribute('data-ic')));

/* A slot the library does not know must say so on the element, not print a dot and hide the bug.
   The stub is one hoisted object because querySelectorAll() is called twice — a fresh literal per
   call would hand hydrate() an element this file never sees afterwards. */
const dud = {
  attrs: { 'data-ic': 'nope' }, classes: [], innerHTML: '',
  getAttribute: function (k) { return this.attrs[k] || null; },
  setAttribute: function (k, v) { this.attrs[k] = v; },
  classList: { add: () => {} }
};
global.document = { querySelectorAll: () => [dud] };
const miss = I.hydrate(global.document);
check('an unfilled slot is named on the element', miss.missing === 1 && dud.attrs['data-ic-missing'] === 'nope');
check('an unfilled slot keeps its box empty', dud.innerHTML === '');

/* ---------------------------------------------------------------- the words never vanish */
console.log('\n[5] a glyph button keeps the words it replaced');
/* Each overlay toggle, tool and panel tab must carry its name in the DOM and in a title: the shape is
   a shortcut, never the only label. Screen readers, find-in-page and a hover tip all read the text. */
const icBtnLines = (HTML.match(/<label class="ic-btn"[^>]*>[\s\S]*?<\/label>/g) || []);
check('the nine overlay toggles are glyph buttons', icBtnLines.length >= 9, icBtnLines.length);
check('each one carries its words in the DOM', icBtnLines.every(s => /class="ic-txt"/.test(s)));
check('each one carries a hover title', icBtnLines.every(s => /\stitle="[^"]{6,}"/.test(s)));
check('each one still owns its checkbox id', icBtnLines.every(s => /id="(tgl[A-Za-z]+|draw[A-Za-z]+)"/.test(s)));
const tabs = (HTML.match(/<button class="dt-btn[\s\S]*?<\/button>/g) || []);
check('the five desk panels each have a tab', tabs.length === 5, tabs.length);
check('a tab names its panel in text', tabs.every(s => /<span>[^<]{4,}<\/span>/.test(s)));
check('a tab says which panel it is via data-dp', tabs.every(s => /data-dp="[a-z]+"/.test(s)));
/* The JS keeps its own list of panel names; if it and the markup disagree, a panel can be opened that
   has no tab or a tab that opens nothing. */
const DPANELS = (UI.match(/const DPANELS = \[([^\]]*)\]/) || ['', ''])[1]
  .split(',').map(s => s.trim().replace(/'/g, '')).filter(Boolean);
const tabPanels = tabs.map(s => (s.match(/data-dp="([a-z]+)"/) || [])[1]);
const sections = (HTML.match(/<section class="dp[^"]*" data-dp="([a-z]+)"/g) || [])
  .map(s => (s.match(/data-dp="([a-z]+)"/) || [])[1]);
check('the tab strip, the panels and the JS list are the same five',
  DPANELS.join() === tabPanels.join() && DPANELS.join() === sections.join(),
  DPANELS.join() + ' | ' + tabPanels.join() + ' | ' + sections.join());
/* Each tab's count chip is written by id, so the id must exist and follow the dp<X> rule the painter
   builds from the panel name. */
DPANELS.forEach(p => {
  const id = 'dp' + p.charAt(0).toUpperCase() + p.slice(1);
  check('panel ' + p + ' has a count chip', HTML.indexOf('id="' + id + '"') >= 0, id);
});
check('a panel starts closed and only one is open',
  (HTML.match(/class="dp is-on"/g) || []).length === 1 && sections.length === 5);
const acts = (HTML.match(/<button id="(?:replayToggle|pngExport)"[\s\S]*?<\/button>/g) || []);
check('replay and snapshot keep visible words, not only a shape', acts.length === 2 && acts.every(s => /class="ic-txt"/.test(s)));

/* textContent on a glyph button deletes the <svg> along with the label, which is why util.js owns the
   two writers and every tab calls them: a state line in any module that assigns textContent to one of
   these buttons silently un-icons it, and only the shared helper can be watched. */
const UTIL = read('js/util.js');
check('util.js owns the label rewrite', /function setBtnLabel/.test(UTIL) && /\.ic-txt/.test(UTIL));
check('util.js owns the slot rewrite', /function swapIc/.test(UTIL) && /i\.innerHTML = SD\.Icons\.svg/.test(UTIL));
check('both are exported', /setBtnLabel, swapIc/.test((UTIL.match(/return \{[\s\S]*\};/) || [''])[0]));
check('ui.js rebinds them instead of re-implementing', /const setIcTxt = U\.setBtnLabel/.test(UI) && /const swapIc = U\.swapIc/.test(UI));
check('draw.js uses the shared swap for its eye', /U\.swapIc\(h\.closest/.test(DRAW));
check('an unknown name is refused, not drawn as a dot', /!SD\.Icons\.has\(name\)/.test(UTIL));
check('the play button swaps its glyph, not its whole face', /swapIc\(play, r\.playing \? 'pause' : 'play'\)/.test(UI));
check('the type lead swaps to the selected mode', /swapIc\(\$\('#chartTypeIc'\), TYPE_IC/.test(UI));
check('nothing assigns textContent to a glyph button',
  !/\$\('#(?:replayToggle|replayPlay|pngExport)'\)\.textContent/.test(UI));

/* Dynamic proof of the same rule, because the live page hit it: pressing play called setIcTxt() on
   #replayPlay, which is a glyph-only square, and the old helper wrote textContent — deleting the
   <svg> and leaving a 24 px box holding the word "Pause". The helper must never be able to do that
   again: no `.ic-txt` and an svg present means the state goes to aria-label. */
/* Dynamic proof of the same rule, because the live page hit it: pressing play called setIcTxt() on
   #replayPlay, which is a glyph-only square, and the old helper wrote textContent — deleting the
   <svg> and leaving a 24 px box holding the word "Pause". The helper must never be able to do that
   again: with no `.ic-txt` and an svg present, the state goes to the accessible name. */
function stubBtn(withTxt, withSvg) {
  const txt = withTxt ? { textContent: '' } : null;
  const svg = withSvg ? { tag: 'svg' } : null;
  const attrs = {};
  return {
    txt, attrs, textContent: '',
    querySelector: sel => (sel === '.ic-txt' ? txt : sel === 'svg' ? svg : null),
    setAttribute: (k, v) => { attrs[k] = v; },
    getAttribute: k => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null)
  };
}
const labeler = global.window.SD.U.setBtnLabel;
const wBtn = stubBtn(true, true);
labeler(wBtn, 'Replay on');
check('a button with a hidden label gets its words rewritten there', wBtn.txt.textContent === 'Replay on');
const gBtn = stubBtn(false, true);
labeler(gBtn, 'Pause');
check('a glyph-only square is not written through its own text', gBtn.textContent === '');
check('and its state moves to the accessible name', gBtn.getAttribute('aria-label') === 'Pause');
const pBtn = stubBtn(false, false);
labeler(pBtn, 'Sell');
check('a button with no glyph at all still takes plain text', pBtn.textContent === 'Sell');

/* And the same for the other writer. The chart-type lead IS the slot — <i class="dt-ic">, with no
   button around it — while every tool button OWNS a slot. A swapIc() that only searched downward
   left the lead frozen on "candles" through heikin and bars, which is exactly what the live page
   showed. Both forms must land. */
const swapper = global.window.SD.U.swapIc;
function contains(c) { return { contains: n => n === c }; }
function stubSwap(isSlot) {
  const mk = cls => {
    const o = {
      classList: contains(cls), innerHTML: '', attrs: {},
      setAttribute: (k, v) => { o.attrs[k] = v; },
      querySelector: sel => (sel === '.dt-ic' ? inner : null)
    };
    return o;
  };
  const inner = mk('dt-ic');
  const host = mk(isSlot ? 'dt-ic' : 'ic-btn');
  if (isSlot) return { host, inner: host };
  return { host, inner };
}
const lead = stubSwap(true);
swapper(lead.host, 'heikin');
check('handed the slot itself, the lead repaints',
  lead.inner.innerHTML.indexOf('<svg class="ic"') === 0 && lead.inner.attrs['data-ic'] === 'heikin',
  lead.inner.innerHTML);
const tool = stubSwap(false);
swapper(tool.host, 'eyeoff');
check('handed the button, its slot repaints', tool.inner.attrs['data-ic'] === 'eyeoff');
swapper(lead.host, 'no-such-glyph');
check('an unknown name leaves the last good glyph in place',
  lead.inner.attrs['data-ic'] === 'heikin' && /<svg/.test(lead.inner.innerHTML));
swapper(null, 'play');
check('a missing element is not an error', true);

/* ---------------------------------------------------------------- the stylesheet knows them */
console.log('\n[6] the sheet sizes the glyphs and the panels');
['.ic{', '.ic-txt{', '.ic-btn{', '.ic-act{', '.dt-ic{', '.desk-tabs{', '.dt-btn{', '.dt-c{', '.desk-panels{', '.dp{']
  .forEach(sel => check('app.css styles ' + sel.replace('{', ''), CSS.indexOf(sel) >= 0));
check('the words are hidden without display:none, so a reader still gets them',
  /\.ic-txt\{[^}]*clip-path:inset\(50%\)/.test(CSS) && !/\.ic-txt\{[^}]*display:none/.test(CSS));
check('a glyph-only button is a square, not a shrinking pill', /\.ic-btn\{[^}]*height:25px/.test(CSS));
check('the hidden checkbox stays clickable through its label',
  /\.ic-btn input\[type=checkbox\]\{[^}]*opacity:0/.test(CSS));
check('the pressed look comes from the checkbox itself', CSS.indexOf('.ic-btn:has(input:checked)') >= 0);
check('one open panel is a grid, the rest are not painted', /\.dp\.is-on\{display:grid\}/.test(CSS) && /\.dp\{display:none/.test(CSS));
check('a hidden panel cannot be forced open by an old class', /\.dp\[hidden\]\{display:none !important\}/.test(CSS));
check('the workspace no longer reserves a rail column',
  /\.workspace\{[^}]*grid-template-columns:minmax\(0,1fr\);/.test(CSS));
check('no orphan rail rule survives the restructure', !/^\.rail\{/m.test(CSS) && !/^\.tables\{/m.test(CSS));
/* Readability of the Trends cell, which prints a whole phrase per column now: one line while the
   column is wide, a break on a phone, never a clipped "Rever…". */
check('a Trends chip holds its words on one line while the column is wide',
  /\.tr-chip\{[^}]*white-space:nowrap\}/.test(CSS));
check('and breaks them on a phone instead of cutting the pattern off', (() => {
  const rule = CSS.search(/\.tr-chip\{[^}]*white-space:normal/);
  if (rule < 0) return false;
  const open = CSS.lastIndexOf('@media', rule);
  return open >= 0 && /max-width:\s*(760|720|700)px/.test(CSS.slice(open, open + 40));
})());
check('a disabled control looks disabled', /\.ghost-btn:disabled\{[^}]*opacity/.test(CSS) && /\.ic-btn:disabled\{[^}]*opacity/.test(CSS));

/* touch sizing: a 25 px square is a cursor target; the narrow-screen rules must widen it, and they
   must come after the desktop sizing so the cascade picks the thumb target. */
const RULE = '.ic-btn,.ic-btn.xs,.ic-btn.draw-tool{width:30px;min-width:30px;height:30px;padding:0}';
const ruleIdx = CSS.indexOf(RULE);
check('on a phone a glyph button is a 30 px thumb target', ruleIdx >= 0);
check('and it sits inside a max-width query that opens after the desktop rule',
  ruleIdx > 0 && CSS.lastIndexOf('@media (max-width:', ruleIdx) > CSS.indexOf('.ic-btn{'));
check('the glyph grows with the box', /\.ic-btn \.ic,\.dt-ic \.ic\{width:16px;height:16px\}/.test(CSS));
check('a Trends call glyph is sized to its 8.5 px line', /\.tr-call \.ic\{[^}]*width:10px/.test(CSS));

/* ---------------------------------------------------------------- script order */
console.log('\n[7] the page loads the library before it uses it');
const order = (HTML.match(/<script src="js\/([a-z]+)\.js"><\/script>/g) || [])
  .map(s => s.replace(/.*js\/([a-z]+)\.js.*/, '$1'));
check('icons.js loads right after util.js', order.indexOf('icons') === order.indexOf('util') + 1, order.slice(0, 4));
check('icons.js loads before draw.js', order.indexOf('icons') < order.indexOf('draw'), order);
check('icons.js loads before ui.js', order.indexOf('icons') < order.indexOf('ui'), order);
check('boot still runs last', /<script>SD\.boot\(\);<\/script>/.test(HTML));

/* ---------------------------------------------------------------- id agreement */
console.log('\n[8] every element the UI wires by id exists in the page');
{
  const declared = new Set((HTML.match(/id="[A-Za-z0-9_]+"/g) || []).map(s => s.slice(4, -1)));
  const used = [...new Set((UI.match(/\$\('#([A-Za-z0-9_]+)'\)/g) || []).map(s => s.slice(4, -2)))];
  const missing = used.filter(i => !declared.has(i));
  check('the page declares every id ui.js asks for', missing.length === 0, missing.join(', '));
  check('and the session window is among them',
    ['customFrom', 'customTo', 'customInterval', 'customLead', 'customGo', 'liveGo'].every(i => declared.has(i)),
    ['customFrom', 'customTo', 'customInterval', 'customLead', 'customGo', 'liveGo'].filter(i => !declared.has(i)).join(', '));
  check('with a preset chip per quick window',
    ['today', 'yesterday', '3d', '5d', '10d'].every(p => new RegExp('data-preset="' + p + '"').test(HTML)));
  check('hourly candles are the default interval of a hand-typed window',
    /<option value="60m" selected>/.test(HTML));
  check('and the bar count row still names the window it drew', /id="spanLabel"/.test(HTML));
}

/* ---------------------------------------------------------------- reach wiring */
console.log('\n[9] the date boxes carry the feed\'s own floor');
{
  const DATA = fs.readFileSync(path.join(__dirname, '..', 'js', 'data.js'), 'utf8');
  const ids = new Set((HTML.match(/id="[A-Za-z0-9_]+"/g) || []).map(s => s.slice(4, -1)));
  check('the window group prints how far back the chosen interval reaches', ids.has('winReach'));
  check('both boxes get a minimum date, so an unreachable past is refused where it is typed',
    /\$\('#customFrom'\)\.min/.test(UI) && /\$\('#customTo'\)\.min/.test(UI));
  check('the floor comes from the feed table, not a hand-typed year',
    /SD\.Data\.historyEarliestMs\(interval\)/.test(UI) && /const earliest = SD\.Data\.historyEarliestMs\(iv\)/.test(UI));
  check('a window wholly outside the reach never reaches the network',
    /if \(earliest !== null && w\.to < earliest\)/.test(UI));
  check('a refusal the trader can fix does not load a demo tape over it',
    /if \(!S\.model && !dated && !history\) demoFallback/.test(UI));
  check('switching the interval re-reads the floor', /U\.on\(\$\('#customInterval'\), 'change', syncReach\)/.test(UI));
  const codes = ['5m', '15m', '30m', '60m', '1d', '1wk', '1mo'];
  check('every interval the window offers is one the feed layer times',
    codes.every(c => new RegExp("'" + c + "': \\d+").test(DATA)),
    codes.filter(c => !new RegExp("'" + c + "': \\d+").test(DATA)).join(', '));
  check('and 2024 stays one switch away at daily candles', /<option value="1d">/.test(HTML));
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
