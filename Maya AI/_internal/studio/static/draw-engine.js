/**
 * MayaDraw — spec ko screen par banata hai, haath se banti hui tarah.
 *
 * Yahi engine dono jagah chalta hai: whiteboard ka `diagram` element aur
 * canvas window. Spec wahi hai jo Python ne bheja — rang, layout aur labels ki
 * jagah sab uske andar aati hai, isliye yahan koi apna faisla nahi hota.
 * Python ka `maya_draw/render.py` bilkul yahi shakl PNG me banata hai; do jagah
 * alag hisaab ka matlab hota ki save ki hui tasveer wo nahi jo Boss ne dekhi.
 *
 * Frame budget: animation **khatam hoti hai**. Ek "committed" offscreen canvas
 * par har poori ho chuki shape chhap jaati hai, aur har frame me sirf ek chalti
 * hui shape dobara banti hai — warna 200 shapes har frame par dobara banate,
 * jo wahi 5 uncapped rAF loops wali galti hai jisne HUD me do core khaaye the.
 * Kaam poora hote hi loop ruk jaata hai; tab tak ke liye document chhupte hi
 * ruk jaata hai.
 */
(function () {
  'use strict';

  var SHAPE_MS = 2600;   // saari shapes milakar
  var LABEL_MS = 1500;   // saare labels milakar
  var MIN_SHAPE_MS = 90;

  // ── Geometry (Python ke `render.py` se hu-ba-hu) ────────────────────────

  function catmullRom(points, closed, steps) {
    steps = steps || 14;
    var n = points.length;
    if (n < 3) return points.slice();
    var out = [points[0]];
    var last = closed ? n : n - 1;
    for (var i = 0; i < last; i++) {
      var p0 = closed ? points[(i - 1 + n) % n] : points[Math.max(i - 1, 0)];
      var p1 = points[i % n];
      var p2 = points[(i + 1) % n];
      var p3 = closed ? points[(i + 2) % n] : points[Math.min(i + 2, n - 1)];
      var c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
      var c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
      for (var s = 1; s <= steps; s++) {
        var t = s / steps, mt = 1 - t;
        out.push([
          mt * mt * mt * p1[0] + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * p2[0],
          mt * mt * mt * p1[1] + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * p2[1],
        ]);
      }
    }
    return out;
  }

  function ellipsePoints(cx, cy, rx, ry, rotate, steps) {
    steps = steps || 96;
    var rad = (rotate || 0) * Math.PI / 180;
    var cos = Math.cos(rad), sin = Math.sin(rad);
    var pts = [];
    for (var i = 0; i < steps; i++) {
      var t = 2 * Math.PI * i / steps;
      var x = rx * Math.cos(t), y = ry * Math.sin(t);
      pts.push([cx + x * cos - y * sin, cy + x * sin + y * cos]);
    }
    return pts;
  }

  function roundRectPoints(x, y, w, h, r) {
    r = Math.min(r || 0, w / 2, h / 2);
    if (r <= 0.5) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
    var pts = [];
    var corners = [
      [x + w - r, y + r, -90], [x + w - r, y + h - r, 0],
      [x + r, y + h - r, 90], [x + r, y + r, 180],
    ];
    for (var c = 0; c < corners.length; c++) {
      for (var i = 0; i <= 8; i++) {
        var a = (corners[c][2] + i * 10) * Math.PI / 180;
        pts.push([corners[c][0] + r * Math.cos(a), corners[c][1] + r * Math.sin(a)]);
      }
    }
    return pts;
  }

  /** Shape ko ek polyline me badlo (image coords me, draw-box offset ke saath). */
  function outlineOf(shape, ox, oy) {
    var pts, closed = false;
    if (shape.kind === 'ellipse') {
      pts = ellipsePoints(shape.cx, shape.cy, shape.rx, shape.ry, shape.rotate);
      closed = true;
    } else if (shape.kind === 'rect') {
      pts = roundRectPoints(shape.x, shape.y, shape.w, shape.h, shape.r);
      closed = true;
    } else {
      var raw = shape.points || [];
      closed = !!shape.closed;
      pts = (shape.smooth && raw.length >= 3) ? catmullRom(raw, closed) : raw.slice();
    }
    var out = new Array(pts.length);
    for (var i = 0; i < pts.length; i++) out[i] = [ox + pts[i][0], oy + pts[i][1]];
    return { points: out, closed: closed };
  }

  function lengths(points, closed) {
    var pts = closed ? points.concat([points[0]]) : points;
    var acc = [0], total = 0;
    for (var i = 1; i < pts.length; i++) {
      total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      acc.push(total);
    }
    return { acc: acc, total: total, pts: pts };
  }

  // ── Painting ────────────────────────────────────────────────────────────

  function tracePath(ctx, points, closed, s, upto) {
    // upto = 0..1 (kitna hissa bana hai). null = poora.
    var info = lengths(points, closed);
    var pts = info.pts;
    var limit = (upto == null) ? info.total : info.total * upto;
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * s, pts[0][1] * s);
    for (var i = 1; i < pts.length; i++) {
      if (info.acc[i] <= limit) {
        ctx.lineTo(pts[i][0] * s, pts[i][1] * s);
      } else {
        var prev = info.acc[i - 1];
        var seg = info.acc[i] - prev;
        var t = seg > 0 ? (limit - prev) / seg : 0;
        if (t > 0) {
          ctx.lineTo(
            (pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t) * s,
            (pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t) * s
          );
        }
        return;
      }
    }
    if (closed && upto == null) ctx.closePath();
  }

  function arrowHead(ctx, tip, tail, color, size, s) {
    var dx = tip[0] - tail[0], dy = tip[1] - tail[1];
    var len = Math.hypot(dx, dy);
    if (len < 1e-6) return;
    var ux = dx / len, uy = dy / len;
    var px = -uy, py = ux;
    var bx = tip[0] - ux * size, by = tip[1] - uy * size;
    var half = size * 0.42;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(tip[0] * s, tip[1] * s);
    ctx.lineTo((bx + px * half) * s, (by + py * half) * s);
    ctx.lineTo((bx - px * half) * s, (by - py * half) * s);
    ctx.closePath();
    ctx.fill();
  }

  function drawText(ctx, shape, ox, oy, s) {
    ctx.save();
    ctx.globalAlpha = shape.opacity == null ? 1 : shape.opacity;
    ctx.fillStyle = shape.color || '#000';
    ctx.font = (shape.bold ? '600 ' : '') + (shape.italic ? 'italic ' : '')
      + Math.round((shape.size || 18) * s) + 'px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = shape.align || 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(shape.text, (ox + shape.x) * s, (oy + shape.y) * s);
    ctx.restore();
  }

  /** Ek shape — `progress` null ho to poori (fill + stroke), warna sirf chalti hui line. */
  function paintShape(ctx, shape, geo, s, progress) {
    if (shape.kind === 'text') {
      if (progress == null) drawText(ctx, shape, 0, 0, s);
      return;
    }
    ctx.save();
    ctx.globalAlpha = shape.opacity == null ? 1 : shape.opacity;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    var width = Math.max(0.6, (shape.width || 3) * s);

    if (progress == null && shape.fill && geo.points.length >= 3) {
      tracePath(ctx, geo.points, geo.closed, s, null);
      ctx.fillStyle = shape.fill;
      ctx.fill();
    }
    if (shape.stroke && width > 0) {
      if (shape.dash) {
        ctx.setLineDash([Math.max(6, (shape.width || 3) * 3) * s,
                         Math.max(5, (shape.width || 3) * 2.4) * s]);
      }
      tracePath(ctx, geo.points, geo.closed, s, progress);
      ctx.strokeStyle = shape.stroke;
      ctx.lineWidth = width;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (shape.kind === 'arrow' && shape.stroke && progress == null) {
      var p = geo.points;
      arrowHead(ctx, p[p.length - 1], p[p.length - 2], shape.stroke, (shape.head || 16), s);
      if (shape.both) arrowHead(ctx, p[0], p[1], shape.stroke, (shape.head || 16), s);
    }
    ctx.restore();
  }

  function wrapLines(ctx, text, maxWidth) {
    if (!text) return [];
    var words = String(text).split(/\s+/);
    var lines = [], current = '';
    for (var i = 0; i < words.length; i++) {
      var trial = current ? current + ' ' + words[i] : words[i];
      if (ctx.measureText(trial).width <= maxWidth || !current) {
        current = trial;
      } else {
        lines.push(current);
        current = words[i];
        if (lines.length >= 2) break;
      }
    }
    if (current && lines.length < 2) lines.push(current);
    return lines.slice(0, 2);
  }

  function paintLabel(ctx, label, palette, s, progress) {
    // progress 0..1 — pehle leader line badhti hai, phir naam ubharta hai.
    var p = progress == null ? 1 : progress;
    var line = Math.min(1, p / 0.6);
    var fade = Math.max(0, (p - 0.5) / 0.5);

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = palette.leader;
    ctx.lineWidth = Math.max(1.2, 1.8 * s);
    tracePath(ctx, label.leader, false, s, line >= 1 ? null : line);
    ctx.stroke();

    if (line >= 1) {
      var pts = label.leader;
      arrowHead(ctx, pts[pts.length - 1], pts[pts.length - 2], palette.leader, 13, s);
      ctx.fillStyle = palette.leader;
      ctx.beginPath();
      ctx.arc(label.target[0] * s, label.target[1] * s, 3.2 * s, 0, Math.PI * 2);
      ctx.fill();
    }

    if (fade > 0) {
      ctx.globalAlpha = fade;
      ctx.textAlign = label.align;
      ctx.textBaseline = 'top';
      ctx.fillStyle = palette.ink;
      // Lamba naam gutter me nahi samata — chhota karke fit karo, kaato mat.
      // (Wahi seedhi Python ke render.py me hai.)
      var sizes = [19, 17, 15, 13];
      for (var n = 0; n < sizes.length; n++) {
        ctx.font = '600 ' + Math.round(sizes[n] * s) + 'px "Segoe UI", system-ui, sans-serif';
        if (ctx.measureText(label.name).width <= label.box_w * s) break;
      }
      ctx.fillText(label.name, label.x * s, label.y * s);
      if (label.short) {
        ctx.fillStyle = palette.muted;
        ctx.font = Math.round(15 * s) + 'px "Segoe UI", system-ui, sans-serif';
        var lines = wrapLines(ctx, label.short, label.box_w * s);
        for (var i = 0; i < lines.length; i++) {
          ctx.fillText(lines[i], label.x * s, (label.y + 22 + i * 17) * s);
        }
      }
    }
    ctx.restore();
  }

  function paintBackground(ctx, spec, s, w, h) {
    var pal = spec.palette;
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, w, h);
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = pal.bg2;
    var m = 18 * s, r = 20 * s;
    ctx.beginPath();
    if (ctx.roundRect) {
      ctx.roundRect(m, m, w - 2 * m, h - 2 * m, r);
    } else {
      ctx.rect(m, m, w - 2 * m, h - 2 * m);
    }
    ctx.fill();
    ctx.restore();
  }

  function paintChrome(ctx, spec, s, w, h) {
    var pal = spec.palette;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (spec.title) {
      ctx.fillStyle = pal.ink;
      ctx.font = '700 ' + Math.round(34 * s) + 'px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(spec.title, w / 2, 46 * s);
    }
    if (spec.caption) {
      ctx.fillStyle = pal.muted;
      ctx.font = Math.round(17 * s) + 'px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(spec.caption, w / 2, h - 30 * s);
    }
    ctx.globalAlpha = 0.75;
    ctx.textAlign = 'right';
    ctx.fillStyle = pal.muted;
    ctx.font = '700 ' + Math.round(13 * s) + 'px "Segoe UI", system-ui, sans-serif';
    ctx.fillText('MAYA', w - 26 * s, 46 * s);
    ctx.restore();
  }

  // ── Controller ──────────────────────────────────────────────────────────

  function render(canvas, spec, opts) {
    opts = opts || {};
    if (!canvas || !spec || !spec.canvas) return null;

    var raf = 0;
    var stopped = false;
    var committed = document.createElement('canvas');
    var cctx = committed.getContext('2d');
    var ctx = canvas.getContext('2d');
    var s = 1, ox = 0, oy = 0, w = 0, h = 0;
    var geos = [];
    var plan = [];
    var totalShapeMs = 0;
    var started = 0;
    var committedUpto = 0;
    var animate = opts.animate !== false;
    var onDone = typeof opts.onDone === 'function' ? opts.onDone : null;

    function measure() {
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      var box = opts.box || canvas.parentElement || canvas;
      var cssW = Math.max(80, (box.clientWidth || spec.canvas.w));
      var cssH = Math.max(60, (box.clientHeight || spec.canvas.h));
      if (opts.fitHeight === false) cssH = cssW * spec.canvas.h / spec.canvas.w;
      s = Math.min(cssW / spec.canvas.w, cssH / spec.canvas.h);
      w = Math.round(spec.canvas.w * s * dpr);
      h = Math.round(spec.canvas.h * s * dpr);
      canvas.width = w;
      canvas.height = h;
      canvas.style.width = Math.round(spec.canvas.w * s) + 'px';
      canvas.style.height = Math.round(spec.canvas.h * s) + 'px';
      committed.width = w;
      committed.height = h;
      s = s * dpr;
      ox = spec.canvas.draw.x;
      oy = spec.canvas.draw.y;

      geos = (spec.shapes || []).map(function (shape) {
        if (shape.kind === 'text') {
          return { points: [], closed: false, len: 40 };
        }
        var geo = outlineOf(shape, ox, oy);
        geo.len = lengths(geo.points, geo.closed).total;
        return geo;
      });

      var totalLen = geos.reduce(function (a, g) { return a + Math.max(g.len, 20); }, 0) || 1;
      var budget = Math.max(SHAPE_MS, geos.length * MIN_SHAPE_MS * 0.45);
      plan = geos.map(function (g) {
        return Math.max(MIN_SHAPE_MS, budget * Math.max(g.len, 20) / totalLen);
      });
      totalShapeMs = plan.reduce(function (a, b) { return a + b; }, 0);
    }

    function commitShape(i) {
      paintShape(cctx, spec.shapes[i], geos[i], s, null);
    }

    // Poori tasveer, ek hi baar me — beech me bhi bulaya ja sakta hai (save,
    // window chhupna, resize). Committed layer ab sach me poori hai, isliye
    // `committedUpto` bhi wahi kehna chahiye: warna baad me koi frame chala to
    // wo pehle se chhapi shapes ko dobara chhapega.
    function paintStatic() {
      cctx.clearRect(0, 0, w, h);
      paintBackground(cctx, spec, s, w, h);
      for (var i = 0; i < (spec.shapes || []).length; i++) commitShape(i);
      for (var j = 0; j < (spec.labels || []).length; j++) {
        paintLabel(cctx, spec.labels[j], spec.palette, s, null);
      }
      paintChrome(cctx, spec, s, w, h);
      committedUpto = (spec.shapes || []).length;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(committed, 0, 0);
    }

    function frame(now) {
      if (stopped) return;
      var elapsed = now - started;

      var acc = 0, i = 0, drawing = -1, progress = 0;
      for (; i < plan.length; i++) {
        if (elapsed < acc + plan[i]) { drawing = i; progress = (elapsed - acc) / plan[i]; break; }
        acc += plan[i];
      }

      // Jo shapes poori ho chuki hain wo committed layer par ek hi baar chhapti
      // hain; har frame me sirf ek chalti hui shape dobara banti hai.
      var upto = drawing >= 0 ? drawing : (spec.shapes || []).length;
      while (committedUpto < upto) { commitShape(committedUpto); committedUpto++; }
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(committed, 0, 0);

      if (drawing >= 0) {
        paintShape(ctx, spec.shapes[drawing], geos[drawing], s, Math.max(0.02, progress));
        raf = requestAnimationFrame(frame);
        return;
      }

      var labels = spec.labels || [];
      if (labels.length) {
        var lElapsed = elapsed - totalShapeMs;
        var per = LABEL_MS / labels.length;
        var allDone = true;
        for (var k = 0; k < labels.length; k++) {
          var lp = (lElapsed - k * per * 0.75) / per;
          if (lp <= 0) { allDone = false; continue; }
          if (lp < 1) allDone = false;
          paintLabel(ctx, labels[k], spec.palette, s, Math.min(1, lp));
        }
        if (!allDone) {
          raf = requestAnimationFrame(frame);
          return;
        }
      }

      // Ho gaya — ab poori tasveer ek baar committed par, aur loop band.
      paintStatic();
      stopped = true;
      if (onDone) onDone();
    }

    function start() {
      measure();
      committedUpto = 0;
      cctx.clearRect(0, 0, w, h);
      paintBackground(cctx, spec, s, w, h);
      // Title/caption kabhi badalte nahi aur drawing box unse neeche shuru hota
      // hai — isliye ye committed layer ka hissa hain, har frame ka kharcha nahi.
      paintChrome(cctx, spec, s, w, h);
      if (!animate || document.hidden) {
        paintStatic();
        stopped = true;
        if (onDone) onDone();
        return;
      }
      stopped = false;
      started = performance.now();
      raf = requestAnimationFrame(frame);
    }

    function stop() {
      stopped = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    }

    function resize() {
      // Naye size par dobara animate karna dhyaan bhatkata hai — seedha poori.
      stop();
      measure();
      paintStatic();
    }

    start();

    return {
      stop: stop,
      resize: resize,
      redraw: paintStatic,
      toDataURL: function (type) { return canvas.toDataURL(type || 'image/png'); },
    };
  }

  // catmullRom/ellipsePoints bahar isliye hain ki inhe naapa ja sake:
  // scripts/check_hud_draw_surface.py inhe node me chala kar Python ke
  // maya_draw/render.py se milata hai. Do renderer ka hisaab ek hona chahiye,
  // aur "dono file me 6 likha hai" us baat ka sabot nahi hai.
  window.MayaDraw = {
    render: render,
    catmullRom: catmullRom,
    ellipsePoints: ellipsePoints,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = window.MayaDraw;
})();
