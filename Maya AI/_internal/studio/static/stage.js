/* Maya Stage - the Studio page's other shows (docs/reel_tools_plan.md, Phase 1 step 0).
 *
 * The same page, more views: steps, timeline, table, mindmap, graph, code, weather, quiz,
 * the dictation notepad, and (Phase 2/3) the data dashboard, the annotated screenshot and
 * the greeting card. The contract is the STAGE section of studio/protocol.py:
 * `stage_set` renders a view with every item HIDDEN, `stage_reveal` animates the named
 * items in, in order, as her voice reaches them, `stage_highlight` pulses one, and the
 * quiz / notepad commands drive their own views. studio.js dispatches those command
 * names here (window.MayaStage.exec) and answers with the same {ok, error} shape.
 *
 * Frame budget (the rule from hud_electron/renderer/js/draw-engine.js): this file owns
 * NO requestAnimationFrame loop. It keeps a list of tweens and studio.js's ONE loop
 * calls `tick(now)` each frame while `animating()` says something is moving - reveals,
 * a highlight pulse, the quiz timer ring, the notepad typing and its smoke - and the loop
 * stops the moment it is not. A static redraw (resize, view switch) is one direct draw.
 * Freeze holds every tween where it is (barge-in); resume continues them.
 *
 * Print mode (the card's PNG): studio/server.py renders /studio/card?print=1&topic=<file>
 * with MAYA_STUDIO.print === true. This file then fetches /studio/file/<topic> (the card's
 * `data` as JSON, written by tool/show_tools.py) on boot, renders the card with everything
 * revealed and no animation, at exactly 1080x1350 (body.print), and never waits for the
 * socket - the screenshot page has no Maya behind it. `printReady()` says when it is drawn.
 *
 * Plain ES2019 IIFE, no framework, no CDN, no build step. Everything typed into the DOM
 * goes through textContent; the only innerHTML is the weather icons' own SVG strings.
 */
(function () {
  'use strict';

  var STAGE_VIEWS = ['steps', 'timeline', 'table', 'mindmap', 'graph', 'code', 'weather', 'dashboard', 'annotate', 'card'];
  var SHOW_VIEWS = STAGE_VIEWS.concat(['quiz', 'notepad']);
  var CLR = {
    ink: '#e8f0fb', dim: '#93a6c2', faint: '#5d7091',
    accent: '#2f8fff', accentHi: '#6fb6ff', cyan: '#35d6ff',
    good: '#22c98a', warn: '#f5a524', bad: '#f4556a', violet: '#9b6cff',
    grid: 'rgba(90,140,210,0.10)', edge: 'rgba(90,140,210,0.22)'
  };
  var PALETTE = [CLR.accentHi, CLR.warn, CLR.violet, CLR.cyan, CLR.good, CLR.bad];
  var OVERLAP = 0.5;                       // the next reveal starts when the running one is half done
  var MS = { steps: 480, timeline: 450, table: 420, mindmap: 680, curve: 700, mark: 400, code: 520,
             wxnow: 600, wxday: 380, opt: 380, hi: 1400, score: 900, undo: 220, expl: 320,
             celebrate: 700, shake: 520,
             kpi: 700, bars: 600, dline: 800, drow: 110, drowBase: 420, drowMax: 1600,   // dashboard
             cardTitle: 520, cardLine: 380 };                                              // card
  var ANNO_MS = { circle: 550, box: 500, arrow: 520, text: 0, label: 200 };             // annotate: stroke, then the pill
  var ANNO_KINDS = ['circle', 'box', 'arrow', 'text'];
  var ANNO_COLOR = '#ff5c5c';
  var PREFIX_UNITS = ['₹', 'Rs', 'Rs.', '$', '€', '£', 'INR', 'USD'];      // a unit that reads BEFORE the number
  var PRINT_W = 1080, PRINT_H = 1350;
  var QUIZ_AUTO_MS = 1500;                 // options reveal themselves if no reveal came by then
  var SMOKE = { every: 120, min: 6, max: 12, life: 900, rise: [40, 90], taper: 360 };
  var NOTE_SPEED = 28;                     // chars per second
  var WRAP_CHARS = 18;                     // mind-map label wrap

  function log() {
    var a = Array.prototype.slice.call(arguments); a.unshift('[studio]');
    try { console.log.apply(console, a); } catch (e) { /* no console */ }
  }
  function warn() {
    var a = Array.prototype.slice.call(arguments); a.unshift('[studio]');
    try { console.warn.apply(console, a); } catch (e) { /* no console */ }
  }
  function $(sel) { return document.querySelector(sel); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function ease(p) { return 1 - Math.pow(1 - p, 3); }
  function easeBack(p) { var c = 1.70158; return 1 + (c + 1) * Math.pow(p - 1, 3) + c * Math.pow(p - 1, 2); }
  function easeInOut(p) { return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2; }
  function fontPx() { var v = parseFloat(getComputedStyle(document.body).fontSize); return isFinite(v) && v > 0 ? v : 13; }
  function dpr() { return window.devicePixelRatio || 1; }
  function now() { return performance.now(); }
  function reel() { return document.body.classList.contains('reel'); }

  // argument readers: a missing/invalid argument is a thrown Error -> an ok:false ack
  function num(args, key, opt) {
    var v = args[key];
    if (v === undefined || v === null || v === '') { if (opt) return null; throw new Error(key + ' required'); }
    var n = (typeof v === 'number') ? v : Number(v);
    if (typeof v === 'boolean' || !isFinite(n)) throw new Error(key + ' must be a number');
    return n;
  }
  function str(args, key, opt) {
    var v = args[key];
    if (v === undefined || v === null || v === '') { if (opt) return ''; throw new Error(key + ' required'); }
    return String(v);
  }
  function arr(args, key, opt) {
    var v = args[key];
    if (v === undefined || v === null) { if (opt) return []; throw new Error(key + ' required'); }
    if (!Array.isArray(v)) throw new Error(key + ' must be a list');
    return v;
  }
  function text(v) { return (v === undefined || v === null) ? '' : String(v); }
  function truthy(v, dflt) {
    if (v === undefined || v === null || v === '') return dflt;
    if (typeof v === 'string') { var s = v.toLowerCase(); return s === '1' || s === 'true' || s === 'yes' || s === 'on'; }
    return !!v;
  }

  // ── state ─────────────────────────────────────────────────────────────────
  var S = {
    view: null,            // the view the last stage_set / quiz / note command built
    title: '', subtitle: '',
    items: [],             // [{id, el?, ms, p, shown, paint(p), glow(g), scroll()}] in data order
    byId: {},
    revealed: [],          // ids in the order they were asked for
    queue: [],             // ids waiting for their turn
    lastReveal: null,      // the tween of the reveal that started last
    frozen: false,
    quiz: { index: 0, total: 0, answered: false, score: 0, shown: null, autoTimer: null, opts: [] },
    note: { blocks: [], queue: [], job: null, smokeSpawned: 0 },
    print: { on: false, ready: false, error: '' }   // the card's screenshot page (MAYA_STUDIO.print)
  };
  var hooks = { showView: null, wake: null };
  var tweens = [];
  var dirty = { mind: false, graph: false, dline: false, anno: false };
  var mind = null, graph = null;           // the canvas models
  var dash = null, anno = null, card = null;   // the dashboard, the annotated picture, the card
  var cv = { mind: null, graph: null, smoke: null, dline: null };   // {el, ctx, w, h, host}; dline is made per dashboard
  var dynRO = null;                        // one ResizeObserver for the hosts that re-project on resize
  var smoke = { parts: [], last: null, lastSpawn: 0, typedAt: -1e9, active: false, cleared: true };

  // ── the tween list (studio.js's loop steps it) ────────────────────────────
  function addTween(t) {
    if (!isNum(t.ms) || t.ms <= 0) { t.frame(1, now()); if (t.done) t.done(); return t; }
    t.elapsed = 0; t.startedAt = S.frozen ? null : now(); t.finished = false;
    tweens.push(t);
    t.frame(0, now());
    wake();
    return t;
  }
  function tprog(t, tnow) {
    var e = t.elapsed + (t.startedAt !== null ? tnow - t.startedAt : 0);
    return clamp(e / t.ms, 0, 1);
  }
  function stepTweens(tnow) {
    var running = false, keep = [];
    for (var i = 0; i < tweens.length; i++) {
      var t = tweens[i];
      if (t.startedAt === null) { keep.push(t); continue; }        // held (frozen)
      var p = tprog(t, tnow);
      t.frame(p, tnow);
      if (p >= 1) { t.finished = true; if (t.done) t.done(); }
      else { running = true; keep.push(t); }
    }
    tweens = keep;
    return running;
  }
  function cancelTweens(pred) {
    tweens = tweens.filter(function (t) { if (pred(t)) { t.finished = true; return false; } return true; });
  }
  function wake() { if (hooks.wake) { try { hooks.wake(); } catch (e) { /* loop gone */ } } }
  function tick(tnow) {
    if (S.frozen) return false;
    scheduleReveals(tnow);
    var running = stepTweens(tnow);
    if (smokeStep(tnow)) running = true;
    if (dirty.mind) { dirty.mind = false; drawMind(); }
    if (dirty.graph) { dirty.graph = false; drawGraph(); }
    if (dirty.dline) { dirty.dline = false; drawDashLine(); }
    if (dirty.anno) { dirty.anno = false; drawAnno(); }
    return running || S.queue.length > 0;
  }
  function animating() {
    if (S.frozen) return false;
    if (S.queue.length) return true;
    if (smoke.parts.length || smoke.active) return true;
    for (var i = 0; i < tweens.length; i++) if (tweens[i].startedAt !== null) return true;
    return false;
  }
  function freeze() {
    var n = now();
    tweens.forEach(function (t) { if (t.startedAt !== null) { t.elapsed += n - t.startedAt; t.startedAt = null; } });
    smoke.last = null;
    S.frozen = true;
  }
  function resume() {
    var n = now();
    S.frozen = false;
    tweens.forEach(function (t) { if (t.startedAt === null) t.startedAt = n; });
    smoke.last = n;
    wake();
  }

  // ── reveals ──────────────────────────────────────────────────────────────
  function enqueueReveal(ids) {
    ids.forEach(function (id) {
      if (S.revealed.indexOf(id) >= 0) return;
      S.revealed.push(id); S.queue.push(id);
    });
    scheduleReveals(now());
    wake();
  }
  function scheduleReveals(tnow) {
    while (S.queue.length && !S.frozen) {
      var last = S.lastReveal;
      if (last && !last.finished && tprog(last, tnow) < OVERLAP) break;
      var it = S.byId[S.queue.shift()];
      if (!it || it.shown) continue;
      S.lastReveal = startReveal(it);
    }
  }
  function startReveal(it) {
    return addTween({
      id: it.id, kind: 'reveal', ms: it.ms,
      frame: function (p) { it.p = p; it.paint(p); },
      done: function () { it.p = 1; it.shown = true; it.paint(1); }
    });
  }
  function revealNow(it) {                       // no animation: the item is simply there
    if (it.shown) return;
    if (S.revealed.indexOf(it.id) < 0) S.revealed.push(it.id);
    var qi = S.queue.indexOf(it.id); if (qi >= 0) S.queue.splice(qi, 1);
    cancelTweens(function (t) { return t.kind === 'reveal' && t.id === it.id; });
    it.p = 1; it.shown = true; it.paint(1);
  }
  function highlight(id, ms) {
    var it = S.byId[id];
    if (!it) throw new Error('no item "' + id + '" on the stage');
    if (S.revealed.indexOf(id) < 0) enqueueReveal([id]);
    cancelTweens(function (t) { return t.kind === 'hi' && t.id === id; });
    if (it.scroll) { try { it.scroll(); } catch (e) { /* not scrollable */ } }
    addTween({
      id: id, kind: 'hi', ms: ms,
      frame: function (p) { it.glow(Math.sin(Math.PI * p)); },
      done: function () { it.glow(0); }
    });
  }
  function resetStage() {
    cancelTweens(function (t) { return t.kind === 'reveal' || t.kind === 'hi' || t.kind === 'fx' || t.kind === 'qtimer' || t.kind === 'score'; });
    S.items = []; S.byId = {}; S.revealed = []; S.queue = []; S.lastReveal = null;
    if (S.quiz.autoTimer) { clearTimeout(S.quiz.autoTimer); S.quiz.autoTimer = null; }
  }
  function addItems(items) {
    items.forEach(function (it, i) {
      it.order = i; it.p = 0; it.shown = false;
      S.items.push(it); S.byId[it.id] = it;
      it.paint(0);
    });
  }
  function uniqueId(raw, i, seen, prefix) {
    var id = (raw === undefined || raw === null || raw === '') ? prefix + (i + 1) : String(raw);
    if (seen[id]) throw new Error('duplicate item id "' + id + '"');
    seen[id] = 1;
    return id;
  }

  // ── DOM effects: hidden at p=0, in place at p=1 ──────────────────────────
  function fxDone(e) { e.style.opacity = ''; e.style.transform = ''; e.classList.add('is-in'); }
  function fxPop(e, p) {
    if (p >= 1) { fxDone(e); return; }
    var s = 0.92 + 0.08 * easeBack(p);
    e.style.opacity = String(clamp(p * 1.5, 0, 1));
    e.style.transform = 'translateY(' + ((1 - ease(p)) * 14).toFixed(2) + 'px) scale(' + s.toFixed(4) + ')';
  }
  function fxSlideLeft(e, p) {
    if (p >= 1) { fxDone(e); return; }
    e.style.opacity = String(clamp(p * 1.4, 0, 1));
    e.style.transform = 'translateX(' + ((1 - ease(p)) * -26).toFixed(2) + 'px)';
  }
  function fxScale(e, p) {
    if (p >= 1) { fxDone(e); return; }
    e.style.opacity = String(clamp(p * 2, 0, 1));
    e.style.transform = 'scale(' + Math.max(0, easeBack(p)).toFixed(4) + ')';
  }
  function fxRise(e, p) {                       // fade + rise (the card's lines)
    if (p >= 1) { fxDone(e); return; }
    e.style.opacity = String(clamp(p * 1.4, 0, 1));
    e.style.transform = 'translateY(' + ((1 - ease(p)) * 18).toFixed(2) + 'px)';
  }
  function dimTo(e, p) {                        // a panel that is THERE but unlit until its reveal (the dashboard's charts)
    if (p >= 1) { e.style.opacity = ''; e.classList.add('is-in'); return; }
    e.style.opacity = (0.35 + 0.65 * clamp(p * 2.5, 0, 1)).toFixed(3);
  }
  function domGlow(e) { return function (g) { e.style.setProperty('--hi', g <= 0 ? '0' : g.toFixed(3)); }; }
  function domScroll(e) {
    return function () { try { e.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (err) { e.scrollIntoView(); } };
  }
  function placeholder(host, line) { host.innerHTML = ''; host.appendChild(el('div', 's-empty', line)); }

  // ── the head strip: title/subtitle instead of the symbol pills ───────────
  function renderHead() {
    var t = $('#stageTitle'), s = $('#stageSub');
    if (t) t.textContent = S.title || '';
    if (s) s.textContent = S.subtitle || '';
    if (S.title) document.title = S.title + ' · Maya Studio';
  }
  function onView(view) {
    var on = SHOW_VIEWS.indexOf(view) >= 0;
    document.body.setAttribute('data-stage', on ? 'on' : 'off');
    if (view === 'mindmap') { fitCanvas('mind'); layoutMind(); drawMind(); }
    if (view === 'graph') { fitCanvas('graph'); drawGraph(); }
    if (view === 'notepad') fitCanvas('smoke');
    if (view === 'dashboard') { fitKpis(); if (cv.dline) { fitCanvas('dline'); drawDashLine(); } }
    if (view === 'annotate') layoutAnno();
    if (view === 'card') sizeCard();
  }
  function show(view) { if (hooks.showView) hooks.showView(view); else onView(view); }

  // ── steps ────────────────────────────────────────────────────────────────
  function parseList(data, keys, prefix) {
    var raw = arr(data, 'items');
    if (!raw.length) throw new Error('items[] is empty');
    var seen = {}, out = [];
    raw.forEach(function (r, i) {
      r = r && typeof r === 'object' ? r : {};
      var o = { id: uniqueId(r.id, i, seen, prefix) };
      keys.forEach(function (k) { o[k] = text(r[k]); });
      out.push(o);
    });
    return out;
  }
  function renderSteps(model) {
    var host = $('#stSteps'), bar = $('#stStepsFill');
    host.innerHTML = ''; bar.style.width = '0%';
    var n = model.length, items = [];
    function paintBar() {
      var s = 0; for (var i = 0; i < items.length; i++) s += items[i].p;
      bar.style.width = (100 * s / n).toFixed(2) + '%';
    }
    model.forEach(function (m, i) {
      var card = el('article', 'st-card st-step'); card.setAttribute('data-id', m.id);
      card.appendChild(el('span', 'st-step-n', String(i + 1)));
      if (m.icon) card.appendChild(el('span', 'st-step-icon', m.icon));
      var body = el('div', 'st-step-body');
      body.appendChild(el('h3', 'st-card-title', m.title));
      if (m.body) body.appendChild(el('p', 'st-card-body', m.body));
      card.appendChild(body);
      host.appendChild(card);
      items.push({ id: m.id, el: card, ms: MS.steps, p: 0,
                   paint: function (p) { fxPop(card, p); paintBar(); },
                   glow: domGlow(card), scroll: domScroll(card) });
    });
    return items;
  }

  // ── timeline ─────────────────────────────────────────────────────────────
  function renderTimeline(model) {
    var host = $('#stTimeline'); host.innerHTML = '';
    var grid = el('div', 'st-tl'); grid.style.gridTemplateColumns = 'repeat(' + model.length + ', minmax(13em, 1fr))';
    var track = el('div', 'st-tl-track'); grid.appendChild(track);
    var items = [];
    model.forEach(function (m, i) {
      var above = i % 2 === 0;
      var dot = el('span', 'st-tl-dot'); dot.style.gridColumn = String(i + 1);
      var card = el('article', 'st-card st-tl-card ' + (above ? 'is-above' : 'is-below'));
      card.setAttribute('data-id', m.id);
      card.style.gridColumn = String(i + 1); card.style.gridRow = above ? '1' : '3';
      if (m.when) card.appendChild(el('span', 'st-when', m.when));
      card.appendChild(el('h3', 'st-card-title', m.title));
      if (m.body) card.appendChild(el('p', 'st-card-body', m.body));
      grid.appendChild(dot); grid.appendChild(card);
      items.push({ id: m.id, el: card, ms: MS.timeline, p: 0,
                   paint: function (p) {
                     fxSlideLeft(card, p);
                     var s = Math.max(0, easeBack(clamp(p * 1.6, 0, 1)));
                     dot.style.transform = p >= 1 ? '' : 'scale(' + s.toFixed(4) + ')';
                     dot.classList.toggle('is-in', p >= 1);
                   },
                   glow: domGlow(card),
                   scroll: function () { try { card.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' }); } catch (e) { card.scrollIntoView(); } } });
    });
    host.appendChild(grid);
    return items;
  }

  // ── table ────────────────────────────────────────────────────────────────
  function parseTable(data) {
    var columns = arr(data, 'columns').map(text);
    if (!columns.length) throw new Error('columns[] is empty');
    var rows = arr(data, 'rows');
    if (!rows.length) throw new Error('rows[] is empty');
    var seen = {}, out = [];
    rows.forEach(function (r, i) {
      r = r && typeof r === 'object' ? r : {};
      var cells = Array.isArray(r.cells) ? r.cells.map(text) : [];
      while (cells.length < columns.length) cells.push('');
      var win = (r.win === undefined || r.win === null || r.win === '') ? -1 : Math.round(Number(r.win));
      if (!isFinite(win)) win = -1;
      out.push({ id: uniqueId(r.id, i, seen, 'row'), cells: cells.slice(0, columns.length), win: win });
    });
    return { columns: columns, rows: out };
  }
  function renderTable(model) {
    var host = $('#stTableHost'); host.innerHTML = '';
    var table = el('table', 'st-table'), thead = el('thead'), trh = el('tr');
    model.columns.forEach(function (c) { trh.appendChild(el('th', null, c)); });
    thead.appendChild(trh); table.appendChild(thead);
    var tbody = el('tbody'), items = [];
    model.rows.forEach(function (r) {
      var tr = el('tr', 'st-row'); tr.setAttribute('data-id', r.id);
      var winTd = null;
      r.cells.forEach(function (c, ci) {
        var td = el('td', null, c);
        if (ci === r.win) { td.setAttribute('data-win', '1'); winTd = td; }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
      items.push({ id: r.id, el: tr, ms: MS.table, p: 0,
                   paint: function (p) { fxSlideLeft(tr, p); if (winTd) winTd.classList.toggle('is-win', p >= 0.6); },
                   glow: domGlow(tr), scroll: domScroll(tr) });
    });
    table.appendChild(tbody); host.appendChild(table);
    return items;
  }

  // ── code ─────────────────────────────────────────────────────────────────
  function parseCode(data) {
    var code = text(data.code);
    if (!code) throw new Error('code required');
    var src = code.replace(/\r\n?/g, '\n').split('\n');
    if (src.length > 1 && src[src.length - 1] === '') src.pop();
    var raw = arr(data, 'lines', true), seen = {}, lines = [];
    raw.forEach(function (r, i) {
      r = r && typeof r === 'object' ? r : {};
      var from = Math.round(num(r, 'from')), to = r.to === undefined || r.to === null ? from : Math.round(num(r, 'to'));
      if (to < from) { var t = from; from = to; to = t; }
      if (from > src.length) throw new Error('lines[' + i + '] from ' + from + ' is past the last line (' + src.length + ')');
      from = Math.max(1, from); to = Math.min(src.length, to);
      lines.push({ id: uniqueId(r.id, i, seen, 'range'), from: from, to: to, note: text(r.note) });
    });
    return { language: text(data.language), src: src, lines: lines };
  }
  function renderCode(model) {
    var pre = $('#stCode'), lang = $('#stCodeLang');
    pre.innerHTML = ''; lang.textContent = model.language || '';
    var rows = [], width = String(model.src.length).length;
    model.src.forEach(function (line, i) {
      var row = el('div', 'st-code-row');
      var ln = String(i + 1); while (ln.length < width) ln = ' ' + ln;
      row.appendChild(el('span', 'st-ln', ln));
      row.appendChild(el('span', 'st-src', line.length ? line : ' '));
      row.appendChild(el('span', 'st-side'));
      pre.appendChild(row); rows.push(row);
    });
    var items = [];
    model.lines.forEach(function (r) {
      var mine = rows.slice(r.from - 1, r.to);
      var note = null;
      if (r.note) { note = el('div', 'st-code-note', r.note); mine[0].lastChild.appendChild(note); }
      items.push({ id: r.id, el: mine[0], ms: MS.code, p: 0,
                   paint: function (p) {
                     mine.forEach(function (row) { row.style.setProperty('--sweep', p.toFixed(4)); row.classList.toggle('is-on', p >= 1); });
                     if (note) note.style.opacity = p >= 1 ? '1' : String(clamp((p - 0.4) / 0.6, 0, 1));
                     if (note && p >= 1) note.classList.add('is-in');
                   },
                   glow: function (g) { mine.forEach(function (row) { row.style.setProperty('--hi', g <= 0 ? '0' : g.toFixed(3)); }); },
                   scroll: domScroll(mine[0]) });
    });
    return items;
  }

  // ── weather ──────────────────────────────────────────────────────────────
  var WX = {
    sun: { color: CLR.warn, body: '<circle cx="32" cy="32" r="11" fill="rgba(245,165,36,.25)"/>' +
      '<path d="M32 9v7M32 48v7M9 32h7M48 32h7M15.7 15.7l5 5M43.3 43.3l5 5M15.7 48.3l5-5M43.3 20.7l5-5"/>' },
    cloud: { color: CLR.dim, body: '<path d="M20 46h26a9 9 0 0 0 1-18 12 12 0 0 0-23-3 8.5 8.5 0 0 0-4 21z"/>' },
    rain: { color: CLR.accentHi, body: '<path d="M20 40h26a9 9 0 0 0 1-18 12 12 0 0 0-23-3 8.5 8.5 0 0 0-4 21z"/>' +
      '<path d="M24 47l-3 8M33 47l-3 8M42 47l-3 8"/>' },
    storm: { color: CLR.violet, body: '<path d="M20 38h26a9 9 0 0 0 1-18 12 12 0 0 0-23-3 8.5 8.5 0 0 0-4 21z"/>' +
      '<path d="M35 38l-7 12h6l-3 10 9-14h-6l4-8z" fill="rgba(245,165,36,.35)" stroke="' + CLR.warn + '"/>' },
    snow: { color: CLR.cyan, body: '<path d="M20 38h26a9 9 0 0 0 1-18 12 12 0 0 0-23-3 8.5 8.5 0 0 0-4 21z"/>' +
      '<path d="M23 48v8M19.5 50l7 4M19.5 54l7-4M33 50v8M29.5 52l7 4M29.5 56l7-4M43 48v8M39.5 50l7 4M39.5 54l7-4"/>' },
    fog: { color: CLR.faint, body: '<path d="M12 24h40M16 33h32M12 42h40M18 51h28"/>' },
    night: { color: '#c9b3ff', body: '<path d="M38 10a19 19 0 1 0 16 30A16 16 0 0 1 38 10z" fill="rgba(155,108,255,.22)"/>' +
      '<path d="M16 16v5M13.5 18.5h5M50 46v4M48 48h4"/>' },
    partly: { color: CLR.warn, body: '<circle cx="24" cy="24" r="8" fill="rgba(245,165,36,.25)"/>' +
      '<path d="M24 8v5M24 35v3M8 24h5M35 24h3M12.7 12.7l3.5 3.5M31.8 12.7l3.5-3.5M12.7 35.3l3.5-3.5"/>' +
      '<path d="M26 52h22a8 8 0 0 0 1-16 10.5 10.5 0 0 0-20-2.5 7.5 7.5 0 0 0-3 18.5z" stroke="' + CLR.dim + '"/>' }
  };
  function wxKind(icon, cond) {
    var s = String(icon || '').toLowerCase().trim();
    if (WX[s]) return s;
    var c = (s + ' ' + String(cond || '')).toLowerCase();
    if (/thunder|storm|toofan|bijli|garaj/.test(c)) return 'storm';
    if (/snow|barf|sleet|hail/.test(c)) return 'snow';
    if (/rain|drizzle|shower|baarish|barish|boonda/.test(c)) return 'rain';
    if (/fog|mist|haze|dhund|smog|kohra/.test(c)) return 'fog';
    if (/night|raat|moon|chand/.test(c)) return 'night';
    if (/partly|part|halka|scattered/.test(c)) return 'partly';
    if (/cloud|overcast|badal|baadal/.test(c)) return 'cloud';
    if (/sun|clear|dhoop|saaf|garmi|hot/.test(c)) return 'sun';
    return 'cloud';
  }
  function wxIcon(kind) {
    var d = WX[kind] || WX.cloud;
    var svg = el('span', 'st-wx-icon st-wx-' + kind);
    svg.innerHTML = '<svg viewBox="0 0 64 64" fill="none" stroke="' + d.color + '" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d.body + '</svg>';
    return svg;
  }
  function parseWeather(data) {
    var nowd = (data.now && typeof data.now === 'object') ? data.now : null;
    if (!nowd) throw new Error('now{temp, cond, icon, hum, wind} required');
    var temp = Number(nowd.temp);
    if (!isFinite(temp)) throw new Error('now.temp must be a number');
    var days = arr(data, 'days', true).slice(0, 7).map(function (d, i) {
      d = d && typeof d === 'object' ? d : {};
      return { id: 'd' + i, d: text(d.d), hi: d.hi, lo: d.lo, icon: wxKind(d.icon, d.cond), cond: text(d.cond) };
    });
    return { city: text(data.city), temp: temp, cond: text(nowd.cond), icon: wxKind(nowd.icon, nowd.cond),
             hum: nowd.hum, wind: nowd.wind, feels: nowd.feels, days: days };
  }
  function degrees(v) { var n = Number(v); return isFinite(n) ? Math.round(n) + '°' : (v === undefined || v === null ? '' : String(v)); }
  function renderWeather(model) {
    var host = $('#stWeather'); host.innerHTML = '';
    var card = el('div', 'st-card st-wx-now'); card.setAttribute('data-id', 'now');
    card.appendChild(wxIcon(model.icon));
    var right = el('div', 'st-wx-main');
    right.appendChild(el('div', 'st-wx-city', model.city || ''));
    var tempEl = el('div', 'st-wx-temp', '0°');
    right.appendChild(tempEl);
    right.appendChild(el('div', 'st-wx-cond', model.cond || ''));
    var chips = el('div', 'st-wx-chips');
    if (model.hum !== undefined && model.hum !== null && model.hum !== '') chips.appendChild(el('span', 'st-chip', 'humidity ' + text(model.hum) + (isFinite(Number(model.hum)) ? '%' : '')));
    if (model.wind !== undefined && model.wind !== null && model.wind !== '') chips.appendChild(el('span', 'st-chip', 'wind ' + text(model.wind) + (isFinite(Number(model.wind)) ? ' km/h' : '')));
    if (model.feels !== undefined && model.feels !== null && model.feels !== '') chips.appendChild(el('span', 'st-chip', 'feels ' + degrees(model.feels)));
    right.appendChild(chips);
    card.appendChild(right);
    host.appendChild(card);
    var items = [{ id: 'now', el: card, ms: MS.wxnow, p: 0,
                   paint: function (p) { fxPop(card, p); tempEl.textContent = Math.round(model.temp * ease(p)) + '°'; },
                   glow: domGlow(card), scroll: domScroll(card) }];
    if (model.days.length) {
      var strip = el('div', 'st-wx-days');
      model.days.forEach(function (d) {
        var day = el('div', 'st-card st-wx-day'); day.setAttribute('data-id', d.id);
        day.appendChild(el('div', 'st-wx-d', d.d));
        day.appendChild(wxIcon(d.icon));
        var hl = el('div', 'st-wx-hl');
        hl.appendChild(el('b', null, degrees(d.hi)));
        hl.appendChild(el('span', null, degrees(d.lo)));
        day.appendChild(hl);
        if (d.cond) day.appendChild(el('div', 'st-wx-dcond', d.cond));
        strip.appendChild(day);
        items.push({ id: d.id, el: day, ms: MS.wxday, p: 0, paint: function (p) { fxPop(day, p); },
                     glow: domGlow(day), scroll: domScroll(day) });
      });
      host.appendChild(strip);
    }
    return items;
  }

  // ── canvases (mindmap, graph, smoke) ─────────────────────────────────────
  function fitCanvas(key) {
    var c = cv[key]; if (!c) return false;
    var r = c.host.getBoundingClientRect();
    var w = Math.max(0, Math.round(r.width)), h = Math.max(0, Math.round(r.height)), d = dpr();
    if (w === c.w && h === c.h && d === c.d) return false;
    c.w = w; c.h = h; c.d = d;
    c.el.width = Math.round(w * d); c.el.height = Math.round(h * d);
    c.el.style.width = w + 'px'; c.el.style.height = h + 'px';
    c.ctx.setTransform(d, 0, 0, d, 0, 0);
    return true;
  }
  function initCanvases() {
    [['mind', '#stMindHost', '#stMind'], ['graph', '#stGraphHost', '#stGraph'], ['smoke', '#stNoteHost', '#stSmoke']].forEach(function (spec) {
      var host = $(spec[1]), c = $(spec[2]);
      if (!host || !c) return;
      cv[spec[0]] = { el: c, ctx: c.getContext('2d'), host: host, w: 0, h: 0, d: 0 };
    });
    if (window.ResizeObserver) {
      if (cv.mind) new ResizeObserver(function () { if (fitCanvas('mind')) { layoutMind(); drawMind(); } }).observe(cv.mind.host);
      if (cv.graph) new ResizeObserver(function () { if (fitCanvas('graph')) drawGraph(); }).observe(cv.graph.host);
      if (cv.smoke) new ResizeObserver(function () { fitCanvas('smoke'); }).observe(cv.smoke.host);
      // the hosts that re-project on resize: the dashboard's line box (made per render, observed
      // then), the annotated picture and the card - one observer, dispatched by data-ro
      dynRO = new ResizeObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) onDynResize(entries[i].target.getAttribute('data-ro'));
      });
      observeDyn($('#stAnnoHost'), 'anno'); observeDyn($('#stCardHost'), 'card');
    } else {
      window.addEventListener('resize', function () {
        if (fitCanvas('mind')) { layoutMind(); drawMind(); }
        if (fitCanvas('graph')) drawGraph();
        fitCanvas('smoke');
        onDynResize('dline'); onDynResize('kpis'); onDynResize('anno'); onDynResize('card');
      });
    }
    if (cv.mind) {
      cv.mind.el.addEventListener('mousemove', onMindHover);
      cv.mind.el.addEventListener('mouseleave', function () { if (mind && mind.hover) { mind.hover = null; drawMind(); } });
    }
  }
  function observeDyn(elm, key) {
    if (!elm) return;
    elm.setAttribute('data-ro', key);
    if (dynRO) dynRO.observe(elm);
  }
  function onDynResize(key) {
    if (key === 'dline') { if (cv.dline && fitCanvas('dline')) drawDashLine(); }
    else if (key === 'kpis') fitKpis();
    else if (key === 'anno') layoutAnno();
    else if (key === 'card') sizeCard();
  }
  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
  }
  function wrapChars(label, maxChars) {
    var words = String(label).split(/\s+/).filter(Boolean), lines = [], cur = '';
    words.forEach(function (w) {
      while (w.length > maxChars) { if (cur) { lines.push(cur); cur = ''; } lines.push(w.slice(0, maxChars)); w = w.slice(maxChars); }
      var t = cur ? cur + ' ' + w : w;
      if (t.length > maxChars && cur) { lines.push(cur); cur = w; } else cur = t;
    });
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }

  // ── mindmap ──────────────────────────────────────────────────────────────
  function parseMind(data) {
    var root = (data.root && typeof data.root === 'object') ? data.root : null;
    if (!root) throw new Error('root{id,label} required');
    var seen = {};
    var rootId = uniqueId(root.id, -1, seen, 'root');
    var nodes = arr(data, 'nodes', true).map(function (n, i) {
      n = n && typeof n === 'object' ? n : {};
      return { id: uniqueId(n.id, i, seen, 'node'), label: text(n.label), parent: text(n.parent) || rootId, note: text(n.note) };
    });
    var byId = {}; byId[rootId] = 1; nodes.forEach(function (n) { byId[n.id] = 1; });
    nodes.forEach(function (n) { if (!byId[n.parent]) { warn('mindmap: node', n.id, 'names unknown parent', n.parent, '- hung on the root'); n.parent = rootId; } });
    return { root: { id: rootId, label: text(root.label), note: text(root.note) }, nodes: nodes };
  }
  function renderMind(model) {
    var byId = {}, list = [];
    var root = { id: model.root.id, label: model.root.label, note: model.root.note, parent: null, depth: 0, children: [], p: 0, g: 0, x: 0, y: 0, color: CLR.accentHi };
    byId[root.id] = root; list.push(root);
    model.nodes.forEach(function (n) {
      var node = { id: n.id, label: n.label, note: n.note, parent: null, parentId: n.parent, depth: 1, children: [], p: 0, g: 0, x: 0, y: 0, color: CLR.dim };
      byId[n.id] = node; list.push(node);
    });
    // wire parents; a cycle (a parent that is its own descendant) is cut at the root
    list.forEach(function (n) {
      if (!n.parentId) return;
      var par = byId[n.parentId]; var guard = 0, walk = par;
      while (walk && guard++ < 1000) { if (walk === n) { par = root; break; } walk = walk.parent; }
      n.parent = par; par.children.push(n);
    });
    // depth + branch colour, by walking from the root (nodes out of reach hang on the root)
    var seen = {};
    (function walk(n, depth, color) {
      if (seen[n.id]) return; seen[n.id] = 1;
      n.depth = depth; n.color = color;
      n.children.forEach(function (c, i) { walk(c, depth + 1, depth === 0 ? PALETTE[i % PALETTE.length] : color); });
    })(root, 0, CLR.accentHi);
    list.forEach(function (n) { if (!seen[n.id]) { n.parent = root; root.children.push(n); n.depth = 1; n.color = PALETTE[root.children.length % PALETTE.length]; seen[n.id] = 1; } });
    mind = { root: root, list: list, byId: byId, hover: null };
    var items = list.map(function (n) {
      return { id: n.id, ms: n.depth === 0 ? 420 : MS.mindmap, p: 0,
               paint: function (p) { n.p = p; dirty.mind = true; if (p >= 1 || p === 0) drawMind(); },
               glow: function (g) { n.g = g; dirty.mind = true; if (g === 0) drawMind(); } };
    });
    fitCanvas('mind'); layoutMind(); drawMind();
    return items;
  }
  function layoutMind() {
    if (!mind || !cv.mind) return;
    var c = cv.mind, w = c.w, h = c.h, fs = fontPx();
    var cx = w / 2, cy = h / 2;
    var rx = Math.max(60, w * 0.34), ry = Math.max(50, h * 0.36);
    var r2 = Math.max(48, Math.min(w, h) * 0.2);
    mind.root.x = cx; mind.root.y = cy; mind.root.angle = 0;
    var kids = mind.root.children, m = kids.length;
    kids.forEach(function (n, i) {
      var a = m === 1 ? 0 : m === 2 ? (i === 0 ? Math.PI : 0) : -Math.PI / 2 + 2 * Math.PI * i / m;
      n.angle = a; n.x = cx + rx * Math.cos(a); n.y = cy + ry * Math.sin(a);
      place(n, r2);
    });
    function place(parent, r) {
      var k = parent.children.length; if (!k) return;
      var spread = Math.min(0.75, 2.6 / k);
      parent.children.forEach(function (n, j) {
        var a = parent.angle + (j - (k - 1) / 2) * spread;
        n.angle = a; n.x = parent.x + r * Math.cos(a); n.y = parent.y + r * 0.85 * Math.sin(a);
        place(n, r * 0.72);
      });
    }
    // keep every bubble inside the canvas
    mind.list.forEach(function (n) {
      var b = bubbleSize(n, fs);
      n.x = clamp(n.x, b.w / 2 + 6, Math.max(b.w / 2 + 6, w - b.w / 2 - 6));
      n.y = clamp(n.y, b.h / 2 + 6, Math.max(b.h / 2 + 6, h - b.h / 2 - 6));
    });
  }
  function bubbleFont(n, fs) {
    var scale = n.depth === 0 ? 1.15 : n.depth === 1 ? 0.95 : 0.85;
    return { px: fs * scale, weight: n.depth === 0 ? 800 : n.depth === 1 ? 700 : 600 };
  }
  function bubbleSize(n, fs) {
    if (n._size && n._size.fs === fs) return n._size;
    var f = bubbleFont(n, fs), c = cv.mind.ctx;
    c.font = f.weight + ' ' + f.px + 'px Inter, "Segoe UI", system-ui, sans-serif';
    var lines = wrapChars(n.label, WRAP_CHARS), w = 0;
    lines.forEach(function (l) { w = Math.max(w, c.measureText(l).width); });
    n._size = { fs: fs, lines: lines, w: w + f.px * 1.6, h: lines.length * f.px * 1.3 + f.px * 0.9 };
    return n._size;
  }
  function bezierPoint(p0, p1, p2, t) {
    var mt = 1 - t;
    return [mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0], mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1]];
  }
  function drawMind() {
    var c = cv.mind; if (!c || !c.ctx) return;
    var ctx = c.ctx; ctx.clearRect(0, 0, c.w, c.h);
    if (!mind || c.w <= 0 || c.h <= 0) return;
    var fs = fontPx(), lw = reel() ? 3 : 2.2;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    // connectors: grow from the parent over the first 65% of the reveal
    mind.list.forEach(function (n) {
      if (!n.parent || n.p <= 0) return;
      var q = clamp(n.p / 0.65, 0, 1);
      if (q <= 0) return;
      var p0 = [n.parent.x, n.parent.y], p2 = [n.x, n.y];
      var mx = (p0[0] + p2[0]) / 2, my = (p0[1] + p2[1]) / 2;
      var dx = p2[0] - p0[0], dy = p2[1] - p0[1], len = Math.sqrt(dx * dx + dy * dy) || 1;
      var p1 = [mx - dy / len * len * 0.18, my + dx / len * len * 0.18];
      var steps = 24, upto = ease(q) * steps;
      ctx.save();
      ctx.strokeStyle = n.color; ctx.lineWidth = lw; ctx.globalAlpha = 0.85;
      ctx.shadowColor = n.color; ctx.shadowBlur = 6 + 10 * n.g;
      ctx.beginPath(); ctx.moveTo(p0[0], p0[1]);
      for (var i = 1; i <= steps; i++) {
        if (i > upto) { var frac = upto - (i - 1); if (frac > 0) { var pt = bezierPoint(p0, p1, p2, (i - 1 + frac) / steps); ctx.lineTo(pt[0], pt[1]); } break; }
        var pp = bezierPoint(p0, p1, p2, i / steps); ctx.lineTo(pp[0], pp[1]);
      }
      ctx.stroke();
      ctx.restore();
    });
    // bubbles: scale in over the last 35%
    mind.list.forEach(function (n) {
      var s = n.parent ? (n.p >= 1 ? 1 : clamp((n.p - 0.65) / 0.35, 0, 1)) : n.p;
      if (s <= 0) return;
      var sc = n.p >= 1 ? 1 : Math.max(0.001, easeBack(s));
      var b = bubbleSize(n, fs), f = bubbleFont(n, fs);
      ctx.save();
      ctx.translate(n.x, n.y); ctx.scale(sc, sc);
      ctx.globalAlpha = clamp(s * 1.6, 0, 1);
      var hover = mind.hover === n;
      ctx.fillStyle = n.depth === 0 ? 'rgba(29,90,180,0.95)' : 'rgba(10,16,30,0.94)';
      ctx.strokeStyle = n.color; ctx.lineWidth = n.depth === 0 ? 2 : 1.4;
      ctx.shadowColor = n.color; ctx.shadowBlur = (n.depth === 0 ? 18 : 8) + 26 * n.g + (hover ? 10 : 0);
      roundRect(ctx, -b.w / 2, -b.h / 2, b.w, b.h, b.h / 2.6); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke();
      if (n.g > 0) { ctx.globalAlpha = 0.6 * n.g; ctx.strokeStyle = CLR.cyan; ctx.lineWidth = 3; roundRect(ctx, -b.w / 2 - 3, -b.h / 2 - 3, b.w + 6, b.h + 6, b.h / 2.6 + 3); ctx.stroke(); }
      ctx.globalAlpha = clamp(s * 1.6, 0, 1);
      ctx.fillStyle = n.depth === 0 ? '#fff' : CLR.ink;
      ctx.font = f.weight + ' ' + f.px + 'px Inter, "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      var lh = f.px * 1.3, top = -((b.lines.length - 1) * lh) / 2;
      b.lines.forEach(function (l, i) { ctx.fillText(l, 0, top + i * lh); });
      ctx.restore();
    });
    renderMindTip();
  }
  function renderMindTip() {
    var tip = $('#stMindTip'); if (!tip || !mind) return;
    var n = mind.hover || null;
    if (!n) { for (var i = 0; i < mind.list.length; i++) if (mind.list[i].g > 0.2 && mind.list[i].note) { n = mind.list[i]; break; } }
    if (!n || !n.note || n.p < 1) { tip.setAttribute('hidden', ''); return; }
    var b = bubbleSize(n, fontPx());
    tip.textContent = n.note; tip.removeAttribute('hidden');
    var w = cv.mind.w, left = n.x + b.w / 2 + 10, top = n.y - 12;
    tip.style.left = '0px'; tip.style.top = '0px';
    var tw = tip.offsetWidth, th = tip.offsetHeight;
    if (left + tw > w - 6) left = Math.max(6, n.x - b.w / 2 - tw - 10);
    top = clamp(top, 6, Math.max(6, cv.mind.h - th - 6));
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
  }
  function onMindHover(ev) {
    if (!mind || !cv.mind) return;
    var r = cv.mind.el.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top, fs = fontPx();
    var hit = null;
    for (var i = mind.list.length - 1; i >= 0; i--) {
      var n = mind.list[i]; if (n.p < 1) continue;
      var b = bubbleSize(n, fs);
      if (Math.abs(x - n.x) <= b.w / 2 && Math.abs(y - n.y) <= b.h / 2) { hit = n; break; }
    }
    if (hit !== mind.hover) { mind.hover = hit; drawMind(); }
  }

  // ── graph ────────────────────────────────────────────────────────────────
  function parseRange(v, key, opt) {
    if (v === undefined || v === null) { if (opt) return null; throw new Error(key + ' [a, b] required'); }
    if (!Array.isArray(v) || v.length !== 2) throw new Error(key + ' must be [a, b]');
    var a = Number(v[0]), b = Number(v[1]);
    if (!isFinite(a) || !isFinite(b) || a === b) throw new Error(key + ' must be two different numbers');
    return a < b ? [a, b] : [b, a];
  }
  function parseGraph(data) {
    var xr = parseRange(data.xrange, 'xrange'), yr = parseRange(data.yrange, 'yrange', true);
    var seen = {};
    var curves = arr(data, 'curves', true).map(function (cu, i) {
      cu = cu && typeof cu === 'object' ? cu : {};
      var pts = [];
      arr(cu, 'points').forEach(function (pt) {
        if (!Array.isArray(pt) || pt.length < 2) return;
        var x = Number(pt[0]), y = Number(pt[1]);
        if (isFinite(x) && isFinite(y)) pts.push([x, y]);
      });
      if (pts.length < 2) throw new Error('curves[' + i + '] needs at least two numeric points');
      pts.sort(function (a, b) { return a[0] - b[0]; });
      return { id: uniqueId(cu.id, i, seen, 'curve'), label: text(cu.label), color: cu.color ? String(cu.color) : PALETTE[i % PALETTE.length], points: pts };
    });
    var marks = arr(data, 'marks', true).map(function (m, i) {
      m = m && typeof m === 'object' ? m : {};
      return { id: uniqueId(m.id, i, seen, 'mark'), x: num(m, 'x'), y: num(m, 'y'), text: text(m.text) };
    });
    if (!curves.length && !marks.length) throw new Error('curves[] or marks[] required');
    if (!yr) {
      var lo = Infinity, hi = -Infinity;
      curves.forEach(function (cu) { cu.points.forEach(function (p) { if (p[0] >= xr[0] && p[0] <= xr[1]) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); } }); });
      marks.forEach(function (m) { lo = Math.min(lo, m.y); hi = Math.max(hi, m.y); });
      if (!isFinite(lo) || !isFinite(hi)) { lo = -1; hi = 1; }
      if (hi === lo) { hi += 1; lo -= 1; }
      var pad = (hi - lo) * 0.08;
      yr = [lo - pad, hi + pad];
    }
    return { xr: xr, yr: yr, xlabel: text(data.xlabel), ylabel: text(data.ylabel), curves: curves, marks: marks };
  }
  function renderGraph(model) {
    model.curves.forEach(function (cu) { cu.p = 0; cu.g = 0; });
    model.marks.forEach(function (m) { m.p = 0; m.g = 0; });
    graph = model;
    var items = [];
    model.curves.forEach(function (cu) {
      items.push({ id: cu.id, ms: MS.curve, p: 0,
                   paint: function (p) { cu.p = p; dirty.graph = true; if (p >= 1 || p === 0) drawGraph(); },
                   glow: function (g) { cu.g = g; dirty.graph = true; if (g === 0) drawGraph(); } });
    });
    model.marks.forEach(function (m) {
      items.push({ id: m.id, ms: MS.mark, p: 0,
                   paint: function (p) { m.p = p; dirty.graph = true; if (p >= 1 || p === 0) drawGraph(); },
                   glow: function (g) { m.g = g; dirty.graph = true; if (g === 0) drawGraph(); } });
    });
    fitCanvas('graph'); drawGraph();
    return items;
  }
  function niceStep(span, want) {
    var raw = span / Math.max(1, want), mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10)), n = raw / mag;
    var step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return step * mag;
  }
  function ticks(lo, hi, want) {
    var step = niceStep(hi - lo, want), out = [];
    var first = Math.ceil(lo / step - 1e-9) * step;
    for (var v = first; v <= hi + step * 1e-6 && out.length < 60; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
    return { step: step, values: out };
  }
  function fmtTick(v, step) {
    var d = step >= 1 ? 0 : Math.min(6, Math.ceil(-Math.log(step) / Math.LN10));
    var s = v.toFixed(d);
    return s === '-0' ? '0' : s;
  }
  function drawGraph() {
    var c = cv.graph; if (!c || !c.ctx) return;
    var ctx = c.ctx; ctx.clearRect(0, 0, c.w, c.h);
    if (!graph || c.w <= 0 || c.h <= 0) return;
    var fs = fontPx(), font = 'Inter, "Segoe UI", system-ui, sans-serif';
    var padL = fs * 4.2, padR = fs * 2, padT = fs * 1.6, padB = fs * (graph.xlabel ? 3.6 : 2.6);
    if (graph.ylabel) padL += fs * 1.4;
    var W = c.w - padL - padR, H = c.h - padT - padB;
    if (W <= 10 || H <= 10) return;
    var xr = graph.xr, yr = graph.yr;
    function X(x) { return padL + (x - xr[0]) / (xr[1] - xr[0]) * W; }
    function Y(y) { return padT + H - (y - yr[0]) / (yr[1] - yr[0]) * H; }
    var tx = ticks(xr[0], xr[1], Math.max(3, Math.round(W / (fs * 6)))), ty = ticks(yr[0], yr[1], Math.max(3, Math.round(H / (fs * 3.2))));
    ctx.save();
    ctx.font = '600 ' + (fs * 0.82) + 'px ' + font; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.strokeStyle = CLR.grid; ctx.lineWidth = 1;
    tx.values.forEach(function (v) { var x = Math.round(X(v)) + 0.5; ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + H); ctx.stroke(); });
    ty.values.forEach(function (v) { var y = Math.round(Y(v)) + 0.5; ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + W, y); ctx.stroke(); });
    // axes (through zero when zero is in range, else at the edge)
    ctx.strokeStyle = CLR.edge; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.rect(padL + 0.5, padT + 0.5, W - 1, H - 1); ctx.stroke();
    ctx.strokeStyle = 'rgba(147,166,194,0.7)'; ctx.lineWidth = 1.4;
    if (yr[0] <= 0 && yr[1] >= 0) { var y0 = Math.round(Y(0)) + 0.5; ctx.beginPath(); ctx.moveTo(padL, y0); ctx.lineTo(padL + W, y0); ctx.stroke(); }
    if (xr[0] <= 0 && xr[1] >= 0) { var x0 = Math.round(X(0)) + 0.5; ctx.beginPath(); ctx.moveTo(x0, padT); ctx.lineTo(x0, padT + H); ctx.stroke(); }
    ctx.fillStyle = CLR.dim;
    tx.values.forEach(function (v) { ctx.fillText(fmtTick(v, tx.step), X(v), padT + H + fs * 0.5); });
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ty.values.forEach(function (v) { ctx.fillText(fmtTick(v, ty.step), padL - fs * 0.6, Y(v)); });
    if (graph.xlabel) { ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.font = '700 ' + (fs * 0.9) + 'px ' + font; ctx.fillStyle = CLR.ink; ctx.fillText(graph.xlabel, padL + W / 2, c.h - fs * 0.4); }
    if (graph.ylabel) { ctx.save(); ctx.translate(fs * 1.1, padT + H / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = '700 ' + (fs * 0.9) + 'px ' + font; ctx.fillStyle = CLR.ink; ctx.fillText(graph.ylabel, 0, 0); ctx.restore(); }
    ctx.restore();
    ctx.save();
    ctx.beginPath(); ctx.rect(padL - 2, padT - 2, W + 4, H + 4); ctx.clip();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    var lw = reel() ? 3.4 : 2.5;
    graph.curves.forEach(function (cu) {
      if (cu.p <= 0) return;
      var pts = cu.points, n = pts.length, upto = ease(cu.p) * (n - 1), k = Math.floor(upto), frac = upto - k;
      ctx.save();
      ctx.strokeStyle = cu.color; ctx.lineWidth = lw + 1.5 * cu.g; ctx.shadowColor = cu.color; ctx.shadowBlur = 8 + 18 * cu.g;
      ctx.beginPath(); ctx.moveTo(X(pts[0][0]), Y(pts[0][1]));
      for (var i = 1; i <= k; i++) ctx.lineTo(X(pts[i][0]), Y(pts[i][1]));
      var end = [pts[k][0], pts[k][1]];
      if (k < n - 1 && frac > 0) { end = [pts[k][0] + (pts[k + 1][0] - pts[k][0]) * frac, pts[k][1] + (pts[k + 1][1] - pts[k][1]) * frac]; ctx.lineTo(X(end[0]), Y(end[1])); }
      ctx.stroke();
      // the pen: a bright dot at the drawing end
      if (cu.p < 1) { ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(X(end[0]), Y(end[1]), lw, 0, Math.PI * 2); ctx.fill(); }
      ctx.restore();
      if (cu.label && cu.p > 0.85) {
        ctx.save(); ctx.globalAlpha = clamp((cu.p - 0.85) / 0.15, 0, 1);
        labelBox(ctx, cu.label, X(end[0]), Y(end[1]), cu.color, fs, padL + W);
        ctx.restore();
      }
    });
    graph.marks.forEach(function (m) {
      if (m.p <= 0) return;
      var s = m.p >= 1 ? 1 : Math.max(0.001, easeBack(m.p)), x = X(m.x), y = Y(m.y), r = fs * 0.45;
      ctx.save();
      ctx.translate(x, y); ctx.scale(s, s); ctx.translate(-x, -y);
      ctx.globalAlpha = clamp(m.p * 1.5, 0, 1);
      ctx.fillStyle = CLR.cyan; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.shadowColor = CLR.cyan; ctx.shadowBlur = 10 + 22 * m.g;
      ctx.beginPath(); ctx.arc(x, y, r + r * m.g, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      if (m.text) { ctx.shadowBlur = 0; labelBox(ctx, m.text, x, y - fs * 1.4, CLR.cyan, fs, padL + W); }
      ctx.restore();
    });
    ctx.restore();
  }
  function labelBox(ctx, label, x, y, color, fs, rightEdge) {
    ctx.save();
    ctx.font = '600 ' + (fs * 0.85) + 'px Inter, "Segoe UI", system-ui, sans-serif';
    var padX = fs * 0.5, h = fs * 1.5, w = ctx.measureText(label).width + padX * 2;
    var bx = x + fs * 0.6; if (bx + w > rightEdge) bx = x - w - fs * 0.6;
    var by = y - h / 2;
    ctx.fillStyle = 'rgba(6,10,20,0.9)'; ctx.strokeStyle = color; ctx.lineWidth = 1;
    roundRect(ctx, bx, by, w, h, 5); ctx.fill(); ctx.stroke();
    ctx.fillStyle = color; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + padX, y + 0.5);
    ctx.restore();
  }

  // ── quiz ─────────────────────────────────────────────────────────────────
  var RING_R = 22, RING_C = 2 * Math.PI * RING_R;
  function quizReset() {
    S.quiz.index = 0; S.quiz.total = 0; S.quiz.answered = false; S.quiz.score = 0; S.quiz.shown = null; S.quiz.opts = [];
    placeholder($('#stQuiz'), 'Quiz shuru hone wala hai...');
  }
  function quizQuestion(args) {
    var index = Math.round(num(args, 'index')), total = Math.round(num(args, 'total'));
    var question = str(args, 'question');
    var options = arr(args, 'options').map(text);
    if (!options.length) throw new Error('options[] is empty');
    var sec = num(args, 'timer_sec', true); if (sec === null) sec = 15; sec = Math.max(0, sec);
    resetStage();
    S.view = 'quiz';
    if (!S.title) S.title = 'Quiz';
    S.subtitle = 'Q ' + index + '/' + total;
    S.quiz.index = index; S.quiz.total = total; S.quiz.answered = false; S.quiz.shown = null;
    var host = $('#stQuiz'); host.innerHTML = '';
    var card = el('div', 'st-card st-quiz-card');
    var head = el('div', 'st-quiz-head');
    head.appendChild(el('span', 'st-quiz-q', 'Q ' + index + '/' + total));
    var ring = el('div', 'st-ring');
    ring.innerHTML = '<svg viewBox="0 0 56 56" aria-hidden="true"><circle class="st-ring-bg" cx="28" cy="28" r="' + RING_R + '"/>' +
      '<circle class="st-ring-fg" cx="28" cy="28" r="' + RING_R + '" stroke-dasharray="' + RING_C.toFixed(2) + '" stroke-dashoffset="0"/></svg>';
    var ringNum = el('span', 'st-ring-num', String(Math.ceil(sec)));
    ring.appendChild(ringNum);
    head.appendChild(ring);
    card.appendChild(head);
    card.appendChild(el('div', 'st-quiz-text', question));
    var list = el('div', 'st-opts'), items = [], opts = [];
    options.forEach(function (o, i) {
      var opt = el('div', 'st-opt'); opt.setAttribute('data-id', 'opt' + i);
      opt.appendChild(el('span', 'st-opt-l', String.fromCharCode(65 + i)));
      opt.appendChild(el('span', 'st-opt-t', o));
      list.appendChild(opt); opts.push(opt);
      items.push({ id: 'opt' + i, el: opt, ms: MS.opt, p: 0, paint: function (p) { fxPop(opt, p); }, glow: domGlow(opt), scroll: domScroll(opt) });
    });
    card.appendChild(list);
    var expl = el('div', 'st-quiz-expl'); expl.setAttribute('hidden', ''); card.appendChild(expl);
    host.appendChild(card);
    S.quiz.opts = opts;
    addItems(items);
    renderHead(); show('quiz');
    var fg = ring.querySelector('.st-ring-fg');
    if (sec > 0) {
      addTween({ kind: 'qtimer', ms: sec * 1000,
                 frame: function (p) { fg.setAttribute('stroke-dashoffset', (RING_C * p).toFixed(2)); ringNum.textContent = String(Math.ceil(sec * (1 - p))); },
                 done: function () { ringNum.textContent = '0'; ring.classList.add('is-out'); } });
    } else ringNum.textContent = '';
    // the options reveal themselves if her script never asks (a quiz with no options is a riddle)
    S.quiz.autoTimer = setTimeout(function () {
      S.quiz.autoTimer = null;
      if (S.view === 'quiz' && !S.revealed.length) { log('quiz: options auto-revealed'); enqueueReveal(items.map(function (it) { return it.id; })); }
    }, QUIZ_AUTO_MS);
    log('quiz', index + '/' + total, options.length, 'options');
  }
  function quizAnswer(args) {
    if (S.view !== 'quiz' || !S.quiz.opts.length) throw new Error('no question on the stage');
    var index = Math.round(num(args, 'index'));
    if (index !== S.quiz.index) log('quiz_answer for Q', index, 'while Q', S.quiz.index, 'is shown');
    var correct = Math.round(num(args, 'correct'));
    var opts = S.quiz.opts;
    if (correct < 0 || correct >= opts.length) throw new Error('correct must be an option index 0..' + (opts.length - 1));
    var chosen = num(args, 'chosen', true); chosen = chosen === null ? null : Math.round(chosen);
    if (chosen !== null && (chosen < 0 || chosen >= opts.length)) throw new Error('chosen must be an option index 0..' + (opts.length - 1));
    if (S.quiz.autoTimer) { clearTimeout(S.quiz.autoTimer); S.quiz.autoTimer = null; }
    cancelTweens(function (t) { return t.kind === 'qtimer'; });
    S.items.forEach(revealNow);
    var right = opts[correct];
    right.classList.add('is-correct');
    addTween({ kind: 'fx', ms: MS.celebrate,
               frame: function (p) { var s = 1 + 0.06 * Math.sin(Math.PI * p) * (1 + 0.5 * Math.sin(Math.PI * p * 3)); right.style.transform = p >= 1 ? '' : 'scale(' + s.toFixed(4) + ')'; right.style.setProperty('--hi', p >= 1 ? '0' : Math.sin(Math.PI * p).toFixed(3)); } });
    if (chosen !== null && chosen !== correct) {
      var wrong = opts[chosen];
      wrong.classList.add('is-wrong');
      addTween({ kind: 'fx', ms: MS.shake,
                 frame: function (p) { wrong.style.transform = p >= 1 ? '' : 'translateX(' + (7 * Math.sin(p * Math.PI * 5) * (1 - p)).toFixed(2) + 'px)'; } });
    }
    var expl = $('#stQuiz .st-quiz-expl'), explanation = text(args.explanation);
    if (expl && explanation) {
      expl.textContent = explanation; expl.removeAttribute('hidden');
      addTween({ kind: 'fx', ms: MS.expl, frame: function (p) { fxSlideLeft(expl, p); } });
    }
    S.quiz.answered = true;
    if (chosen !== null && chosen === correct) S.quiz.score += 1;
    var ring = $('#stQuiz .st-ring'); if (ring) ring.classList.add('is-done');
  }
  function quizScore(args) {
    var score = num(args, 'score'), total = num(args, 'total');
    resetStage();
    S.view = 'quiz';
    if (!S.title) S.title = 'Quiz';
    S.subtitle = 'score';
    S.quiz.score = score; S.quiz.total = total; S.quiz.opts = []; S.quiz.answered = true;
    var host = $('#stQuiz'); host.innerHTML = '';
    var card = el('div', 'st-card st-quiz-score');
    card.appendChild(el('div', 'st-score-k', 'SCORE'));
    var row = el('div', 'st-score-row');
    var numEl = el('span', 'st-score-num', '0');
    row.appendChild(numEl); row.appendChild(el('span', 'st-score-total', '/ ' + String(total)));
    card.appendChild(row);
    var line = text(args.line);
    if (line) card.appendChild(el('div', 'st-score-line', line));
    host.appendChild(card);
    S.quiz.shown = 0;
    renderHead(); show('quiz');
    addTween({ kind: 'score', ms: MS.score,
               frame: function (p) { var v = Math.round(score * ease(p)); S.quiz.shown = v; numEl.textContent = String(v); fxPop(card, clamp(p * 2.5, 0, 1)); },
               done: function () { S.quiz.shown = score; numEl.textContent = String(score); card.classList.add('is-final'); } });
    log('quiz score', score + '/' + total);
  }

  // ── notepad ──────────────────────────────────────────────────────────────
  function noteEls() { return { paper: $('#stPaper'), caret: $('#stCaret'), scroll: $('#stPaperScroll'), status: $('#stNoteStatus') }; }
  function liveBlocks() { return S.note.blocks.filter(function (b) { return !b.fading; }); }
  function noteChars() {
    var n = 0; liveBlocks().forEach(function (b) { n += Math.min(b.k, b.text.length); }); return n;
  }
  function noteStopTyping() {
    if (!S.note.job) return;
    cancelTweens(function (t) { return t.kind === 'type'; });
    S.note.job = null; smoke.active = false;
    noteEls().paper.classList.remove('is-typing');
  }
  function noteReplace(t) {                    // the paper's content, and nothing about the view
    noteStopTyping(); S.note.queue = [];
    cancelTweens(function (t2) { return t2.kind === 'undo'; });
    var e = noteEls();
    S.note.blocks.forEach(function (b) { if (b.el.parentNode) b.el.parentNode.removeChild(b.el); });
    S.note.blocks = [];
    if (t) {
      var block = el('span', 'st-note-block', t);
      e.paper.insertBefore(block, e.caret);
      S.note.blocks.push({ el: block, text: t, k: t.length });
    }
    noteScroll();
  }
  function noteSet(args) {
    noteReplace(text(args.text));
    S.view = 'notepad';
    if (!S.title) S.title = 'Notepad';
    renderHead(); show('notepad');
  }
  function noteAppend(args) {
    var t = text(args.text);
    var speed = num(args, 'speed', true); if (speed === null || speed <= 0) speed = NOTE_SPEED;
    var withSmoke = truthy(args.smoke, true);
    S.view = 'notepad';
    if (!S.title) S.title = 'Notepad';
    renderHead(); show('notepad');
    if (!t) return;
    S.note.queue.push({ text: t, speed: speed, smoke: withSmoke });
    if (!S.note.job) noteNext();
  }
  function noteNext() {
    var job = S.note.queue.shift();
    if (!job) { S.note.job = null; noteEls().paper.classList.remove('is-typing'); return; }
    var e = noteEls();
    var block = el('span', 'st-note-block'); e.paper.insertBefore(block, e.caret);
    var rec = { el: block, text: job.text, k: 0, smoke: job.smoke };
    S.note.blocks.push(rec);
    S.note.job = rec;
    e.paper.classList.add('is-typing');
    var n = job.text.length;
    if (job.smoke && !S.frozen) { fitCanvas('smoke'); smokeBurst(now(), 1); }   // the first puff, the moment the pen touches
    addTween({ kind: 'type', ms: n / job.speed * 1000,
               frame: function (p, tnow) {
                 var k = p >= 1 ? n : Math.floor(p * n);
                 if (k !== rec.k) {
                   rec.k = k; block.textContent = job.text.slice(0, k);
                   noteScroll();
                   if (job.smoke) { smoke.active = true; smoke.typedAt = tnow; }
                 }
               },
               done: function () { rec.k = n; block.textContent = job.text; smoke.active = false; S.note.job = null; noteNext(); } });
  }
  function noteScroll() {
    var e = noteEls(); if (!e.scroll || !e.caret) return;
    var sr = e.scroll.getBoundingClientRect(), cr = e.caret.getBoundingClientRect();
    if (cr.bottom > sr.bottom - 16) e.scroll.scrollTop += (cr.bottom - sr.bottom) + Math.min(80, sr.height * 0.25);
    else if (cr.top < sr.top) e.scroll.scrollTop -= (sr.top - cr.top) + 16;
  }
  function noteUndo() {
    var blocks = S.note.blocks;
    var undoable = blocks.filter(function (b) { return !b.fading; });
    if (!undoable.length) throw new Error('nothing to undo');
    var last = undoable[undoable.length - 1];
    if (S.note.job === last) { noteStopTyping(); S.note.queue = []; }
    last.fading = true;
    var e = last.el;
    addTween({ kind: 'undo', ms: MS.undo,
               frame: function (p) { e.style.opacity = String(1 - p); },
               done: function () {
                 if (e.parentNode) e.parentNode.removeChild(e);
                 var i = S.note.blocks.indexOf(last); if (i >= 0) S.note.blocks.splice(i, 1);
                 noteScroll();
               } });
    log('note undo', last.text.length, 'chars');
  }
  function noteStatus(args) {
    var e = noteEls();
    if (e.status) e.status.textContent = text(args.line);
  }
  // blue smoke: soft puffs rising from the caret while the pen moves, tapering when it stops
  function smokeBurst(tnow, scale) {
    var c = cv.smoke; if (!c || c.w <= 0 || c.h <= 0) { fitCanvas('smoke'); c = cv.smoke; if (!c || c.w <= 0) return; }
    var e = noteEls(); if (!e.caret) return;
    var hr = c.host.getBoundingClientRect(), cr = e.caret.getBoundingClientRect();
    var x = cr.left - hr.left + cr.width / 2, y = cr.top - hr.top + cr.height * 0.35;
    if (y < -20 || y > c.h + 20) return;                      // the caret scrolled out of the box
    var count = Math.round((SMOKE.min + Math.random() * (SMOKE.max - SMOKE.min)) * scale);
    for (var i = 0; i < count; i++) {
      var mix = Math.random();
      smoke.parts.push({
        x: x + (Math.random() - 0.5) * 10, y: y + (Math.random() - 0.5) * 6,
        rise: SMOKE.rise[0] + Math.random() * (SMOKE.rise[1] - SMOKE.rise[0]),
        drift: (Math.random() - 0.5) * 28, wob: Math.random() * Math.PI * 2,
        r0: 6 + Math.random() * 8, life: SMOKE.life * (0.8 + Math.random() * 0.4), age: 0,
        r: Math.round(74 + mix * 50), g: Math.round(168 + mix * 28)
      });
    }
    S.note.smokeSpawned += count;
    smoke.lastSpawn = tnow; smoke.cleared = false;
  }
  function smokeStep(tnow) {
    var c = cv.smoke;
    var dt = smoke.last === null ? 16 : clamp(tnow - smoke.last, 0, 50);
    smoke.last = tnow;
    var since = tnow - smoke.typedAt;
    if (smoke.active && since > SMOKE.taper) smoke.active = false;
    if (S.note.job && smoke.active && tnow - smoke.lastSpawn >= SMOKE.every) smokeBurst(tnow, 1);
    else if (!S.note.job && since >= 0 && since < SMOKE.taper && tnow - smoke.lastSpawn >= SMOKE.every) smokeBurst(tnow, 1 - since / SMOKE.taper);
    if (!smoke.parts.length) {
      if (!smoke.cleared && c && c.ctx) { c.ctx.clearRect(0, 0, c.w, c.h); smoke.cleared = true; }
      return smoke.active;
    }
    if (!c || !c.ctx) { smoke.parts = []; return false; }
    var ctx = c.ctx; ctx.clearRect(0, 0, c.w, c.h);
    ctx.save(); ctx.globalCompositeOperation = 'lighter';
    var keep = [];
    for (var i = 0; i < smoke.parts.length; i++) {
      var p = smoke.parts[i]; p.age += dt;
      if (p.age >= p.life) continue;
      var q = p.age / p.life, fadeIn = clamp(p.age / 120, 0, 1);
      var x = p.x + p.drift * q + Math.sin(p.wob + q * 4) * 4, y = p.y - p.rise * ease(q);
      var r = p.r0 + p.r0 * 1.8 * q, a = 0.68 * (1 - q) * fadeIn;
      var g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, 'rgba(' + p.r + ',' + p.g + ',255,' + a.toFixed(3) + ')');
      g.addColorStop(0.55, 'rgba(' + p.r + ',' + p.g + ',255,' + (a * 0.35).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(' + p.r + ',' + p.g + ',255,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      keep.push(p);
    }
    ctx.restore();
    smoke.parts = keep;
    smoke.cleared = false;
    return true;
  }

  // ── numbers the way Boss reads them ──────────────────────────────────────
  function decimalsOf(v) {                     // how many decimals a value carries (max 2): the counter keeps that width
    if (!isFinite(v) || Math.floor(v) === v) return 0;
    var s = String(v), i = s.indexOf('.');
    if (i < 0 || s.indexOf('e') >= 0) return 2;
    return Math.min(2, s.length - i - 1);
  }
  function fmtIndian(v, dec) {                 // 1234567.5 -> "12,34,567.5" (lakh/crore grouping)
    var neg = v < 0, s = Math.abs(v).toFixed(dec || 0), parts = s.split('.'), int = parts[0];
    var last3 = int.slice(-3), rest = int.slice(0, -3);
    if (rest) last3 = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3;
    return (neg ? '-' : '') + last3 + (parts[1] ? '.' + parts[1] : '');
  }
  function fmtShort(v) {                       // 120000 -> 1.2L, 34000000 -> 3.4Cr, 12000 -> 12k
    var a = Math.abs(v), sign = v < 0 ? '-' : '';
    function one(x, suf) { var s = x < 10 ? x.toFixed(1).replace(/\.0$/, '') : String(Math.round(x)); return sign + s + suf; }
    if (a >= 1e7) return one(a / 1e7, 'Cr');
    if (a >= 1e5) return one(a / 1e5, 'L');
    if (a >= 1e3) return one(a / 1e3, 'k');
    return sign + (a < 10 && a !== Math.floor(a) ? a.toFixed(1).replace(/\.0$/, '') : String(Math.round(a)));
  }
  function cssColor(v, dflt) {                 // a colour the model gave, or the default: never an arbitrary string into style
    var s = text(v).trim();
    return (/^#[0-9a-f]{3,8}$/i.test(s) || /^[a-z]{3,20}$/i.test(s) || /^(rgb|hsl)a?\([^)]*\)$/i.test(s)) ? s : dflt;
  }

  // ── dashboard ────────────────────────────────────────────────────────────
  function parseDash(data) {
    var seen = {};
    var kraw = data.kpis;
    if (kraw === undefined || kraw === null) kraw = [];
    if (!Array.isArray(kraw)) throw new Error('kpis must be a list');
    var kpis = kraw.map(function (k, i) {
      k = k && typeof k === 'object' ? k : {};
      var v = Number(k.value);
      var numeric = k.value !== undefined && k.value !== null && k.value !== '' && typeof k.value !== 'boolean' && isFinite(v);
      var display = text(k.display);
      if (!numeric && !display) display = text(k.value);     // a value that is not a number is shown as it came
      var delta = null, dv = k.delta;
      if (dv !== undefined && dv !== null && dv !== '') {
        var dn = Number(dv);
        if (typeof dv !== 'boolean' && isFinite(dn)) delta = { n: dn, text: (dn > 0 ? '+' : '') + fmtIndian(dn, decimalsOf(dn)) };
        else { var ds = String(dv); delta = { n: /^\s*[-−▼]/.test(ds) ? -1 : (/^\s*[+▲]/.test(ds) ? 1 : 0), text: ds }; }
      }
      return { id: uniqueId(k.id, i, seen, 'kpi'), label: text(k.label), value: numeric ? v : 0, numeric: numeric,
               dec: numeric ? decimalsOf(v) : 0, display: display, unit: text(k.unit), delta: delta, shown: 0 };
    });
    function panel(key, dflt) {
      var b = data[key];
      if (b === undefined || b === null || b === false) return null;
      if (typeof b !== 'object' || Array.isArray(b)) throw new Error(key + ' must be an object');
      var id = (b.id === undefined || b.id === null || b.id === '') ? dflt : b.id;
      return { id: uniqueId(id, 0, seen, dflt), label: text(b.label), raw: b };
    }
    var bars = panel('bars', 'bars');
    if (bars) {
      bars.items = arr(bars.raw, 'items').map(function (it, i) {
        it = it && typeof it === 'object' ? it : {};
        var v = Number(it.value);
        if (it.value === undefined || it.value === null || it.value === '' || !isFinite(v)) throw new Error('bars.items[' + i + '].value must be a number');
        return { label: text(it.label), value: v };
      });
      if (!bars.items.length) throw new Error('bars.items[] is empty');
    }
    var line = panel('line', 'line');
    if (line) {
      line.points = [];
      arr(line.raw, 'points').forEach(function (pt) {
        if (!Array.isArray(pt) || pt.length < 2) return;
        var v = Number(pt[1]);
        if (isFinite(v)) line.points.push([text(pt[0]), v]);
      });
      if (line.points.length < 2) throw new Error('line.points needs at least two [label, value] pairs');
      line.p = 0; line.g = 0;
    }
    var table = panel('table', 'table');
    if (table) {
      table.columns = arr(table.raw, 'columns').map(text);
      if (!table.columns.length) throw new Error('table.columns[] is empty');
      table.rows = arr(table.raw, 'rows').map(function (r) {
        var cells = Array.isArray(r) ? r.map(text) : (r && typeof r === 'object' && Array.isArray(r.cells) ? r.cells.map(text) : [text(r)]);
        while (cells.length < table.columns.length) cells.push('');
        return cells.slice(0, table.columns.length);
      });
      if (!table.rows.length) throw new Error('table.rows[] is empty');
    }
    if (!kpis.length && !bars && !line && !table) throw new Error('kpis[], bars, line or table required');
    return { kpis: kpis, bars: bars, line: line, table: table };
  }
  function renderDash(model) {
    if (cv.dline && dynRO) { try { dynRO.unobserve(cv.dline.host); } catch (e) { /* gone */ } }
    cv.dline = null;
    dash = model;
    var host = $('#stDash'); host.innerHTML = '';
    var items = [];
    if (model.kpis.length) {
      var row = el('div', 'st-kpis');
      model.kpis.forEach(function (k) {
        var tile = el('div', 'st-card st-kpi'); tile.setAttribute('data-id', k.id);
        tile.appendChild(el('div', 'st-kpi-label', k.label));
        var val = el('div', 'st-kpi-value'), pre = PREFIX_UNITS.indexOf(k.unit) >= 0;
        if (k.unit && pre) val.appendChild(el('span', 'st-kpi-unit', k.unit));
        var numEl = el('span', 'st-kpi-num', k.display || fmtIndian(0, k.dec));
        val.appendChild(numEl);
        if (k.unit && !pre) val.appendChild(el('span', 'st-kpi-unit', k.unit));
        tile.appendChild(val);
        k.valEl = val; k.numEl = numEl;
        if (k.delta) tile.appendChild(el('span', 'st-kpi-delta' + (k.delta.n > 0 ? ' is-up' : k.delta.n < 0 ? ' is-down' : ''), k.delta.text));
        row.appendChild(tile);
        var scale = Math.pow(10, k.dec);
        items.push({ id: k.id, el: tile, ms: MS.kpi, p: 0,
                     paint: function (p) {
                       fxPop(tile, p);
                       k.shown = p >= 1 ? k.value : Math.round(k.value * ease(p) * scale) / scale;
                       if (!k.display) numEl.textContent = fmtIndian(k.shown, k.dec);
                     },
                     glow: domGlow(tile), scroll: domScroll(tile) });
      });
      host.appendChild(row);
      observeDyn(row, 'kpis');
      fitKpis();
    }
    if (model.bars || model.line) {
      var panels = el('div', 'st-dash-panels');
      if (model.bars) {
        var b = model.bars, bpane = el('div', 'st-card st-dash-pane st-bars'); bpane.setAttribute('data-id', b.id);
        bpane.appendChild(el('div', 'st-dash-head', b.label || 'Bars'));
        var max = 0; b.items.forEach(function (it) { max = Math.max(max, Math.abs(it.value)); }); if (!max) max = 1;
        var brows = [];
        b.items.forEach(function (it) {
          var r = el('div', 'st-bar-row');
          r.appendChild(el('span', 'st-bar-label', it.label));
          var track = el('div', 'st-bar-track'), fill = el('div', 'st-bar-fill'); track.appendChild(fill); r.appendChild(track);
          var v = el('span', 'st-bar-val', fmtShort(it.value)); r.appendChild(v);
          bpane.appendChild(r); brows.push({ fill: fill, val: v, pct: Math.abs(it.value) / max * 100 });
        });
        var bn = brows.length, stag = Math.min(0.08, 0.5 / Math.max(1, bn)), span = 1 - stag * (bn - 1);
        items.push({ id: b.id, el: bpane, ms: MS.bars, p: 0,
                     paint: function (p) {
                       dimTo(bpane, p);
                       brows.forEach(function (r, i) {
                         var q = p >= 1 ? 1 : clamp((p - i * stag) / span, 0, 1);
                         r.fill.style.width = (r.pct * ease(q)).toFixed(2) + '%';
                         r.val.style.opacity = String(clamp(q * 2, 0, 1));
                       });
                     },
                     glow: domGlow(bpane), scroll: domScroll(bpane) });
        panels.appendChild(bpane);
      }
      if (model.line) {
        var l = model.line, lpane = el('div', 'st-card st-dash-pane st-dline'); lpane.setAttribute('data-id', l.id);
        lpane.appendChild(el('div', 'st-dash-head', l.label || 'Trend'));
        var box = el('div', 'st-dline-box'), c = el('canvas', 'st-dline-canvas'); c.setAttribute('aria-label', l.label || 'line chart');
        box.appendChild(c); lpane.appendChild(box);
        cv.dline = { el: c, ctx: c.getContext('2d'), host: box, w: 0, h: 0, d: 0 };
        observeDyn(box, 'dline');
        var lglow = domGlow(lpane);
        items.push({ id: l.id, el: lpane, ms: MS.dline, p: 0,
                     paint: function (p) { l.p = p; dimTo(lpane, p); dirty.dline = true; if (p >= 1 || p === 0) drawDashLine(); },
                     glow: function (g) { l.g = g; lglow(g); dirty.dline = true; if (g === 0) drawDashLine(); },
                     scroll: domScroll(lpane) });
        panels.appendChild(lpane);
      }
      host.appendChild(panels);
    }
    if (model.table) {
      var t = model.table, tpane = el('div', 'st-card st-dash-pane st-dtable'); tpane.setAttribute('data-id', t.id);
      var table = el('table', 'st-table'), thead = el('thead'), trh = el('tr');
      t.columns.forEach(function (col) { trh.appendChild(el('th', null, col)); });
      thead.appendChild(trh); table.appendChild(thead);
      var tbody = el('tbody'), trs = [];
      t.rows.forEach(function (cells) {
        var tr = el('tr', 'st-row st-drow');
        cells.forEach(function (cell) { tr.appendChild(el('td', null, cell)); });
        tbody.appendChild(tr); trs.push(tr);
      });
      table.appendChild(tbody); tpane.appendChild(table); host.appendChild(tpane);
      var tn = trs.length;
      items.push({ id: t.id, el: tpane, ms: Math.min(MS.drowMax, MS.drowBase + MS.drow * tn), p: 0,
                   paint: function (p) {
                     dimTo(tpane, p);
                     trs.forEach(function (tr, i) { var start = (i / tn) * 0.65, q = p >= 1 ? 1 : clamp((p - start) / 0.35, 0, 1); fxSlideLeft(tr, q); });
                   },
                   glow: domGlow(tpane), scroll: domScroll(tpane) });
    }
    if (cv.dline) { fitCanvas('dline'); drawDashLine(); }
    return items;
  }
  function drawDashLine() {
    var c = cv.dline; if (!c || !c.ctx) return;
    var ctx = c.ctx; ctx.clearRect(0, 0, c.w, c.h);
    if (!dash || !dash.line || c.w <= 10 || c.h <= 10) return;
    var l = dash.line, pts = l.points, n = pts.length, fs = fontPx(), font = 'Inter, "Segoe UI", system-ui, sans-serif', i;
    var lo = Infinity, hi = -Infinity;
    pts.forEach(function (p) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); });
    if (hi === lo) { hi += 1; lo -= 1; }
    var pad = (hi - lo) * 0.12, yr = [lo >= 0 ? Math.max(0, lo - pad) : lo - pad, hi + pad];
    var padL = fs * 4.2, padR = fs * 1.4, padT = fs * 1.2, padB = fs * 2.4;
    var W = c.w - padL - padR, H = c.h - padT - padB;
    if (W <= 10 || H <= 10) return;
    function X(k) { return padL + (n === 1 ? W / 2 : k / (n - 1) * W); }
    function Y(v) { return padT + H - (v - yr[0]) / (yr[1] - yr[0]) * H; }
    var ty = ticks(yr[0], yr[1], Math.max(3, Math.round(H / (fs * 2.8))));
    ctx.save();
    ctx.font = '600 ' + (fs * 0.8) + 'px ' + font; ctx.fillStyle = CLR.dim; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.strokeStyle = CLR.grid; ctx.lineWidth = 1;
    ty.values.forEach(function (v) {
      var y = Math.round(Y(v)) + 0.5;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + W, y); ctx.stroke();
      ctx.fillText(fmtShort(v), padL - fs * 0.5, y);
    });
    ctx.strokeStyle = CLR.edge; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(Math.round(padL) + 0.5, padT); ctx.lineTo(Math.round(padL) + 0.5, Math.round(padT + H) + 0.5); ctx.lineTo(padL + W, Math.round(padT + H) + 0.5); ctx.stroke();
    // x labels under the axis, thinned so they never overlap
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    var maxW = 0; pts.forEach(function (p) { maxW = Math.max(maxW, ctx.measureText(p[0]).width); });
    var every = Math.max(1, Math.ceil((maxW + fs * 0.8) / (W / Math.max(1, n - 1))));
    pts.forEach(function (p, k) { if (k % every === 0) ctx.fillText(p[0], X(k), padT + H + fs * 0.45); });
    ctx.restore();
    if (l.p <= 0) return;
    var upto = ease(l.p) * (n - 1), k = Math.floor(upto), frac = upto - k;
    var endX = X(k), endY = Y(pts[k][1]);
    if (k < n - 1 && frac > 0) { endX = X(k) + (X(k + 1) - X(k)) * frac; endY = Y(pts[k][1]) + (Y(pts[k + 1][1]) - Y(pts[k][1])) * frac; }
    ctx.save();
    ctx.beginPath(); ctx.rect(padL - 2, padT - 2, W + 4, H + 4); ctx.clip();
    // the area under what is drawn so far
    ctx.beginPath(); ctx.moveTo(X(0), padT + H); ctx.lineTo(X(0), Y(pts[0][1]));
    for (i = 1; i <= k; i++) ctx.lineTo(X(i), Y(pts[i][1]));
    ctx.lineTo(endX, endY); ctx.lineTo(endX, padT + H); ctx.closePath();
    var g = ctx.createLinearGradient(0, padT, 0, padT + H);
    g.addColorStop(0, 'rgba(47,143,255,0.28)'); g.addColorStop(1, 'rgba(47,143,255,0)');
    ctx.fillStyle = g; ctx.fill();
    // the line, left to right
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = CLR.accentHi; ctx.lineWidth = (reel() ? 3.4 : 2.6) + 1.5 * l.g; ctx.shadowColor = CLR.accentHi; ctx.shadowBlur = 8 + 18 * l.g;
    ctx.beginPath(); ctx.moveTo(X(0), Y(pts[0][1]));
    for (i = 1; i <= k; i++) ctx.lineTo(X(i), Y(pts[i][1]));
    ctx.lineTo(endX, endY); ctx.stroke();
    ctx.shadowBlur = 0;
    // the points it has passed
    ctx.fillStyle = '#05070f'; ctx.strokeStyle = CLR.accentHi; ctx.lineWidth = 2;
    for (i = 0; i <= k; i++) { ctx.beginPath(); ctx.arc(X(i), Y(pts[i][1]), fs * 0.24, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
    // the pen: a bright dot at the drawing end; it stays on the last point when done
    ctx.fillStyle = '#fff'; ctx.shadowColor = CLR.cyan; ctx.shadowBlur = 12;
    ctx.beginPath(); ctx.arc(endX, endY, fs * (l.p < 1 ? 0.32 : 0.36), 0, Math.PI * 2); ctx.fill();
    if (l.p >= 1) {                          // the last value, above the point - below it when the point is at the top
      ctx.shadowBlur = 0;
      var ly = (endY - fs * 2.1 < padT) ? endY + fs * 1.3 : endY - fs * 1.3;
      labelBox(ctx, fmtShort(pts[n - 1][1]), endX, ly, CLR.cyan, fs, padL + W);
    }
    ctx.restore();
  }
  function fitKpis() {                         // a number wider than its tile shrinks to fit (reel mode is 540 px wide)
    if (!dash) return;
    dash.kpis.forEach(function (k) {
      var v = k.valEl, numEl = k.numEl; if (!v || !numEl) return;
      var was = numEl.textContent;
      numEl.textContent = k.display || fmtIndian(k.value, k.dec);   // the widest it will ever read
      v.style.fontSize = '';
      var avail = v.clientWidth, need = v.scrollWidth;
      if (avail > 0 && need > avail) v.style.fontSize = (parseFloat(getComputedStyle(v).fontSize) * Math.max(0.4, avail / need)).toFixed(2) + 'px';
      numEl.textContent = was;
    });
  }

  // ── annotate: marks drawn over a picture, in IMAGE pixels ────────────────
  function parseAnno(data) {
    var image = str(data, 'image');
    var w = num(data, 'w', true), h = num(data, 'h', true);
    if ((w !== null && w <= 0) || (h !== null && h <= 0)) throw new Error('w and h must be positive');
    var seen = {};
    var marks = arr(data, 'marks').map(function (m, i) {
      m = m && typeof m === 'object' ? m : {};
      var kind = text(m.kind).toLowerCase() || 'box';
      if (ANNO_KINDS.indexOf(kind) < 0) throw new Error('marks[' + i + '].kind must be one of ' + ANNO_KINDS.join(', '));
      var mw = num(m, 'w', true), mh = num(m, 'h', true);
      return { id: uniqueId(m.id, i, seen, 'mark'), kind: kind, x: num(m, 'x'), y: num(m, 'y'),
               w: mw === null ? 0 : Math.max(0, mw), h: mh === null ? 0 : Math.max(0, mh),
               text: text(m.text), color: cssColor(m.color, ANNO_COLOR), seed: i, p: 0, g: 0, path: null, label: null, start: null };
    });
    if (!marks.length) throw new Error('marks[] is empty');
    return { image: image, w: w, h: h, marks: marks };
  }
  function annoEls() { return { host: $('#stAnnoHost'), img: $('#stAnnoImg'), canvas: $('#stAnno'), labels: $('#stAnnoLabels') }; }
  function renderAnno(model) {
    var e = annoEls();
    e.labels.innerHTML = '';
    anno = { image: model.image, w: model.w, h: model.h, marks: model.marks, box: null, scale: 1, loaded: false, failed: false };
    model.marks.forEach(function (m) {
      var strokeMs = ANNO_MS[m.kind], total = strokeMs + (m.text ? ANNO_MS.label : 0);
      m.strokeFrac = total > 0 ? strokeMs / total : 0;
      m.ms = total;
      if (m.text) {
        var pill = el('div', 'st-anno-label', m.text); pill.setAttribute('data-for', m.id);
        pill.style.color = m.color; pill.style.opacity = '0';
        e.labels.appendChild(pill); m.label = pill;
      }
    });
    var mine = anno;
    e.img.onload = function () {
      if (anno !== mine) return;
      mine.loaded = true;
      if (!mine.w || !mine.h) { mine.w = e.img.naturalWidth; mine.h = e.img.naturalHeight; }
      layoutAnno();
    };
    e.img.onerror = function () { if (anno !== mine) return; mine.failed = true; warn('annotate: image failed to load', model.image); layoutAnno(); };
    e.img.src = model.image;
    if (e.img.complete && e.img.naturalWidth > 0) e.img.onload();
    layoutAnno();
    return model.marks.map(function (m) {
      return { id: m.id, ms: m.ms, p: 0,
               paint: function (p) { m.p = p; dirty.anno = true; placeLabel(m); if (p >= 1 || p === 0) drawAnno(); },
               glow: function (g) { m.g = g; if (m.label) m.label.style.setProperty('--hi', g <= 0 ? '0' : g.toFixed(3)); dirty.anno = true; if (g === 0) drawAnno(); } };
    });
  }
  function layoutAnno() {                      // the picture scaled to fit, letterboxed; canvas + labels exactly over it
    var e = annoEls(); if (!e.host || !anno) return;
    var r = e.host.getBoundingClientRect(), W = r.width, H = r.height;
    var iw = anno.w || e.img.naturalWidth || 0, ih = anno.h || e.img.naturalHeight || 0;
    if (W <= 0 || H <= 0 || iw <= 0 || ih <= 0) { anno.box = null; return; }
    var s = Math.min(W / iw, H / ih), bw = iw * s, bh = ih * s, bx = (W - bw) / 2, by = (H - bh) / 2;
    anno.box = { x: bx, y: by, w: bw, h: bh }; anno.scale = s;
    [e.img, e.canvas, e.labels].forEach(function (x) { x.style.left = bx.toFixed(2) + 'px'; x.style.top = by.toFixed(2) + 'px'; x.style.width = bw.toFixed(2) + 'px'; x.style.height = bh.toFixed(2) + 'px'; });
    var d = dpr(), pw = Math.max(1, Math.round(bw * d)), ph = Math.max(1, Math.round(bh * d));
    if (e.canvas.width !== pw || e.canvas.height !== ph) { e.canvas.width = pw; e.canvas.height = ph; }
    e.canvas.getContext('2d').setTransform(d, 0, 0, d, 0, 0);
    anno.marks.forEach(function (m) { m.path = null; placeLabel(m); });
    drawAnno();
  }
  function annoRect(m) {                       // the mark's rect in canvas (CSS) px
    var s = anno.scale;
    return { x: m.x * s, y: m.y * s, w: m.w * s, h: m.h * s, cx: (m.x + m.w / 2) * s, cy: (m.y + m.h / 2) * s };
  }
  function arrowLen() { return clamp(anno.box.w * 0.16, 70, 190); }
  function arrowSide(r) {                      // a free spot for the arrow's tail: right, else left, else below, else above
    var L = arrowLen(), bw = anno.box.w, bh = anno.box.h;
    if (r.x + r.w + L + 30 <= bw) return 'right';
    if (r.x - L - 30 >= 0) return 'left';
    if (r.y + r.h + L + 20 <= bh) return 'below';
    return 'above';
  }
  function polyLen(pts) {
    var cum = [0];
    for (var i = 1; i < pts.length; i++) { var dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1]; cum.push(cum[i - 1] + Math.sqrt(dx * dx + dy * dy)); }
    return { pts: pts, cum: cum, len: cum[cum.length - 1] };
  }
  function annoPath(m) {                       // the stroke as a polyline, wobbled a little: a marker, not a CAD tool
    var r = annoRect(m), f1 = m.seed * 1.7 + 0.4, f2 = m.seed * 2.3 + 1.1, pts = [], i, N;
    if (m.kind === 'circle') {
      var rx = Math.max(r.w / 2 * 1.18 + 10, 16), ry = Math.max(r.h / 2 * 1.35 + 8, 12), a0 = -2.3, span = Math.PI * 2 * 1.07;
      N = 96;
      for (i = 0; i <= N; i++) {
        var t = i / N, a = a0 + span * t, wob = 1 + 0.03 * Math.sin(3 * a + f1) + 0.02 * Math.sin(7 * a + f2);
        pts.push([r.cx + rx * wob * Math.cos(a) + t * 2.5, r.cy + ry * wob * Math.sin(a) + t * 1.5]);
      }
    } else if (m.kind === 'box') {
      var pad = 7, x0 = r.x - pad, y0 = r.y - pad, w = Math.max(r.w + pad * 2, 24), h = Math.max(r.h + pad * 2, 20), rr = Math.min(9, w / 4, h / 4);
      var line = function (a, b) { return function (t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }; };
      var arc = function (cx, cy, a1, a2) { return function (t) { var a = a1 + (a2 - a1) * t; return [cx + rr * Math.cos(a), cy + rr * Math.sin(a)]; }; };
      var q = rr * Math.PI / 2, segs = [
        [line([x0 + rr, y0], [x0 + w - rr, y0]), w - 2 * rr], [arc(x0 + w - rr, y0 + rr, -Math.PI / 2, 0), q],
        [line([x0 + w, y0 + rr], [x0 + w, y0 + h - rr]), h - 2 * rr], [arc(x0 + w - rr, y0 + h - rr, 0, Math.PI / 2), q],
        [line([x0 + w - rr, y0 + h], [x0 + rr, y0 + h]), w - 2 * rr], [arc(x0 + rr, y0 + h - rr, Math.PI / 2, Math.PI), q],
        [line([x0, y0 + h - rr], [x0, y0 + rr]), h - 2 * rr], [arc(x0 + rr, y0 + rr, Math.PI, Math.PI * 1.5), q]];
      var k = 0;
      segs.forEach(function (sg) {
        var n = Math.max(2, Math.ceil(sg[1] / 6));
        for (i = 0; i <= n; i++) { var p = sg[0](i / n); pts.push([p[0] + Math.sin(k * 0.9 + f1) * 1.1, p[1] + Math.cos(k * 0.7 + f2) * 1.1]); k++; }
      });
      pts.push([x0 + rr + 8, y0 + 1.5]);      // overlap the start a little, the way a marker closes a loop
    } else if (m.kind === 'arrow') {
      var side = arrowSide(r), L = arrowLen(), start, end;
      if (side === 'right') { start = [r.x + r.w + L, r.cy - L * 0.55]; end = [r.x + r.w + 7, r.cy]; }
      else if (side === 'left') { start = [r.x - L, r.cy - L * 0.55]; end = [r.x - 7, r.cy]; }
      else if (side === 'below') { start = [r.cx + L * 0.5, r.y + r.h + L]; end = [r.cx, r.y + r.h + 7]; }
      else { start = [r.cx - L * 0.5, r.y - L]; end = [r.cx, r.y - 7]; }
      var mx = (start[0] + end[0]) / 2, my = (start[1] + end[1]) / 2, dx = end[0] - start[0], dy = end[1] - start[1];
      var ctrl = [mx - dy * 0.28, my + dx * 0.28];
      N = 40;
      for (i = 0; i <= N; i++) pts.push(bezierPoint(start, ctrl, end, i / N));
      m.start = start; m.side = side;
    } else return polyLen([[r.cx, r.cy]]);
    return polyLen(pts);
  }
  function strokeUpTo(ctx, path, upto) {
    var pts = path.pts, cum = path.cum;
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (var i = 1; i < pts.length; i++) {
      if (cum[i] <= upto) { ctx.lineTo(pts[i][0], pts[i][1]); continue; }
      var seg = cum[i] - cum[i - 1], f = seg > 0 ? (upto - cum[i - 1]) / seg : 0;
      if (f > 0) ctx.lineTo(pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f);
      break;
    }
  }
  function arrowHead(ctx, path, hs, lw) {
    var pts = path.pts, n = pts.length, e = pts[n - 1], b = pts[Math.max(0, n - 4)];
    var ang = Math.atan2(e[1] - b[1], e[0] - b[0]), len = lw * 3.6 * hs, spread = 0.5;
    ctx.beginPath();
    ctx.moveTo(e[0] - len * Math.cos(ang - spread), e[1] - len * Math.sin(ang - spread));
    ctx.lineTo(e[0], e[1]);
    ctx.lineTo(e[0] - len * Math.cos(ang + spread), e[1] - len * Math.sin(ang + spread));
    ctx.stroke();
  }
  function drawAnno() {
    var e = annoEls(); if (!e.canvas || !anno || !anno.box) return;
    var ctx = e.canvas.getContext('2d'); ctx.clearRect(0, 0, anno.box.w, anno.box.h);
    var lw = reel() ? 5 : 4;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    anno.marks.forEach(function (m) {
      if (m.kind === 'text' || m.p <= 0) return;
      var q = m.strokeFrac > 0 ? clamp(m.p / m.strokeFrac, 0, 1) : 1;
      if (!m.path) m.path = annoPath(m);
      ctx.save();
      ctx.strokeStyle = m.color; ctx.lineWidth = lw + 2 * m.g; ctx.globalAlpha = 0.92;
      ctx.shadowColor = m.color; ctx.shadowBlur = 2 + 22 * m.g;
      ctx.beginPath(); strokeUpTo(ctx, m.path, ease(q) * m.path.len); ctx.stroke();
      if (m.kind === 'arrow') { var hs = q < 0.82 ? 0 : clamp((q - 0.82) / 0.18, 0, 1); if (hs > 0) arrowHead(ctx, m.path, hs, lw); }
      ctx.restore();
    });
  }
  function placeLabel(m) {                     // the pill beside its mark; fades in after the stroke
    var pill = m.label; if (!pill || !anno || !anno.box) return;
    var lp = m.strokeFrac < 1 ? clamp((m.p - m.strokeFrac) / (1 - m.strokeFrac), 0, 1) : (m.p >= 1 ? 1 : 0);
    var r = annoRect(m), pw = pill.offsetWidth, ph = pill.offsetHeight, bw = anno.box.w, bh = anno.box.h, left, top;
    if (m.kind === 'arrow') {
      if (!m.path) m.path = annoPath(m);
      var st = m.start, side = m.side;
      if (side === 'right') { left = st[0] + 8; top = st[1] - ph / 2; }
      else if (side === 'left') { left = st[0] - pw - 8; top = st[1] - ph / 2; }
      else if (side === 'below') { left = st[0] - pw / 2; top = st[1] + 8; }
      else { left = st[0] - pw / 2; top = st[1] - ph - 8; }
    } else if (m.kind === 'text') { left = r.cx - pw / 2; top = r.cy - ph / 2; }
    else {
      var pad = (m.kind === 'circle' ? Math.max(r.h / 2 * 0.35 + 8, 12) : 7) + 6;
      left = r.cx - pw / 2; top = r.y - pad - ph - 6;
      if (top < 2) top = r.y + r.h + pad + 6;
    }
    left = clamp(left, 2, Math.max(2, bw - pw - 2)); top = clamp(top, 2, Math.max(2, bh - ph - 2));
    pill.style.left = left.toFixed(1) + 'px'; pill.style.top = top.toFixed(1) + 'px';
    pill.style.opacity = String(lp);
    pill.style.transform = lp >= 1 ? '' : 'translateY(' + ((1 - lp) * 6).toFixed(1) + 'px)';
    pill.classList.toggle('is-in', lp >= 1);
  }
  function annoLayout() {                      // mark centres in PAGE px (a test asserts they sit on the picture)
    var out = {}, e = annoEls();
    if (!anno || !anno.box || !e.canvas) return out;
    var r = e.canvas.getBoundingClientRect();
    anno.marks.forEach(function (m) { var rc = annoRect(m); out[m.id] = [r.left + rc.cx, r.top + rc.cy]; });
    return out;
  }

  // ── card: a greeting, 3:4 on the stage, 1080x1350 in print ───────────────
  var CARD = {                                 // the theme's main colour (accent overrides it) and the print body's colour
    birthday: { accent: '#ff7a59', bg: '#ff7a59' },
    congrats: { accent: '#f5c542', bg: '#3a2a08' },
    thanks:   { accent: '#3fbf8f', bg: '#0f3d2e' },
    festival: { accent: '#ffb347', bg: '#2a1050' },
    poster:   { accent: '#2f8fff', bg: '#0a0d14' },
    love:     { accent: '#ff4f81', bg: '#7a1f3d' }
  };
  function parseCard(data) {
    var theme = text(data.theme).toLowerCase() || 'poster';
    if (!Object.prototype.hasOwnProperty.call(CARD, theme)) throw new Error('theme must be one of ' + Object.keys(CARD).join(', '));
    var title = text(data.title);
    if (!title) throw new Error('title required');
    var seen = { title: 1 };
    var lines = arr(data, 'lines', true).map(function (l, i) {
      l = l && typeof l === 'object' ? l : { text: l };
      return { id: uniqueId(l.id, i, seen, 'line'), text: text(l.text) };
    });
    return { theme: theme, title: title, lines: lines, to: text(data.to), from: text(data.from), emoji: text(data.emoji), accent: cssColor(data.accent, '') };
  }
  function renderCard(model) {
    var host = $('#stCardHost'); host.innerHTML = '';
    var cardEl = el('div', 'st-greet'); cardEl.setAttribute('data-theme', model.theme);
    var accent = model.accent || CARD[model.theme].accent;
    cardEl.style.setProperty('--card-accent', accent);
    var inner = el('div', 'st-greet-in');
    if (model.emoji) inner.appendChild(el('div', 'st-greet-emoji', model.emoji));
    var titleEl = el('h2', 'st-greet-title', model.title); titleEl.setAttribute('data-id', 'title'); inner.appendChild(titleEl);
    var toEl = null;
    if (model.to) { toEl = el('div', 'st-greet-to', 'For ' + model.to); toEl.style.opacity = '0'; inner.appendChild(toEl); }
    var linesEl = el('div', 'st-greet-lines'); inner.appendChild(linesEl);
    var lineEls = model.lines.map(function (l) { var p = el('p', 'st-greet-line', l.text); p.setAttribute('data-id', l.id); linesEl.appendChild(p); return p; });
    var fromEl = null;
    if (model.from) { fromEl = el('div', 'st-greet-from', '— ' + model.from); fromEl.style.opacity = '0'; inner.appendChild(fromEl); }
    cardEl.appendChild(inner); host.appendChild(cardEl);
    card = { el: cardEl, theme: model.theme, accent: accent };
    document.body.style.setProperty('--card-bg', CARD[model.theme].bg);
    sizeCard();
    var items = [{ id: 'title', el: titleEl, ms: MS.cardTitle, p: 0,
                   paint: function (p) { fxScale(titleEl, p); if (toEl) toEl.style.opacity = p >= 1 ? '' : String(clamp((p - 0.4) / 0.6, 0, 1)); },
                   glow: domGlow(titleEl) }];
    model.lines.forEach(function (l, i) {
      var e = lineEls[i];
      items.push({ id: l.id, el: e, ms: MS.cardLine, p: 0, paint: function (p) { fxRise(e, p); }, glow: domGlow(e) });
    });
    if (fromEl) {                              // "- from" signs off with the last thing revealed
      var last = items[items.length - 1], paint = last.paint;
      last.paint = function (p) { paint(p); fromEl.style.opacity = p >= 1 ? '' : String(clamp((p - 0.3) / 0.7, 0, 1)); };
    }
    return items;
  }
  function sizeCard() {                        // 3:4, as tall as the stage allows; in print exactly the page
    if (!card) return;
    var host = $('#stCardHost'), r = host.getBoundingClientRect(), W = r.width, H = r.height;
    if (W <= 0 || H <= 0) return;
    var w, h;
    if (S.print.on) { w = W; h = H; } else { h = Math.min(H, W * 4 / 3); w = h * 3 / 4; }
    card.el.style.width = w.toFixed(2) + 'px'; card.el.style.height = h.toFixed(2) + 'px';
    card.el.style.fontSize = (w / 22).toFixed(2) + 'px';
  }
  function bootPrint() {                       // MAYA_STUDIO.print: the card alone, from /studio/file/<topic>, no socket needed
    var c = window.MAYA_STUDIO || {};
    if (c.print !== true) return;
    S.print.on = true;
    document.documentElement.classList.add('print'); document.body.classList.add('print');
    var topic = text(c.topic);
    if (!topic) { S.print.error = 'no topic (the card JSON name) in MAYA_STUDIO'; warn('print:', S.print.error); return; }
    var url = '/studio/file/' + encodeURIComponent(topic);
    fetch(url, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url); return r.json(); })
      .then(function (j) {
        var data = (j && typeof j === 'object' && j.data && typeof j.data === 'object') ? j.data : j;
        var res = exec('stage_set', { view: 'card', title: (j && j.title) || (data && data.title) || '', subtitle: (j && j.subtitle) || '', data: data });
        if (!res.ok) throw new Error(res.error);
        S.items.forEach(revealNow);
        sizeCard();
        S.print.ready = true;
        log('print: card rendered from', topic, PRINT_W + 'x' + PRINT_H);
      })
      .catch(function (e) { S.print.error = (e && e.message) ? e.message : String(e); warn('print:', S.print.error); });
  }

  // ── stage commands ───────────────────────────────────────────────────────
  var PARSE = {
    steps: function (d) { return parseList(d, ['title', 'body', 'icon'], 'step'); },
    timeline: function (d) { return parseList(d, ['when', 'title', 'body'], 'ev'); },
    table: parseTable, mindmap: parseMind, graph: parseGraph, code: parseCode, weather: parseWeather,
    dashboard: parseDash, annotate: parseAnno, card: parseCard
  };
  var RENDER = { steps: renderSteps, timeline: renderTimeline, table: renderTable, mindmap: renderMind, graph: renderGraph, code: renderCode, weather: renderWeather,
                 dashboard: renderDash, annotate: renderAnno, card: renderCard };

  function stageSet(args) {
    var view = str(args, 'view').toLowerCase();
    if (SHOW_VIEWS.indexOf(view) < 0) throw new Error('view must be one of ' + SHOW_VIEWS.join(', '));
    var data = (args.data && typeof args.data === 'object' && !Array.isArray(args.data)) ? args.data : {};
    var model = PARSE[view] ? PARSE[view](data) : null;     // validated BEFORE anything on the page changes
    resetStage();
    S.view = view; S.title = text(args.title); S.subtitle = text(args.subtitle);
    renderHead(); show(view);
    if (view === 'quiz') { quizReset(); log('stage quiz ready'); return; }
    if (view === 'notepad') { if (data.text !== undefined) noteReplace(text(data.text)); log('stage notepad ready'); return; }
    var items = RENDER[view](model);
    addItems(items);
    log('stage', view, items.length, 'items:', items.map(function (it) { return it.id; }).join(','));
  }
  function stageReveal(args) {
    if (!S.items.length) throw new Error('nothing on the stage - stage_set first');
    if (S.quiz.autoTimer) { clearTimeout(S.quiz.autoTimer); S.quiz.autoTimer = null; }
    var ids;
    if (Array.isArray(args.ids)) {
      ids = args.ids.map(String);
      var unknown = ids.filter(function (id) { return !S.byId[id]; });
      if (unknown.length) throw new Error('unknown item id' + (unknown.length > 1 ? 's' : '') + ': ' + unknown.join(', '));
    } else if (args.index !== undefined && args.index !== null && args.index !== '') {
      var i = Math.round(num(args, 'index'));
      if (i < 0 || i >= S.items.length) throw new Error('index ' + i + ' is outside 0..' + (S.items.length - 1));
      ids = [S.items[i].id];
    } else if (truthy(args.all, false)) {
      ids = S.items.map(function (it) { return it.id; });
    } else throw new Error('ids[], index or all:true required');
    enqueueReveal(ids);
  }
  function stageHighlight(args) {
    var id = str(args, 'id');
    var ms = num(args, 'ms', true); if (ms === null) ms = MS.hi;
    highlight(id, Math.max(50, ms));
  }
  function stageClear() {
    resetStage();
    S.title = ''; S.subtitle = ''; renderHead();
    mind = null; graph = null;
    if (cv.mind) cv.mind.ctx.clearRect(0, 0, cv.mind.w, cv.mind.h);
    if (cv.graph) cv.graph.ctx.clearRect(0, 0, cv.graph.w, cv.graph.h);
    var tip = $('#stMindTip'); if (tip) tip.setAttribute('hidden', '');
    placeholder($('#stSteps'), 'Maya abhi kuch dikhayegi...'); $('#stStepsFill').style.width = '0%';
    placeholder($('#stTimeline'), 'Maya abhi kuch dikhayegi...');
    placeholder($('#stTableHost'), 'Maya abhi kuch dikhayegi...');
    $('#stCode').innerHTML = ''; $('#stCodeLang').textContent = '';
    placeholder($('#stWeather'), 'Maya abhi kuch dikhayegi...');
    if (cv.dline && dynRO) { try { dynRO.unobserve(cv.dline.host); } catch (e) { /* gone */ } }
    cv.dline = null; dash = null;
    placeholder($('#stDash'), 'Maya abhi kuch dikhayegi...');
    anno = null;
    var ae = annoEls();
    if (ae.img) { ae.img.onload = null; ae.img.onerror = null; ae.img.removeAttribute('src'); }
    if (ae.labels) ae.labels.innerHTML = '';
    if (ae.canvas) { try { ae.canvas.getContext('2d').clearRect(0, 0, ae.canvas.width, ae.canvas.height); } catch (e2) { /* no ctx */ } }
    card = null; document.body.style.removeProperty('--card-bg');
    placeholder($('#stCardHost'), 'Maya abhi kuch dikhayegi...');
    quizReset();
    noteReplace(''); noteStatus({ line: '' });
    S.view = null;
    log('stage cleared');
  }

  var HANDLERS = {
    stage_set: stageSet, stage_reveal: stageReveal, stage_highlight: stageHighlight, stage_clear: stageClear,
    quiz_question: quizQuestion, quiz_answer: quizAnswer, quiz_score: quizScore,
    note_set: noteSet, note_append: noteAppend, note_undo: noteUndo, note_status: noteStatus
  };
  function exec(cmd, args) {
    var h = Object.prototype.hasOwnProperty.call(HANDLERS, cmd) ? HANDLERS[cmd] : null;
    if (!h) return { ok: false, error: 'unknown command: ' + String(cmd) };
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    try { h(args); return { ok: true }; }
    catch (e) {
      var msg = (e && e.message) ? e.message : String(e);
      warn(cmd, 'refused:', msg);
      return { ok: false, error: String(cmd) + ': ' + msg };
    }
  }

  // ── the public face (studio.js) ──────────────────────────────────────────
  window.MayaStage = {
    VIEWS: SHOW_VIEWS.slice(),
    handles: function (cmd) { return Object.prototype.hasOwnProperty.call(HANDLERS, cmd); },
    exec: exec,
    attach: function (h) { hooks.showView = h && h.showView ? h.showView : null; hooks.wake = h && h.wake ? h.wake : null; },
    onView: onView,
    tick: tick,
    animating: animating,
    freeze: freeze,
    resume: resume,
    state: function () {
      return {
        stage: { view: S.view, title: S.title, subtitle: S.subtitle, items: S.items.length,
                 revealed: S.revealed.slice(), queued: S.queue.length, animating: animating(), frozen: S.frozen,
                 print: { on: S.print.on, ready: S.print.ready, error: S.print.error },
                 image: anno ? { loaded: anno.loaded, failed: anno.failed, box: anno.box, scale: anno.scale } : null,
                 card: card ? { theme: card.theme, accent: card.accent } : null },
        quiz: { index: S.quiz.index, total: S.quiz.total, answered: S.quiz.answered, score: S.quiz.score, shown: S.quiz.shown },
        note: { chars: noteChars(), blocks: liveBlocks().length, typing: !!S.note.job,
                smoke: smoke.parts.length, smokeSpawned: S.note.smokeSpawned }
      };
    },
    progress: function (id) { var it = S.byId[String(id)]; return it ? it.p : null; },
    // the dashboard: the number a KPI tile shows right now (counting up during its reveal)
    value: function (id) {
      if (!dash) return null;
      for (var i = 0; i < dash.kpis.length; i++) if (dash.kpis[i].id === String(id)) return dash.kpis[i].shown;
      return null;
    },
    // positions, by view: the mind map's node centres (canvas px); the annotated picture's mark centres (PAGE px)
    layout: function () {
      if (S.view === 'annotate') return annoLayout();
      var out = {};
      if (mind) mind.list.forEach(function (n) { out[n.id] = [n.x, n.y]; });
      return out;
    },
    printReady: function () { return S.print.ready === true; },
    smokeCount: function () { return smoke.parts.length; }
  };

  function boot() { initCanvases(); document.body.setAttribute('data-stage', 'off'); bootPrint(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
