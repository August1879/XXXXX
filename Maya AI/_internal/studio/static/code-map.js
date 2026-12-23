/**
 * code-map.js - the project's files as a constellation you can turn in your hand.
 *
 * One glowing dot per file (size = lines, colour = folder), a faint curved strand per
 * import, folders gathered into clusters on a sphere. Drag orbits, the wheel flies in,
 * hovering a file lights its imports, clicking pins that neighbourhood and lists it in
 * the side panel, the search box lights every path that contains the text.
 *
 * Why a hand-rolled projection on a 2D canvas and not three.js: what is on screen is
 * dots and curves - no meshes, no lights, no textures - and depth reads from size,
 * brightness and fog. A WebGL scene would add a dependency and a GPU context to draw the
 * same picture (hud_electron/renderer/js/book-graph.js made the same call).
 *
 * Frames are spent carefully: nothing runs while the window is hidden, the layout
 * settles once and stops, an idle map draws only while it auto-rotates, and above 800
 * files the strands go straight and the frame rate halves. The hot loops allocate
 * nothing: positions, screen coordinates and depth order live in typed arrays.
 *
 * Data: GET /studio/file/<cfg.data>?token=<cfg.token> (tool/codebase_tool.py
 * build_graph): {name, files_total, trimmed, groups[{name,count}], langs{}, nodes[{id,
 * g, x, l, i, o}], edges[[from, to]]} - an edge points from the importer to the file
 * it imports.
 */
(function () {
  'use strict';

  var CFG = window.MAYA_CODEMAP || {};

  // ── tuning ───────────────────────────────────────────────────────────────
  var PALETTE = ['#35d6ff', '#9b6cff', '#22c98a', '#f5a524', '#ff6fae', '#4f8dff',
                 '#ff7a59', '#b7e04a', '#2fd3b0', '#c29bff', '#ffd166', '#6fb6ff'];
  var OTHER = '#7f8ea8';
  var MAX_COLOURED = PALETTE.length;
  var LITE_ABOVE = 800;
  var INTRO_MS = 1700;
  var SETTLE_ITERS = 70;
  var IDLE_SPIN_AFTER_MS = 2600;
  var SPIN_PER_MS = 0.00009;           // ~5 degrees a second
  var NEAR = 30;
  var EDGE_REST = 46;

  // ── DOM ──────────────────────────────────────────────────────────────────
  var $ = function (id) { return document.getElementById(id); };
  var body = document.body;
  var canvas = $('cmCanvas');
  var ctx = canvas.getContext('2d');
  var stars = $('cmStars');
  var tip = $('cmTip');
  var panel = $('cmPanel');
  var search = $('cmSearch');

  function log() {
    var a = Array.prototype.slice.call(arguments);
    a.unshift('[codemap]');
    try { console.log.apply(console, a); } catch (e) { /* no console */ }
  }

  // ── state ────────────────────────────────────────────────────────────────
  var G = null;                        // the graph JSON
  var N = 0, E = 0, NG = 0;
  var px, py, pz, ax, ay, az, vx, vy, vz;     // world position, anchor, velocity
  var rad, gi, lines;                          // world radius, group index, line count
  var sx, sy, sz, ss, sr, vis;                 // screen x/y, depth, scale, radius, visible
  var order, depthKey;                         // draw order (far first)
  var ea, eb, gEdgeStart;                      // edges, sorted by the importer's folder
  var outAdj, inAdj;                           // neighbour lists
  var lit;                                     // 1 = lit by focus / filter
  var groupColor = [], groupName = [], groupCount = [], groupUpper = [], groupLabelColor = [];
  var baseName = [];                           // file name without its folder, per node
  var gcx, gcy, gcz;                           // group centroids (world)
  var sprites = [], spriteWhite = null;
  var edgeBase = [], edgeDim = [];
  var worldR = 400;

  var W = 0, H = 0, DPR = 1, FOCAL = 800;
  var lite = false;

  // ox = the screen x the map is centred on: the middle of what the legend and the file
  // panel leave free, eased so opening the panel slides the map instead of jumping it
  var cam = { yaw: -1.25, pitch: 0.32, dist: 1200, px: 0, py: 0, pz: 0, ox: 0 };
  var goal = { yaw: 0.42, pitch: 0.32, dist: 1200, px: 0, py: 0, pz: 0, ox: 0 };
  var fitDist = 1200;
  var spinVel = 0;
  var autoSpin = true;
  var lastInput = 0;

  var hovered = -1, selected = -1;
  var filterText = '', filterGroup = -1, matchCount = 0;
  var dirtyLit = true;

  var t0 = 0, settleLeft = SETTLE_ITERS;
  var running = false, needsFrame = false, lastFrame = 0;
  var frames = 0, drawnEdges = 0, drawnNodes = 0;
  var ready = false, failed = '';

  var mouse = { x: -1, y: -1, inside: false, down: false, dx: 0, dy: 0, moved: 0, lastX: 0, lastY: 0, t: 0 };

  // ── helpers ──────────────────────────────────────────────────────────────
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function easeOut(t) { t = clamp(t, 0, 1); return 1 - Math.pow(1 - t, 3); }
  function hexRgb(hex) {
    var n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function rgba(hex, a) { var c = hexRgb(hex); return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')'; }
  function lighten(hex, k) {
    var c = hexRgb(hex);
    return 'rgb(' + Math.round(c[0] + (255 - c[0]) * k) + ',' + Math.round(c[1] + (255 - c[1]) * k) + ',' +
      Math.round(c[2] + (255 - c[2]) * k) + ')';
  }
  function splitPath(id) {
    var i = id.lastIndexOf('/');
    return i < 0 ? ['', id] : [id.slice(0, i + 1), id.slice(i + 1)];
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function seeded(seed) {           // mulberry32 - the same map every time it opens
    return function () {
      seed |= 0; seed = seed + 0x6D2B79F5 | 0;
      var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  // ── sprites: one pre-rendered glow per colour ────────────────────────────
  function makeSprite(hex) {
    var s = 64, c = document.createElement('canvas');
    c.width = c.height = s;
    var g = c.getContext('2d');
    var grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.13, lighten(hex, 0.55));
    grd.addColorStop(0.34, hex);
    grd.addColorStop(0.41, rgba(hex, 0.5));
    grd.addColorStop(0.62, rgba(hex, 0.14));
    grd.addColorStop(1, rgba(hex, 0));
    g.fillStyle = grd;
    g.fillRect(0, 0, s, s);
    return c;
  }

  // ── the starfield (painted once per resize) ──────────────────────────────
  function paintStars() {
    var w = stars.width = Math.round(W * DPR), h = stars.height = Math.round(H * DPR);
    var g = stars.getContext('2d');
    g.clearRect(0, 0, w, h);
    var rnd = seeded(7);
    var neb = [['rgba(47,143,255,0.07)', 0.22, 0.30, 0.55], ['rgba(155,108,255,0.06)', 0.80, 0.72, 0.6],
               ['rgba(53,214,255,0.04)', 0.62, 0.18, 0.4]];
    for (var k = 0; k < neb.length; k++) {
      var n = neb[k], r = Math.max(w, h) * n[3];
      var grd = g.createRadialGradient(w * n[1], h * n[2], 0, w * n[1], h * n[2], r);
      grd.addColorStop(0, n[0]);
      grd.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grd;
      g.fillRect(0, 0, w, h);
    }
    var count = Math.round((w * h) / 5200);
    for (var i = 0; i < count; i++) {
      var x = rnd() * w, y = rnd() * h, s = (rnd() < 0.9 ? 0.5 + rnd() * 0.8 : 1.2 + rnd() * 1.1) * DPR;
      g.globalAlpha = 0.15 + rnd() * 0.55;
      g.fillStyle = rnd() < 0.15 ? '#9fd8ff' : (rnd() < 0.1 ? '#d6c4ff' : '#ffffff');
      g.fillRect(x, y, s, s);
    }
    g.globalAlpha = 1;
  }

  // ── layout ───────────────────────────────────────────────────────────────
  function fib(i, n, out) {       // a point on the unit sphere, evenly spread
    var y = n <= 1 ? 0 : 1 - (i + 0.5) / n * 2;
    var r = Math.sqrt(Math.max(0, 1 - y * y));
    var th = i * 2.399963229728653;
    out[0] = Math.cos(th) * r; out[1] = y; out[2] = Math.sin(th) * r;
  }

  function layout() {
    var tmp = [0, 0, 0];
    var members = [];
    for (var g = 0; g < NG; g++) members.push([]);
    for (var i = 0; i < N; i++) members[gi[i]].push(i);
    var deg = new Float32Array(N);
    for (var e = 0; e < E; e++) { deg[ea[e]] += 1; deg[eb[e]] += 1; }
    var rgs = [], sum2 = 0;
    for (g = 0; g < NG; g++) { rgs.push(16 * Math.cbrt(members[g].length) + 8); sum2 += rgs[g] * rgs[g]; }
    // the sphere the folders sit on is sized by the folders, and the big ones (listed
    // first) are dealt across latitudes by a golden-ratio shuffle instead of all
    // landing at the top pole
    var Rs = NG <= 1 ? 0 : Math.max(1.35 * Math.sqrt(sum2), 90 + 40 * Math.sqrt(NG));
    var slots = [];
    for (g = 0; g < NG; g++) slots.push(g);
    slots.sort(function (a, b) { return ((a * 0.6180339887) % 1) - ((b * 0.6180339887) % 1); });
    var rnd = seeded(N * 31 + E);
    for (g = 0; g < NG; g++) {
      fib(slots[g], NG, tmp);
      var cx = tmp[0] * Rs, cy = tmp[1] * Rs * 0.72, cz = tmp[2] * Rs;
      var m = members[g];
      m.sort(function (a, b) { return deg[b] - deg[a] || lines[b] - lines[a]; });   // hubs at the heart
      var rg = rgs[g];
      for (var k = 0; k < m.length; k++) {
        var j = m[k];
        fib(k, m.length, tmp);
        var rr = rg * Math.cbrt((k + 0.5) / m.length) * (0.85 + rnd() * 0.3);
        ax[j] = px[j] = cx + tmp[0] * rr;
        ay[j] = py[j] = cy + tmp[1] * rr;
        az[j] = pz[j] = cz + tmp[2] * rr;
      }
    }
  }

  // one step of a light force pass: springs along imports, a pull home, and a local
  // push-apart through a spatial hash (O(n), not O(n^2))
  var cellMap = new Map();
  var springK = null;
  function springs() {
    // A hub imported by 80 files must not drag 80 clusters into one knot: each spring is
    // divided by the busier end's degree, and a cross-folder spring is a whisper.
    var deg = new Float32Array(N);
    for (var e = 0; e < E; e++) { deg[ea[e]] += 1; deg[eb[e]] += 1; }
    springK = new Float32Array(E);
    for (e = 0; e < E; e++) {
      var dmax = Math.max(deg[ea[e]], deg[eb[e]], 1);
      springK[e] = gi[ea[e]] === gi[eb[e]] ? 0.03 / Math.sqrt(dmax) : 0.0012 / dmax;
    }
  }
  function settleStep(heat) {
    var i, j, e;
    if (!springK) springs();
    for (e = 0; e < E; e++) {
      var a = ea[e], b = eb[e];
      var dx = px[b] - px[a], dy = py[b] - py[a], dz = pz[b] - pz[a];
      var d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      var k = springK[e] * heat;
      var f = (d - EDGE_REST) * k / d;
      vx[a] += dx * f; vy[a] += dy * f; vz[a] += dz * f;
      vx[b] -= dx * f; vy[b] -= dy * f; vz[b] -= dz * f;
    }
    var CELL = 26;
    cellMap.clear();
    for (i = 0; i < N; i++) {
      var key = ((Math.floor(px[i] / CELL) + 512) * 1024 + (Math.floor(py[i] / CELL) + 512)) * 1024 +
                (Math.floor(pz[i] / CELL) + 512);
      var bucket = cellMap.get(key);
      if (bucket) bucket.push(i); else cellMap.set(key, [i]);
    }
    for (i = 0; i < N; i++) {
      var cx = Math.floor(px[i] / CELL), cy = Math.floor(py[i] / CELL), cz = Math.floor(pz[i] / CELL);
      for (var ox = -1; ox <= 1; ox++) for (var oy = -1; oy <= 1; oy++) for (var oz = -1; oz <= 1; oz++) {
        var bk = cellMap.get(((cx + ox + 512) * 1024 + (cy + oy + 512)) * 1024 + (cz + oz + 512));
        if (!bk) continue;
        for (var q = 0; q < bk.length; q++) {
          j = bk[q];
          if (j <= i) continue;
          var ddx = px[j] - px[i], ddy = py[j] - py[i], ddz = pz[j] - pz[i];
          var dd = ddx * ddx + ddy * ddy + ddz * ddz;
          var min = rad[i] + rad[j] + 7;
          if (dd >= min * min) continue;
          var dist = Math.sqrt(dd) || 0.01;
          var push = (min - dist) / dist * 0.25;
          vx[i] -= ddx * push; vy[i] -= ddy * push; vz[i] -= ddz * push;
          vx[j] += ddx * push; vy[j] += ddy * push; vz[j] += ddz * push;
        }
      }
    }
    for (i = 0; i < N; i++) {
      vx[i] += (ax[i] - px[i]) * 0.02; vy[i] += (ay[i] - py[i]) * 0.02; vz[i] += (az[i] - pz[i]) * 0.02;
      px[i] += vx[i]; py[i] += vy[i]; pz[i] += vz[i];
      vx[i] *= 0.55; vy[i] *= 0.55; vz[i] *= 0.55;
    }
  }

  function measure() {
    var sum = [0, 0, 0], r = 0, i, g;
    for (g = 0; g < NG; g++) { gcx[g] = gcy[g] = gcz[g] = 0; }
    var cnt = new Float32Array(NG);
    for (i = 0; i < N; i++) {
      g = gi[i];
      gcx[g] += px[i]; gcy[g] += py[i]; gcz[g] += pz[i]; cnt[g] += 1;
      sum[0] += px[i]; sum[1] += py[i]; sum[2] += pz[i];
    }
    for (g = 0; g < NG; g++) if (cnt[g]) { gcx[g] /= cnt[g]; gcy[g] /= cnt[g]; gcz[g] /= cnt[g]; }
    var mx = sum[0] / Math.max(1, N), my = sum[1] / Math.max(1, N), mz = sum[2] / Math.max(1, N);
    var dists = new Float32Array(N);
    for (i = 0; i < N; i++) {
      var dx = px[i] - mx, dy = py[i] - my, dz = pz[i] - mz;
      dists[i] = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    dists.sort();
    r = N ? dists[Math.min(N - 1, Math.floor(N * 0.96))] : 100;
    worldR = Math.max(60, r + 20);
    goal.px = mx; goal.py = my; goal.pz = mz;
    if (cam.px === 0 && cam.py === 0 && cam.pz === 0) { cam.px = mx; cam.py = my; cam.pz = mz; }
  }

  function fit() {
    var m = Math.max(200, Math.min(W - (W < 900 ? 0 : 300), H - 120));
    FOCAL = Math.min(W, H) * 1.1;
    fitDist = worldR * FOCAL / (0.5 * m);
    goal.dist = fitDist;
  }

  // ── the graph ────────────────────────────────────────────────────────────
  function build(graph) {
    G = graph;
    var nodes = graph.nodes || [], edges = graph.edges || [], groups = graph.groups || [];
    N = nodes.length; E = edges.length;
    lite = N > LITE_ABOVE;
    var gindex = {};
    groupName = []; groupCount = []; groupColor = [];
    for (var g = 0; g < groups.length; g++) {
      gindex[groups[g].name] = g;
      groupName.push(groups[g].name);
      groupCount.push(groups[g].count);
      groupColor.push(g < MAX_COLOURED ? PALETTE[g] : OTHER);
    }
    NG = groupName.length;
    px = new Float32Array(N); py = new Float32Array(N); pz = new Float32Array(N);
    ax = new Float32Array(N); ay = new Float32Array(N); az = new Float32Array(N);
    vx = new Float32Array(N); vy = new Float32Array(N); vz = new Float32Array(N);
    rad = new Float32Array(N); gi = new Uint16Array(N); lines = new Float32Array(N);
    sx = new Float32Array(N); sy = new Float32Array(N); sz = new Float32Array(N);
    ss = new Float32Array(N); sr = new Float32Array(N); vis = new Uint8Array(N);
    lit = new Uint8Array(N);
    order = new Uint32Array(N); depthKey = new Float32Array(N);
    outAdj = []; inAdj = [];
    for (var i = 0; i < N; i++) {
      var nd = nodes[i];
      var gg = gindex[nd.g];
      if (gg == null) { gg = NG; gindex[nd.g] = gg; groupName.push(nd.g); groupCount.push(0); groupColor.push(OTHER); NG++; }
      gi[i] = gg;
      lines[i] = nd.l || 0;
      rad[i] = Math.min(13, 3.1 + 2.5 * Math.log2(1 + (nd.l || 0) / 60));
      order[i] = i;
      outAdj.push([]); inAdj.push([]);
    }
    // edges grouped by the importer's folder: one contiguous run per colour pass
    var keep = [];
    for (var e = 0; e < E; e++) {
      var a = edges[e][0], b = edges[e][1];
      if (a == null || b == null || a >= N || b >= N || a === b) continue;
      keep.push(a, b);
      outAdj[a].push(b); inAdj[b].push(a);
    }
    E = keep.length / 2;
    springK = null;
    var idx = [];
    for (e = 0; e < E; e++) idx.push(e);
    idx.sort(function (x, y) { return gi[keep[2 * x]] - gi[keep[2 * y]]; });
    ea = new Uint32Array(E); eb = new Uint32Array(E);
    gEdgeStart = new Uint32Array(NG + 1);
    for (e = 0; e < E; e++) { ea[e] = keep[2 * idx[e]]; eb[e] = keep[2 * idx[e] + 1]; }
    for (var gg2 = 0, ptr = 0; gg2 < NG; gg2++) {
      gEdgeStart[gg2] = ptr;
      while (ptr < E && gi[ea[ptr]] === gg2) ptr++;
    }
    gEdgeStart[NG] = E;
    gcx = new Float32Array(NG); gcy = new Float32Array(NG); gcz = new Float32Array(NG);
    groupUpper = groupName.map(function (n) { return n.toUpperCase(); });
    groupLabelColor = groupColor.map(function (c) { return lighten(c, 0.35); });
    baseName = nodes.map(function (nd) { return splitPath(nd.id)[1]; });
    sprites = groupColor.map(makeSprite);
    spriteWhite = makeSprite('#e8f0fb');
    var baseA = lite ? 0.07 : (E > 1500 ? 0.11 : 0.15);
    edgeBase = groupColor.map(function (c) { return rgba(c, baseA); });
    edgeDim = groupColor.map(function (c) { return rgba(c, baseA * 0.3); });
    layout();
    measure();
  }

  // ── focus / filter → which dots are lit ──────────────────────────────────
  function focusNode() { return selected >= 0 ? selected : hovered; }
  function hasFilter() { return filterText !== '' || filterGroup >= 0; }

  function recomputeLit() {
    dirtyLit = false;
    var f = focusNode(), i;
    matchCount = 0;
    if (f >= 0) {
      lit.fill(0);
      lit[f] = 1;
      var o = outAdj[f], n = inAdj[f];
      for (i = 0; i < o.length; i++) lit[o[i]] = 1;
      for (i = 0; i < n.length; i++) lit[n[i]] = 1;
    }
    if (hasFilter()) {
      var q = filterText;
      for (i = 0; i < N; i++) {
        var ok = (filterGroup < 0 || gi[i] === filterGroup) && (!q || G.nodes[i].id.toLowerCase().indexOf(q) >= 0);
        if (ok) matchCount++;
        if (f < 0) lit[i] = ok ? 1 : 0;
      }
    } else if (f < 0) {
      lit.fill(1);
    }
    var cnt = $('cmSearchCount');
    cnt.textContent = filterText ? String(matchCount) : '';
  }

  // ── projection ───────────────────────────────────────────────────────────
  function project(k) {
    var cyw = Math.cos(cam.yaw), syw = Math.sin(cam.yaw);
    var cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    var W2 = cam.ox, H2 = H / 2 + 10;
    var opx = cam.px, opy = cam.py, opz = cam.pz, dist = cam.dist;
    for (var i = 0; i < N; i++) {
      var x = (px[i] - opx) * k, y = (py[i] - opy) * k, z = (pz[i] - opz) * k;
      var x1 = x * cyw - z * syw, z1 = x * syw + z * cyw;
      var y1 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
      var zz = z2 + dist;
      if (zz < NEAR) { vis[i] = 0; depthKey[i] = -1e9; continue; }
      var s = FOCAL / zz;
      vis[i] = 1;
      sx[i] = W2 + x1 * s; sy[i] = H2 + y1 * s; sz[i] = zz; ss[i] = s;
      sr[i] = Math.max(0.7, rad[i] * s);
      depthKey[i] = zz;
    }
  }
  function projectPoint(x, y, z, out) {
    var cyw = Math.cos(cam.yaw), syw = Math.sin(cam.yaw);
    var cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
    x -= cam.px; y -= cam.py; z -= cam.pz;
    var x1 = x * cyw - z * syw, z1 = x * syw + z * cyw;
    var y1 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
    var zz = z2 + cam.dist;
    if (zz < NEAR) return false;
    var s = FOCAL / zz;
    out[0] = cam.ox + x1 * s; out[1] = H / 2 + 10 + y1 * s; out[2] = zz;
    return true;
  }
  function fog(zz) {
    var near = cam.dist - worldR, far = cam.dist + worldR;
    return clamp(1 - (zz - near) / Math.max(1, far - near), 0, 1);
  }

  // ── drawing ──────────────────────────────────────────────────────────────
  var byDepth = function (a, b) { return depthKey[b] - depthKey[a]; };
  var pt = [0, 0, 0];

  function curveTo(x1, y1, x2, y2) {
    var mx = (x1 + x2) * 0.5, my = (y1 + y2) * 0.5;
    ctx.moveTo(x1, y1);
    if (lite) { ctx.lineTo(x2, y2); return; }
    ctx.quadraticCurveTo(mx + (cam.ox - mx) * 0.16, my + (H * 0.5 - my) * 0.16, x2, y2);
  }

  function draw(now) {
    frames++;
    var k = easeOut((now - t0) / INTRO_MS);
    project(k);
    if (dirtyLit) recomputeLit();
    var f = focusNode(), dimming = f >= 0 || hasFilter();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);

    // strands, one stroke per folder colour
    drawnEdges = 0;
    ctx.lineWidth = lite ? 0.6 : 0.8;
    var g, e, a, b;
    for (g = 0; g < NG; g++) {
      ctx.beginPath();
      var any = false;
      for (e = gEdgeStart[g]; e < gEdgeStart[g + 1]; e++) {
        a = ea[e]; b = eb[e];
        if (!vis[a] || !vis[b]) continue;
        if (dimming && lit[a] && lit[b] && (f < 0 || a === f || b === f)) continue;   // drawn bright below
        curveTo(sx[a], sy[a], sx[b], sy[b]);
        any = true; drawnEdges++;
      }
      if (any) { ctx.strokeStyle = dimming ? edgeDim[g] : edgeBase[g]; ctx.stroke(); }
    }
    if (dimming) drawLitEdges(f, now);

    // dots, far to near
    order.sort(byDepth);
    drawnNodes = 0;
    for (var o = 0; o < N; o++) {
      var i = order[o];
      if (!vis[i]) continue;
      var fa = 0.22 + 0.78 * fog(sz[i]);
      var r = sr[i];
      if (dimming && !lit[i]) fa *= 0.16;
      if (lite && r < 1.3 && !lit[i]) {
        ctx.globalAlpha = fa * 0.8;
        ctx.fillStyle = groupColor[gi[i]];
        ctx.fillRect(sx[i] - 0.8, sy[i] - 0.8, 1.6, 1.6);
      } else {
        var S = r * 4.8;
        ctx.globalAlpha = fa;
        ctx.drawImage(sprites[gi[i]], sx[i] - S / 2, sy[i] - S / 2, S, S);
      }
      drawnNodes++;
    }
    ctx.globalAlpha = 1;
    drawRings(f, now);
    drawLabels(f);
  }

  function drawLitEdges(f, now) {
    var e, a, b;
    ctx.lineWidth = 1.5;
    if (f >= 0) {
      for (e = 0; e < E; e++) {
        a = ea[e]; b = eb[e];
        if ((a !== f && b !== f) || !vis[a] || !vis[b]) continue;
        ctx.beginPath();
        curveTo(sx[a], sy[a], sx[b], sy[b]);
        ctx.strokeStyle = a === f ? rgba(groupColor[gi[b]], 0.8) : 'rgba(232,240,251,0.55)';
        ctx.stroke();
        drawnEdges++;
        // a pulse travelling from the importer to the file it imports
        var t = ((now / 1500) + (e % 7) * 0.143) % 1;
        var x1 = sx[a], y1 = sy[a], x2 = sx[b], y2 = sy[b];
        var mx = (x1 + x2) * 0.5, my = (y1 + y2) * 0.5;
        var cx = lite ? mx : mx + (cam.ox - mx) * 0.16, cy = lite ? my : my + (H * 0.5 - my) * 0.16;
        var u = 1 - t;
        var qx = u * u * x1 + 2 * u * t * cx + t * t * x2, qy = u * u * y1 + 2 * u * t * cy + t * t * y2;
        ctx.drawImage(spriteWhite, qx - 6, qy - 6, 12, 12);
      }
    } else {
      ctx.lineWidth = 1.0;
      for (var g = 0; g < NG; g++) {
        ctx.beginPath();
        var any = false;
        for (e = gEdgeStart[g]; e < gEdgeStart[g + 1]; e++) {
          a = ea[e]; b = eb[e];
          if (!lit[a] || !lit[b] || !vis[a] || !vis[b]) continue;
          curveTo(sx[a], sy[a], sx[b], sy[b]);
          any = true; drawnEdges++;
        }
        if (any) { ctx.strokeStyle = rgba(groupColor[g], 0.42); ctx.stroke(); }
      }
    }
  }

  function ring(i, color, width, pad) {
    if (i < 0 || !vis[i]) return;
    ctx.beginPath();
    ctx.arc(sx[i], sy[i], sr[i] + pad, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }

  function drawRings(f, now) {
    if (selected >= 0) {
      var p = 0.5 + 0.5 * Math.sin(now / 320);
      ring(selected, 'rgba(255,255,255,' + (0.55 + 0.35 * p) + ')', 1.6, 4 + p * 2);
    }
    if (hovered >= 0 && hovered !== selected) ring(hovered, 'rgba(232,240,251,0.75)', 1.2, 3);
  }

  // Labels never sit on top of each other: each one reserves its box, and a label whose
  // box is taken is not drawn (the focused file first, then its neighbours, then folders).
  var FONT_GROUP = '700 10.5px "Segoe UI", system-ui, sans-serif';
  var FONT_NB = '500 11px "Segoe UI", system-ui, sans-serif';
  var FONT_FOCUS = '700 14px "Segoe UI", system-ui, sans-serif';
  var FONT_DIR = '500 11px "Segoe UI", system-ui, sans-serif';
  var MAX_PLACED = 96;
  var placed = new Float32Array(4 * MAX_PLACED), nPlaced = 0;

  function reserve(x, y, w, h) {
    for (var k = 0; k < nPlaced; k++) {
      var o = k * 4;
      if (x < placed[o] + placed[o + 2] && x + w > placed[o] && y < placed[o + 1] + placed[o + 3] && y + h > placed[o + 1]) return false;
    }
    if (nPlaced < MAX_PLACED) {
      var p = nPlaced * 4;
      placed[p] = x; placed[p + 1] = y; placed[p + 2] = w; placed[p + 3] = h;
      nPlaced++;
    }
    return true;
  }

  // align: 0 = left of x, 1 = centred on x. Returns false when the spot was taken.
  function label(text, x, y, font, color, alpha, align, force) {
    ctx.font = font;
    var w = ctx.measureText(text).width, h = 14;
    var left = align === 1 ? x - w / 2 : x;
    if (!reserve(left - 2, y - h / 2, w + 4, h) && !force) return false;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillText(text, left, y);
    return true;
  }

  function neighbourLabels(list, budget) {
    for (var j = 0; j < list.length && budget > 0; j++) {
      var i = list[j];
      if (!vis[i]) continue;
      if (label(baseName[i], sx[i] + sr[i] + 5, sy[i], FONT_NB, '#cfe0f5', 0.85, 0, false)) budget--;
    }
    return budget;
  }

  function drawLabels(f) {
    nPlaced = 0;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = 6;
    var i;
    if (f >= 0 && vis[f]) {
      var parts = splitPath(G.nodes[f].id);
      label(parts[1], sx[f] + sr[f] + 8, sy[f] - 2, FONT_FOCUS, '#ffffff', 1, 0, true);
      if (parts[0]) label(parts[0], sx[f] + sr[f] + 8, sy[f] + 13, FONT_DIR, '#93a6c2', 0.9, 0, true);
      var left = neighbourLabels(outAdj[f], 12);
      neighbourLabels(inAdj[f], Math.max(4, left));
    } else if (filterText && matchCount > 0 && matchCount <= 30) {
      for (i = 0; i < N; i++) {
        if (!lit[i] || !vis[i]) continue;
        label(baseName[i], sx[i] + sr[i] + 5, sy[i], FONT_NB, '#ffffff', 0.92, 0, false);
      }
    }
    // folder names at their cluster's heart, faded by depth, biggest folders first
    var maxGroups = lite ? 10 : 16;
    var dimmed = f >= 0 || hasFilter();
    for (var g = 0; g < Math.min(NG, maxGroups); g++) {
      if (!projectPoint(gcx[g], gcy[g], gcz[g], pt)) continue;
      var a = (0.3 + 0.7 * fog(pt[2])) * (dimmed ? 0.35 : 0.92);
      if (filterGroup === g) a = 1;
      label(groupUpper[g], pt[0], pt[1] - 4, FONT_GROUP, groupLabelColor[g], a, 1, false);
    }
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'transparent';
    ctx.globalAlpha = 1;
  }

  // ── the frame loop ───────────────────────────────────────────────────────
  function wantFrame() {
    needsFrame = true;
    if (!running && !document.hidden && ready) {
      running = true;
      requestAnimationFrame(tick);
    }
  }

  function tick(now) {
    if (document.hidden) { running = false; return; }
    if (lite && now - lastFrame < 30) {                // ~30 fps above 800 files
      requestAnimationFrame(tick);
      return;
    }
    var dt = lastFrame ? Math.min(64, now - lastFrame) : 16;
    lastFrame = now;
    needsFrame = false;
    var busy = false;

    if (settleLeft > 0) {
      var steps = lite ? 2 : 3;
      for (var s = 0; s < steps && settleLeft > 0; s++, settleLeft--) settleStep(0.4 + 0.6 * settleLeft / SETTLE_ITERS);
      if (settleLeft === 0 || settleLeft % 10 === 0) measure();
      busy = true;
    }
    if (now - t0 < INTRO_MS + 50) busy = true;

    // camera: drag inertia, the idle spin, easing toward the goal
    if (!mouse.down) {
      if (Math.abs(spinVel) > 0.00001) { goal.yaw += spinVel * dt; spinVel *= Math.pow(0.9, dt / 16); busy = true; }
      if (autoSpin && now - lastInput > IDLE_SPIN_AFTER_MS && selected < 0) { goal.yaw += SPIN_PER_MS * dt; busy = true; }
    }
    goal.ox = viewCentre();
    var ease = 1 - Math.pow(0.86, dt / 16);
    var keys = ['yaw', 'pitch', 'dist', 'px', 'py', 'pz', 'ox'];
    for (var q = 0; q < keys.length; q++) {
      var key = keys[q], d = goal[key] - cam[key];
      var tol = key === 'yaw' || key === 'pitch' ? 0.0004 : 0.05;
      if (Math.abs(d) > tol) { cam[key] += d * ease; busy = true; } else cam[key] = goal[key];
    }
    if (selected >= 0 || (hovered >= 0)) busy = true;       // the pulses travel
    pickHover();
    draw(now);
    body.classList.toggle('is-quiet', now - lastInput > 9000 && now - t0 > 9000);
    if (busy || needsFrame) requestAnimationFrame(tick);
    else {
      running = false;
      // parked before the idle spin was due: wake up when it is
      if (autoSpin && selected < 0) {
        clearTimeout(spinTimer);
        spinTimer = setTimeout(wantFrame, Math.max(50, IDLE_SPIN_AFTER_MS - (now - lastInput) + 20));
      }
    }
  }
  var spinTimer = 0;

  function viewCentre() {
    if (W < 900) return W / 2;
    var left = 290, right = panel.hidden ? W : W - 390;
    return (left + right) / 2;
  }

  // ── picking ──────────────────────────────────────────────────────────────
  function pickHover() {
    if (!mouse.inside || mouse.down) return;
    var best = -1, bestZ = 1e12;
    for (var i = 0; i < N; i++) {
      if (!vis[i]) continue;
      if (hasFilter() && selected < 0 && !lit[i]) continue;
      var dx = sx[i] - mouse.x, dy = sy[i] - mouse.y, r = sr[i] + 5;
      if (dx * dx + dy * dy <= r * r && sz[i] < bestZ) { best = i; bestZ = sz[i]; }
    }
    if (best !== hovered) {
      hovered = best;
      if (selected < 0) dirtyLit = true;
      canvas.classList.toggle('is-hover', best >= 0);
      showTip();
    } else if (best >= 0) {
      placeTip();
    }
  }

  function showTip() {
    if (hovered < 0) { tip.hidden = true; return; }
    var nd = G.nodes[hovered], parts = splitPath(nd.id);
    tip.textContent = '';
    var p = el('div', 'p');
    if (parts[0]) p.appendChild(el('span', 'dir', parts[0]));
    p.appendChild(document.createTextNode(parts[1]));
    tip.appendChild(p);
    tip.appendChild(el('div', 'm', (nd.l || 0) + ' lines · imports ' + outAdj[hovered].length +
                       ' · imported by ' + inAdj[hovered].length));
    tip.hidden = false;
    placeTip();
  }
  function placeTip() {
    if (tip.hidden) return;
    var x = mouse.x + 16, y = mouse.y + 18;
    var w = tip.offsetWidth, h = tip.offsetHeight;
    if (x + w > W - 8) x = mouse.x - w - 12;
    if (y + h > H - 8) y = mouse.y - h - 12;
    tip.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
    tip.style.left = '0px'; tip.style.top = '0px';
  }

  // ── selection + the side panel ───────────────────────────────────────────
  function fileButton(i) {
    var li = el('li');
    var btn = el('button');
    btn.type = 'button';
    btn.dataset.i = String(i);
    var dot = el('span', 'dot');
    dot.style.setProperty('--c', groupColor[gi[i]]);
    var parts = splitPath(G.nodes[i].id);
    var txt = el('span', 'txt');
    if (parts[0]) txt.appendChild(el('span', 'dir', parts[0]));
    txt.appendChild(document.createTextNode(parts[1]));
    btn.appendChild(dot); btn.appendChild(txt);
    li.appendChild(btn);
    return li;
  }
  function fillList(ul, idx, countEl) {
    ul.textContent = '';
    countEl.textContent = String(idx.length);
    if (!idx.length) { ul.appendChild(el('li', 'cm-p-empty', '— koi nahi')); return; }
    var sorted = idx.slice().sort(function (a, b) { return G.nodes[a].id < G.nodes[b].id ? -1 : 1; });
    for (var k = 0; k < sorted.length && k < 200; k++) ul.appendChild(fileButton(sorted[k]));
  }

  function select(i, fly) {
    selected = i;
    dirtyLit = true;
    if (i < 0) {
      panel.hidden = true;
    } else {
      var nd = G.nodes[i], parts = splitPath(nd.id);
      var path = $('cmPanelPath');
      path.textContent = '';
      if (parts[0]) path.appendChild(el('span', 'dir', parts[0]));
      path.appendChild(document.createTextNode(parts[1]));
      var meta = $('cmPanelMeta');
      meta.textContent = '';
      var badge = el('span', 'cm-badge', nd.x || 'file');
      badge.style.setProperty('--c', groupColor[gi[i]]);
      meta.appendChild(badge);
      meta.appendChild(el('span', '', (nd.l || 0) + ' lines'));
      meta.appendChild(el('span', '', '· ' + groupName[gi[i]]));
      fillList($('cmOutList'), outAdj[i], $('cmOutCount'));
      fillList($('cmInList'), inAdj[i], $('cmInCount'));
      panel.hidden = false;
      if (fly) {
        goal.px = px[i]; goal.py = py[i]; goal.pz = pz[i];
        goal.dist = Math.max(fitDist * 0.42, Math.min(goal.dist, fitDist * 0.75));
      }
    }
    lastInput = performance.now();
    wantFrame();
  }

  function resetView() {
    select(-1, false);
    filterGroup = -1;
    setSearch('');
    $('cmLegend').classList.remove('has-pick');
    var chips = document.querySelectorAll('.cm-chip.is-on');
    for (var c = 0; c < chips.length; c++) chips[c].classList.remove('is-on');
    measure();
    goal.dist = fitDist; goal.pitch = 0.32;
    spinVel = 0;
    dirtyLit = true;
    wantFrame();
  }

  function setSearch(q) {
    filterText = (q || '').trim().toLowerCase();
    if (search.value.trim().toLowerCase() !== filterText) search.value = q || '';
    dirtyLit = true;
    wantFrame();
  }

  // ── the chrome around the canvas ─────────────────────────────────────────
  function header() {
    $('cmTitle').textContent = G.name || 'Code map';
    document.title = (G.name ? G.name + ' · ' : '') + 'Code Map · Maya';
    var st = $('cmStats');
    st.textContent = '';
    var add = function (n, word) {
      var s = el('span');
      s.appendChild(el('b', '', String(n)));
      s.appendChild(document.createTextNode(word));
      st.appendChild(s);
    };
    add(N, 'files');
    add(E, 'imports');
    add(NG, NG === 1 ? 'folder' : 'folders');
    if (G.trimmed) {
      var t = el('span', '', 'sabse jude hue ' + N + ' / ' + G.files_total);
      st.appendChild(t);
    }
    var langs = $('cmLangs');
    langs.textContent = '';
    var lk = Object.keys(G.langs || {}).slice(0, 7);
    for (var i = 0; i < lk.length; i++) {
      var c = el('span', 'cm-lang', lk[i]);
      c.appendChild(el('b', '', String(G.langs[lk[i]])));
      langs.appendChild(c);
    }
    var lg = $('cmLegend');
    lg.textContent = '';
    lg.appendChild(el('div', 'cm-legend-head', 'FOLDERS'));
    for (var g = 0; g < NG; g++) {
      var b = el('button', 'cm-chip');
      b.type = 'button';
      b.dataset.g = String(g);
      var dot = el('span', 'dot');
      dot.style.setProperty('--c', groupColor[g]);
      b.appendChild(dot);
      b.appendChild(el('span', 'nm', groupName[g]));
      b.appendChild(el('span', 'n', String(groupCount[g])));
      lg.appendChild(b);
    }
  }

  // ── input ────────────────────────────────────────────────────────────────
  function bind() {
    canvas.addEventListener('pointerdown', function (ev) {
      mouse.down = true; mouse.moved = 0;
      mouse.lastX = ev.clientX; mouse.lastY = ev.clientY; mouse.t = performance.now();
      spinVel = 0;
      lastInput = performance.now();
      try { canvas.setPointerCapture(ev.pointerId); } catch (e) { /* older Chrome */ }
      canvas.classList.add('is-dragging');
      tip.hidden = true;
    });
    canvas.addEventListener('pointermove', function (ev) {
      mouse.x = ev.clientX; mouse.y = ev.clientY; mouse.inside = true;
      if (mouse.down) {
        var dx = ev.clientX - mouse.lastX, dy = ev.clientY - mouse.lastY;
        var now = performance.now(), dt = Math.max(1, now - mouse.t);
        mouse.moved += Math.abs(dx) + Math.abs(dy);
        goal.yaw += dx * 0.0062;
        goal.pitch = clamp(goal.pitch + dy * 0.0052, -1.35, 1.35);
        cam.yaw = goal.yaw; cam.pitch = goal.pitch;
        spinVel = 0.6 * spinVel + 0.4 * (dx * 0.0062 / dt);
        mouse.lastX = ev.clientX; mouse.lastY = ev.clientY; mouse.t = now;
        lastInput = now;
      }
      wantFrame();
    });
    canvas.addEventListener('pointerup', function (ev) {
      mouse.down = false;
      canvas.classList.remove('is-dragging');
      if (mouse.moved < 6) {
        spinVel = 0;
        if (hovered >= 0) select(hovered === selected ? -1 : hovered, hovered !== selected);
        else if (selected >= 0) select(-1, false);
      } else if (performance.now() - mouse.t > 90) {
        spinVel = 0;                                  // released after holding still
      }
      lastInput = performance.now();
      wantFrame();
    });
    canvas.addEventListener('pointerleave', function () {
      mouse.inside = false;
      if (hovered >= 0) { hovered = -1; dirtyLit = true; tip.hidden = true; canvas.classList.remove('is-hover'); }
      wantFrame();
    });
    canvas.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      goal.dist = clamp(goal.dist * Math.exp(ev.deltaY * 0.0011), fitDist * 0.22, fitDist * 3.2);
      lastInput = performance.now();
      wantFrame();
    }, { passive: false });
    canvas.addEventListener('dblclick', function () {
      if (hovered >= 0) select(hovered, true); else resetView();
    });

    search.addEventListener('input', function () { setSearch(search.value); });
    search.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        var best = -1;
        for (var i = 0; i < N; i++) if (lit[i] && (best < 0 || lines[i] > lines[best])) best = i;
        if (best >= 0 && filterText) select(best, true);
      } else if (ev.key === 'Escape') {
        if (search.value) setSearch(''); else search.blur();
        ev.stopPropagation();
      }
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.target === search) return;
      if (ev.key === '/') { ev.preventDefault(); search.focus(); search.select(); }
      else if (ev.key === 'Escape') resetView();
      else if (ev.key === ' ') { ev.preventDefault(); autoSpin = !autoSpin; lastInput = 0; wantFrame(); }
      else if (ev.key === 'f' || ev.key === 'F') { goal.dist = fitDist; wantFrame(); }
    });

    $('cmLegend').addEventListener('click', function (ev) {
      var b = ev.target.closest('.cm-chip');
      if (!b) return;
      var g = parseInt(b.dataset.g, 10);
      filterGroup = filterGroup === g ? -1 : g;
      var chips = document.querySelectorAll('.cm-chip');
      for (var c = 0; c < chips.length; c++) chips[c].classList.toggle('is-on', parseInt(chips[c].dataset.g, 10) === filterGroup);
      $('cmLegend').classList.toggle('has-pick', filterGroup >= 0);
      if (filterGroup >= 0) { goal.px = gcx[g]; goal.py = gcy[g]; goal.pz = gcz[g]; }
      else measure();
      dirtyLit = true;
      lastInput = performance.now();
      wantFrame();
    });
    panel.addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-i]');
      if (b) select(parseInt(b.dataset.i, 10), true);
    });
    $('cmPanelClose').addEventListener('click', function () { select(-1, false); });

    window.addEventListener('resize', function () { resize(); wantFrame(); });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { lastFrame = 0; wantFrame(); }
    });
  }

  function resize() {
    DPR = Math.min(2, window.devicePixelRatio || 1);
    W = window.innerWidth; H = window.innerHeight;
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    cam.ox = goal.ox = viewCentre();
    paintStars();
    if (G) fit();
  }

  // ── the Studio socket: hello (so Maya knows the window opened), acks, close ──
  var wsTries = 0, wsClosing = false;
  function connect() {
    if (!CFG.ws || !CFG.tab || !CFG.token || typeof WebSocket === 'undefined') return;
    var ws;
    try {
      ws = new WebSocket(CFG.ws + '?tab=' + encodeURIComponent(CFG.tab) + '&token=' + encodeURIComponent(CFG.token));
    } catch (e) { return; }
    ws.onopen = function () {
      wsTries = 0;
      var nav = {};
      try {
        var t = performance.getEntriesByType('navigation')[0];
        if (t) nav = { dom_ms: Math.round(t.domContentLoadedEventEnd), load_ms: Math.round(t.loadEventEnd) };
      } catch (e) { /* no timing */ }
      ws.send(JSON.stringify({ type: 'hello', tab: CFG.tab, view: 'codemap', symbol: '', at: performance.now(), nav: nav }));
    };
    ws.onmessage = function (ev) {
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || m.id == null) return;
      var ok = true, err = null;
      if (m.cmd === 'set_status' && m.args && m.args.note === 'closing') {
        // Chrome lets a script close a window it opened, or one with a single history
        // entry (the --app window Maya opens). Anything else: say so, do not pretend.
        if (window.history.length <= 1 || window.opener) {
          wsClosing = true;
          setTimeout(function () { window.close(); }, 60);
        } else {
          ok = false; err = 'is window ko script band nahi kar sakti';
        }
      } else if (m.cmd !== 'ping') {
        ok = false; err = 'codemap: ' + m.cmd + ' is not handled here';
      }
      try { ws.send(JSON.stringify({ type: 'ack', id: m.id, ok: ok, at: performance.now(), error: err })); } catch (e) { /* closed */ }
    };
    ws.onclose = function (ev) {
      // 4403 = a token from an older Maya: dialling again would only fill her log
      if (wsClosing || ev.code === 4403 || ev.code === 4400) return;
      if (++wsTries > 8) return;
      setTimeout(connect, Math.min(30000, 1000 * Math.pow(2, wsTries - 1)));
    };
  }

  // ── boot ─────────────────────────────────────────────────────────────────
  function fail(msg) {
    failed = String(msg || 'unknown');
    body.dataset.state = 'error';
    $('cmMsg').textContent = 'Map nahi khul paya: ' + failed;
    log('load failed', failed);
  }

  function start(graph) {
    if (!graph || !graph.nodes || !graph.nodes.length) { fail('map me koi file nahi'); return; }
    build(graph);
    header();
    resize();
    fit();
    cam.dist = fitDist * 1.9;
    goal.dist = fitDist;
    body.dataset.state = 'ready';
    t0 = performance.now();
    lastInput = t0;
    ready = true;
    log('ready', N, 'files', E, 'imports', NG, 'folders', lite ? '(lite)' : '');
    wantFrame();
  }

  function load() {
    bind();
    resize();
    connect();
    if (CFG.graph) { start(CFG.graph); return; }         // a test may hand the graph in
    if (!CFG.data) { fail('data file ka naam nahi mila'); return; }
    var url = '/studio/file/' + encodeURIComponent(CFG.data) + '?token=' + encodeURIComponent(CFG.token || '');
    fetch(url, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(start)
      .catch(function (e) { fail(e && e.message ? e.message : e); });
  }

  // what a check reads (scripts/test_codebase_tool.py) - never used by the page itself
  window.__codemap = {
    ready: function () { return ready; },
    state: function () {
      return {
        ready: ready, error: failed, nodes: N, edges: E, groups: NG, lite: lite,
        selected: selected >= 0 ? G.nodes[selected].id : null,
        hovered: hovered >= 0 ? G.nodes[hovered].id : null,
        matches: matchCount, filter: filterText, frames: frames,
        drawnEdges: drawnEdges, drawnNodes: drawnNodes, running: running, autoSpin: autoSpin,
        panelOpen: !panel.hidden, outCount: selected >= 0 ? outAdj[selected].length : 0,
        inCount: selected >= 0 ? inAdj[selected].length : 0
      };
    },
    select: function (id) {
      for (var i = 0; i < N; i++) if (G.nodes[i].id === id) { select(i, true); return true; }
      return false;
    },
    search: function (q) { setSearch(q); recomputeLit(); return matchCount; },
    reset: resetView,
    spin: function (on) { autoSpin = !!on; wantFrame(); }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load);
  else load();
})();
