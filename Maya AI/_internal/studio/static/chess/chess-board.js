/* Chess with Maya - the board: squares, marks, pieces, arrows, and the hand that moves them.
 *
 * A port of MAYA Android's ui/chess/ChessBoard.kt as it is now: the board edge to edge (Lakdi = the
 * rendered wood picture, Hara / Neela = flat squares in ChessArt.THEMES' colour pairs), coordinates
 * on the edge squares, the marks a player needs (last move, selection, legal dots and capture rings,
 * the check glow, arrows), the pieces from ChessArt (Classic = the figurine set, one picture per
 * square; 3D = the rendered set, standing a third of a square above its square, drawn back row
 * first), and the motion: a move slides (castling slides the rook too), a capture fades under a
 * burst (en passant takes the pawn beside), a dragged piece lifts, a mated king topples. Input: tap
 * a piece then a square, or drag; a promotion opens a picker; in `tap` mode the board is a square
 * picker (a lesson's "tap e4").
 *
 * PREMOVES (the PC's own, docs/chess.md Round 2): while it is not his turn the board takes his
 * pieces against `pre` (the snapshot's `pre_legal`) instead of `legal`; a target is tinted, not
 * dotted; a queued premove is shown on its two squares (`premove`); a click on an empty square that
 * is no target cancels it (`onPremoveCancel`).
 *
 * It decides nothing. Highlights come only from the lists it is handed; a move is a request
 * (`onMove(uci, viaDrag, pre)`), and the board waits for the next snapshot. The one thing it shows
 * before Python answers is a piece he DROPPED on a square the list allows, and a premove he queued;
 * a refusal puts them back (`cancelDrop`).
 *
 * Motion is CSS transitions and keyframes only: no requestAnimationFrame loop, so a board that is
 * not moving costs nothing. prefers-reduced-motion: no slide, no burst, no topple.
 *
 * window.ChessBoard(host, {onMove, onSquare, onPremoveCancel}) -> board.  Plain ES2019.
 */
(function () {
  'use strict';

  var FILES = 'abcdefgh';
  var SLIDE_MS = 300;            // ChessBoard.kt: tween(300, FastOutSlowIn)
  var PROMO = ['q', 'r', 'b', 'n'];

  function sqName(i) { return FILES[i % 8] + String(Math.floor(i / 8) + 1); }
  function sqIndex(name) {
    if (!name || name.length < 2) return -1;
    var f = FILES.indexOf(name[0]), r = parseInt(name[1], 10) - 1;
    return (f < 0 || r < 0 || r > 7) ? -1 : r * 8 + f;
  }
  function isLight(i) { return ((i % 8) + Math.floor(i / 8)) % 2 === 1; }
  function reducedMotion() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  /**
   * What a move does to a board, for DRAWING only (the move itself was checked by Python, or is in
   * a list Python sent): castling takes the rook along, en passant the pawn beside, a promotion
   * becomes its piece. Returns {board, anim} or null when the from-square is empty.
   */
  function applyUci(board, uci) {
    var b = (board || []).slice(), f = sqIndex(uci.slice(0, 2)), t = sqIndex(uci.slice(2, 4));
    var pc = b[f];
    if (!pc || t < 0) return null;
    var captured = b[t] || '', capSq = uci.slice(2, 4), rook = null;
    if (pc[1] === 'K' && Math.abs(t - f) === 2) {
      var rf = t > f ? f + 3 : f - 4, rt = t > f ? f + 1 : f - 1;
      rook = { from: sqName(rf), to: sqName(rt) };
      b[rt] = b[rf]; b[rf] = '';
    }
    if (pc[1] === 'P' && (t % 8) !== (f % 8) && !b[t]) {
      var cs = t + (pc[0] === 'w' ? -8 : 8);
      captured = b[cs] || ''; capSq = sqName(cs); b[cs] = '';
    }
    b[t] = uci.length > 4 ? pc[0] + uci[4].toUpperCase() : pc;
    b[f] = '';
    return { board: b, anim: { from: uci.slice(0, 2), to: uci.slice(2, 4), rook: rook, capSq: capSq, captured: captured } };
  }

  function ChessBoard(host, opts) {
    if (!(this instanceof ChessBoard)) return new ChessBoard(host, opts);
    this.host = host;
    this.opts = opts || {};
    this.view = { board: [], flipped: false, legal: [], pre: [], premove: null, last: null, check: null, arrows: [], marks: {}, toppled: null, mode: 'none' };
    this.selected = -1;
    this.drag = null;            // {from, x0, y0, moved, el}
    this.pendingDrop = null;     // {uci, board}
    this.pendingPre = null;      // a premove sent and not yet in a snapshot; '' = a cancel sent
    this.promo = null;           // [uci, ...] while the picker is open
    this.timers = [];
    this.anims = 0;
    this.builtFlip = null;
    this.build();
  }

  ChessBoard.prototype.build = function () {
    var h = this.host;
    h.classList.add('cb');
    h.setAttribute('role', 'img');
    h.setAttribute('aria-label', 'Chess board');
    h.innerHTML =
      '<div class="cb-inner">' +
        '<div class="cb-wood"></div>' +
        '<div class="cb-squares"></div>' +
        '<div class="cb-marks"></div>' +
        '<div class="cb-pieces"></div>' +
        '<svg class="cb-arrows" viewBox="0 0 8 8" preserveAspectRatio="none" aria-hidden="true"></svg>' +
        '<div class="cb-fx"></div>' +
        '<div class="cb-over"></div>' +
      '</div>';
    this.inner = h.querySelector('.cb-inner');
    this.woodEl = h.querySelector('.cb-wood');
    this.squaresEl = h.querySelector('.cb-squares');
    this.marksEl = h.querySelector('.cb-marks');
    this.arrowsEl = h.querySelector('.cb-arrows');
    this.piecesEl = h.querySelector('.cb-pieces');
    this.fxEl = h.querySelector('.cb-fx');
    this.overEl = h.querySelector('.cb-over');
    var self = this;
    this.inner.addEventListener('pointerdown', function (e) { self.onDown(e); });
    this.inner.addEventListener('pointermove', function (e) { self.onMoveEv(e); });
    this.inner.addEventListener('pointerup', function (e) { self.onUp(e); });
    this.inner.addEventListener('pointercancel', function () { self.endDrag(true); });
    this.inner.addEventListener('lostpointercapture', function () { if (self.drag && self.drag.moved) self.endDrag(true); });
    this.overEl.addEventListener('click', function (e) { self.onOverClick(e); });
  };

  // ── geometry ────────────────────────────────────────────────────────────
  ChessBoard.prototype.cell = function (i) {
    var f = i % 8, r = Math.floor(i / 8), fl = this.view.flipped;
    return { c: fl ? 7 - f : f, r: fl ? r : 7 - r };
  };
  ChessBoard.prototype.xy = function (i) {
    var p = this.cell(i);
    return 'translate(' + (p.c * 100) + '%,' + (p.r * 100) + '%)';
  };
  /** Squares and marks are placed by left/top, which Chrome snaps to whole pixels: no hairline seams
   *  between squares (a transform is not snapped). Pieces move by transform, so they can slide. */
  ChessBoard.prototype.lt = function (i) {
    var p = this.cell(i);
    return 'left:' + (p.c * 12.5) + '%;top:' + (p.r * 12.5) + '%';
  };
  ChessBoard.prototype.at = function (clientX, clientY) {
    var b = this.inner.getBoundingClientRect();
    var s = b.width / 8;
    var c = Math.floor((clientX - b.left) / s), r = Math.floor((clientY - b.top) / s);
    if (c < 0 || c > 7 || r < 0 || r > 7) return -1;
    var f = this.view.flipped ? 7 - c : c, rank = this.view.flipped ? r : 7 - r;
    return rank * 8 + f;
  };

  // ── which list the hand works from ──────────────────────────────────────
  /** His turn: `legal`. Not his turn: `pre` (premoves). */
  ChessBoard.prototype.preMode = function () {
    return this.view.mode === 'move' && !(this.view.legal || []).length && (this.view.pre || []).length > 0;
  };
  ChessBoard.prototype.active = function () { return this.preMode() ? this.view.pre : (this.view.legal || []); };
  ChessBoard.prototype.movesFrom = function (from) {
    var name = sqName(from), out = [], list = this.active();
    for (var i = 0; i < list.length; i++) if (list[i].slice(0, 2) === name) out.push(list[i]);
    return out;
  };
  ChessBoard.prototype.movable = function (i) {
    return i >= 0 && this.view.mode === 'move' && this.movesFrom(i).length > 0;
  };
  /** The premove on the board: the one he just sent, else the snapshot's. */
  ChessBoard.prototype.queued = function () {
    if (this.pendingPre !== null) return this.pendingPre || null;
    return this.view.premove || null;
  };

  // ── drawing ─────────────────────────────────────────────────────────────
  ChessBoard.prototype.drawSquares = function () {
    if (this.builtFlip === this.view.flipped) return;
    this.builtFlip = this.view.flipped;
    this.host.setAttribute('data-flipped', this.view.flipped ? '1' : '0');
    var out = '';
    for (var i = 0; i < 64; i++) {
      var p = this.cell(i), light = isLight(i);
      var coords = '';
      if (p.c === 0) coords += '<span class="co co-r">' + (Math.floor(i / 8) + 1) + '</span>';
      if (p.r === 7) coords += '<span class="co co-f">' + FILES[i % 8] + '</span>';
      out += '<div class="sq ' + (light ? 'lt' : 'dk') + '" data-sq="' + sqName(i) + '" style="' + this.lt(i) + '">' + coords + '</div>';
    }
    this.squaresEl.innerHTML = out;
  };

  ChessBoard.prototype.drawMarks = function () {
    var v = this.view, out = '', self = this;
    function box(i, cls, extra) {
      return '<div class="mk ' + cls + '" data-sq="' + sqName(i) + '" style="' + self.lt(i) + '"' + (extra || '') + '></div>';
    }
    if (v.last) {
      var lf = sqIndex(v.last.from), lt = sqIndex(v.last.to);
      if (lf >= 0) out += box(lf, 'mk-last');
      if (lt >= 0) out += box(lt, 'mk-last');
    }
    var marks = v.marks || {};
    Object.keys(marks).forEach(function (name) {
      var i = sqIndex(name);
      if (i >= 0) out += box(i, 'mk-' + (marks[name] === 'right' ? 'right' : 'wrong'));
    });
    var q = this.queued();
    if (q) {
      var qf = sqIndex(q.slice(0, 2)), qt = sqIndex(q.slice(2, 4));
      if (qf >= 0) out += box(qf, 'mk-pre', ' data-pre="from"');
      if (qt >= 0) out += box(qt, 'mk-pre', ' data-pre="to"');
    }
    var show = this.drag && this.drag.moved ? this.drag.from : this.selected;
    if (this.selected >= 0) out += box(this.selected, this.preMode() ? 'mk-sel mk-sel-pre' : 'mk-sel');
    var ci = sqIndex(v.check);
    if (ci >= 0) out += box(ci, 'mk-check');
    if (show >= 0) {
      var moves = this.movesFrom(show), seen = {}, pre = this.preMode();
      var board = this.shownBoard();
      for (var k = 0; k < moves.length; k++) {
        var to = moves[k].slice(2, 4);
        if (seen[to]) continue;           // four promotions are one target
        seen[to] = 1;
        var ti = sqIndex(to);
        if (pre) { out += box(ti, 'mk-pretarget'); continue; }
        var fromPiece = board[show] || '';
        var ep = fromPiece[1] === 'P' && (to[0] !== moves[k][0]) && !board[ti];
        out += box(ti, (board[ti] || ep) ? 'mk-ring' : 'mk-dot', ' data-light="' + (isLight(ti) ? 1 : 0) + '"');
      }
    }
    if (this.drag && this.drag.moved && this.drag.over >= 0) out += box(this.drag.over, 'mk-hover');
    this.marksEl.innerHTML = out;
  };

  ChessBoard.prototype.drawArrows = function () {
    var arrows = this.view.arrows || [], out = '', self = this;
    arrows.forEach(function (a) {
      var f = sqIndex(a.from), t = sqIndex(a.to);
      if (f < 0 || t < 0 || f === t) return;
      var pf = self.cell(f), pt = self.cell(t);
      var sx = pf.c + 0.5, sy = pf.r + 0.5, ex = pt.c + 0.5, ey = pt.r + 0.5;
      var ang = Math.atan2(ey - sy, ex - sx);
      var head = 0.42;
      var bx = ex - Math.cos(ang) * head * 0.8, by = ey - Math.sin(ang) * head * 0.8;
      var ax = sx + Math.cos(ang) * 0.18, ay = sy + Math.sin(ang) * 0.18;
      var p1x = ex - Math.cos(ang - 0.5) * head, p1y = ey - Math.sin(ang - 0.5) * head;
      var p2x = ex - Math.cos(ang + 0.5) * head, p2y = ey - Math.sin(ang + 0.5) * head;
      out += '<g class="arrow arrow-' + esc(a.kind || 'hint') + '" data-from="' + esc(a.from) + '" data-to="' + esc(a.to) + '">' +
        '<line x1="' + ax.toFixed(3) + '" y1="' + ay.toFixed(3) + '" x2="' + bx.toFixed(3) + '" y2="' + by.toFixed(3) + '" stroke-width="0.17" stroke-linecap="round"/>' +
        '<path d="M' + ex.toFixed(3) + ' ' + ey.toFixed(3) + ' L' + p1x.toFixed(3) + ' ' + p1y.toFixed(3) + ' L' + p2x.toFixed(3) + ' ' + p2y.toFixed(3) + ' Z"/></g>';
    });
    this.arrowsEl.innerHTML = out;
  };

  ChessBoard.prototype.shownBoard = function () {
    return this.pendingDrop ? this.pendingDrop.board : (this.view.board || []);
  };

  /** One piece's element. Back row first: a 3D piece stands taller than its square, so the one in
   *  front overlaps it (z-index by its row on screen). */
  ChessBoard.prototype.pieceEl = function (i, pc, extraCls) {
    var row = this.cell(i).r;
    return '<div class="pc' + (extraCls || '') + '" data-sq="' + sqName(i) + '" data-piece="' + esc(pc) + '" style="transform:' + this.xy(i) +
      ';z-index:' + (row + 1) + '">' + window.ChessArt.piece(pc) + '</div>';
  };

  ChessBoard.prototype.drawPieces = function () {
    var board = this.shownBoard(), out = '', v = this.view;
    var topple = sqIndex(v.toppled);
    for (var i = 0; i < 64; i++) {
      var pc = board[i];
      if (!pc) continue;
      var cls = '';
      if (this.movable(i)) cls += ' mv';
      if (i === topple) cls += ' toppled';
      out += this.pieceEl(i, pc, cls);
    }
    this.piecesEl.innerHTML = out;
  };

  ChessBoard.prototype.redraw = function () {
    this.drawSquares();
    this.drawMarks();
    this.drawArrows();
    this.drawPieces();
    this.host.classList.toggle('cb-tap', this.view.mode === 'tap');
    this.host.classList.toggle('cb-pre', this.preMode());
  };

  // ── public ──────────────────────────────────────────────────────────────
  /**
   * Show a position. `anim` (optional) slides the move that led to it:
   * {from, to, rook:{from,to}|null, capSq, captured:"bN"|"", dropped:bool}. Returns the ms until
   * the piece lands (when its sound belongs), 0 when nothing slides.
   */
  ChessBoard.prototype.setView = function (v, anim) {
    var sameSpot = this.view && this.view.board && v.board &&
      this.view.board.join(',') === v.board.join(',') && this.view.mode === v.mode &&
      (this.view.legal || []).join(',') === (v.legal || []).join(',') &&
      (this.view.pre || []).join(',') === (v.pre || []).join(',');
    this.view = {
      board: (v.board || []).slice(), flipped: !!v.flipped, legal: (v.legal || []).slice(), pre: (v.pre || []).slice(),
      premove: v.premove || null, last: v.last || null,
      check: v.check || null, arrows: v.arrows || [], marks: v.marks || {}, toppled: v.toppled || null,
      mode: v.mode || 'none'
    };
    this.pendingDrop = null;
    this.pendingPre = null;
    if (!sameSpot) { this.selected = -1; this.closePromo(); }
    if (this.drag) this.endDrag(true, true);
    this.redraw();
    if (!anim) return 0;
    return this.animate(anim);
  };

  /** Art changed (piece set / board colours): draw the same position again. */
  ChessBoard.prototype.refreshArt = function () { this.builtFlip = null; this.redraw(); };

  ChessBoard.prototype.animate = function (a) {
    var self = this, rm = reducedMotion();
    var to = sqIndex(a.to), from = sqIndex(a.from);
    if (to < 0 || from < 0) return 0;
    var capSq = sqIndex(a.capSq || a.to);
    if (a.captured && !rm) {
      // The taken piece fades and shrinks under the arriving one, then a burst.
      var wrap = document.createElement('div');
      wrap.innerHTML = this.pieceEl(capSq, a.captured, ' ghost' + (a.dropped ? ' late' : ''));
      var ghost = wrap.firstChild;
      ghost.setAttribute('data-ghost', sqName(capSq));
      this.piecesEl.insertBefore(ghost, this.piecesEl.firstChild);
      var burst = document.createElement('div');
      burst.className = 'fx-burst' + (a.dropped ? ' late' : '');
      burst.style.transform = this.xy(capSq);
      var dots = '';
      for (var k = 0; k < 8; k++) dots += '<i style="--a:' + (k * 45) + 'deg"></i>';
      burst.innerHTML = '<b></b>' + dots;
      this.fxEl.appendChild(burst);
      this.later(function () { ghost.remove(); burst.remove(); }, SLIDE_MS + 420);
    }
    if (a.dropped || rm) return 0;
    var moving = [[from, to]];
    if (a.rook && a.rook.from && a.rook.to) moving.push([sqIndex(a.rook.from), sqIndex(a.rook.to)]);
    moving.forEach(function (m, idx) {
      var el = self.piecesEl.querySelector('.pc:not(.ghost)[data-sq="' + sqName(m[1]) + '"]');
      if (!el || m[0] < 0) return;
      el.style.transition = 'none';
      el.style.transform = self.xy(m[0]);
      el.classList.add('sliding');
      if (idx === 0) el.classList.add('hop');
      void el.offsetWidth;                      // commit the start position
      el.style.transition = '';
      el.style.transform = self.xy(m[1]);
    });
    this.later(function () {
      var els = self.piecesEl.querySelectorAll('.sliding');
      for (var i = 0; i < els.length; i++) els[i].classList.remove('sliding', 'hop');
    }, SLIDE_MS + 40);
    return SLIDE_MS;
  };

  ChessBoard.prototype.later = function (fn, ms) {
    var self = this;
    self.anims++;
    var id = setTimeout(function () {
      self.anims--;
      self.timers = self.timers.filter(function (t) { return t !== id; });
      fn();
    }, ms);
    this.timers.push(id);
  };

  /** Python said no: the dropped piece goes back, the premove that was sent is not shown. */
  ChessBoard.prototype.cancelDrop = function () {
    if (!this.pendingDrop && this.pendingPre === null) return;
    this.pendingDrop = null;
    this.pendingPre = null;
    this.redraw();
  };
  /** His premove cancel, drawn at once (the snapshot will say the same). */
  ChessBoard.prototype.clearPremove = function () {
    this.pendingPre = '';
    this.selected = -1;
    this.drawMarks();
  };

  ChessBoard.prototype.animating = function () { return this.anims > 0 || !!this.drag; };

  // ── input ───────────────────────────────────────────────────────────────
  ChessBoard.prototype.onDown = function (e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (this.promo) return;
    var i = this.at(e.clientX, e.clientY);
    if (i < 0) return;
    if (this.view.mode === 'tap') { this.tapDown = i; return; }
    if (this.view.mode !== 'move') return;
    this.drag = { from: this.movable(i) ? i : -1, at: i, x0: e.clientX, y0: e.clientY, moved: false, over: -1, id: e.pointerId };
    if (this.drag.from >= 0) {
      try { this.inner.setPointerCapture(e.pointerId); } catch (err) { /* synthetic */ }
      e.preventDefault();
    }
  };

  ChessBoard.prototype.onMoveEv = function (e) {
    var d = this.drag;
    if (!d || d.from < 0) return;
    var dx = e.clientX - d.x0, dy = e.clientY - d.y0;
    if (!d.moved && dx * dx + dy * dy < 16) return;
    var b = this.inner.getBoundingClientRect(), s = b.width / 8;
    if (!d.moved) {
      d.moved = true;
      this.selected = d.from;
      d.el = this.piecesEl.querySelector('.pc:not(.ghost)[data-sq="' + sqName(d.from) + '"]');
      if (d.el) d.el.classList.add('dragging');
    }
    if (d.el) {
      var x = e.clientX - b.left - s / 2, y = e.clientY - b.top - s * 0.62;
      d.el.style.transform = 'translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
    }
    var over = this.at(e.clientX, e.clientY);
    if (over !== d.over) { d.over = over; this.drawMarks(); }
  };

  ChessBoard.prototype.onUp = function (e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (this.view.mode === 'tap') {
      var t = this.at(e.clientX, e.clientY);
      if (t >= 0 && t === this.tapDown && this.opts.onSquare) this.opts.onSquare(sqName(t));
      this.tapDown = -1;
      return;
    }
    var d = this.drag;
    if (!d) return;
    var at = this.at(e.clientX, e.clientY);
    if (d.moved) {
      this.drag = null;
      if (!this.attempt(d.from, at, true)) { this.selected = -1; this.redraw(); }
      return;
    }
    this.drag = null;
    if (this.selected >= 0 && at >= 0 && this.attempt(this.selected, at, false)) return;
    if (this.movable(at)) {
      this.selected = this.selected === at ? -1 : at;
    } else {
      this.selected = -1;
      // An empty square that is no target: the queued premove goes (docs/chess.md Round 2).
      if (at >= 0 && !this.shownBoard()[at] && this.queued() && this.opts.onPremoveCancel) {
        this.opts.onPremoveCancel();
        return;
      }
    }
    this.drawMarks();
    if (this.opts.onSelect) this.opts.onSelect(this.selected >= 0 ? sqName(this.selected) : null);
  };

  ChessBoard.prototype.endDrag = function (cancel, quiet) {
    var d = this.drag;
    this.drag = null;
    if (d && d.el) d.el.classList.remove('dragging');
    if (cancel && !quiet) { this.selected = -1; this.redraw(); }
  };

  /** A move from `f` to `t` if the list allows it: one candidate goes up, several open the picker. */
  ChessBoard.prototype.attempt = function (f, t, viaDrag) {
    if (f < 0 || t < 0) return false;
    var fn = sqName(f), tn = sqName(t), pre = this.preMode();
    var c = this.active().filter(function (u) { return u.slice(0, 2) === fn && u.slice(2, 4) === tn; });
    if (!c.length) return false;
    this.selected = -1;
    if (c.length > 1) { this.openPromo(c, viaDrag, pre); return true; }
    this.send(c[0], viaDrag, pre);
    return true;
  };

  ChessBoard.prototype.send = function (uci, viaDrag, pre) {
    if (pre) { this.pendingPre = uci; this.redraw(); }
    else if (viaDrag) this.dropAt(uci);
    else this.drawMarks();
    if (this.opts.onMove) this.opts.onMove(uci, !!viaDrag && !pre, !!pre);
  };

  /** What his hand did, drawn at once: the piece where he let go (the move is in the list he was sent). */
  ChessBoard.prototype.dropAt = function (uci) {
    var r = applyUci(this.view.board, uci);
    if (!r) return;
    this.pendingDrop = { uci: uci, board: r.board };
    this.redraw();
  };

  ChessBoard.prototype.pendingUci = function () { return this.pendingDrop ? this.pendingDrop.uci : null; };

  ChessBoard.prototype.openPromo = function (choices, viaDrag, pre) {
    this.promo = choices;
    this.promoDrag = !!viaDrag;
    this.promoPre = !!pre;
    var f = sqIndex(choices[0].slice(0, 2));
    var colour = (this.view.board[f] || 'w')[0];
    var tiles = PROMO.map(function (p) {
      var ok = choices.some(function (u) { return u[4] === p; });
      if (!ok) return '';
      return '<button type="button" class="promo-pick" data-promo="' + p + '" aria-label="' + p + '">' +
             window.ChessArt.piece(colour + p.toUpperCase()) + '</button>';
    }).join('');
    this.overEl.innerHTML = '<div class="promo-scrim" data-promo-cancel="1"><div class="promo-panel" role="dialog" aria-label="Promotion">' +
      '<div class="promo-title">Pyada kya bane?</div><div class="promo-row">' + tiles + '</div></div></div>';
    this.overEl.classList.add('on');
    this.drawMarks();
  };

  ChessBoard.prototype.closePromo = function () {
    if (!this.promo) return;
    this.promo = null;
    this.overEl.innerHTML = '';
    this.overEl.classList.remove('on');
  };

  ChessBoard.prototype.onOverClick = function (e) {
    if (!this.promo) return;
    var pick = e.target.closest ? e.target.closest('[data-promo]') : null;
    if (pick) {
      var p = pick.getAttribute('data-promo');
      var uci = this.promo.filter(function (u) { return u[4] === p; })[0];
      var drag = this.promoDrag, pre = this.promoPre;
      this.closePromo();
      if (uci) this.send(uci, drag, pre);
      return;
    }
    if (e.target.getAttribute && e.target.getAttribute('data-promo-cancel')) { this.closePromo(); this.redraw(); }
  };

  ChessBoard.prototype.cancelInput = function () {
    if (this.promo) { this.closePromo(); this.redraw(); return true; }
    if (this.selected >= 0) { this.selected = -1; this.drawMarks(); return true; }
    return false;
  };

  ChessBoard.sqIndex = sqIndex;
  ChessBoard.sqName = sqName;
  ChessBoard.applyUci = applyUci;
  window.ChessBoard = ChessBoard;
})();
