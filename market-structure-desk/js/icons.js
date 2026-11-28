/* Structure Desk — the tool glyphs.

   Every icon on the desk is one of these strings, inlined at boot by SD.Icons.hydrate(). They are
   drawn on a 16×16 grid in the current colour with no fills unless a dot carries meaning, which
   keeps them legible at 13px on a dark panel and at 8px on a phone, and means the desk ships no
   icon font and downloads nothing.

   A glyph is only ever a shortcut for a name it also carries: every slot keeps its text in the DOM
   (visually hidden) and its words in a title, so a tooltip, a screen reader and a keyboard user all
   still get "Close-weighted pivots", not a shape they have to guess. */
SD.Icons = (function () {
  'use strict';

  /* Geometry, not decoration: a stroke is the tool's own shape, so the drawing glyphs read as the
     line they lay down and the study glyphs read as the overlay they switch on. */
  const G = {
    /* --- chart overlays --- */
    volume: '<path d="M2 13.2h12.5"/><path d="M4.3 13.2V8.4"/><path d="M7.6 13.2V4.2"/><path d="M10.9 13.2V9.6"/>',
    structure: '<path d="M1.8 13.2h2.9V9.6h3V6.4h3V3.4h3"/>',
    doji: '<path d="M8 1.6v12.8"/><path d="M3 8h10"/>',
    hammer: '<path d="M8 1.4v2.2"/><path d="M8 7.6v6.8"/><rect x="5.9" y="3.6" width="4.2" height="4"/>',
    levels: '<path d="M2 3.6h12"/><path d="M2 8h12" stroke-dasharray="2.6 2"/><path d="M2 12.4h12"/>',
    trend: '<path d="M2.4 12.8 13.4 3.4"/><circle cx="2.4" cy="12.8" r="1.25" fill="currentColor"/><circle cx="13.4" cy="3.4" r="1.25" fill="currentColor"/>',
    fib: '<path d="M2 2.8h12"/><path d="M2 6.2h12" stroke-dasharray="2.6 2"/><path d="M2 9.8h12" stroke-dasharray="2.6 2"/><path d="M2 13.2h12"/>',
    log: '<path d="M2.4 2v11.2h11.6"/><path d="M3.6 12.4c3.8-.4 6.4-3.4 8.8-9"/>',
    close: '<path d="M6 1.8v12.4"/><rect x="4.2" y="5.4" width="3.6" height="6"/><circle cx="11.8" cy="6.6" r="1.7" fill="currentColor"/>',

    /* --- chart types --- */
    candles: '<path d="M5 1.8v12.4"/><rect x="3.2" y="5" width="3.6" height="6.4" fill="currentColor"/><path d="M11.4 2.6v10.8"/><rect x="9.6" y="6.2" width="3.6" height="5.2"/>',
    hollow: '<path d="M5 1.8v12.4"/><rect x="3.2" y="5" width="3.6" height="6.4"/><path d="M11.4 2.6v10.8"/><rect x="9.6" y="6.2" width="3.6" height="5.2"/>',
    ohlc: '<path d="M4.6 2.6v10.8M2.4 5.4h4.4M2.4 10.2h4.4"/><path d="M11.4 2.6v10.8M9.2 4.2h4.4M9.2 9.4h4.4"/>',
    heikin: '<path d="M4.4 3.4v9.2M11.2 3.4v9.2"/><rect x="2.8" y="6.6" width="3.2" height="4.4"/><rect x="9.6" y="4.4" width="3.2" height="4.8"/>',
    area: '<path d="M2 12.8 5.4 7l3.6 2.8L14 3.4" /><path d="M2 13.4h12.4" stroke="none"/><path d="M2 12.8 5.4 7l3.6 2.8L14 3.4V13.4H2z" fill="currentColor" opacity=".22" stroke="none"/>',
    linechart: '<path d="M2 12.4 5.6 6.8l3.4 3L14 3.4"/>',
    both: '<path d="M2 12.4 5.6 7.2l3.4 2.6L14 3.2"/><path d="M6.6 13.4V9.6"/><rect x="5.4" y="9.4" width="2.4" height="3.2" fill="currentColor"/>',

    /* --- actions --- */
    camera: '<path d="M1.8 5.2h2.6l1.4-2h4.4l1.4 2h2.6v8.6H1.8z"/><circle cx="8" cy="9.4" r="2.7"/>',
    replay: '<path d="M14.2 8a6.2 6.2 0 1 1-2.6-5"/><path d="M14.6 2.2v3.4h-3.4"/><path d="M6.4 5.6 10.6 8l-4.2 2.4z" fill="currentColor"/>',
    play: '<path d="M4.6 3 12.4 8l-7.8 5z" fill="currentColor"/>',
    pause: '<path d="M5.6 3.2v9.6M10.4 3.2v9.6" stroke-width="2"/>',
    prev: '<path d="M12.6 3v10"/><path d="M11.2 8 4.4 3.4v9.2z" fill="currentColor"/>',
    next: '<path d="M3.4 3v10"/><path d="M4.8 8l6.8-4.6v9.2z" fill="currentColor"/>',
    first: '<path d="M3.2 3v10"/><path d="M13.4 3.6 6.4 8l7 4.4z" fill="currentColor"/>',
    last: '<path d="M12.8 3v10"/><path d="M2.6 3.6 9.6 8l-7 4.4z" fill="currentColor"/>',
    download: '<path d="M8 2.2v7.6"/><path d="M4.6 6.8 8 10.2l3.4-3.4"/><path d="M2.2 13.4h11.6"/>',
    upload: '<path d="M8 10.2V2.6"/><path d="M4.6 5.8 8 2.4l3.4 3.4"/><path d="M2.2 13.4h11.6"/>',
    bell: '<path d="M4.2 11.4c0-4.2 1-7 3.8-7s3.8 2.8 3.8 7"/><path d="M2.4 11.4h11.2"/><path d="M6.4 13.6a1.7 1.7 0 0 0 3.2 0"/>',
    eye: '<path d="M1.6 8c2.4-3.8 4.2-5.2 6.4-5.2S12 4.2 14.4 8c-2.4 3.8-4.2 5.2-6.4 5.2S4 11.8 1.6 8z"/><circle cx="8" cy="8" r="2"/>',
    eyeoff: '<path d="M2 2 14 14"/><path d="M1.6 8c2.4-3.8 4.2-5.2 6.4-5.2S12 4.2 14.4 8c-2.4 3.8-4.2 5.2-6.4 5.2S4 11.8 1.6 8z"/>',
    trash: '<path d="M2.6 4.2h10.8"/><path d="M5.6 4.2V2.4h4.8v1.8"/><path d="M3.8 4.2l.8 9.4h6.8l.8-9.4"/>',
    undo: '<path d="M6 5.4H11a3.4 3.4 0 0 1 0 6.8H6.6"/><path d="M8.6 2.6 5.6 5.4l3 2.8"/>',
    redo: '<path d="M10 5.4H5a3.4 3.4 0 0 0 0 6.8h4.4"/><path d="M7.4 2.6l3 2.8-3 2.8"/>',
    buy: '<path d="M2.6 11.4 6.6 7l3 2.8L14 4.4"/><path d="M10.4 4.2H14v3.6"/>',
    sell: '<path d="M2.6 5.4 6.6 9.8l3-2.8L14 12.4"/><path d="M10.4 12.6H14V9"/>',
    hold: '<path d="M2.6 8h10.8"/><path d="M9.6 5.4 12.4 8l-2.8 2.6"/>',

    /* --- panels --- */
    read: '<circle cx="3" cy="4.2" r="1.1" fill="currentColor"/><path d="M6 4.2h8"/><circle cx="3" cy="8" r="1.1" fill="currentColor"/><path d="M6 8h8"/><circle cx="3" cy="11.8" r="1.1" fill="currentColor"/><path d="M6 11.8h6"/>',
    patterns: '<rect x="1.8" y="1.8" width="5.4" height="5.4"/><rect x="8.8" y="1.8" width="5.4" height="5.4"/><rect x="1.8" y="8.8" width="5.4" height="5.4"/><rect x="8.8" y="8.8" width="5.4" height="5.4"/>',
    tools: '<path d="M12.6 2.4 13.6 3.4 5.4 11.6l-3 1 1-3z"/><path d="M10.6 4.4 11.6 5.4"/>',

    /* --- drawing tools: the glyph is the line the tool lays down --- */
    segment: '<path d="M3 13 13 3"/><circle cx="3" cy="13" r="1.35" fill="currentColor"/><circle cx="13" cy="3" r="1.35" fill="currentColor"/>',
    ray: '<path d="M3 13 13.4 2.6"/><circle cx="3" cy="13" r="1.35" fill="currentColor"/><path d="M9.6 2.4h4v4"/>',
    xline: '<path d="M4.4 11.6 11.6 4.4"/><path d="M1.4 14.6 3.6 12.4" stroke-dasharray="1.6 1.6"/><path d="M12.4 3.6l2.2-2.2" stroke-dasharray="1.6 1.6"/>',
    hline: '<path d="M1.6 8h12.8"/><circle cx="6" cy="8" r="1.35" fill="currentColor"/>',
    vline: '<path d="M8 1.6v12.8"/><circle cx="8" cy="5.4" r="1.35" fill="currentColor"/>',
    rect: '<rect x="2.4" y="4.6" width="11.2" height="6.8"/>',
    ellipse: '<ellipse cx="8" cy="8" rx="5.6" ry="4.2"/>',
    channel: '<path d="M2 10.4 14 4.4"/><path d="M2 13.4 14 7.4"/>',
    fibext: '<path d="M1.6 3.4h9"/><path d="M1.6 7h9" stroke-dasharray="2.4 1.8"/><path d="M1.6 10.6h9"/><path d="M12.4 7h2.4"/><path d="M13.4 5.8 14.8 7l-1.4 1.2"/>',
    pitchfork: '<path d="M3 2.4v4.2L8 10l5-3.4V2.4"/><path d="M8 10v4.2"/>',
    mm: '<path d="M2.4 11 5.6 6"/><path d="M6.6 11 9.8 6"/><path d="M11.2 8.5h3.2"/><path d="M13 6.9l1.6 1.6L13 10.1"/>',
    arrow: '<path d="M2.8 13.2 12.6 3.4"/><path d="M7.6 3.2h5.2v5.2"/>',
    text: '<path d="M3.2 4.4h9.6"/><path d="M8 4.4v8.4"/>',
    brush: '<path d="M1.8 12.4c2.4-.6 3-4.4 5-4.4s2.2 3.4 4 3.4 2.2-2.4 3.4-3.4"/>',
    pick: '<path d="M4 2.2v10.4l2.6-2.6 1.8 3.8 1.9-.9-1.8-3.7H12z" fill="currentColor"/>',
    dot: '<circle cx="8" cy="8" r="2" fill="currentColor"/>'
  };

  function has(name) { return Object.prototype.hasOwnProperty.call(G, name); }

  function svg(name, cls) {
    return '<svg class="ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 16 16" aria-hidden="true" focusable="false">' +
      (G[name] || G.dot) + '</svg>';
  }

  /* Fill every <i data-ic="…"> slot in the page. The element that carries the slot keeps its text
     and its title, so nothing is lost to a reader who cannot see the glyph. */
  function hydrate(root) {
    const host = root || document;
    const slots = host.querySelectorAll('[data-ic]');
    let missing = 0;
    for (let i = 0; i < slots.length; i++) {
      const el = slots[i];
      const name = el.getAttribute('data-ic');
      if (!has(name)) { missing++; el.setAttribute('data-ic-missing', name); continue; }
      el.innerHTML = svg(name);
      el.classList.add('ic-slot');
    }
    return { count: slots.length, missing: missing };
  }

  return { svg: svg, has: has, hydrate: hydrate, get glyphs() { return Object.keys(G); } };
})();
