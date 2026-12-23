/* Chess with Maya - the art: the pieces and the icons.
 *
 * The pieces are MAYA Android's own pictures (res/drawable-nodpi/chess_*.webp, copied to img/), as
 * ui/chess/ChessPieces.kt draws them (docs/chess.md Round 2: "theme = Android's"):
 *   - Classic (`chess_f_*`, the default): a square picture that IS the square, the piece standing on
 *     its bottom edge;
 *   - 3D (`chess_{w,b}_*`): a 4:5 sprite 1.716 squares wide, its foot at (0.5, 0.6588) of the picture
 *     put at 0.70 of the square from its top, so the piece stands a third of a square above it.
 * The set is chosen on the home screen (setSet), kept in localStorage by the page.
 *
 * The VECTOR set below is the fallback for a picture that does not load: MAYA Android's earlier
 * set (ui/chess/ChessPieces.kt at 5dfac2a7, the "unioned
 * paths" version), path for path: each piece is a closed silhouette in a 1 x 1 box (y down) made
 * of parts, plus a few detail strokes. Android unions the parts with Path.op; SVG gets the same
 * picture without a boolean op:
 *   - the FILL is one rect clipped by a <clipPath> holding every part (a clip path is the union of
 *     its children, whatever their winding), so a gradient and a gloss run across the whole piece;
 *   - the OUTLINE is every part stroked at twice the width UNDER that fill, so only its outer half
 *     shows and the seams inside the silhouette are covered.
 * Drop shadow, ground shadow, vertical body gradient, top-left gloss, detail strokes: the
 * ChessTheme.kt colours, value for value. No image file, no font glyph, nothing downloaded.
 *
 * window.ChessArt = { defs(), piece(code, cls), icon(name, size) }.  Plain ES2019.
 */
(function () {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';

  // ChessTheme.kt (pieces): ivory and ebony with a cool tint.
  var COL = {
    w: { top: '#FFFFFF', bottom: '#D6DCE8', line: '#2B3150', detail: '#8E97B3', gloss: 'rgba(255,255,255,0.45)' },
    b: { top: '#545B78', bottom: '#151827', line: '#07080F', detail: '#B7BED6', gloss: 'rgba(255,255,255,0.25)' }
  };
  var SHADOW_A = 0.32;           // ChessTheme.Shadow = 0x52000000
  var OUTLINE = 0.032;           // ChessPieces: Stroke(width = 0.032f)
  var DETAIL = 0.026;

  function n(v) { return Math.round(v * 10000) / 10000; }
  function rrect(l, t, r, b, rad) {
    return '<rect x="' + n(l) + '" y="' + n(t) + '" width="' + n(r - l) + '" height="' + n(b - t) + '" rx="' + n(rad || 0) + '"/>';
  }
  function oval(l, t, r, b) {
    return '<ellipse cx="' + n((l + r) / 2) + '" cy="' + n((t + b) / 2) + '" rx="' + n((r - l) / 2) + '" ry="' + n((b - t) / 2) + '"/>';
  }
  function path(d) { return '<path d="' + d + '"/>'; }
  function base() {
    // Pedestal: a wide rounded foot and a narrower ring above it.
    return [rrect(0.20, 0.80, 0.80, 0.90, 0.04), rrect(0.27, 0.74, 0.73, 0.81, 0.025)];
  }
  /** A body that flares from `top` (half width w0) down to the ring (half width w1). */
  function flare(top, w0, w1) {
    return path('M' + n(0.5 - w0) + ' ' + n(top) +
      ' C' + n(0.5 - w0) + ' ' + n(top + 0.12) + ' ' + n(0.5 - w1 + 0.02) + ' 0.64 ' + n(0.5 - w1) + ' 0.75' +
      ' L' + n(0.5 + w1) + ' 0.75' +
      ' C' + n(0.5 + w1 - 0.02) + ' 0.64 ' + n(0.5 + w0) + ' ' + n(top + 0.12) + ' ' + n(0.5 + w0) + ' ' + n(top) + ' Z');
  }
  function collar(y, half) { return 'M' + n(0.5 - half) + ' ' + n(y) + ' L' + n(0.5 + half) + ' ' + n(y); }
  var RING = 'M0.25 0.805 L0.75 0.805';

  var SHAPES = {
    P: {
      parts: [oval(0.375, 0.17, 0.625, 0.42), rrect(0.35, 0.41, 0.65, 0.47, 0.03), flare(0.46, 0.085, 0.19)].concat(base()),
      details: [collar(0.47, 0.13), RING]
    },
    R: {
      parts: [
        rrect(0.27, 0.15, 0.37, 0.25, 0), rrect(0.45, 0.15, 0.55, 0.25, 0), rrect(0.63, 0.15, 0.73, 0.25, 0),
        rrect(0.27, 0.24, 0.73, 0.33, 0.015),
        path('M0.33 0.32 L0.35 0.70 L0.65 0.70 L0.67 0.32 Z'),
        rrect(0.30, 0.68, 0.70, 0.75, 0.02)
      ].concat(base()),
      details: ['M0.34 0.335 L0.66 0.335', 'M0.35 0.685 L0.65 0.685', 'M0.42 0.46 L0.58 0.46', 'M0.40 0.57 L0.48 0.57', RING]
    },
    B: {
      parts: [
        oval(0.455, 0.07, 0.545, 0.16),
        path('M0.5 0.14 C0.40 0.22 0.33 0.31 0.36 0.42 C0.38 0.47 0.43 0.49 0.5 0.49 C0.57 0.49 0.62 0.47 0.64 0.42 C0.67 0.31 0.60 0.22 0.5 0.14 Z'),
        rrect(0.37, 0.48, 0.63, 0.54, 0.03),
        flare(0.53, 0.075, 0.18)
      ].concat(base()),
      details: ['M0.56 0.24 L0.47 0.37', collar(0.54, 0.12), RING]
    },
    N: {
      parts: [
        path('M0.71 0.76 C0.77 0.58 0.76 0.37 0.63 0.24 L0.62 0.10 L0.53 0.19 C0.41 0.19 0.31 0.28 0.23 0.42 ' +
             'Q0.17 0.50 0.23 0.56 L0.31 0.57 C0.38 0.55 0.44 0.51 0.48 0.46 C0.45 0.56 0.36 0.65 0.33 0.76 Z')
      ].concat(base()),
      details: ['M0.64 0.27 C0.71 0.38 0.72 0.52 0.68 0.66', 'M0.21 0.52 L0.28 0.53', RING],
      dots: [[0.42, 0.31, 0.027], [0.245, 0.465, 0.014]]
    },
    Q: {
      parts: [
        path('M0.31 0.49 L0.19 0.21 L0.37 0.36 L0.35 0.15 L0.46 0.33 L0.5 0.11 L0.54 0.33 L0.65 0.15 L0.63 0.36 L0.81 0.21 L0.69 0.49 Z')
      ].concat([[0.19, 0.21], [0.35, 0.15], [0.5, 0.11], [0.65, 0.15], [0.81, 0.21]].map(function (p) {
        return oval(p[0] - 0.04, p[1] - 0.04, p[0] + 0.04, p[1] + 0.04);
      })).concat([rrect(0.30, 0.47, 0.70, 0.54, 0.03), flare(0.53, 0.13, 0.21)]).concat(base()),
      details: ['M0.33 0.43 Q0.5 0.39 0.67 0.43', collar(0.54, 0.17), RING]
    },
    K: {
      parts: [
        rrect(0.465, 0.03, 0.535, 0.21, 0.012), rrect(0.41, 0.075, 0.59, 0.135, 0.012),
        path('M0.31 0.50 C0.16 0.36 0.24 0.20 0.38 0.22 C0.45 0.23 0.49 0.28 0.5 0.31 C0.51 0.28 0.55 0.23 0.62 0.22 C0.76 0.20 0.84 0.36 0.69 0.50 Z'),
        rrect(0.29, 0.48, 0.71, 0.55, 0.03), flare(0.54, 0.14, 0.21)
      ].concat(base()),
      details: ['M0.33 0.44 Q0.5 0.40 0.67 0.44', 'M0.5 0.32 L0.5 0.42', collar(0.55, 0.17), RING]
    }
  };

  function pieceSymbol(c, t) {
    var sh = SHAPES[t], col = COL[c], parts = sh.parts.join('');
    var s = '<symbol id="pc-' + c + t + '" viewBox="0 0 1 1" overflow="visible">';
    // Ground shadow (ChessPieces: 0.62 x 0.13 at y 0.88, alpha 0.55 * 1.6 of Shadow).
    s += '<ellipse class="pc-ground" cx="0.5" cy="0.88" rx="0.31" ry="0.065" fill="url(#pc-ground)"/>';
    // Drop shadow: the silhouette, offset down-right.
    s += '<g transform="translate(0.018 0.028)"><rect width="1" height="1" fill="#000" fill-opacity="' + n(SHADOW_A * 0.55) +
         '" clip-path="url(#pc-clip-' + t + ')"/></g>';
    // Outline: every part stroked at twice the width, under the fill.
    s += '<g fill="none" stroke="' + col.line + '" stroke-width="' + n(OUTLINE * 2) + '" stroke-linejoin="round">' + parts + '</g>';
    s += '<rect width="1" height="1" fill="url(#pc-body-' + c + ')" clip-path="url(#pc-clip-' + t + ')"/>';
    s += '<rect width="1" height="1" fill="url(#pc-gloss-' + c + ')" clip-path="url(#pc-clip-' + t + ')"/>';
    s += '<g fill="none" stroke="' + col.detail + '" stroke-width="' + DETAIL + '" stroke-linecap="round" stroke-linejoin="round">';
    for (var i = 0; i < sh.details.length; i++) s += '<path d="' + sh.details[i] + '"/>';
    s += '</g>';
    if (sh.dots) {
      for (var j = 0; j < sh.dots.length; j++) {
        var d = sh.dots[j];
        s += '<circle cx="' + d[0] + '" cy="' + d[1] + '" r="' + d[2] + '" fill="' + (c === 'w' ? col.line : col.detail) + '"/>';
      }
    }
    return s + '</symbol>';
  }

  function defs() {
    var s = '<svg xmlns="' + NS + '" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden" aria-hidden="true"><defs>';
    s += '<radialGradient id="pc-ground"><stop offset="0" stop-color="#000" stop-opacity="' + n(SHADOW_A * 0.55 * 1.6) +
         '"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>';
    ['w', 'b'].forEach(function (c) {
      var col = COL[c];
      s += '<linearGradient id="pc-body-' + c + '" gradientUnits="userSpaceOnUse" x1="0" y1="0.08" x2="0" y2="0.92">' +
           '<stop offset="0" stop-color="' + col.top + '"/><stop offset="1" stop-color="' + col.bottom + '"/></linearGradient>';
      s += '<linearGradient id="pc-gloss-' + c + '" gradientUnits="userSpaceOnUse" x1="0.2" y1="0.1" x2="0.62" y2="0.55">' +
           '<stop offset="0" stop-color="' + col.gloss + '"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>';
    });
    Object.keys(SHAPES).forEach(function (t) {
      s += '<clipPath id="pc-clip-' + t + '">' + SHAPES[t].parts.join('') + '</clipPath>';
    });
    ['w', 'b'].forEach(function (c) { Object.keys(SHAPES).forEach(function (t) { s += pieceSymbol(c, t); }); });
    // The check glow and the capture burst (ChessTheme.Check / Burst).
    s += '<radialGradient id="cb-check"><stop offset="0" stop-color="#FF3B4E" stop-opacity="0.95"/>' +
         '<stop offset="0.55" stop-color="#FF3B4E" stop-opacity="0.35"/><stop offset="1" stop-color="#FF3B4E" stop-opacity="0"/></radialGradient>';
    return s + '</defs></svg>';
  }

  /** The vector piece (the fallback): `code` = "wK", "bP", ... */
  function vector(code) {
    if (!code || code.length < 2 || !SHAPES[code[1]]) return '';
    return '<svg class="pc-art pc-vec" viewBox="0 0 1 1" overflow="visible" aria-hidden="true"><use href="#pc-' +
           code[0] + code[1] + '"/></svg>';
  }

  var NAMES = { P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };
  var IMG = '/studio/static/chess/img/';
  var SET = 'flat';                       // 'flat' (Classic, Android's default) | '3d'
  var failed = false;                     // a picture that did not load: the vector set from then on

  function src(code, set) {
    var c = code[0] === 'b' ? 'b' : 'w';
    return IMG + (set === '3d' ? 'chess_' : 'chess_f_') + c + '_' + NAMES[code[1]] + '.webp';
  }

  /**
   * One piece as markup, in the chosen set: a box the size of a square (`.pcb`), the picture placed
   * in it by the set's geometry (CSS: .pcb.flat / .pcb.d3). The box carries the transforms (the hop,
   * the lift, the topple), with its origin at the piece's foot.
   */
  function piece(code) {
    if (!code || code.length < 2 || !NAMES[code[1]]) return '';
    if (failed) return '<span class="pcb vec" data-code="' + code + '">' + vector(code) + '</span>';
    return '<span class="pcb ' + (SET === '3d' ? 'd3' : 'flat') + '" data-code="' + code + '"><img class="pc-art pc-img" src="' +
           src(code, SET) + '" alt="" draggable="false"></span>';
  }

  /** A picture that fails (a packaging fault, a missing file) falls back to the vector piece. */
  function fallback(img) {
    var box = img.parentNode;
    if (!box || !box.getAttribute) return;
    failed = true;
    box.className = 'pcb vec';
    box.innerHTML = vector(box.getAttribute('data-code') || '');
  }

  var preloaded = [];
  function preload() {
    ['w', 'b'].forEach(function (c) {
      Object.keys(NAMES).forEach(function (t) {
        ['flat', '3d'].forEach(function (set) { var im = new Image(); im.src = src(c + t, set); preloaded.push(im); });
      });
    });
    var board = new Image(); board.src = IMG + 'chess_board.webp'; preloaded.push(board);
  }

  function setSet(s) { SET = s === '3d' ? '3d' : 'flat'; }
  function getSet() { return SET; }

  // The icons: the mockup's 24 x 24 stroke language (GzIcons.kt), round caps, one colour (currentColor).
  var ICONS = {
    back: '<path d="M15 5l-7 7 7 7"/>',
    forward: '<path d="M9 5l7 7-7 7"/>',
    play: '<path d="M7 4.5v15l13-7.5z" fill="currentColor" stroke="none"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    speaker: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6"/><path d="M18.2 6.5a8 8 0 0 1 0 11"/>',
    mute: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
    undo: '<path d="M9 13.5L4.5 9 9 4.5"/><path d="M4.5 9H14a5.5 5.5 0 0 1 0 11h-3.5"/>',
    hint: '<path d="M9.5 18h5M10.5 21h3"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>',
    flag: '<path d="M5.5 21V4"/><path d="M5.5 4.5h12l-2.5 4 2.5 4h-12"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2.2"/>',
    trophy: '<path d="M8 4h8v5.5a4 4 0 0 1-8 0z"/><path d="M8 6H5.2a3 3 0 0 0 3.1 4.2"/><path d="M16 6h2.8a3 3 0 0 1-3.1 4.2"/><path d="M12 13.5V17M8.5 20h7M10 17h4"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><path d="M12 7.6v.2"/>',
    replay: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4v4.3h4.3"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
    book: '<path d="M3.5 5h5.5a3 3 0 0 1 3 3v12a2.5 2.5 0 0 0-2.5-2.5H3.5z"/><path d="M20.5 5H15a3 3 0 0 0-3 3v12a2.5 2.5 0 0 1 2.5-2.5h6z"/>',
    target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><path d="M12 11.6v.8"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    chart: '<path d="M4 20h16"/><path d="M7 16.5V11M12 16.5V6.5M17 16.5v-4"/>',
    home: '<path d="M4 11l8-6.5 8 6.5"/><path d="M6.5 9.5V20h11V9.5"/>',
    first: '<path d="M17 5l-7 7 7 7M7 5v14"/>',
    last: '<path d="M7 5l7 7-7 7M17 5v14"/>',
    close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    eye: '<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
    grid: '<rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="M12 4v16M4 12h16"/><path d="M4.6 4.6h7v7h-7zM12.4 12.4h7v7h-7z" fill="currentColor" stroke="none" opacity=".45"/>',
    dice: '<rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M9 9h.01M15 15h.01M15 9h.01M9 15h.01M12 12h.01" stroke-width="3"/>'
  };

  function icon(name, size) {
    var body = ICONS[name] || '';
    var s = size || 24;
    return '<svg class="gz-ic" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"' +
           ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
  }

  document.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t.classList && t.classList.contains('pc-img')) fallback(t);
  }, true);

  window.ChessArt = { defs: defs, piece: piece, vector: vector, icon: icon, setSet: setSet, getSet: getSet, preload: preload,
                      src: src, SHAPES: Object.keys(SHAPES), usingVector: function () { return failed; } };
})();
