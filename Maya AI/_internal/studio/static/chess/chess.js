/* Chess with Maya - the page. docs/chess.md is the contract.
 *
 * Python is the authority: this page draws the snapshot it is sent (`chess_state`, whole, every
 * time it changes) and sends what his hand does as requests (`{type:"request", what:"chess", rid,
 * action, args}`); it never decides legality, the result or her move, and draws move highlights
 * only from the `legal` list in the snapshot. Every command is ACKED with the page's own clock (the
 * Studio protocol, studio/protocol.py); an unknown one is acked ok and ignored; a `chess_state`
 * older than the one on screen is acked and ignored.
 *
 * Sounds come from the change between two snapshots (a new move: its flag / capture / check; a
 * game that just ended: win / lose / draw), and each one is announced up the socket first
 * (`{type:"event", name:"chess_sfx", sound, ms}`) so the microphone can ignore it.
 *
 * Nothing runs while nothing changes: no animation loop (motion is CSS), no timers but the ones a
 * move or a toast starts. Debug hook for checks: window.__chess.  Plain ES2019, no build step.
 */
(function () {
  'use strict';

  var CFG = window.MAYA_STUDIO || {};
  var Art = window.ChessArt;
  var CB = window.ChessBoard;
  var START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  var VALUES = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };
  var NAMES = { P: 'Pyada', N: 'Ghoda', B: 'Oont', R: 'Haathi', Q: 'Wazir', K: 'Raja' };
  var CLASS = {
    best: { label: 'best', col: 'var(--cls-best)' }, good: { label: 'achhi chaal', col: 'var(--cls-good)' },
    inaccuracy: { label: 'kamzor chaal', col: 'var(--cls-inaccuracy)' }, mistake: { label: 'galti', col: 'var(--cls-mistake)' },
    blunder: { label: 'badi galti', col: 'var(--cls-blunder)' }
  };
  var CLASS_ORDER = ['best', 'good', 'inaccuracy', 'mistake', 'blunder'];
  var WHY = {
    mate: 'Checkmate', resigned: 'Resign', stalemate: 'Stalemate', draw_fifty: '50 chaal ka niyam',
    draw_repetition: 'Teen baar same position', draw_material: 'Mate layak mohre nahi bache'
  };
  var SFX = {
    move: 'sfx_chess_move', capture: 'sfx_chess_capture', castle: 'sfx_chess_castle', check: 'sfx_chess_check',
    win: 'sfx_win', lose: 'sfx_lose', draw: 'sfx_draw', tap: 'sfx_button_tap', ping: 'sfx_turn_ping'
  };
  // Each file's own length, rounded up (Android games/sound/Sfx.kt): used until the decoded length is known.
  var SFX_MS = {
    sfx_chess_move: 148, sfx_chess_capture: 230, sfx_chess_castle: 272, sfx_chess_check: 583,
    sfx_win: 1628, sfx_lose: 1327, sfx_draw: 743, sfx_turn_ping: 443, sfx_button_tap: 101
  };
  var END_AFTER_MS = 650;          // the end card fades in 650 ms after the last move (ChessScreen.kt)
  var LONG_THINK_MS = 3000;        // her think this long, or the window hidden: a ping when it is his turn

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function log() {
    var a = Array.prototype.slice.call(arguments); a.unshift('[chess]');
    try { console.log.apply(console, a); } catch (e) { /* no console */ }
  }
  function store(k, v) {
    try { if (v === undefined) return window.localStorage.getItem(k); window.localStorage.setItem(k, v); } catch (e) { /* private window */ }
    return null;
  }
  function arr(x) { return Array.isArray(x) ? x : []; }
  /** Android's board themes (ChessArt.THEMES): WOOD "Lakdi", GREEN "Hara" (the default), BLUE "Neela". */
  function boardChoice(v) { return v === 'lakdi' || v === 'neela' ? v : 'hara'; }
  function obj(x) { return x && typeof x === 'object' && !Array.isArray(x) ? x : null; }
  function other(c) { return c === 'w' ? 'b' : 'w'; }
  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }

  // ── state ──────────────────────────────────────────────────────────────
  var S = {
    v: -1, snap: null, acks: 0, connected: false, rid: 0, pending: {}, requests: [], events: [],
    sounds: [], toasts: [], muted: store('maya_chess_muted') === '1',
    board: boardChoice(store('maya_chess_board')), set: store('maya_chess_set') === '3d' ? '3d' : 'flat', colour: 'random',
    sub: 'main', reviewPly: -1, reviewKey: null, endHidden: false, endShownFor: null,
    say: '', sayV: -1, levelLocal: null, coachLocal: null, thinkSince: 0, refusalV: null, reviewBetter: false,
    ignoredOlder: 0, coachSeen: null
  };

  // ── socket (the Studio protocol, as studio.js speaks it) ────────────────
  var ws = null, backoff = 1000, reconnectTimer = null, refused = false;
  function wsUrl() {
    return String(CFG.ws || '') + '?tab=' + encodeURIComponent(CFG.tab || '') + '&token=' + encodeURIComponent(CFG.token || '');
  }
  function send(o) {
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(o)); return true; } catch (e) { return false; }
  }
  function setConn(on) {
    S.connected = !!on;
    document.body.setAttribute('data-conn', on ? 'on' : 'off');
  }
  function navTimes() {
    var n = null;
    try { n = performance.getEntriesByType('navigation')[0]; } catch (e) { /* older engine */ }
    return n ? { dom_ms: Math.round(n.domContentLoadedEventEnd), load_ms: Math.round(n.loadEventEnd) } : { dom_ms: null, load_ms: null };
  }
  function connect() {
    if (!CFG.ws) { log('no ws url in MAYA_STUDIO; the page runs unattached'); return; }
    var sock;
    try { sock = new WebSocket(wsUrl()); } catch (e) { scheduleReconnect(); return; }
    ws = sock;
    sock.onopen = function () {
      if (ws !== sock) return;
      backoff = 1000; setConn(true);
      var hello = function () {
        if (ws === sock) send({ type: 'hello', tab: String(CFG.tab || ''), view: 'chess', symbol: '', at: now(), nav: navTimes() });
      };
      if (document.readyState === 'complete') hello(); else window.addEventListener('load', hello, { once: true });
    };
    sock.onmessage = function (ev) { onFrame(ev.data); };
    sock.onclose = function (ev) {
      if (ws !== sock) return;
      ws = null; setConn(false);
      // 4403: this window's token belongs to an older Maya; 4400: no tab id. A retry changes neither.
      if (ev && (ev.code === 4403 || ev.code === 4400)) {
        refused = true;
        $('conn').textContent = 'Ye window purani Maya ki hai - band karke chess phir kholo';
        log('socket refused', ev.code, '- not reconnecting');
        return;
      }
      scheduleReconnect();
    };
    sock.onerror = function () { /* the close that follows carries the retry */ };
  }
  function scheduleReconnect() {
    if (reconnectTimer || refused) return;
    reconnectTimer = setTimeout(function () { reconnectTimer = null; connect(); }, backoff);
    backoff = Math.min(backoff * 2, 30000);
  }
  function sendEvent(name, extra) {
    var f = { type: 'event', name: name, at: now() };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) f[k] = extra[k];
    S.events.push(f); if (S.events.length > 60) S.events.shift();
    return send(f);
  }
  function request(action, args) {
    S.rid += 1;
    var f = { type: 'request', what: 'chess', rid: S.rid, action: action, args: args || {}, at: now() };
    S.pending[S.rid] = f;
    S.requests.push(f); if (S.requests.length > 60) S.requests.shift();
    if (!send(f)) {
      delete S.pending[S.rid];
      toast('Maya se connection nahi hai. Ek second...');
      return 0;
    }
    return S.rid;
  }

  function onFrame(text) {
    var f;
    try { f = JSON.parse(text); } catch (e) { return; }
    if (!f || typeof f !== 'object' || f.cmd === undefined) return;
    var res;
    try { res = exec(f.cmd, obj(f.args) || {}); } catch (e) { res = { ok: false, error: String(f.cmd) + ': ' + (e && e.message ? e.message : e) }; }
    S.acks += 1;
    var ack = { type: 'ack', id: (f.id === undefined ? null : f.id), ok: !!res.ok, at: now(), error: res.ok ? null : (res.error || 'failed') };
    if (res.ignored) ack.ignored = res.ignored;
    send(ack);
  }

  var HANDLERS = {
    chess_state: function (a) {
      var st = obj(a.state);
      if (!st || typeof st.v !== 'number') return { ok: false, error: 'chess_state: state.v missing' };
      if (st.v < S.v) { S.ignoredOlder += 1; return { ok: true, ignored: 'older v ' + st.v + ' < ' + S.v }; }
      apply(st);
      return { ok: true };
    },
    chess_reply: function (a) {
      var rid = a.rid, req = S.pending[rid];
      delete S.pending[rid];
      if (!a.ok || a.refusal) {
        if (req && (req.action === 'move' || req.action === 'premove') && board) board.cancelDrop();
        toast(a.refusal || 'Ye nahi ho saka.');
      }
      return { ok: true };
    },
    say: function (a) {
      S.say = String(a.text || '');
      S.sayV = S.v;
      renderCaption();
      return { ok: true };
    },
    ping: function () { return { ok: true }; },
    set_status: function (a) {
      if (a.note !== 'closing') return { ok: true, ignored: 'set_status' };
      // Chrome lets a script close a window with one history entry (the --app window Maya opens).
      if (window.history.length <= 1 || window.opener) {
        refused = true;
        setTimeout(function () { window.close(); }, 60);
        return { ok: true };
      }
      return { ok: false, error: 'is window ko script band nahi kar sakti' };
    }
  };
  function exec(cmd, args) {
    var h = Object.prototype.hasOwnProperty.call(HANDLERS, cmd) ? HANDLERS[cmd] : null;
    if (!h) return { ok: true, ignored: 'unknown command ' + String(cmd) };
    return h(args);
  }

  // ── sound ──────────────────────────────────────────────────────────────
  var actx = null, buffers = {};
  function initAudio() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { actx = new AC(); } catch (e) { actx = null; return; }
    Object.keys(SFX_MS).forEach(function (name) {
      fetch('/studio/static/chess/sfx/' + name + '.ogg')
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
        .then(function (b) { return new Promise(function (ok, bad) { actx.decodeAudioData(b, ok, bad); }); })
        .then(function (buf) { buffers[name] = buf; })
        .catch(function (e) { log('sound', name, 'not loaded:', e && e.message ? e.message : e); });
    });
  }
  function unlockAudio() {
    if (actx && actx.state === 'suspended') { try { actx.resume(); } catch (e) { /* not yet */ } }
  }
  /** Play one sound, announcing it first. Nothing is said for a sound that will not play. */
  function play(name, vary) {
    if (S.muted || !actx || actx.state !== 'running') return false;
    var buf = buffers[name];
    if (!buf) return false;
    var rate = vary ? 0.94 + Math.random() * 0.12 : 1;
    var ms = Math.ceil((buf.duration * 1000) / rate) || SFX_MS[name] || 0;
    sendEvent('chess_sfx', { sound: name, ms: ms });
    try {
      var src = actx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = rate;
      src.connect(actx.destination);
      src.start();
    } catch (e) { return false; }
    S.sounds.push({ sound: name, ms: ms, at: now() }); if (S.sounds.length > 60) S.sounds.shift();
    return true;
  }
  function playLater(name, ms, vary) {
    if (ms <= 0) { play(name, vary); return; }
    setTimeout(function () { play(name, vary); }, ms);
  }

  // ── small helpers over the snapshot ─────────────────────────────────────
  function fenBoard(fen) {
    var b = []; for (var i = 0; i < 64; i++) b.push('');
    var f = String(fen || '');
    if (!f || f.charAt(0) === '<' || f === 'startpos') f = START_FEN;
    var rows = f.split(' ')[0].split('/');
    for (var r = 0; r < 8 && r < rows.length; r++) {
      var rank = 7 - r, file = 0, row = rows[r];
      for (var k = 0; k < row.length && file < 8; k++) {
        var ch = row[k];
        if (ch >= '1' && ch <= '8') { file += ch.charCodeAt(0) - 48; continue; }
        b[rank * 8 + file] = (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase();
        file += 1;
      }
    }
    return b;
  }
  function fenSide(fen) {
    var f = String(fen || '');
    if (!f || f.charAt(0) === '<') return 'w';
    return f.split(' ')[1] === 'b' ? 'b' : 'w';
  }
  function kingSq(b, c) { for (var i = 0; i < 64; i++) if (b[i] === c + 'K') return CB.sqName(i); return null; }
  function material(b, c) {
    var mine = 0, theirs = 0;
    arr(b).forEach(function (p) { if (!p) return; if (p[0] === c) mine += VALUES[p[1]] || 0; else theirs += VALUES[p[1]] || 0; });
    return Math.max(0, mine - theirs);
  }
  function startBoard() { return fenBoard(START_FEN); }
  function gameOf(st) { return st && obj(st.game); }
  function sameGame(a, b) { return a && b && a.id === b.id; }
  function rec(st, id) { return arr(st && st.history).filter(function (h) { return h && h.id === id; })[0] || null; }
  function verdictOf(g, ended) {
    var e = ended || {}, user = g ? g.user : 'w';
    var st = e.status || (g && g.status) || '';
    var draw = /^(stalemate|draw_)/.test(st);
    var winner = e.winner !== undefined ? e.winner : (g && g.winner);
    if (draw) return { key: 'draw', title: 'Draw', won: false };
    if (winner && winner === user) return { key: 'win', title: 'Tum jeete!', won: true };
    return { key: 'lose', title: 'Maya jeet gayi', won: false };
  }
  function resultFor(h) {
    if (!h) return { title: '', won: false, draw: false };
    if (h.result === '1/2-1/2') return { title: 'Draw', won: false, draw: true };
    var won = (h.result === '1-0' && h.user === 'w') || (h.result === '0-1' && h.user === 'b');
    return { title: won ? 'Tum jeete!' : 'Maya jeet gayi', won: won, draw: false };
  }
  function fmtDate(s) {
    var d = new Date(String(s || ''));
    if (isNaN(d.getTime())) return String(s || '');
    var m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
    return d.getDate() + ' ' + m + ', ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function iconPiece(icon, id) {
    var k = String(icon || id || '');
    var map = { pawn: 'wP', rook: 'wR', bishop: 'wB', knight: 'wN', tactics: 'wN', queen: 'wQ', values: 'wQ',
                king: 'wK', check: 'wK', special: 'wK', castle: 'wK', mates: 'wK', mate: 'wK', capture: 'bP', opening: 'bP' };
    return map[k] || map[String(id || '')] || '';
  }
  function sideName(c) { return c === 'b' ? 'Kaale ki chaal' : 'Safed ki chaal'; }

  // ── the board ──────────────────────────────────────────────────────────
  var board = null;
  function onBoardMove(uci, viaDrag, pre) {   // a dropped piece is already drawn where his hand let go
    var st = S.snap; if (!st) return;
    if (pre) { if (st.screen === 'play') request('premove', { uci: uci }); return; }
    var action = st.screen === 'lesson' ? 'lesson_move' : st.screen === 'puzzle' ? 'puzzle_move' : 'move';
    if (st.screen !== 'play' && st.screen !== 'lesson' && st.screen !== 'puzzle') return;
    request(action, { uci: uci });
  }
  /** Right-click, Escape, or a click on an empty square that is no target: the queued premove goes. */
  function cancelPremove() {
    if (!board || !board.queued()) return false;
    board.clearPremove();
    request('premove_cancel', {});
    return true;
  }
  function onBoardSquare(sq) {
    var st = S.snap;
    if (st && st.screen === 'lesson') request('lesson_tap', { square: sq });
  }

  function moveAnim(last, dropped) {
    if (!last || !last.from || !last.to) return null;
    var cap = last.captured ? (other(last.mover || 'w') + String(last.captured).toUpperCase()) : '';
    return { from: last.from, to: last.to, rook: obj(last.rook), capSq: last.ep_square || last.to, captured: cap, dropped: !!dropped };
  }
  function moveSound(last, inCheck) {
    if (!last) return SFX.move;
    if (inCheck) return SFX.check;
    if (last.captured) return SFX.capture;
    if (last.flag === 'castle') return SFX.castle;
    return SFX.move;
  }

  /** What the board shows for a snapshot, and how it got there from the previous one. */
  function boardFor(st, prev) {
    var scr = st.screen, v = null, anim = null, sound = null, dropped = false, steps = null;
    var pend = board ? board.pendingUci() : null;
    if (scr === 'play' && gameOf(st)) {
      var g = gameOf(st), pg = prev && prev.screen === 'play' ? gameOf(prev) : null;
      var ended = obj(g.ended) || (g.status && g.status !== 'ongoing' ? { status: g.status, winner: g.winner } : null);
      v = {
        board: arr(g.board), flipped: g.user === 'b', legal: (ended || g.thinking) ? [] : arr(g.legal),
        last: obj(g.last), check: g.in_check ? (g.check_sq || kingSq(arr(g.board), g.side)) : null,
        arrows: g.hint && String(g.hint).length >= 4 ? [{ from: String(g.hint).slice(0, 2), to: String(g.hint).slice(2, 4), kind: 'hint' }] : [],
        toppled: g.status === 'mate' ? kingSq(arr(g.board), g.side) : null, mode: 'move',
        pre: ended ? [] : arr(g.pre_legal), premove: ended ? null : (g.premove || null)
      };
      var moves = arr(g.moves), pmoves = pg ? arr(pg.moves) : [];
      if (sameGame(g, pg) && moves.length > pmoves.length && g.last) {
        dropped = !!pend && pend === g.last.uci;
        anim = moveAnim(g.last, dropped);
        sound = moveSound(g.last, !!g.in_check);
        // Two plies in one snapshot (her move and his premove played at once, or a spoken move and her
        // reply): the first slides from the board shown before, then the last (docs/chess.md Round 2).
        var first = moves.length === pmoves.length + 2 ? moves[moves.length - 2] : null;
        if (first && first.uci && pend !== first.uci && !dropped) {
          var r1 = CB.applyUci(arr(pg.board), first.uci);
          if (r1) {
            steps = {
              view: { board: r1.board, flipped: g.user === 'b', legal: [], pre: [], mode: 'move',
                      last: { from: first.uci.slice(0, 2), to: first.uci.slice(2, 4) } },
              anim: r1.anim,
              sound: /[+#]$/.test(String(first.san || '')) ? SFX.check : r1.anim.captured ? SFX.capture : r1.anim.rook ? SFX.castle : SFX.move
            };
          }
        }
      }
    } else if (scr === 'lesson' && obj(st.lesson)) {
      var l = st.lesson, pl = prev && prev.screen === 'lesson' ? obj(prev.lesson) : null;
      var task = obj(l.task) || {};
      var right = !!(l.verdict && l.verdict.right);
      var marks = {};
      if (right && task.kind === 'tap_square' && task.square) marks[task.square] = 'right';
      if (right && l.last && l.last.to) marks[l.last.to] = 'right';
      if (l.showing_wrong && l.last && l.last.to) marks[l.last.to] = 'wrong';
      if (l.verdict && !l.verdict.right && task.kind === 'tap_square' && l.tapped) marks[l.tapped] = 'wrong';
      var tap = task.kind === 'tap_square' && !right;
      v = {
        board: arr(l.board), flipped: false, legal: (tap || right || l.showing_wrong) ? [] : arr(l.legal),
        last: (right || l.showing_wrong) ? obj(l.last) : null, marks: marks, mode: tap ? 'tap' : 'move'
      };
      if (pl && pl.step_id === l.step_id && l.last && (!pl.last || pl.last.uci !== l.last.uci)) {
        dropped = !!pend && pend === l.last.uci;
        anim = moveAnim(l.last, dropped);
        sound = moveSound(l.last, false);
      }
    } else if (scr === 'puzzle' && obj(st.puzzle)) {
      var p = st.puzzle, pp = prev && prev.screen === 'puzzle' ? obj(prev.puzzle) : null;
      var solved = !!(p.verdict && p.verdict.right);
      var pm = {};
      if (p.last && p.last.to && p.verdict) pm[p.last.to] = p.verdict.right ? 'right' : 'wrong';
      v = {
        board: arr(p.board), flipped: fenSide(p.fen || '') === 'b' && !!p.fen, legal: solved ? [] : arr(p.legal),
        last: obj(p.last), marks: pm, mode: 'move'
      };
      if (pp && pp.id === p.id && p.last && (!pp.last || pp.last.uci !== p.last.uci)) {
        dropped = !!pend && pend === p.last.uci;
        anim = moveAnim(p.last, dropped);
        sound = moveSound(p.last, false);
      }
    } else if (scr === 'review' && obj(st.review)) {
      v = reviewView(st, null);
    } else {
      v = { board: startBoard(), flipped: false, legal: [], mode: 'none' };
    }
    return { view: v, anim: anim, sound: sound, first: steps };
  }

  // ── apply a snapshot ────────────────────────────────────────────────────
  function apply(st) {
    var prev = S.snap;
    S.snap = st;
    S.v = st.v;
    if (S.levelLocal && st.profile && st.profile.auto === S.levelLocal.auto) S.levelLocal = null;
    if (S.coachLocal !== null && st.profile && st.profile.coach === S.coachLocal) S.coachLocal = null;
    if (!prev || prev.caption !== st.caption) { if (st.caption) { S.say = String(st.caption); S.sayV = st.v; } else if (S.sayV < st.v) S.say = ''; }
    if (prev && prev.screen !== st.screen) { S.endHidden = false; if (st.screen !== 'home') S.sub = 'main'; }
    var ng = gameOf(st), og = prev ? gameOf(prev) : null;
    if (!ng || !obj(ng.ended) || (og && og.id !== ng.id)) S.endHidden = false;   // "Board dekho" lasts one ended game
    if (st.screen === 'home' && prev && prev.screen && prev.screen !== 'home') {
      // back from a lesson, a puzzle or a review: to the list it was opened from
      S.sub = prev.screen === 'lesson' ? 'lessons' : prev.screen === 'puzzle' ? 'puzzles' : prev.screen === 'review' ? 'games' : 'main';
    }
    // A coach note is a toast once, when it is new: not again on coming back to the game.
    var cg = gameOf(st), coach = cg && obj(cg.coach);
    var coachKey = coach && coach.text ? cg.id + ':' + coach.ply + ':' + coach.text : null;
    if (coachKey && coachKey !== S.coachSeen) {
      if (prev && st.screen === 'play') {
        var cl = CLASS[coach.cls];
        toast((cl ? 'Coach (' + cl.label + '): ' : 'Coach: ') + coach.text, 'coach');
      }
      S.coachSeen = coachKey;
    }
    var refusal = obj(st.refusal);
    if (refusal && refusal.text && refusal.v !== S.refusalV) { S.refusalV = refusal.v; toast(refusal.text); }

    render(prev);
    sounds(prev, st);
  }

  function sounds(prev, st) {
    var g = gameOf(st), pg = prev ? gameOf(prev) : null;
    // her thinking clock (for the ping)
    if (g && g.thinking && !(pg && pg.thinking && sameGame(g, pg))) S.thinkSince = now();
    if (g && st.screen === 'play' && sameGame(g, pg)) {
      var ended = obj(g.ended), wasEnded = obj(pg.ended);
      if (ended && !wasEnded) {
        var vd = verdictOf(g, ended);
        playLater(vd.key === 'win' ? SFX.win : vd.key === 'draw' ? SFX.draw : SFX.lose, END_AFTER_MS);
      }
      var moves = arr(g.moves), pmoves = arr(pg.moves);
      if (!ended && moves.length > pmoves.length && g.last && g.last.mover && g.last.mover !== g.user &&
          g.side === g.user && arr(g.legal).length) {
        var thought = S.thinkSince ? now() - S.thinkSince : 0;
        if (document.hidden || thought >= LONG_THINK_MS) playLater(SFX.ping, 300 + 650);
      }
    }
    // A wrong lesson / puzzle move stays on the board a moment and then the step comes back: the
    // hub does that itself (hub.py _schedule_wrong_reset) and keeps the verdict; the page asks nothing.
  }

  // ── render ─────────────────────────────────────────────────────────────
  function render(prev) {
    var st = S.snap;
    document.body.setAttribute('data-board', S.board);
    document.body.setAttribute('data-set', S.set);
    renderHeader();
    if (!st) return;
    document.body.setAttribute('data-screen', st.allowed === false ? 'locked' : (st.screen || 'home'));
    var center = $('center'), stage = $('stage'), side = $('side');
    if (st.allowed === false) {
      stage.hidden = true; side.hidden = true; center.hidden = false;
      center.innerHTML = '<div class="panel locked" id="locked"><div class="lockdisc">' + Art.icon('lock', 34) + '</div>' +
        '<div class="h2">Chess with Maya</div><div class="para">' + esc(st.why || 'Ye game licence wale users ke liye hai.') + '</div>' +
        '<div class="line">Licence active hote hi yahi board khul jayega.</div></div>';
      return;
    }
    center.hidden = true; stage.hidden = false; side.hidden = false;
    renderStage(prev);
    renderSide();
    layout();
  }

  function renderHeader() {
    var st = S.snap, scr = st ? st.screen : 'wait';
    var back = $('btnBack');
    var showBack = st && st.allowed !== false && !(scr === 'home' && S.sub === 'main');
    back.style.visibility = showBack ? 'visible' : 'hidden';
    back.innerHTML = Art.icon('back', 24);
    $('btnMute').innerHTML = Art.icon(S.muted ? 'mute' : 'speaker', 24);
    $('btnMute').setAttribute('aria-pressed', S.muted ? 'true' : 'false');
    $('btnMute').setAttribute('aria-label', S.muted ? 'Awaaz band hai' : 'Awaaz chalu hai');
    var sub = '';
    if (st && st.allowed !== false) {
      var g = gameOf(st);
      if (scr === 'play' && g) sub = 'Maya ' + (g.her_elo || (st.profile && st.profile.her_elo) || '') + ' ke saath';
      else if (scr === 'lesson' && st.lesson) sub = 'Seekho: ' + (st.lesson.title || '');
      else if (scr === 'puzzle') sub = 'Mate in one';
      else if (scr === 'review') sub = 'Game ka analysis';
      else if (scr === 'home') sub = { lessons: 'Seekho', puzzles: 'Puzzles', games: 'Purane games' }[S.sub] || '';
    }
    $('subtitle').textContent = sub;
  }

  function seat(name, initial, colour, rating, taken, takenColour, adv, active, trailing) {
    var tray = taken.slice().sort(function (a, b) { return (VALUES[b] || 0) - (VALUES[a] || 0); })
      .map(function (t) { return Art.piece(takenColour + String(t).toUpperCase()); }).join('');
    return '<div class="seat' + (active ? ' active' : '') + '"><div class="avatar" style="background:' + colour + '">' + esc(initial) + '</div>' +
      '<div class="who"><div class="nm">' + esc(name) + '</div><div class="subrow"><span class="rt">' + esc(rating) + '</span>' +
      '<span class="tray">' + tray + (adv > 0 ? '<span class="adv">+' + adv + '</span>' : '') + '</span></div></div>' + (trailing || '') + '</div>';
  }

  function renderStage(prev) {
    var st = S.snap, top = '', bot = '';
    var bf = boardFor(st, prev);
    if (st.screen === 'play' && gameOf(st)) {
      var g = gameOf(st), user = g.user === 'b' ? 'b' : 'w', her = other(user);
      var over = !!obj(g.ended) || (g.status && g.status !== 'ongoing');
      var cap = obj(g.captured) || { w: [], b: [] };
      var herTrail = g.thinking ? '<div class="thinking" id="thinking">Maya soch rahi hai <i></i><i></i><i></i></div>' : '';
      var myTrail = '';
      if (!over) {
        if (g.in_check && g.side === user) myTrail = '<div class="st check">Check! Raja bachao</div>';
        else if (g.side === user && !g.thinking) myTrail = '<div class="st">Tumhari baari</div>';
      }
      top = seat('Maya', 'M', 'var(--violet)', g.her_elo || (st.profile && st.profile.her_elo) || '', arr(cap[user]), user,
        material(g.board, her), !over && g.side === her, herTrail);
      bot = seat('Tum', 'T', 'var(--blue)', (st.profile && st.profile.rating) || '', arr(cap[her]), her,
        material(g.board, user), !over && g.side === user, myTrail);
    } else if (st.screen === 'review' && obj(st.review)) {
      bot = reviewNav(st);
    } else if (st.screen === 'home') {
      bot = '<div class="panel looks" id="looks">' +
        '<div class="look"><div class="kicker">Board</div><div class="seg" role="radiogroup" aria-label="Board" id="boardSeg">' +
        [['lakdi', 'Lakdi'], ['hara', 'Hara'], ['neela', 'Neela']].map(function (t) {
          return '<button type="button" role="radio" data-act="board-theme" data-val="' + t[0] + '" aria-checked="' + (S.board === t[0]) + '">' + t[1] + '</button>';
        }).join('') + '</div></div>' +
        '<div class="look"><div class="kicker">Mohre</div><div class="seg" role="radiogroup" aria-label="Mohre" id="setSeg">' +
        [['3d', '3D'], ['flat', 'Classic']].map(function (t) {
          return '<button type="button" role="radio" data-act="piece-set" data-val="' + t[0] + '" aria-checked="' + (S.set === t[0]) + '">' + t[1] + '</button>';
        }).join('') + '</div></div></div>';
    }
    $('stageTop').innerHTML = top;
    $('stageBot').innerHTML = bot;
    if (bf.first) {
      var land1 = board.setView(bf.first.view, bf.first.anim), atV = S.v;
      playLater(bf.first.sound, land1, bf.first.sound === SFX.move);
      setTimeout(function () {
        if (S.v !== atV) return;                       // a newer snapshot already drew its own board
        var land2 = board.setView(bf.view, bf.anim);
        if (bf.sound) playLater(bf.sound, land2, bf.sound === SFX.move);
      }, land1 ? land1 + 60 : 0);
    } else {
      var landMs = board.setView(bf.view, bf.anim);
      if (bf.sound) playLater(bf.sound, landMs, bf.sound === SFX.move);
    }
    renderEnd(prev);
  }

  function renderEnd(prev) {
    var st = S.snap, el = $('endcard'), g = gameOf(st);
    var ended = st.screen === 'play' && g ? obj(g.ended) : null;
    if (!ended || S.endHidden) { el.className = 'endcard'; el.innerHTML = ''; return; }
    var vd = verdictOf(g, ended);
    var b = ended.rating_before, a = ended.rating_after, d = (typeof a === 'number' && typeof b === 'number') ? a - b : null;
    var ratingLine = (b != null && a != null)
      ? '<div class="rating ' + (d >= 0 ? 'green-t' : 'red-t') + '" id="endRating">Rating ' + esc(b) + ' &rarr; ' + esc(a) + '  (' + (d >= 0 ? '+' : '') + d + ')</div>' : '';
    el.innerHTML = '<div class="endscrim"><div class="panel">' +
      '<button type="button" class="x" data-act="end-hide" aria-label="Board dekho">' + Art.icon('eye', 18) + '</button>' +
      '<div class="trophy">' + Art.icon('trophy', 40) + '</div>' +
      '<div class="end-verdict" id="endVerdict">' + esc(vd.title) + '</div>' +
      '<div class="line strong">' + esc(WHY[ended.status] || ended.status || '') + '</div>' +
      (ended.text ? '<div class="line">' + esc(ended.text) + '</div>' : '') + ratingLine +
      '<button type="button" class="gz-btn play" data-act="rematch">' + Art.icon('play', 24) + 'Phir se khelo</button>' +
      '<button type="button" class="gz-btn" data-act="analyse-ended">' + Art.icon('chart', 22) + 'Analyse karo</button>' +
      '</div></div>';
    var fresh = !(prev && gameOf(prev) && sameGame(gameOf(prev), g) && obj(gameOf(prev).ended)) && prev && prev.screen === 'play';
    el.className = 'endcard ' + (vd.won ? 'won ' : '') + (fresh ? '' : 'now ');
    if (fresh) { void el.offsetWidth; }
    el.className += 'show';
  }

  // ── review ─────────────────────────────────────────────────────────────
  function reviewState(st) {
    var r = obj(st.review) || {};
    var fens = arr(r.fens);
    var key = String(r.game_id) + ':' + fens.length;
    if (S.reviewKey !== key) {
      // a new review opens at its first turning point, else at the start
      S.reviewKey = key;
      var tp = arr(r.turning);
      S.reviewPly = tp.length ? Math.min(tp[0], fens.length - 1) : 0;
    }
    if (S.reviewPly > fens.length - 1) S.reviewPly = Math.max(0, fens.length - 1);
    return { r: r, fens: fens, ply: S.reviewPly };
  }
  function reviewView(st) {
    var rs = reviewState(st), r = rs.r, ply = rs.ply;
    var flipped = reviewUser(st) === 'b';
    var mv = ply > 0 ? arr(r.moves)[ply - 1] : null;
    if (S.reviewBetter && betterOf(mv) && rs.fens.length > ply - 1) {
      // Android's analysis board: the position BEFORE the move, what was played (red) and what was better (green)
      return {
        board: fenBoard(rs.fens[ply - 1]), flipped: flipped, legal: [], mode: 'none', last: null,
        arrows: [{ from: mv.uci.slice(0, 2), to: mv.uci.slice(2, 4), kind: 'played' },
                 { from: mv.best_uci.slice(0, 2), to: mv.best_uci.slice(2, 4), kind: 'hint' }]
      };
    }
    var fen = rs.fens.length ? rs.fens[ply] : START_FEN;
    var b = fenBoard(fen);
    var check = null;
    if (mv && /[+#]$/.test(String(mv.san || ''))) check = kingSq(b, fenSide(fen));
    return {
      board: b, flipped: flipped, legal: [], mode: 'none',
      last: mv && mv.uci ? { from: mv.uci.slice(0, 2), to: mv.uci.slice(2, 4) } : null, check: check,
      toppled: mv && /#$/.test(String(mv.san || '')) ? check : null
    };
  }
  function reviewUser(st) {
    var r = obj(st.review) || {};
    if (r.user === 'w' || r.user === 'b') return r.user;
    var h = rec(st, r.game_id);
    return h && h.user === 'b' ? 'b' : 'w';
  }
  /** A move worth showing the better one for: analysed as weak, with the engine's move in uci. */
  function betterOf(mv) {
    return !!(mv && mv.uci && mv.best_uci && mv.best_uci !== mv.uci && /^(inaccuracy|mistake|blunder)$/.test(mv.cls || ''));
  }
  function reviewNav(st) {
    var rs = reviewState(st), n = Math.max(0, rs.fens.length - 1);
    return '<div class="nav" id="reviewNav">' +
      '<button type="button" class="gz-btn icon" data-act="rv" data-val="first" aria-label="Shuru">' + Art.icon('first', 22) + '</button>' +
      '<button type="button" class="gz-btn icon" data-act="rv" data-val="prev" aria-label="Peeche">' + Art.icon('back', 22) + '</button>' +
      '<div class="pos" id="reviewPos">' + navLabel(rs) + '<small>' + rs.ply + ' / ' + n + '</small></div>' +
      '<button type="button" class="gz-btn icon" data-act="rv" data-val="next" aria-label="Aage">' + Art.icon('forward', 22) + '</button>' +
      '<button type="button" class="gz-btn icon" data-act="rv" data-val="last" aria-label="Aakhir">' + Art.icon('last', 22) + '</button></div>';
  }
  function navLabel(rs) {
    if (rs.ply <= 0) return 'Shuru';
    var m = arr(rs.r.moves)[rs.ply - 1];
    var no = Math.ceil(rs.ply / 2);
    var black = m ? m.mover === 'b' : rs.ply % 2 === 0;
    return no + (black ? '&hellip; ' : '. ') + esc(m ? m.san : '');
  }
  function reviewStep(to) {
    var st = S.snap; if (!st || st.screen !== 'review') return;
    var rs = reviewState(st), n = Math.max(0, rs.fens.length - 1);
    var target = Math.max(0, Math.min(n, to));
    if (target === S.reviewPly && !S.reviewBetter) return;
    var forwardOne = target === S.reviewPly + 1 && !S.reviewBetter;
    S.reviewPly = target;
    S.reviewBetter = false;
    var v = reviewView(st), anim = null;
    var mv = arr(rs.r.moves)[target - 1];
    if (forwardOne && mv && mv.uci) {
      var before = fenBoard(rs.fens[target - 1]), f = CB.sqIndex(mv.uci.slice(0, 2)), t = CB.sqIndex(mv.uci.slice(2, 4));
      var pc = before[f] || '', capSq = mv.uci.slice(2, 4), captured = before[t] || '';
      var rook = null;
      if (pc[1] === 'K' && Math.abs(t - f) === 2) rook = { from: CB.sqName(t > f ? f + 3 : f - 4), to: CB.sqName(t > f ? f + 1 : f - 1) };
      if (pc[1] === 'P' && !captured && (t % 8) !== (f % 8)) { capSq = CB.sqName(t + (pc[0] === 'w' ? -8 : 8)); captured = before[CB.sqIndex(capSq)] || ''; }
      anim = { from: mv.uci.slice(0, 2), to: mv.uci.slice(2, 4), rook: rook, capSq: capSq, captured: captured };
      var land = board.setView(v, anim);
      playLater(/[+#]$/.test(String(mv.san || '')) ? SFX.check : captured ? SFX.capture : rook ? SFX.castle : SFX.move, land, true);
    } else {
      board.setView(v, null);
    }
    $('stageBot').innerHTML = reviewNav(st);
    renderSide();
  }

  // ── the side panel ─────────────────────────────────────────────────────
  function captionHtml() {
    if (!S.say) return '';
    return '<div class="caption" id="caption"><div class="avatar" style="background:var(--violet)">M</div><div class="txt">' + esc(S.say) + '</div></div>';
  }
  function renderCaption() {
    var c = $('caption');
    if (c && S.say) { c.querySelector('.txt').textContent = S.say; return; }
    if (S.snap && S.snap.allowed !== false) renderSide();
  }

  function renderSide() {
    var st = S.snap, html = '';
    if (st.screen === 'play' && gameOf(st)) html = sidePlay(st);
    else if (st.screen === 'lesson' && obj(st.lesson)) html = sideLesson(st);
    else if (st.screen === 'puzzle' && obj(st.puzzle)) html = sidePuzzle(st);
    else if (st.screen === 'review' && obj(st.review)) html = sideReview(st);
    else html = sideHome(st);
    var side = $('side');
    var keepScroll = side.getAttribute('data-for') === st.screen + ':' + S.sub ? side.scrollTop : 0;
    side.innerHTML = html;
    side.setAttribute('data-for', st.screen + ':' + S.sub);
    side.scrollTop = keepScroll;
    var list = side.querySelector('.mvlist');
    if (list) {
      var cur = list.querySelector('.cur');
      if (st.screen === 'play') list.scrollTop = list.scrollHeight;
      else if (cur) cur.scrollIntoView({ block: 'nearest' });
    }
  }

  /** EngineLevel.clampElo: 200..2000 in steps of 100. */
  function clampElo(e) { var v = Math.round((Math.max(200, Math.min(2000, Number(e) || 200))) / 100) * 100; return Math.max(200, Math.min(2000, v)); }
  function level(st) {
    var p = obj(st.profile) || {};
    var auto = S.levelLocal ? S.levelLocal.auto : p.auto !== false;
    var elo = clampElo(S.levelLocal && S.levelLocal.elo != null ? S.levelLocal.elo : (p.manual_elo || 800));
    return { auto: auto, elo: elo, rating: p.rating || 200, her: p.her_elo || p.rating || 200 };
  }

  function sideHome(st) {
    if (S.sub === 'lessons') return sideLessons(st);
    if (S.sub === 'puzzles') return sidePuzzles(st);
    if (S.sub === 'games') return sideGames(st);
    var p = obj(st.profile) || {}, lv = level(st);
    var out = captionHtml();
    out += '<div class="rating-line" id="ratingLine">Tumhari rating: ' + esc(lv.rating) + '</div>' +
      '<div class="meta wld">' + esc(p.wins || 0) + ' jeet &middot; ' + esc(p.losses || 0) + ' haar &middot; ' + esc(p.draws || 0) + ' draw</div>';
    var un = obj(st.unfinished);
    if (un) {
      out += '<button type="button" class="resume" data-act="continue" id="resume"><span class="disc">' + Art.icon('play', 22) + '</span>' +
        '<span class="row" style="flex-direction:column;align-items:flex-start;gap:2px"><span class="t">Game jaari hai &middot; wapas chalo</span>' +
        '<span class="meta">' + esc(un.plies || 0) + ' chaal ho chuki</span></span></button>';
    }
    var colours = [['white', 'Safed', 'w'], ['black', 'Kaala', 'b'], ['random', 'Koi bhi', 'r']];
    var pct = (lv.elo - 200) / 1800;
    // NewGameDialog (ChessScreen.kt): colour, her level (Auto in the middle, the slider ALWAYS there and
    // moving it IS the manual choice), coach mode, Start.
    out += '<div class="panel" id="newGame">' +
      '<div class="kicker">Tumhara rang</div>' +
      '<div class="seg" role="radiogroup" aria-label="Tumhara rang" id="colourSeg">' + colours.map(function (c) {
        return '<button type="button" role="radio" data-act="colour" data-val="' + c[0] + '" aria-checked="' + (S.colour === c[0]) + '"><span class="dot ' + c[2] + '"></span>' + c[1] + '</button>';
      }).join('') + '</div>' +
      '<div class="kicker">Maya kitna achha khele</div>' +
      '<div class="autorow"><button type="button" class="segbtn" role="switch" data-act="level-auto" aria-checked="' + lv.auto + '" id="levelAuto">Auto &middot; ' + esc(lv.rating) + '</button></div>' +
      '<input type="range" class="slider' + (lv.auto ? ' auto' : '') + '" id="levelSlider" min="200" max="2000" step="100" value="' + esc(lv.elo) +
        '" style="--p:' + pct.toFixed(3) + '" aria-label="Maya ki rating">' +
      '<div class="valrow"><span class="meta">200</span><span class="level-val" id="levelVal">' + (lv.auto ? '' : esc(lv.elo)) + '</span><span class="meta">2000</span></div>' +
      coachRow(p) +
      '<button type="button" class="gz-btn play" data-act="start" id="btnStart">' + Art.icon('play', 26) + 'Start</button>' +
      '</div>';
    var lessons = arr(st.lessons), steps = 0, done = 0;
    lessons.forEach(function (l) { arr(l.steps).forEach(function (s) { steps++; if (s && s.done) done++; }); });
    var puzzles = arr(st.puzzles), solved = puzzles.filter(function (p2) { return p2 && p2.solved; }).length;
    out += '<div class="tiles">' +
      '<button type="button" class="tile" data-act="sub" data-val="lessons" id="tileLearn">' + Art.icon('book', 26) + '<span class="tw"><span class="ttl">Seekho</span><span class="sub">' + done + ' / ' + steps + ' steps</span></span></button>' +
      '<button type="button" class="tile" data-act="sub" data-val="puzzles" id="tilePuzzles">' + Art.icon('target', 26) + '<span class="tw"><span class="ttl">Puzzles</span><span class="sub">' + solved + ' / ' + puzzles.length + ' hal</span></span></button>' +
      '<button type="button" class="tile" data-act="sub" data-val="games" id="tileGames">' + Art.icon('clock', 26) + '<span class="tw"><span class="ttl">Games</span><span class="sub">' + arr(st.history).length + ' khele</span></span></button>' +
      '</div>';
    return out;
  }

  function coachOn(p) { return S.coachLocal !== null ? S.coachLocal : !!(p && p.coach); }
  /** Coach mode: a line of advice after a weak move, and take-backs (a rated game has none). */
  function coachRow(p) {
    var on = coachOn(p);
    return '<div class="toggle-row"><div class="tx"><div class="t">Coach mode</div><div class="meta">Kamzor chaal ke baad ek line ki sach salaah</div></div>' +
      '<button type="button" class="switch" role="switch" aria-checked="' + on + '" data-act="coach" id="coachSwitch" aria-label="Coach mode"><i></i></button></div>';
  }

  function subHead(title) {
    return '<div class="subhead"><button type="button" class="gz-btn icon" data-act="sub" data-val="main" aria-label="Wapas">' + Art.icon('back', 22) + '</button>' +
      '<div class="h2">' + esc(title) + '</div></div>';
  }

  function sideLessons(st) {
    var lessons = arr(st.lessons), steps = 0, done = 0;
    lessons.forEach(function (l) { arr(l.steps).forEach(function (s) { steps++; if (s && s.done) done++; }); });
    var out = subHead('Seekhne ka safar') +
      '<div class="line">Har step me board dikhata hai, tum khud karke dekhte ho, aur niyam se check hota hai. Maya se bolo: "mujhe chess sikhao".</div>' +
      '<div class="progress green" style="--p:' + (steps ? done / steps : 0).toFixed(3) + '"><i></i></div>' +
      '<div class="meta" style="text-align:center">' + done + ' / ' + steps + ' steps</div>' +
      '<button type="button" class="gz-btn play" data-act="lesson-open" id="btnLessonStart">' + Art.icon('play', 24) + 'Start</button>' +
      '<div class="list" id="lessonList">';
    lessons.forEach(function (l, i) {
      var ss = arr(l.steps), d = ss.filter(function (s) { return s && s.done; }).length, complete = ss.length && d === ss.length;
      var pc = iconPiece(l.icon, l.id);
      out += '<button type="button" class="lrow' + (complete ? ' done' : '') + '" data-act="lesson-open" data-val="' + esc(l.id) + '">' +
        '<span class="ic">' + (pc ? Art.piece(pc) : (l.icon === 'grid' || l.id === 'board') ? Art.icon('grid', 24) : (i + 1)) + '</span>' +
        '<span class="body"><span class="name">' + esc(l.title || l.id) + '</span><span class="meta">' + d + ' / ' + ss.length + ' steps</span>' +
        '<span class="mini" style="--p:' + (ss.length ? d / ss.length : 0).toFixed(3) + '"><i></i></span></span>' +
        (complete ? '<span class="done-ic">' + Art.icon('check', 22) + '</span>' : '<span class="go">' + Art.icon('forward', 20) + '</span>') + '</button>';
    });
    return out + '</div>';
  }

  function sidePuzzles(st) {
    var ps = arr(st.puzzles), solved = ps.filter(function (p) { return p && p.solved; }).length;
    var out = subHead('Mate in one') +
      '<div class="line">Ek chaal me checkmate dhoondo</div>' +
      '<div class="progress" style="--p:' + (ps.length ? solved / ps.length : 0).toFixed(3) + '"><i></i></div>' +
      '<div class="meta" style="text-align:center">' + solved + ' / ' + ps.length + ' hal</div>' +
      '<button type="button" class="gz-btn play" data-act="puzzle-open" id="btnPuzzleStart">' + Art.icon('play', 24) + 'Start</button>' +
      '<div class="pgrid" id="puzzleGrid">';
    ps.forEach(function (p, i) {
      out += '<button type="button" class="ptile' + (p.solved ? ' solved' : '') + '" data-act="puzzle-open" data-val="' + esc(p.id) + '" aria-label="Puzzle ' + (i + 1) + '">' +
        (p.solved ? Art.icon('check', 20) : (i + 1)) + '</button>';
    });
    return out + '</div>';
  }

  function sideGames(st) {
    var hs = arr(st.history).slice().sort(function (a, b) { return (Number(b && b.id) || 0) - (Number(a && a.id) || 0); });
    var out = subHead('Purane games');
    if (!hs.length) return out + '<div class="para" style="color:var(--muted)">Abhi koi game poori nahi hui. Ek game khelo!</div>';
    out += '<div class="list" id="gameList">';
    hs.forEach(function (h) {
      var r = resultFor(h), d = (h.rating_after || 0) - (h.rating_before || 0);
      out += '<button type="button" class="lrow" data-act="review-open" data-val="' + esc(h.id) + '">' +
        '<span class="ic" style="color:' + (r.draw ? 'var(--muted)' : r.won ? 'var(--yellow)' : 'var(--faint)') + '">' + Art.icon('trophy', 24) + '</span>' +
        '<span class="body"><span class="name">' + esc(r.title) + '</span><span class="meta">' + esc(fmtDate(h.date)) + ' &middot; ' +
        Math.ceil((h.plies || 0) / 2) + ' chaal &middot; Maya ' + esc(h.her_elo || '') + '</span></span>' +
        '<span class="delta ' + (d >= 0 ? 'green-t' : 'red-t') + '">' + (d >= 0 ? '+' : '') + d + '</span>' +
        '<span class="go">' + Art.icon('chart', 22) + '</span></button>';
    });
    return out + '</div>';
  }

  function moveList(moves, curIdx, clickable, classes) {
    if (!moves.length) return '<div class="mvlist" id="moveList"><div class="empty">Abhi koi chaal nahi</div></div>';
    var out = '<div class="mvlist" id="moveList">';
    var firstBlack = moves[0] && moves[0].mover === 'b';
    var i = 0, no = 1;
    if (firstBlack) { out += '<div class="no">1.</div><div class="mv">&hellip;</div>'; }
    for (i = 0; i < moves.length; i++) {
      var m = moves[i] || {};
      var white = m.mover !== 'b';
      if (white) out += '<div class="no">' + no + '.</div>';
      var cls = classes ? CLASS[m.cls] : null;
      var dot = cls ? '<span class="cd" style="background:' + cls.col + '"></span>' : '';
      var tag = clickable ? 'button type="button" data-act="rv-ply" data-val="' + (i + 1) + '"' : 'div';
      out += '<' + tag + ' class="mv' + (i === curIdx ? ' cur' : '') + '" data-ply="' + (i + 1) + '">' + dot + esc(m.san || m.uci || '') + '</' + (clickable ? 'button' : 'div') + '>';
      if (!white) no++;
      if (white && i === moves.length - 1) out += '<div></div>';
    }
    return out + '</div>';
  }

  function sidePlay(st) {
    var g = gameOf(st), user = g.user === 'b' ? 'b' : 'w';
    var over = !!obj(g.ended) || (g.status && g.status !== 'ongoing');
    var moves = arr(g.moves);
    var out = captionHtml();
    out += '<div class="moves grow"><div class="kicker">Chaalein</div>' + moveList(moves, moves.length - 1, false, false) + '</div>';
    var c = obj(g.coach);
    if (c && c.text) {
      var cc = CLASS[c.cls] || CLASS.mistake;
      out += '<div class="coach" id="coach"><span style="color:' + cc.col + '">' + Art.icon('book', 20) + '</span><div><div class="cls" style="color:' + cc.col + '">' +
        esc(cc.label) + '</div><div class="txt">' + esc(c.text) + '</div></div></div>';
    }
    if (g.hint && String(g.hint).length >= 4) {
      var hf = String(g.hint).slice(0, 2), ht = String(g.hint).slice(2, 4), pc = arr(g.board)[CB.sqIndex(hf)] || '';
      out += '<div class="hintline" id="hintLine">Hint: ' + esc(NAMES[pc[1]] || '') + ' ' + esc(hf) + ' &rarr; ' + esc(ht) + '</div>';
    }
    if (over) {
      var vd = verdictOf(g, obj(g.ended));
      out += '<div class="status-big ' + (vd.won ? 'yellow' : '') + '">' + esc(vd.title) + '</div>';
      var showing = obj(g.ended) && !S.endHidden;
      out += '<div class="actionbar end">';
      if (S.endHidden) out += '<button type="button" class="gz-btn small" data-act="end-show">' + Art.icon('trophy', 18) + 'Result dikhao</button>';
      if (!showing) {
        out += '<button type="button" class="gz-btn play" data-act="rematch">' + Art.icon('play', 24) + 'Phir se khelo</button>' +
          '<button type="button" class="gz-btn" data-act="analyse-ended">' + Art.icon('chart', 22) + 'Analyse karo</button>';
      }
      out += '<button type="button" class="gz-btn" data-act="home">' + Art.icon('home', 22) + 'Home</button></div>';
      return out;
    }
    var status = g.thinking ? 'Maya soch rahi hai' : (g.side === user ? (g.in_check ? 'Check! Raja bachao' : 'Tumhari baari') : 'Maya ki baari');
    out += '<div class="status-big ' + (g.in_check && g.side === user ? 'red-t' : g.side === user ? 'cyan-t' : '') + '" id="statusBig">' + esc(status) + '</div>';
    if (g.premove && String(g.premove).length >= 4) {
      var pf = String(g.premove).slice(0, 2), pt = String(g.premove).slice(2, 4), ppc = arr(g.board)[CB.sqIndex(pf)] || '';
      out += '<div class="preline" id="preLine">Agli chaal tay: ' + esc(NAMES[ppc[1]] || '') + ' ' + esc(pf) + ' &rarr; ' + esc(pt) +
        '<span>Right-click ya Esc se hatao</span></div>';
    } else if (arr(g.pre_legal).length && g.side !== user) {
      out += '<div class="line" id="preHelp">Uski chaal ke beech apni agli chaal pehle se tay kar sakte ho</div>';
    }
    var mine = moves.some(function (m) { return m && m.mover === user; });
    var legal = arr(g.legal);
    var takeBack = !(st.profile && st.profile.coach === false);
    out += '<div class="actionbar" id="actionBar">' +
      (takeBack ? '<button type="button" class="atile" data-act="undo"' + (g.thinking || !mine ? ' disabled' : '') + '>' + Art.icon('undo', 24) + 'Wapas</button>' : '') +
      '<button type="button" class="atile" data-act="hint"' + (g.thinking || !legal.length ? ' disabled' : '') + '>' + Art.icon('hint', 24) + 'Hint</button>' +
      '<button type="button" class="atile stop" data-act="resign"' + (g.thinking ? ' disabled' : '') + '>' + Art.icon('flag', 24) + 'Haar maano</button>' +
      '<button type="button" class="atile" data-act="stop" id="btnStop">' + Art.icon('stop', 24) + 'Stop</button>' +
      '</div>';
    return out;
  }

  function sideLesson(st) {
    var l = st.lesson, task = obj(l.task) || {}, right = !!(l.verdict && l.verdict.right);
    var idx = l.index || 0, count = l.count || 0;
    var out = '<button type="button" class="gz-btn ghost-link" data-act="back">' + Art.icon('back', 18) + 'Lessons</button>' +
      '<div class="h2" id="lessonTitle">' + esc(l.title || '') + '</div>' +
      (count ? '<div class="meta" style="text-align:center">Step ' + idx + ' / ' + count + '</div><div class="progress green" style="--p:' + (idx / count).toFixed(3) + '"><i></i></div>' : '') +
      '<div class="panel tight"><div class="para" id="lessonText">' + esc(l.text || '') + '</div>' +
      (task.kind === 'tap_square' && !right ? '<div class="line">Board pe us ghar pe click karo</div>' : '') +
      (task.kind !== 'tap_square' && !right ? '<div class="line">Mohra pakad ke chalao, ya pehle mohra phir ghar click karo</div>' : '') + '</div>';
    if (l.verdict) {
      out += '<div class="verdict' + (right ? ' ok' : '') + '" id="verdict">' + Art.icon(right ? 'check' : 'info', 24) + '<div class="txt">' +
        esc(l.verdict.text || (right ? 'Sahi! Shabaash.' : 'Phir se socho.')) + '</div></div>';
    }
    out += captionHtml();
    if (right) out += '<button type="button" class="gz-btn play" data-act="lesson-next" id="btnNext">' + Art.icon('forward', 24) + 'Aage</button>';
    out += '<button type="button" class="gz-btn" data-act="lesson-retry" id="btnRetry">' + Art.icon('replay', 22) + 'Phir se</button>';
    return out;
  }

  function sidePuzzle(st) {
    var p = st.puzzle, right = !!(p.verdict && p.verdict.right);
    var out = '<button type="button" class="gz-btn ghost-link" data-act="back">' + Art.icon('back', 18) + 'Puzzles</button>' +
      '<div class="h2" id="puzzleTitle">Puzzle ' + esc(p.index || '') + '</div>' +
      (p.count ? '<div class="meta" style="text-align:center">' + esc(p.index || 0) + ' / ' + esc(p.count) + '</div>' : '') +
      '<div class="panel tight"><div class="para">Ek chaal me checkmate dhoondo</div><div class="line">' + esc(sideName(fenSide(p.fen) || p.side)) + '</div></div>';
    if (p.verdict) {
      out += '<div class="verdict' + (right ? ' ok' : '') + '" id="verdict">' + Art.icon(right ? 'check' : 'info', 24) + '<div class="txt">' +
        esc(p.verdict.text || (right ? 'Sahi! Checkmate.' : 'Ye mate nahi hai. Phir se dekho.')) + '</div></div>';
    }
    out += captionHtml();
    out += '<button type="button" class="gz-btn' + (right ? ' play' : '') + '" data-act="puzzle-next" id="btnPuzzleNext">' + Art.icon('forward', right ? 24 : 22) + 'Agla puzzle</button>';
    return out;
  }

  function sideReview(st) {
    var rs = reviewState(st), r = rs.r, h = rec(st, r.game_id), user = reviewUser(st);
    var res = resultFor(h);
    var out = '<div class="h2' + (res.won ? ' yellow' : '') + '">' + esc(res.title || 'Game') + '</div>';
    if (h) out += '<div class="line">' + esc(fmtDate(h.date)) + ' &middot; ' + Math.ceil((h.plies || 0) / 2) + ' chaal &middot; Maya ' + esc(h.her_elo || '') +
      ' &middot; rating ' + esc(h.rating_before) + ' &rarr; ' + esc(h.rating_after) + '</div>';
    var state = r.state || 'idle';
    if (state === 'running') {
      var tot = r.total || 0, dn = r.done || 0;
      out += '<div class="panel tight" id="reviewRunning"><div class="line strong">Analyse ho raha hai: ' + esc(dn) + '/' + esc(tot) + '</div>' +
        '<div class="progress" style="--p:' + (tot ? dn / tot : 0).toFixed(3) + '"><i></i></div>' +
        '<button type="button" class="gz-btn stop" data-act="analyze-stop" id="btnAnalyzeStop">' + Art.icon('stop', 22) + 'Stop</button></div>';
    } else if (state === 'failed') {
      out += '<div class="verdict" id="reviewFailed">' + Art.icon('info', 22) + '<div class="txt">Analysis nahi ho paya.</div></div>' +
        '<button type="button" class="gz-btn play" data-act="analyze">' + Art.icon('replay', 24) + 'Phir se</button>';
    } else if (state !== 'done') {
      out += '<div class="para" style="color:var(--muted)">Har chaal engine se jaanchi jayegi: kahan achha khela, kahan galti hui.</div>' +
        '<button type="button" class="gz-btn play" data-act="analyze" id="btnAnalyze">' + Art.icon('chart', 24) + 'Analyse karo</button>';
    }
    var moves = arr(r.moves);
    if (state === 'done') {
      var counts = (obj(r.counts) || {})[user] || {};
      out += '<div class="panel tight" id="reviewStats"><div class="kicker">Tumhari chaalein</div><div class="stats">' + CLASS_ORDER.map(function (k) {
        return '<div class="stat"><b style="color:' + CLASS[k].col + '">' + esc(counts[k] || 0) + '</b><span>' + CLASS[k].label + '</span></div>';
      }).join('') + '</div><div class="line">Average nuksaan: ' + esc(((obj(r.avg_loss) || {})[user]) || 0) + ' centipawn</div></div>';
      var cur = rs.ply > 0 ? moves[rs.ply - 1] : null;
      if (cur) {
        var cc = CLASS[cur.cls] || CLASS.good;
        out += '<div class="coach" id="reviewCur"><span class="cd" style="width:12px;height:12px;border-radius:50%;margin-top:4px;flex:none;background:' + cc.col + '"></span><div>' +
          '<div class="hd" style="color:' + cc.col + '">Chaal ' + Math.ceil(rs.ply / 2) + ' &middot; ' + (cur.mover === user ? 'Tum' : 'Maya') + ': ' + esc(cur.san) + '</div>' +
          '<div class="txt">' + esc(cc.label) + (cur.best_san && cur.best_san !== cur.san ? '. Behtar tha ' + esc(cur.best_san) : '') +
          (cur.loss_cp ? ' &middot; nuksaan ' + esc(cur.loss_cp) : '') + '</div>' +
          (betterOf(cur) ? '<button type="button" class="gz-btn small better" data-act="rv-better" id="btnBetter" aria-pressed="' + S.reviewBetter + '">' +
            Art.icon(S.reviewBetter ? 'back' : 'eye', 18) + (S.reviewBetter ? 'Wapas is chaal pe' : 'Behtar chaal board pe dikhao') + '</button>' : '') +
          '</div></div>';
      }
      var tps = arr(r.turning);
      out += '<div class="kicker">Turning points</div>';
      if (!tps.length) out += '<div class="line">Koi bada turning point nahi. Badhiya khela!</div>';
      tps.forEach(function (ply) {
        var m = moves[ply - 1]; if (!m) return;
        var c2 = CLASS[m.cls] || CLASS.mistake;
        out += '<button type="button" class="tp' + (rs.ply === ply ? ' on' : '') + '" data-act="rv-ply" data-val="' + ply + '">' +
          '<span class="cd" style="background:' + c2.col + '"></span><span class="txt">Chaal ' + Math.ceil(ply / 2) + ', ' + (m.mover === user ? 'Tum' : 'Maya') + ': ' +
          esc(m.san) + ' (' + esc(c2.label) + '). Behtar: ' + esc(m.best_san || '') + '</span></button>';
      });
    }
    if (moves.length) out += '<div class="moves" style="min-height:140px"><div class="kicker">Chaalein</div>' + moveList(moves, rs.ply - 1, true, state === 'done') + '</div>';
    return out;
  }

  // ── layout ─────────────────────────────────────────────────────────────
  /** The board is as big as the window lets it be beside the panel's least width; the panel takes
   *  what is left (up to its most), and the two are centred together. */
  function layout() {
    var slot = $('boardSlot'), stage = $('stage'), main = $('main'), side = $('side');
    if (!slot || stage.hidden) return;
    var cs = getComputedStyle(main), ss = getComputedStyle(side);
    var mw = main.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    var gap = parseFloat(cs.columnGap) || 22;
    var sideMin = parseFloat(ss.minWidth) || 300;
    var w = mw - sideMin - gap, h = slot.clientHeight;
    // The 3D back row stands a third of a square above the board (Android leaves 22 dp for it).
    var reserve = S.set === '3d' ? 0.42 / 8 : 0;
    // Whole pixels: the board a multiple of 8, so no square edge lands between two pixels (that drew
    // hairline seams through the board).
    var inner = Math.max(160, 8 * Math.floor(Math.min(w, h / (1 + reserve)) / 8));
    stage.style.setProperty('--bs', inner + 'px');
    stage.style.setProperty('--fr', '0px');
    stage.style.setProperty('--b3d', Math.round(inner * reserve) + 'px');
    main.style.setProperty('--stage-w', inner + 'px');
  }

  // ── toasts and dialogs ─────────────────────────────────────────────────
  function toast(text, kind) {
    if (!text) return;
    var box = $('toasts');
    // over the board while there is one (a toast at the window's top covered her seat and her line)
    var slot = $('boardSlot');
    if (!$('stage').hidden) { if (box.parentNode !== slot) slot.appendChild(box); }
    else if (box.parentNode !== document.body) document.body.appendChild(box);
    var t = String(text);
    var dupe = S.toasts.filter(function (x) { return x.text === t && now() - x.at < 1500; });
    if (dupe.length) return;
    S.toasts.push({ text: t, at: now(), kind: kind || 'refusal' }); if (S.toasts.length > 30) S.toasts.shift();
    var el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.innerHTML = Art.icon(kind === 'coach' ? 'book' : 'info', 22) + '<span></span>';
    el.querySelector('span').textContent = t;
    box.appendChild(el);
    setTimeout(function () { el.classList.add('bye'); setTimeout(function () { el.remove(); }, 300); }, kind === 'coach' ? 5500 : 4500);
  }
  function confirmResign() {
    closeDialog();
    var d = document.createElement('div');
    d.className = 'dialog-scrim'; d.id = 'dialog';
    d.innerHTML = '<div class="panel" role="dialog" aria-label="Resign"><div class="trophy" style="color:var(--live-soft)">' + Art.icon('flag', 36) + '</div>' +
      '<div class="h2">Sach me haar maanoge?</div>' +
      '<button type="button" class="gz-btn stop" data-act="resign-yes" id="btnResignYes">' + Art.icon('flag', 22) + 'Haan, resign</button>' +
      '<button type="button" class="gz-btn" data-act="dialog-close">Rehne do</button></div>';
    d.addEventListener('click', function (e) { if (e.target === d) closeDialog(); });
    document.body.appendChild(d);
  }
  function closeDialog() { var d = $('dialog'); if (d) d.remove(); }

  // ── what his hand does ─────────────────────────────────────────────────
  function act(name, val, el) {
    var st = S.snap, g = st ? gameOf(st) : null;
    switch (name) {
      case 'back': {
        if (!st) return;
        if (st.screen === 'play') request('stop', {});
        else if (st.screen === 'lesson' || st.screen === 'puzzle' || st.screen === 'review') request('home', {});
        else if (S.sub !== 'main') { S.sub = 'main'; renderHeader(); renderSide(); }
        return;
      }
      case 'mute':
        S.muted = !S.muted; store('maya_chess_muted', S.muted ? '1' : '0'); renderHeader(); return;
      case 'board-theme':
        S.board = boardChoice(val); store('maya_chess_board', S.board); render(null); return;
      case 'piece-set':
        S.set = val === '3d' ? '3d' : 'flat'; store('maya_chess_set', S.set); Art.setSet(S.set); render(null); return;
      case 'colour':
        S.colour = val; renderSide(); return;
      case 'level-auto':
        S.levelLocal = { auto: true, elo: null }; request('set_level', { auto: true }); renderSide(); return;
      case 'start': request('start', { colour: S.colour }); return;
      case 'coach': {
        var on = !coachOn(st && st.profile);
        S.coachLocal = on; request('set_level', { coach: on }); renderSide(); return;
      }
      case 'continue': request('continue', {}); return;
      case 'sub': S.sub = val || 'main'; renderHeader(); renderSide(); $('side').scrollTop = 0; return;
      case 'lesson-open': request('lesson_open', val ? { lesson_id: val } : {}); return;
      case 'puzzle-open': request('puzzle_open', val ? { id: val } : {}); return;
      case 'review-open': request('review_open', { game_id: Number(val) }); return;
      case 'analyze': if (st && st.review) request('analyze', { game_id: st.review.game_id }); return;
      case 'analyze-stop': request('analyze_stop', {}); return;
      case 'undo': request('undo', {}); return;
      case 'hint': request('hint', {}); return;
      case 'resign': confirmResign(); return;
      case 'resign-yes': closeDialog(); request('resign', {}); return;
      case 'dialog-close': closeDialog(); return;
      case 'stop': request('stop', {}); return;
      case 'home': request('home', {}); return;
      case 'rematch': request('start', { colour: g && g.user === 'b' ? 'black' : 'white' }); return;
      case 'analyse-ended':
        if (g) { request('review_open', { game_id: g.id }); request('analyze', { game_id: g.id }); }
        return;
      case 'end-hide': S.endHidden = true; renderEnd(null); renderSide(); return;
      case 'end-show': S.endHidden = false; renderEnd(null); renderSide(); return;
      case 'lesson-next': request('lesson_next', {}); return;
      case 'lesson-retry': request('lesson_retry', {}); return;
      case 'puzzle-next': request('puzzle_next', {}); return;
      case 'rv': {
        var n = st && st.review ? Math.max(0, arr(st.review.fens).length - 1) : 0;
        reviewStep(val === 'first' ? 0 : val === 'last' ? n : val === 'prev' ? S.reviewPly - 1 : S.reviewPly + 1);
        return;
      }
      case 'rv-ply': reviewStep(parseInt(val, 10) || 0); return;
      case 'rv-better': {
        S.reviewBetter = !S.reviewBetter;
        if (st && st.screen === 'review') { board.setView(reviewView(st), null); $('stageBot').innerHTML = reviewNav(st); renderSide(); }
        return;
      }
      default: return;
    }
  }

  function wire() {
    document.addEventListener('pointerdown', unlockAudio, true);
    document.addEventListener('keydown', unlockAudio, true);
    document.addEventListener('click', function (e) {
      var el = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
      if (!el || el.disabled) return;
      var name = el.getAttribute('data-act');
      if (name !== 'mute') play(SFX.tap);
      act(name, el.getAttribute('data-val'), el);
    });
    document.addEventListener('input', function (e) {
      if (e.target && e.target.id === 'levelSlider') {
        var v = parseInt(e.target.value, 10) || 800;
        e.target.style.setProperty('--p', ((v - 200) / 1800).toFixed(3));
        e.target.classList.remove('auto');
        var lv = $('levelVal'); if (lv) lv.textContent = String(clampElo(v));
        var au = $('levelAuto'); if (au) au.setAttribute('aria-checked', 'false');
      }
    });
    document.addEventListener('change', function (e) {
      if (e.target && e.target.id === 'levelSlider') {
        var v = clampElo(parseInt(e.target.value, 10) || 800);
        S.levelLocal = { auto: false, elo: v };
        request('set_level', { auto: false, elo: v });
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if ($('dialog')) { closeDialog(); return; }
        if (board && board.cancelInput()) return;
        cancelPremove();
        return;
      }
      if (S.snap && S.snap.screen === 'review' && !$('dialog')) {
        if (e.key === 'ArrowLeft') { reviewStep(S.reviewPly - 1); e.preventDefault(); }
        else if (e.key === 'ArrowRight') { reviewStep(S.reviewPly + 1); e.preventDefault(); }
        else if (e.key === 'Home') { reviewStep(0); e.preventDefault(); }
        else if (e.key === 'End') { reviewStep(9999); e.preventDefault(); }
      }
    });
    document.addEventListener('contextmenu', function (e) {
      // A desktop board's right-click: the queued premove goes (and no browser menu over the board).
      e.preventDefault();
      if (board && board.promo) return;
      if (!cancelPremove() && board) board.cancelInput();
    });
    document.addEventListener('visibilitychange', function () { sendEvent(document.hidden ? 'hidden' : 'visible'); });
    window.addEventListener('pagehide', function () { sendEvent('closing'); });
    window.addEventListener('beforeunload', function () { sendEvent('closing'); });
    if (window.ResizeObserver) new ResizeObserver(function () { layout(); }).observe($('main'));
    else window.addEventListener('resize', layout);
  }

  // ── debug hook (a check reads the state; a screenshot is judged by eye) ───
  window.__chess = {
    state: function () {
      var st = S.snap;
      return {
        v: S.v, screen: st ? st.screen : null, allowed: st ? st.allowed !== false : null, connected: S.connected, acks: S.acks,
        sub: S.sub, muted: S.muted, board: S.board, set: S.set, colour: S.colour, ignoredOlder: S.ignoredOlder,
        premove: board ? board.queued() : null, preMode: board ? board.preMode() : false, vector: Art.usingVector(),
        pending: Object.keys(S.pending).map(Number), requests: S.requests.slice(), events: S.events.slice(),
        sounds: S.sounds.slice(), toasts: S.toasts.map(function (t) { return t.text; }),
        audio: actx ? actx.state : 'none', buffers: Object.keys(buffers).sort(),
        animating: board ? board.animating() : false, selected: board && board.selected >= 0 ? CB.sqName(board.selected) : null,
        reviewPly: S.reviewPly, say: S.say, endVisible: $('endcard').classList.contains('show')
      };
    },
    pieces: function () {
      var out = {};
      var els = document.querySelectorAll('#board .cb-pieces .pc:not(.ghost)');
      for (var i = 0; i < els.length; i++) out[els[i].getAttribute('data-sq')] = els[i].getAttribute('data-piece');
      return out;
    },
    marks: function () {
      function list(sel) { return Array.prototype.map.call(document.querySelectorAll('#board ' + sel), function (e) { return e.getAttribute('data-sq'); }).sort(); }
      return { dots: list('.mk-dot'), rings: list('.mk-ring'), last: list('.mk-last'), sel: list('.mk-sel'), check: list('.mk-check'),
               right: list('.mk-right'), wrong: list('.mk-wrong'), pre: list('.mk-pre'), pretargets: list('.mk-pretarget'),
               arrows: Array.prototype.map.call(document.querySelectorAll('#board .arrow'), function (a) { return a.getAttribute('data-from') + a.getAttribute('data-to'); }) };
    },
    squareCenter: function (sq) {
      var el = document.querySelector('#board .sq[data-sq="' + sq + '"]');
      if (!el) return null;
      var r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, size: r.width };
    }
  };

  // ── boot ───────────────────────────────────────────────────────────────
  function boot() {
    document.body.insertAdjacentHTML('afterbegin', Art.defs());
    document.body.setAttribute('data-board', S.board);
    document.body.setAttribute('data-set', S.set);
    Art.setSet(S.set);
    Art.preload();
    board = new CB($('board'), { onMove: onBoardMove, onSquare: onBoardSquare, onPremoveCancel: cancelPremove });
    board.setView({ board: startBoard(), mode: 'none' });
    renderHeader();
    wire();
    initAudio();
    connect();
    log('page ready', CFG.tab || '(no tab)');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
