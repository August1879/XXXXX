/* Market Studio page - Maya's own chart, driven over one WebSocket.
 *
 * The contract is studio/protocol.py: Python pushes {id, cmd, args}; this page answers
 * EVERY command with {type:"ack", id, ok, at, error} carrying its own clock, so the
 * round trip is measured and never assumed. Bad arguments are an ack with ok:false and a
 * sentence, never an exception that kills the handler. It sends HELLO on connect,
 * `request` when the user (or set_timeframe) wants candles the page lacks, and `event`
 * frames when the page is touched (visible/hidden/closing/click).
 *
 * Charting is TradingView Lightweight Charts v5 (vendored; the footer carries the
 * attribution its licence requires). Drawings do NOT live in the library: they are a
 * list, painted on an overlay <canvas> over the chart from price/time each frame, so a
 * line can GROW and a zone can EXPAND and a barge-in can FREEZE them where they are.
 *
 * Frame budget (the rule from hud_electron/renderer/js/draw-engine.js - two cores were
 * lost to uncapped rAF loops once): ONE requestAnimationFrame loop, running ONLY while
 * something is animating, stopping the moment it is done; a static redraw (pan, zoom,
 * resize) is one frame; a hidden document draws nothing.
 *
 * Plain ES2019, no build step, no framework. Debug hook: window.__studio.
 */
(function () {
  'use strict';

  var CFG = window.MAYA_STUDIO || {};
  var LWC = window.LightweightCharts || null;

  function log() {
    var a = Array.prototype.slice.call(arguments); a.unshift('[studio]');
    try { console.log.apply(console, a); } catch (e) { /* no console */ }
  }
  function warn() {
    var a = Array.prototype.slice.call(arguments); a.unshift('[studio]');
    try { console.warn.apply(console, a); } catch (e) { /* no console */ }
  }

  var VIEWS = ['chart', 'news', 'lesson', 'compare', 'paper', 'journal', 'board',
               // the stage shows (stage.js, docs/reel_tools_plan.md)
               'steps', 'timeline', 'table', 'mindmap', 'graph', 'code', 'weather', 'quiz', 'notepad',
               'dashboard', 'annotate', 'card'];
  function stage() { return window.MayaStage || null; }
  var TFS = ['1m', '5m', '15m', '1h', '1d', '1w'];
  var MARKER_KINDS = ['arrow_up', 'arrow_down', 'circle', 'flag'];
  var CLR = {
    ink: '#e8f0fb', dim: '#93a6c2', faint: '#5d7091',
    accent: '#2f8fff', accentHi: '#6fb6ff', cyan: '#35d6ff',
    good: '#22c98a', warn: '#f5a524', bad: '#f4556a', violet: '#9b6cff',
    grid: 'rgba(90,140,210,0.08)', edge: 'rgba(90,140,210,0.16)'
  };
  var PALETTE = [CLR.accentHi, CLR.warn, CLR.violet, CLR.cyan, CLR.good, CLR.bad];
  var KIND_COLOR = { support: CLR.good, resistance: CLR.bad, level: CLR.accentHi };
  var CAPTION_MS = 6000;

  // ── state ─────────────────────────────────────────────────────────────────
  var S = {
    view: 'chart',
    symbol: String(CFG.symbol || ''),
    name: String(CFG.name || ''),
    venue: '',
    currency: '',
    tf: normTf(CFG.tf) || '1d',
    pendingTf: null,
    bars: {},            // tf -> candles ({t,o,h,l,c,v}), sorted by t
    candles: [],         // the shown set (== bars[tf])
    drawings: [],        // see addDrawing()
    pulses: [],
    indicators: {},      // name -> {pane, series:[...], label, color}
    status: {},          // provider, delay_label, market_state, mode, note, stale
    connected: false,
    acks: 0,
    frozen: false
  };
  var autoId = 0;

  function $(sel) { return document.querySelector(sel); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function normTf(tf) {
    var s = String(tf || '').trim().toLowerCase().replace(/\s+/g, '');
    if (!s) return null;
    var map = { '1min': '1m', '5min': '5m', '15min': '15m', '60m': '1h', '1hr': '1h', '1hour': '1h',
                'hourly': '1h', 'daily': '1d', 'd': '1d', '1day': '1d', 'weekly': '1w', 'w': '1w', '1wk': '1w' };
    s = map[s] || s;
    return TFS.indexOf(s) >= 0 ? s : null;
  }
  function tfLabel(tf) { return tf === '1d' ? '1D' : tf === '1w' ? '1W' : tf; }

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
  function idOf(args) {
    var id = args.id;
    if (id === undefined || id === null || id === '') { id = 'd' + (++autoId); }
    return String(id);
  }
  function ease(p) { return 1 - Math.pow(1 - p, 3); }                       // ease-out cubic
  function easeBack(p) { var c = 1.70158; return 1 + (c + 1) * Math.pow(p - 1, 3) + c * Math.pow(p - 1, 2); }

  // ── formatting ───────────────────────────────────────────────────────────
  function currencySymbol() {
    var c = (S.currency || '').toUpperCase();
    if (c === 'INR') return '₹';
    if (c === 'USD') return '$';
    if (c === 'EUR') return '€';
    if (c === 'GBP') return '£';
    return c ? c + ' ' : '';
  }
  function fmtNum(v, digits) {
    if (!isNum(v)) return '—';
    var d = digits === undefined ? ((Math.abs(v) > 0 && Math.abs(v) < 1) ? 4 : 2) : digits;
    try { return v.toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }); }
    catch (e) { return v.toFixed(d); }
  }
  function fmtPrice(v) { return currencySymbol() + fmtNum(v); }
  function fmtTime(t, withTime) {
    var d = new Date(t * 1000);
    var opts = withTime ? { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }
                        : { day: '2-digit', month: 'short', year: 'numeric' };
    try { return d.toLocaleString('en-IN', opts); } catch (e) { return d.toISOString(); }
  }
  function intraday() { return S.tf === '1m' || S.tf === '5m' || S.tf === '15m' || S.tf === '1h'; }
  function relTime(published) {
    var ms = null;
    if (isNum(published)) ms = published < 1e12 ? published * 1000 : published;
    else if (typeof published === 'string' && published) {
      var p = Date.parse(published);
      if (!isNaN(p)) ms = p;
      else if (/^\d+(\.\d+)?$/.test(published.trim())) { var n = Number(published); ms = n < 1e12 ? n * 1000 : n; }
    }
    if (ms === null) return published ? String(published) : '';
    var diff = Math.max(0, Date.now() - ms);
    var m = Math.round(diff / 60000);
    if (m < 1) return 'abhi';
    if (m < 60) return m + ' minute pehle';
    var h = Math.round(m / 60);
    if (h < 24) return h + ' ghante pehle';
    var dd = Math.round(h / 24);
    if (dd < 7) return dd + ' din pehle';
    return fmtTime(ms / 1000, false);
  }
  function venueOf(symbol) {
    var s = String(symbol || '');
    if (/\.NS$/i.test(s)) return 'NSE';
    if (/\.BO$/i.test(s)) return 'BSE';
    if (/^\^/.test(s)) return 'INDEX';
    if (/-USD$|-INR$/i.test(s)) return 'CRYPTO';
    if (/=X$/i.test(s)) return 'FOREX';
    if (/=F$/i.test(s)) return 'FUTURES';
    return '';
  }
  function marketLabel(state) {
    var s = String(state || '').toLowerCase();
    if (!s) return '';
    if (s === 'open' || s === 'regular') return 'bazaar khula hai';
    if (s === 'closed' || s === 'close') return 'bazaar band hai';
    if (s === 'pre' || s === 'premarket' || s === 'pre-market') return 'pre-market';
    if (s === 'post' || s === 'postmarket' || s === 'post-market') return 'post-market';
    return String(state);
  }

  // ── WebSocket ─────────────────────────────────────────────────────────────
  var ws = null, backoff = 1000, reconnectTimer = null, helloSent = false;

  function wsUrl() {
    return String(CFG.ws || '') + '?tab=' + encodeURIComponent(CFG.tab || '') +
      '&token=' + encodeURIComponent(CFG.token || '');
  }
  function send(obj) {
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch (e) { warn('send failed', e && e.message); return false; }
  }
  function setConn(on) {
    S.connected = !!on;
    document.body.setAttribute('data-conn', on ? 'on' : 'off');
  }
  function navTimes() {
    var n = null;
    try { n = performance.getEntriesByType('navigation')[0]; } catch (e) { /* older engine */ }
    if (!n) return { dom_ms: null, load_ms: null };
    return { dom_ms: Math.round(n.domContentLoadedEventEnd), load_ms: Math.round(n.loadEventEnd) };
  }
  function sendHello() {
    helloSent = true;
    send({ type: 'hello', tab: String(CFG.tab || ''), view: S.view, symbol: S.symbol,
           at: performance.now(), nav: navTimes() });
  }
  function whenLoaded(fn) {
    if (document.readyState === 'complete') fn();
    else window.addEventListener('load', fn, { once: true });
  }
  function connect() {
    if (!CFG.ws) { warn('no ws url in MAYA_STUDIO; page runs unattached'); return; }
    var sock;
    try { sock = new WebSocket(wsUrl()); } catch (e) { warn('WebSocket ctor failed', e && e.message); scheduleReconnect(); return; }
    ws = sock;
    sock.onopen = function () {
      if (ws !== sock) return;
      backoff = 1000; setConn(true);
      log('connected', CFG.ws);
      whenLoaded(function () { if (ws === sock) sendHello(); });
    };
    sock.onmessage = function (ev) { onFrame(ev.data); };
    sock.onclose = function (ev) {
      if (ws !== sock) return;
      ws = null; setConn(false);
      // 4403 = not allowed (this tab's token belongs to an older Maya process), 4400 =
      // no tab id: neither changes with a retry, and a tab left open re-dialled every
      // backoff for an hour (160 rejects in one live run). Stop, say so, stay readable.
      if (ev && (ev.code === 4403 || ev.code === 4400)) {
        log('socket refused', ev.code, '- not reconnecting');
        try { S.status.note = 'ye tab purani session ka hai - band kar do'; renderStatus(); } catch (e) { /* no strip */ }
        return;
      }
      log('socket closed', ev && ev.code, '- reconnecting in', backoff, 'ms');
      scheduleReconnect();
    };
    sock.onerror = function () { /* the close that follows carries the retry */ };
  }
  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(function () { reconnectTimer = null; connect(); }, backoff);
    backoff = Math.min(backoff * 2, 30000);
  }
  function sendEvent(name, extra) {
    var f = { type: 'event', name: name, at: performance.now() };
    if (extra) { for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) f[k] = extra[k]; }
    send(f);
  }
  function requestCandles(tf) {
    S.pendingTf = tf;
    renderTfs();
    send({ type: 'request', what: 'candles', tf: tf, symbol: S.symbol, at: performance.now() });
  }

  function onFrame(text) {
    var f;
    try { f = JSON.parse(text); } catch (e) { warn('bad frame', String(text).slice(0, 80)); return; }
    if (!f || typeof f !== 'object' || f.cmd === undefined) return;
    var res = exec(f.cmd, f.args);
    S.acks += 1;
    send({ type: 'ack', id: (f.id === undefined ? null : f.id), ok: res.ok, at: performance.now(),
           error: res.ok ? null : res.error });
  }
  function exec(cmd, args) {
    var h = Object.prototype.hasOwnProperty.call(HANDLERS, cmd) ? HANDLERS[cmd] : null;
    if (!h && stage() && stage().handles(cmd)) return stage().exec(cmd, args);   // stage_* / quiz_* / note_*
    if (!h) return { ok: false, error: 'unknown command: ' + String(cmd) };
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    try { h(args); return { ok: true }; }
    catch (e) {
      var msg = (e && e.message) ? e.message : String(e);
      warn(cmd, 'refused:', msg);
      return { ok: false, error: String(cmd) + ': ' + msg };
    }
  }

  // ── chart ────────────────────────────────────────────────────────────────
  var chart = null, priceSeries = null, volSeries = null;
  var host = null, overlay = null, ctx = null, ohlcEl = null;
  var overlayW = 0, overlayH = 0;

  function baseChartOptions(extra) {
    var o = {
      autoSize: true,
      layout: {
        background: { type: LWC.ColorType.Solid, color: 'rgba(0,0,0,0)' },
        textColor: CLR.dim, fontFamily: 'Inter, "Segoe UI", system-ui, sans-serif', fontSize: 11,
        attributionLogo: false,
        panes: { separatorColor: CLR.edge, separatorHoverColor: 'rgba(111,182,255,0.25)', enableResize: false }
      },
      grid: { vertLines: { color: CLR.grid }, horzLines: { color: CLR.grid } },
      crosshair: { mode: LWC.CrosshairMode.Normal,
                   vertLine: { color: 'rgba(111,182,255,0.4)', labelBackgroundColor: '#1d6fd6' },
                   horzLine: { color: 'rgba(111,182,255,0.4)', labelBackgroundColor: '#1d6fd6' } },
      rightPriceScale: { borderColor: CLR.edge },
      timeScale: { borderColor: CLR.edge, timeVisible: true, secondsVisible: false, rightOffset: 4,
                   tickMarkFormatter: tickMark },
      localization: { locale: 'en-IN', timeFormatter: function (t) { return fmtTime(t, true); } },
      handleScale: true, handleScroll: true
    };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) o[k] = extra[k];
    return o;
  }
  // axis labels in the viewer's own clock (the library formats UTC by default and `t`
  // must stay the raw unix second the wire sent, so the shift is in the FORMATTER)
  function tickMark(t, type) {
    var d = new Date(t * 1000);
    try {
      if (type === 0) return String(d.getFullYear());
      if (type === 1) return d.toLocaleString('en-IN', { month: 'short' });
      if (type === 2) return String(d.getDate());
      var hh = d.getHours(), mm = d.getMinutes();
      return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
    } catch (e) { return String(t); }
  }
  function candleSeriesOptions() {
    return { upColor: CLR.good, downColor: CLR.bad, borderVisible: false,
             wickUpColor: CLR.good, wickDownColor: CLR.bad,
             priceLineColor: 'rgba(111,182,255,0.5)', priceLineWidth: 1 };
  }
  function initChart() {
    host = $('#chartHost'); overlay = $('#overlay'); ohlcEl = $('#ohlc');
    if (!LWC) { warn('Lightweight Charts missing - chart disabled'); return; }
    chart = LWC.createChart($('#chartMain'), baseChartOptions());
    priceSeries = chart.addSeries(LWC.CandlestickSeries, candleSeriesOptions());
    volSeries = chart.addSeries(LWC.HistogramSeries, {
      priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false
    });
    volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    priceSeries.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.24 } });
    chart.timeScale().subscribeVisibleLogicalRangeChange(function () { requestRedraw(); });
    chart.subscribeCrosshairMove(onCrosshair);
    ctx = overlay.getContext('2d');
    if (window.ResizeObserver) {
      new ResizeObserver(function () { sizeOverlay(); refitIfSparse(); requestRedraw(); }).observe(host);
    } else {
      window.addEventListener('resize', function () { sizeOverlay(); refitIfSparse(); requestRedraw(); });
    }
    sizeOverlay();
  }
  function sizeOverlay() {
    if (!overlay || !host) return;
    var r = host.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    overlayW = Math.max(0, Math.round(r.width)); overlayH = Math.max(0, Math.round(r.height));
    overlay.width = Math.round(overlayW * dpr); overlay.height = Math.round(overlayH * dpr);
    overlay.style.width = overlayW + 'px'; overlay.style.height = overlayH + 'px';
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function onCrosshair(param) {
    if (!ohlcEl) return;
    var d = null;
    if (param && param.time !== undefined && param.seriesData && priceSeries) d = param.seriesData.get(priceSeries) || null;
    renderOhlc(d);
  }
  function renderOhlc(d) {
    if (!ohlcEl) return;
    if (!d) {
      var last = S.candles.length ? S.candles[S.candles.length - 1] : null;
      d = last ? { open: last.o, high: last.h, low: last.l, close: last.c } : null;
    }
    if (!d) { ohlcEl.textContent = ''; return; }
    ohlcEl.innerHTML = '';
    [['O', d.open], ['H', d.high], ['L', d.low], ['C', d.close]].forEach(function (p) {
      var b = el('b', null, fmtNum(p[1]));
      ohlcEl.appendChild(document.createTextNode(p[0] + ' '));
      ohlcEl.appendChild(b);
      ohlcEl.appendChild(document.createTextNode('  '));
    });
  }

  function cleanCandles(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (!c || typeof c !== 'object') continue;
      var t = Number(c.t), o = Number(c.o), h = Number(c.h), l = Number(c.l), cl = Number(c.c);
      if (![t, o, h, l, cl].every(isFinite)) continue;
      var v = Number(c.v);
      out.push({ t: Math.round(t), o: o, h: h, l: l, c: cl, v: isFinite(v) ? v : null });
    }
    out.sort(function (a, b) { return a.t - b.t; });
    var dedup = [];
    for (var j = 0; j < out.length; j++) {
      if (dedup.length && dedup[dedup.length - 1].t === out[j].t) dedup[dedup.length - 1] = out[j];
      else dedup.push(out[j]);
    }
    return dedup;
  }
  function toSeriesData(candles) {
    var price = [], vol = [];
    for (var i = 0; i < candles.length; i++) {
      var c = candles[i];
      price.push({ time: c.t, open: c.o, high: c.h, low: c.l, close: c.c });
      if (c.v !== null) vol.push({ time: c.t, value: c.v, color: c.c >= c.o ? 'rgba(34,201,138,0.35)' : 'rgba(244,85,106,0.35)' });
    }
    return { price: price, vol: vol };
  }
  function showCandles(tf, candles, fit) {
    S.tf = tf; S.candles = candles; S.pendingTf = null;
    if (priceSeries) {
      var d = toSeriesData(candles);
      priceSeries.setData(d.price);
      volSeries.setData(d.vol);
      if (fit !== false) fitSoon();
    }
    renderTfs(); renderPrice(); renderOhlc(null); requestRedraw();
  }
  // ── fitting the bars to the box, whatever the box was doing ─────────────
  // `autoSize` sizes the chart through a ResizeObserver, i.e. a frame LATER than
  // createChart — and in a tab Chrome opened in the background (the extension's
  // wake page took focus for a moment) no frame runs at all. A fitContent() taken
  // at that moment fits 500 bars into a 0-px chart: barSpacing at its minimum,
  // and when the box grows the bars sit in a 250-px strip at the right edge with
  // empty space to the left (Hunter's screenshot, 2026-10-01 02:57). So: fit now,
  // fit again on the next frames, and re-fit whenever the box resizes or the tab
  // becomes visible while the visible range is far wider than the data.
  var fitTries = 0;
  function fitSoon() {
    S.needsFit = true; fitTries = 0;
    fitIfNeeded();
    requestAnimationFrame(fitIfNeeded);
    setTimeout(fitIfNeeded, 120);
    setTimeout(fitIfNeeded, 600);
  }
  function visibleBars() {
    try { var r = chart.timeScale().getVisibleLogicalRange(); return r ? (r.to - r.from) : null; } catch (e) { return null; }
  }
  function sparse() {
    // true when the visible range is far wider than the data: empty space beside the bars
    var n = S.candles.length, vb = visibleBars();
    return !!(n && vb !== null && vb > n * 1.35 + 8);
  }
  function fitIfNeeded() {
    if (!S.needsFit || !chart || !S.candles.length) return;
    var w = host ? host.clientWidth : 0;
    if (w < 80 || document.hidden) { if (++fitTries < 40) setTimeout(fitIfNeeded, 150); return; }
    try { chart.timeScale().fitContent(); } catch (e) { /* retry below */ }
    if (!sparse()) { S.needsFit = false; return; }
    if (++fitTries < 40) setTimeout(fitIfNeeded, 150);
  }
  function refitIfSparse() {
    if (!chart || !S.candles.length || document.hidden) return;
    if (S.needsFit) { fitIfNeeded(); return; }
    if (sparse()) { try { chart.timeScale().fitContent(); } catch (e) { /* gone */ } }
  }
  function idxOfTime(t) {
    // nearest bar by open time (binary search); -1 with no candles
    var c = S.candles, n = c.length;
    if (!n) return -1;
    var lo = 0, hi = n - 1;
    if (t <= c[0].t) return 0;
    if (t >= c[n - 1].t) return n - 1;
    while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (c[mid].t <= t) lo = mid; else hi = mid; }
    return (t - c[lo].t) <= (c[hi].t - t) ? lo : hi;
  }
  function xOfIdx(i) {
    if (!chart || i < 0) return null;
    var x = chart.timeScale().logicalToCoordinate(i);
    return (x === null || x === undefined || !isFinite(x)) ? null : x;
  }
  function yOfPrice(p) {
    if (!priceSeries) return null;
    var y = priceSeries.priceToCoordinate(p);
    return (y === null || y === undefined || !isFinite(y)) ? null : y;
  }
  function barSpacing() {
    try { var o = chart.timeScale().options(); if (o && isNum(o.barSpacing)) return o.barSpacing; } catch (e) { /* fall through */ }
    return 6;
  }
  function paneRect() {
    // the main pane's box inside the overlay: everything but the right price axis and the panes below
    var w = overlayW, h = overlayH;
    try { var ps = chart.priceScale('right').width(); if (isNum(ps)) w = overlayW - ps; } catch (e) { /* keep */ }
    try { var p0 = chart.panes()[0]; if (p0 && p0.getHeight) { var ph = p0.getHeight(); if (isNum(ph) && ph > 0) h = ph; } } catch (e2) { /* keep */ }
    return { w: Math.max(0, w), h: Math.max(0, h) };
  }
  function firstTouchIdx(price) {
    for (var i = 0; i < S.candles.length; i++) { var c = S.candles[i]; if (c.l <= price && price <= c.h) return i; }
    return 0;
  }

  // ── the top strip ─────────────────────────────────────────────────────────
  function renderSymbol() {
    $('#symName').textContent = S.name || S.symbol || ' ';
    $('#symCode').textContent = S.symbol || '';
    $('#symVenue').textContent = S.venue || venueOf(S.symbol);
    $('#symPill').title = [S.name, S.symbol, S.venue || venueOf(S.symbol)].filter(Boolean).join(' · ');
    document.title = (S.name || S.symbol || 'Market') + ' · Maya Studio';
  }
  function renderPrice() {
    var pill = $('#pricePill'), n = S.candles.length;
    if (!n) { $('#priceLast').textContent = '—'; $('#priceChg').textContent = ''; pill.setAttribute('data-dir', 'flat'); return; }
    var last = S.candles[n - 1].c, prev = n > 1 ? S.candles[n - 2].c : S.candles[n - 1].o;
    var chg = last - prev, pct = prev ? (chg / prev) * 100 : 0;
    $('#priceLast').textContent = fmtPrice(last);
    $('#priceChg').textContent = (chg >= 0 ? '+' : '−') + fmtNum(Math.abs(chg)) + ' (' + (chg >= 0 ? '+' : '−') + Math.abs(pct).toFixed(2) + '%)';
    pill.setAttribute('data-dir', chg > 0 ? 'up' : (chg < 0 ? 'down' : 'flat'));
  }
  function renderTfs() {
    var btns = document.querySelectorAll('.s-tf');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i], tf = b.getAttribute('data-tf');
      b.classList.toggle('is-on', tf === S.tf);
      b.classList.toggle('is-pending', tf === S.pendingTf && tf !== S.tf);
      b.setAttribute('aria-selected', tf === S.tf ? 'true' : 'false');
    }
  }
  function renderChips() {
    var box = $('#chips'); box.innerHTML = '';
    Object.keys(S.indicators).forEach(function (name) {
      var ind = S.indicators[name];
      var chip = el('span', 's-chip'); chip.setAttribute('data-indicator', name); chip.style.color = ind.color;
      chip.appendChild(el('span', 's-chip-dot'));
      chip.appendChild(el('span', null, ind.label));
      var x = el('span', 's-chip-x', '×'); x.title = 'hide';
      x.addEventListener('click', function () {
        exec('hide_indicator', { name: name });
        sendEvent('click', { target: 'indicator_hide', indicator: name });
      });
      chip.appendChild(x);
      box.appendChild(chip);
    });
  }
  function renderStatus() {
    var st = S.status, parts = [];
    if (st.provider) parts.push(String(st.provider));
    if (st.delay_label) parts.push(String(st.delay_label));
    var ml = marketLabel(st.market_state); if (ml) parts.push(ml);
    if (st.stale) parts.push('purana data');
    var pill = $('#statusPill');
    $('#statusText').textContent = parts.length ? parts.join(' · ') : '—';
    pill.title = st.note ? String(st.note) : '';
    var ms = String(st.market_state || '').toLowerCase();
    pill.setAttribute('data-tone', st.stale ? 'warn' : (ms === 'open' || ms === 'regular') ? 'good' : '');
    var mode = $('#modePill');
    if (st.mode === 'market') mode.removeAttribute('hidden'); else mode.setAttribute('hidden', '');
    var tag = $('#staleTag');
    if (st.stale) tag.removeAttribute('hidden'); else tag.setAttribute('hidden', '');
    if (host) host.classList.toggle('is-stale', !!st.stale);
  }
  var captionTimer = null;
  function showCaption(text) {
    var cap = $('#caption'), t = $('#captionText');
    if (captionTimer) { clearTimeout(captionTimer); captionTimer = null; }
    t.textContent = text || '';
    if (!text) { cap.classList.remove('is-on'); return; }
    cap.classList.add('is-on');
    captionTimer = setTimeout(function () { cap.classList.remove('is-on'); captionTimer = null; }, CAPTION_MS);
  }

  // ── drawings + the animation loop ────────────────────────────────────────
  function progressOf(d, now) {
    if (d.done) return 1;
    if (!d.animMs) return 1;
    var e = d.elapsed + (d.startedAt !== null ? now - d.startedAt : 0);
    return clamp(e / d.animMs, 0, 1);
  }
  function addDrawing(d) {
    var now = performance.now();
    d.elapsed = 0; d.done = d.animMs <= 0; d.startedAt = d.done ? null : now;
    for (var i = S.drawings.length - 1; i >= 0; i--) if (S.drawings[i].id === d.id) S.drawings.splice(i, 1);
    S.drawings.push(d);
    startLoop();
  }
  function findDrawing(id) {
    for (var i = 0; i < S.drawings.length; i++) if (S.drawings[i].id === id) return S.drawings[i];
    return null;
  }
  function anyRunning(now) {
    var i;
    for (i = 0; i < S.drawings.length; i++) { var d = S.drawings[i]; if (!d.done && d.startedAt !== null && progressOf(d, now) < 1) return true; }
    for (i = 0; i < S.pulses.length; i++) if (S.pulses[i].startedAt !== null) return true;
    if (stage() && stage().animating()) return true;
    return false;
  }
  var raf = 0, loopRunning = false, needsDraw = false;
  function requestRedraw() { needsDraw = true; startLoop(); }
  function startLoop() {
    if (loopRunning || document.hidden) return;
    loopRunning = true;
    raf = requestAnimationFrame(tick);
  }
  function tick(now) {
    raf = 0;
    if (document.hidden) { loopRunning = false; return; }     // draws nothing; visibilitychange restarts it
    var running = advance(now);
    if (stage() && stage().tick(now)) running = true;         // the stage's tweens ride the SAME loop
    drawOverlay(now);
    needsDraw = false;
    S.animating = running;
    if (running) raf = requestAnimationFrame(tick);
    else loopRunning = false;
  }
  function advance(now) {
    var running = false, i;
    for (i = 0; i < S.drawings.length; i++) {
      var d = S.drawings[i];
      if (d.done || d.startedAt === null) continue;
      if (progressOf(d, now) >= 1) { d.done = true; d.startedAt = null; d.elapsed = d.animMs; }
      else running = true;
    }
    for (i = S.pulses.length - 1; i >= 0; i--) {
      var p = S.pulses[i];
      if (p.startedAt === null) continue;                     // frozen
      var e = p.elapsed + (now - p.startedAt);
      if (e >= p.ms + p.fadeMs) S.pulses.splice(i, 1); else running = true;
    }
    return running;
  }
  function freezeAll() {
    var now = performance.now(), i;
    for (i = 0; i < S.drawings.length; i++) {
      var d = S.drawings[i];
      if (!d.done && d.startedAt !== null) { d.elapsed += now - d.startedAt; d.startedAt = null; }
    }
    for (i = 0; i < S.pulses.length; i++) {
      var p = S.pulses[i];
      if (p.startedAt !== null) { p.elapsed += now - p.startedAt; p.startedAt = null; }
    }
    if (stage()) stage().freeze();
    S.frozen = true;
  }
  function resumeAll() {
    var now = performance.now(), i;
    for (i = 0; i < S.drawings.length; i++) { var d = S.drawings[i]; if (!d.done && d.startedAt === null) d.startedAt = now; }
    for (i = 0; i < S.pulses.length; i++) { var p = S.pulses[i]; if (p.startedAt === null) p.startedAt = now; }
    S.frozen = false;
    if (stage()) stage().resume();
    startLoop();
  }

  function drawOverlay(now) {
    if (!ctx || !chart) return;
    ctx.clearRect(0, 0, overlayW, overlayH);
    if (!S.candles.length || S.view !== 'chart') return;
    var pr = paneRect();
    if (pr.w <= 0 || pr.h <= 0) return;
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, pr.w, pr.h); ctx.clip();
    var reel = document.body.classList.contains('reel');
    var lw = reel ? 2.5 : 1.5, fs = reel ? 15 : 11;
    ctx.font = '600 ' + fs + 'px Inter, "Segoe UI", system-ui, sans-serif';
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    var i;
    for (i = 0; i < S.pulses.length; i++) drawPulse(S.pulses[i], now, pr);
    for (i = 0; i < S.drawings.length; i++) {
      var d = S.drawings[i], p = progressOf(d, now);
      if (d.kind === 'zone') drawZone(d, p, pr, lw, fs);
    }
    for (i = 0; i < S.drawings.length; i++) {
      var d2 = S.drawings[i], p2 = progressOf(d2, now);
      if (d2.kind === 'hline') drawHline(d2, p2, pr, lw, fs);
      else if (d2.kind === 'trendline') drawTrendline(d2, p2, pr, lw, fs);
      else if (d2.kind === 'marker') drawMarker(d2, p2, pr, lw, fs);
      else if (d2.kind === 'callout') drawCallout(d2, p2, pr, lw, fs);
    }
    ctx.restore();
  }
  function labelBox(text, x, y, color, align, fs) {
    var padX = fs * 0.6, h = fs * 1.7;
    var w = ctx.measureText(text).width + padX * 2;
    var bx = align === 'right' ? x - w : x;
    ctx.save();
    ctx.fillStyle = 'rgba(6,10,20,0.88)'; ctx.strokeStyle = color; ctx.lineWidth = 1;
    roundRect(bx, y - h / 2, w, h, 5); ctx.fill(); ctx.stroke();
    ctx.fillStyle = color; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    ctx.fillText(text, bx + padX, y + 0.5);
    ctx.restore();
  }
  function roundRect(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y); ctx.closePath();
  }
  function drawHline(d, p, pr, lw, fs) {
    var y = yOfPrice(d.price); if (y === null) return;
    var x0 = xOfIdx(d.touchIdx); x0 = x0 === null ? 0 : clamp(x0, 0, pr.w);
    var x1 = x0 + (pr.w - x0) * ease(p);
    ctx.save();
    ctx.strokeStyle = d.color; ctx.lineWidth = lw; ctx.globalAlpha = 0.95;
    ctx.shadowColor = d.color; ctx.shadowBlur = 8;
    ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
    ctx.restore();
    if (p > 0.55) {
      ctx.save(); ctx.globalAlpha = clamp((p - 0.55) / 0.3, 0, 1);
      var text = (d.label ? d.label + '  ' : '') + fmtNum(d.price);
      labelBox(text, Math.min(x1, pr.w) - 6, y - fs * 1.1, d.color, 'right', fs);
      ctx.restore();
    }
  }
  function drawTrendline(d, p, pr, lw, fs) {
    var x1 = xOfIdx(d.idx1), x2 = xOfIdx(d.idx2), y1 = yOfPrice(d.p1), y2 = yOfPrice(d.p2);
    if (x1 === null || x2 === null || y1 === null || y2 === null) return;
    var e = ease(p), xe = x1 + (x2 - x1) * e, ye = y1 + (y2 - y1) * e;
    ctx.save();
    ctx.strokeStyle = d.color; ctx.lineWidth = lw; ctx.shadowColor = d.color; ctx.shadowBlur = 8;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(xe, ye); ctx.stroke();
    ctx.fillStyle = d.color;
    ctx.beginPath(); ctx.arc(x1, y1, lw + 1, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(xe, ye, lw + 1, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    if (d.label && p > 0.6) {
      ctx.save(); ctx.globalAlpha = clamp((p - 0.6) / 0.3, 0, 1);
      labelBox(d.label, xe + 8, ye, d.color, (xe > pr.w - 120) ? 'right' : 'left', fs);
      ctx.restore();
    }
  }
  function drawZone(d, p, pr, lw, fs) {
    var yLo = yOfPrice(d.pLo), yHi = yOfPrice(d.pHi);
    if (yLo === null || yHi === null) return;
    var xa = d.idxFrom >= 0 ? xOfIdx(d.idxFrom) : 0, xb = d.idxTo >= 0 ? xOfIdx(d.idxTo) : pr.w;
    if (xa === null) xa = 0; if (xb === null) xb = pr.w;
    xa = clamp(xa, 0, pr.w); xb = clamp(xb, 0, pr.w);
    if (xb < xa) { var tmp = xa; xa = xb; xb = tmp; }
    var cy = (yLo + yHi) / 2, half = Math.abs(yLo - yHi) / 2 * ease(p);
    ctx.save();
    ctx.globalAlpha = 0.16 + 0.1 * p;
    ctx.fillStyle = d.color; ctx.fillRect(xa, cy - half, xb - xa, half * 2);
    ctx.globalAlpha = 0.9 * p; ctx.strokeStyle = d.color; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(xa, cy - half); ctx.lineTo(xb, cy - half); ctx.moveTo(xa, cy + half); ctx.lineTo(xb, cy + half); ctx.stroke();
    ctx.restore();
    if (p > 0.5) {
      ctx.save(); ctx.globalAlpha = clamp((p - 0.5) / 0.3, 0, 1);
      var text = (d.label ? d.label + '  ' : '') + fmtNum(d.pLo) + ' – ' + fmtNum(d.pHi);
      labelBox(text, xa + 8, cy - half - fs * 1.1, d.color, 'left', fs);
      ctx.restore();
    }
  }
  function drawMarker(d, p, pr, lw, fs) {
    var x = xOfIdx(d.idx); if (x === null) return;
    var c = S.candles[d.idx]; if (!c) return;
    var s = easeBack(p), r = (fs * 0.75) * s;
    var y, dir;
    if (d.mkind === 'arrow_up') { y = yOfPrice(c.l); dir = 1; }
    else if (d.mkind === 'arrow_down') { y = yOfPrice(c.h); dir = -1; }
    else if (d.mkind === 'flag') { y = yOfPrice(c.h); dir = -1; }
    else { y = yOfPrice(c.c); dir = 0; }
    if (y === null) return;
    ctx.save();
    ctx.globalAlpha = clamp(p * 1.5, 0, 1);
    ctx.fillStyle = d.color; ctx.strokeStyle = d.color; ctx.lineWidth = lw; ctx.shadowColor = d.color; ctx.shadowBlur = 10 * s;
    var gap = fs * 0.8;
    if (d.mkind === 'arrow_up' || d.mkind === 'arrow_down') {
      var tip = y + dir * gap, base = tip + dir * r * 1.6;
      ctx.beginPath(); ctx.moveTo(x, tip); ctx.lineTo(x - r, base); ctx.lineTo(x + r, base); ctx.closePath(); ctx.fill();
      if (d.text) { ctx.textAlign = 'center'; ctx.textBaseline = dir > 0 ? 'top' : 'bottom'; ctx.fillText(d.text, x, base + dir * 4); }
    } else if (d.mkind === 'flag') {
      var top = y - gap - r * 2.2;
      ctx.beginPath(); ctx.moveTo(x, y - gap); ctx.lineTo(x, top); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x + r * 1.8, top + r * 0.6); ctx.lineTo(x, top + r * 1.2); ctx.closePath(); ctx.fill();
      if (d.text) { ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillText(d.text, x + r * 2.2, top + r * 1.2); }
    } else {
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.globalAlpha = 0.35 * p; ctx.fill();
      ctx.globalAlpha = clamp(p * 1.5, 0, 1); ctx.stroke();
      if (d.text) { ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.fillText(d.text, x, y - r - 4); }
    }
    ctx.restore();
  }
  function drawCallout(d, p, pr, lw, fs) {
    var x = xOfIdx(d.idx), y = yOfPrice(d.price);
    if (x === null || y === null) return;
    var s = easeBack(p);
    var padX = fs * 0.7, lineH = fs * 1.35, lines = wrapText(d.text, fs * 18);
    var w = 0; lines.forEach(function (l) { w = Math.max(w, ctx.measureText(l).width); }); w += padX * 2;
    var h = lines.length * lineH + fs * 0.8;
    var left = x + fs * 1.6, top = y - h - fs * 1.2;
    if (left + w > pr.w - 4) left = x - w - fs * 1.6;
    if (top < 4) top = y + fs * 1.2;
    var ax = left < x ? left + w : left, ay = top < y ? top + h : top;
    ctx.save();
    ctx.globalAlpha = clamp(p * 1.4, 0, 1);
    ctx.translate(x, y); ctx.scale(s, s); ctx.translate(-x, -y);
    ctx.strokeStyle = d.color; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(ax, ay); ctx.stroke();
    ctx.fillStyle = d.color; ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(6,10,20,0.92)'; ctx.shadowColor = d.color; ctx.shadowBlur = 12;
    roundRect(left, top, w, h, 7); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke();
    ctx.fillStyle = CLR.ink; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    lines.forEach(function (l, i) { ctx.fillText(l, left + padX, top + fs * 0.4 + i * lineH); });
    ctx.restore();
  }
  function wrapText(text, maxW) {
    var words = String(text).split(/\s+/), lines = [], cur = '';
    words.forEach(function (wd) {
      var t = cur ? cur + ' ' + wd : wd;
      if (ctx.measureText(t).width > maxW && cur) { lines.push(cur); cur = wd; } else cur = t;
    });
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }
  function drawPulse(pu, now, pr) {
    var e = pu.elapsed + (pu.startedAt !== null ? now - pu.startedAt : 0);
    var a = e <= pu.ms ? 1 : clamp(1 - (e - pu.ms) / pu.fadeMs, 0, 1);
    var xa = xOfIdx(pu.idxFrom), xb = xOfIdx(pu.idxTo);
    if (xa === null || xb === null) return;
    var half = barSpacing() / 2 + 2;
    var x0 = Math.min(xa, xb) - half, x1 = Math.max(xa, xb) + half;
    var breathe = 0.75 + 0.25 * Math.sin(e / 160);
    ctx.save();
    ctx.globalAlpha = 0.22 * a * breathe;
    ctx.fillStyle = CLR.cyan; ctx.shadowColor = CLR.cyan; ctx.shadowBlur = 24;
    ctx.fillRect(x0, 0, x1 - x0, pr.h);
    ctx.globalAlpha = 0.9 * a; ctx.strokeStyle = CLR.cyan; ctx.lineWidth = 1.5;
    ctx.strokeRect(x0 + 0.5, 0.5, x1 - x0 - 1, pr.h - 1);
    ctx.restore();
  }

  // ── indicators ───────────────────────────────────────────────────────────
  function toLinePoints(list, key) {
    if (!Array.isArray(list)) throw new Error('series.' + key + ' must be a list of {t,v}');
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var p = list[i]; if (!p || typeof p !== 'object') continue;
      var t = Number(p.t); if (!isFinite(t)) continue;
      var v = (p.v === null || p.v === undefined) ? null : Number(p.v);
      out.push({ t: Math.round(t), v: (v === null || !isFinite(v)) ? null : v });
    }
    out.sort(function (a, b) { return a.t - b.t; });
    var dedup = [];
    for (var j = 0; j < out.length; j++) {
      if (dedup.length && dedup[dedup.length - 1].t === out[j].t) dedup[dedup.length - 1] = out[j]; else dedup.push(out[j]);
    }
    return dedup;
  }
  function pickColor(explicit, key, i) {
    if (explicit) return String(explicit);
    var k = String(key).toLowerCase();
    if (k === 'signal') return CLR.warn;
    if (k === 'upper' || k === 'lower') return CLR.violet;
    if (k === 'mid' || k === 'middle' || k === 'basis') return CLR.accentHi;
    return PALETTE[i % PALETTE.length];
  }
  function indicatorLabel(args, name) {
    if (args.label) return String(args.label);
    var ps = args.params;
    if (ps && typeof ps === 'object') {
      var vals = Object.keys(ps).map(function (k) { return ps[k]; }).filter(function (v) { return v !== null && v !== undefined && v !== ''; });
      if (vals.length) return name.toUpperCase() + ' ' + vals.join('/');
    }
    return name.toUpperCase();
  }
  function showIndicator(args) {
    if (!chart) throw new Error('chart unavailable');
    var name = str(args, 'name');
    var pane = String(args.pane || 'main').toLowerCase();
    if (pane !== 'main' && pane !== 'sub') throw new Error('pane must be "main" or "sub"');
    var raw = args.series, parts = [];
    if (Array.isArray(raw)) parts.push({ key: name, pts: toLinePoints(raw, name) });
    else if (raw && typeof raw === 'object') {
      Object.keys(raw).forEach(function (k) { parts.push({ key: k, pts: toLinePoints(raw[k], k) }); });
    }
    if (!parts.length) throw new Error('series required (a list of {t,v} or an object of lists)');
    if (S.indicators[name]) removeIndicator(name);
    var paneIndex = 0;
    if (pane === 'sub') paneIndex = chart.panes().length;
    var made = [], color = pickColor(args.color, parts[0].key, Object.keys(S.indicators).length);
    parts.forEach(function (part, i) {
      var isHist = /hist/i.test(part.key);
      var c = i === 0 ? color : pickColor(null, part.key, Object.keys(S.indicators).length + i);
      var s;
      if (isHist) {
        s = chart.addSeries(LWC.HistogramSeries, { color: c, base: 0, lastValueVisible: false, priceLineVisible: false }, paneIndex);
        s.setData(part.pts.map(function (p) {
          return p.v === null ? { time: p.t } : { time: p.t, value: p.v, color: p.v >= 0 ? 'rgba(34,201,138,0.7)' : 'rgba(244,85,106,0.7)' };
        }));
      } else {
        s = chart.addSeries(LWC.LineSeries, { color: c, lineWidth: 2, lastValueVisible: false, priceLineVisible: false,
                                              crosshairMarkerVisible: false }, paneIndex);
        s.setData(part.pts.map(function (p) { return p.v === null ? { time: p.t } : { time: p.t, value: p.v }; }));
      }
      made.push(s);
    });
    var label = indicatorLabel(args, name);
    if (pane === 'sub') {
      try {
        var pn = chart.panes()[paneIndex];
        if (pn && pn.setHeight) pn.setHeight(document.body.classList.contains('reel') ? 150 : 110);
        if (LWC.createTextWatermark && pn) {
          LWC.createTextWatermark(pn, { horzAlign: 'left', vertAlign: 'top',
            lines: [{ text: label, color: 'rgba(147,166,194,0.55)', fontSize: 11, fontStyle: 'bold' }] });
        }
      } catch (e) { warn('sub pane dressing failed', e && e.message); }
    }
    S.indicators[name] = { pane: pane, series: made, label: label, color: color };
    renderChips();
    log('indicator', name, pane);
  }
  function removeIndicator(name) {
    var ind = S.indicators[name];
    if (!ind) return false;
    ind.series.forEach(function (s) { try { chart.removeSeries(s); } catch (e) { /* already gone */ } });
    delete S.indicators[name];
    pruneEmptyPanes();
    renderChips();
    return true;
  }
  function pruneEmptyPanes() {
    // a sub pane whose last series went is removed (the library keeps it as a blank strip)
    try {
      var panes = chart.panes();
      for (var i = panes.length - 1; i >= 1; i--) {
        var s = panes[i].getSeries ? panes[i].getSeries() : [];
        if (!s || !s.length) chart.removePane(i);
      }
    } catch (e) { warn('pane prune failed', e && e.message); }
  }

  // ── views ────────────────────────────────────────────────────────────────
  var lessonCharts = [], cmpCharts = [];
  function showView(view) {
    S.view = view;
    document.body.setAttribute('data-view', view);
    var secs = document.querySelectorAll('.s-view');
    for (var i = 0; i < secs.length; i++) secs[i].classList.toggle('is-on', secs[i].getAttribute('data-view') === view);
    if (stage()) stage().onView(view);                        // the title strip, and a canvas that must fit its box
    if (view === 'chart') { sizeOverlay(); requestRedraw(); }
    if (view === 'lesson' || view === 'compare') {
      var list = view === 'lesson' ? lessonCharts : cmpCharts;
      requestAnimationFrame(function () { list.forEach(function (c) { try { c.timeScale().fitContent(); } catch (e) { /* gone */ } }); });
    }
  }
  function miniChart(container, candles, levels) {
    var c = LWC.createChart(container, baseChartOptions({
      handleScale: false, handleScroll: false,
      rightPriceScale: { borderColor: CLR.edge, scaleMargins: { top: 0.1, bottom: 0.1 } },
      timeScale: { borderColor: CLR.edge, timeVisible: false, rightOffset: 2, tickMarkFormatter: tickMark }
    }));
    var s = c.addSeries(LWC.CandlestickSeries, candleSeriesOptions());
    s.setData(toSeriesData(candles).price);
    (levels || []).forEach(function (lv) {
      var price = isNum(lv) ? lv : (lv && isFinite(Number(lv.price)) ? Number(lv.price) : null);
      if (price === null) return;
      var kind = (lv && lv.kind) ? String(lv.kind) : 'level';
      try {
        s.createPriceLine({ price: price, color: (lv && lv.color) || KIND_COLOR[kind] || CLR.accentHi, lineWidth: 1,
                            lineStyle: LWC.LineStyle.Dashed, axisLabelVisible: true, title: (lv && lv.label) ? String(lv.label) : '' });
      } catch (e) { /* a level outside the data is fine to skip */ }
    });
    c.timeScale().fitContent();
    return c;
  }
  function setNews(args) {
    var items = arr(args, 'items');
    var box = $('#newsList'); box.innerHTML = '';
    $('#newsSub').textContent = args.symbol ? String(args.symbol) : (S.symbol || '');
    if (!items.length) { box.appendChild(el('div', 's-empty', 'Is symbol pe abhi koi news nahi mili.')); return; }
    var hi = Array.isArray(args.highlight) ? args.highlight.map(Number) : [];
    items.forEach(function (it, i) {
      it = it && typeof it === 'object' ? it : {};
      var card = el('article', 's-card s-news'); card.setAttribute('data-index', String(i));
      var h = el('h3', 's-card-title');
      if (it.url) { var a = el('a', null, it.title || it.url); a.href = String(it.url); a.target = '_blank'; a.rel = 'noopener noreferrer'; h.appendChild(a); }
      else h.textContent = it.title || '';
      card.appendChild(h);
      var meta = el('div', 's-card-meta');
      if (it.source) meta.appendChild(el('span', 's-src', it.source));
      var rel = relTime(it.published); if (rel) meta.appendChild(el('span', 's-when', rel));
      card.appendChild(meta);
      if (Array.isArray(it.key_lines) && it.key_lines.length) {
        var ul = el('ul', 's-lines');
        it.key_lines.forEach(function (line, li) { var e = el('li', 's-line', line); e.setAttribute('data-line', String(li)); ul.appendChild(e); });
        card.appendChild(ul);
      }
      if (it.summary) card.appendChild(el('p', 's-card-body', it.summary));
      if (hi.indexOf(i) >= 0) card.classList.add('is-hi');
      box.appendChild(card);
    });
  }
  function highlightNews(args) {
    var index = num(args, 'index');
    var card = $('#newsList').querySelector('.s-news[data-index="' + Math.round(index) + '"]');
    if (!card) throw new Error('no news card at index ' + index);
    var all = $('#newsList').querySelectorAll('.s-news.is-hi');
    for (var i = 0; i < all.length; i++) all[i].classList.remove('is-hi');
    card.classList.add('is-hi');
    try { card.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { card.scrollIntoView(); }
    var line = num(args, 'line', true);
    if (line !== null) {
      var le = card.querySelector('.s-line[data-line="' + Math.round(line) + '"]');
      if (!le) throw new Error('no key line ' + line + ' on card ' + index);
      le.classList.remove('is-pulse'); void le.offsetWidth; le.classList.add('is-pulse');
      setTimeout(function () { le.classList.remove('is-pulse'); }, 1500);
    }
  }
  // ── the board: the HUD whiteboard's state, drawn here by the same draw-engine ──
  var boardDrawings = [];   // MayaDraw controllers, stopped before the next state replaces them
  function setBoard(args) {
    var state = args && args.state && typeof args.state === 'object' ? args.state : {};
    var elements = Array.isArray(state.elements) ? state.elements : [];
    $('#boardTitle').textContent = state.title ? String(state.title) : 'Whiteboard';
    boardDrawings.forEach(function (c) { try { c.stop && c.stop(); } catch (e) { /* gone */ } }); boardDrawings = [];
    var box = $('#boardEls'); box.innerHTML = '';
    var empty = $('#boardEmpty');
    if (empty) empty.style.display = elements.length ? 'none' : '';
    elements.forEach(function (it, i) {
      it = it && typeof it === 'object' ? it : {};
      var type = String(it.type || 'text');
      var node;
      if (type === 'diagram' && it.spec && typeof it.spec === 'object') {
        node = el('div', 's-bd-diagram');
        var cv = document.createElement('canvas'); node.appendChild(cv);
        box.appendChild(node);
        // rendered after it is in the document: a 0 px box draws nothing (lesson charts, same rule)
        (function (canvas, wrap, spec) {
          requestAnimationFrame(function () {
            if (!window.MayaDraw || !wrap.isConnected) return;
            try { var ctl = window.MayaDraw.render(canvas, spec, { box: wrap, fitHeight: false }); if (ctl) boardDrawings.push(ctl); }
            catch (e) { warn('board diagram failed', e && e.message); }
          });
        })(cv, node, it.spec);
        return;
      }
      if (type === 'heading') node = el(it.big ? 'h3' : 'h4', 's-bd-heading' + (it.big ? ' is-big' : ''), it.text || '');
      else if (type === 'bullet') node = el('li', 's-bd-bullet', it.text || '');
      else if (type === 'step') { node = el('div', 's-bd-step'); node.appendChild(el('span', 's-bd-num', String(it.num || (i + 1)))); node.appendChild(el('span', '', it.text || '')); }
      else if (type === 'equation' || type === 'code') node = el('pre', 's-bd-code', it.text || '');
      else if (type === 'callout' || type === 'highlight') node = el('div', 's-bd-callout', it.text || '');
      else if (type === 'divider') node = el('hr', 's-bd-divider');
      else if (type === 'table' && Array.isArray(it.rows)) {
        node = el('table', 's-bd-table');
        it.rows.forEach(function (r) { var tr = el('tr'); (Array.isArray(r) ? r : [r]).forEach(function (cell) { tr.appendChild(el('td', '', String(cell == null ? '' : cell))); }); node.appendChild(tr); });
      }
      else node = el('p', 's-bd-text', it.text || '');
      node.classList.add('is-in'); node.style.animationDelay = Math.min(i * 90, 900) + 'ms';
      box.appendChild(node);
    });
  }

  function setLesson(args) {
    var cards = arr(args, 'cards');
    $('#lessonTopic').textContent = args.topic ? String(args.topic) : 'Lesson';
    lessonCharts.forEach(function (c) { try { c.remove(); } catch (e) { /* gone */ } }); lessonCharts = [];
    var box = $('#lessonCards'); box.innerHTML = '';
    if (!cards.length) { box.appendChild(el('div', 's-empty', 'Is lesson me abhi koi step nahi.')); return; }
    cards.forEach(function (cd, i) {
      cd = cd && typeof cd === 'object' ? cd : {};
      var card = el('article', 's-card s-lesson'); card.setAttribute('data-index', String(i));
      card.appendChild(el('span', 's-card-step', 'STEP ' + (i + 1) + '/' + cards.length));
      card.appendChild(el('h3', 's-card-title', cd.title || ''));
      if (cd.body) card.appendChild(el('p', 's-card-body', cd.body));
      var mini = (cd.mini && typeof cd.mini === 'object' && Array.isArray(cd.mini.candles) && cd.mini.candles.length && LWC) ? cd.mini : null;
      var inner = null;
      if (mini) { var wrap = el('div', 's-mini'); inner = el('div'); wrap.appendChild(inner); card.appendChild(wrap); }
      box.appendChild(card);
      // built AFTER the card is in the document: a chart made in a detached (0 px) box
      // fits its content to nothing and shows every candle squashed against one edge
      if (mini) {
        try { lessonCharts.push(miniChart(inner, cleanCandles(mini.candles), mini.levels)); }
        catch (e) { warn('mini chart failed', e && e.message); }
      }
    });
    requestAnimationFrame(function () { lessonCharts.forEach(function (c) { try { c.timeScale().fitContent(); } catch (e) { /* gone */ } }); });
  }
  function setCompare(args) {
    var a = args.a, b = args.b;
    if (!a || typeof a !== 'object' || !Array.isArray(a.candles)) throw new Error('a{symbol,name,candles[]} required');
    if (!b || typeof b !== 'object' || !Array.isArray(b.candles)) throw new Error('b{symbol,name,candles[]} required');
    if (!LWC) throw new Error('chart unavailable');
    var tf = normTf(args.tf) || S.tf;
    $('#compareSub').textContent = (a.name || a.symbol || 'A') + ' vs ' + (b.name || b.symbol || 'B') + ' · ' + tfLabel(tf);
    $('#cmpAHead').textContent = [a.name, a.symbol].filter(Boolean).join(' · ') || 'A';
    $('#cmpBHead').textContent = [b.name, b.symbol].filter(Boolean).join(' · ') || 'B';
    cmpCharts.forEach(function (c) { try { c.remove(); } catch (e) { /* gone */ } }); cmpCharts = [];
    var hosts = [$('#cmpA'), $('#cmpB')], sides = [a, b];
    hosts.forEach(function (h, i) {
      h.innerHTML = '';
      var c = LWC.createChart(h, baseChartOptions());
      var s = c.addSeries(LWC.CandlestickSeries, candleSeriesOptions());
      s.setData(toSeriesData(cleanCandles(sides[i].candles)).price);
      c.timeScale().fitContent();
      cmpCharts.push(c);
    });
    // a shared timeframe means a shared window: pan one, the other follows
    var syncing = false;
    cmpCharts.forEach(function (c, i) {
      c.timeScale().subscribeVisibleLogicalRangeChange(function (range) {
        if (syncing || !range) return;
        syncing = true;
        try { cmpCharts[1 - i].timeScale().setVisibleLogicalRange(range); } catch (e) { /* different lengths */ }
        syncing = false;
      });
    });
    requestAnimationFrame(function () { cmpCharts.forEach(function (c) { try { c.timeScale().fitContent(); } catch (e) { /* gone */ } }); });
  }
  function statRow(box, pairs) {
    box.innerHTML = '';
    pairs.forEach(function (p) {
      var st = el('div', 's-stat');
      st.appendChild(el('span', 's-stat-k', p[0]));
      var v = el('span', 's-stat-v', p[1]);
      if (p[2] === 'pos') v.classList.add('pos'); else if (p[2] === 'neg') v.classList.add('neg');
      st.appendChild(v); box.appendChild(st);
    });
  }
  function signCls(v) { return v > 0 ? 'pos' : (v < 0 ? 'neg' : ''); }
  function setPaper(args) {
    var cash = num(args, 'cash', true);
    var positions = arr(args, 'positions', true), trades = arr(args, 'trades', true);
    var pnl = (args.pnl && typeof args.pnl === 'object') ? args.pnl : {};
    var pairs = [['Cash', fmtPrice(cash === null ? 0 : cash)]];
    ['realised', 'unrealised', 'total'].forEach(function (k) {
      if (pnl[k] !== undefined && pnl[k] !== null) { var v = Number(pnl[k]); pairs.push([k + ' P&L', (v >= 0 ? '+' : '') + fmtPrice(v), signCls(v)]); }
    });
    statRow($('#paperStats'), pairs);
    var tb = $('#paperPositions').querySelector('tbody'); tb.innerHTML = '';
    if (!positions.length) { var tr0 = el('tr'); var td0 = el('td', 's-empty', 'Koi position nahi.'); td0.colSpan = 5; tr0.appendChild(td0); tb.appendChild(tr0); }
    positions.forEach(function (p) {
      p = p && typeof p === 'object' ? p : {};
      var tr = el('tr'); var v = Number(p.pnl);
      [[p.symbol || '', ''], [p.qty, ''], [fmtNum(Number(p.avg)), ''], [fmtNum(Number(p.last)), ''],
       [(isFinite(v) ? (v >= 0 ? '+' : '') + fmtNum(v) : '—'), signCls(v)]].forEach(function (cell) {
        var td = el('td', cell[1] || null, cell[0]); tr.appendChild(td);
      });
      tb.appendChild(tr);
    });
    var tl = $('#paperTrades'); tl.innerHTML = '';
    if (!trades.length) tl.appendChild(el('div', 's-empty', 'Koi trade nahi.'));
    trades.slice().reverse().forEach(function (t) { tl.appendChild(tradeRow(t)); });
  }
  function tradeRow(t) {
    t = t && typeof t === 'object' ? t : {};
    var row = el('div', 's-row');
    var when = isNum(Number(t.t)) && t.t !== undefined && t.t !== null ? fmtTime(Number(t.t) < 1e12 ? Number(t.t) : Number(t.t) / 1000, true) : (t.t ? String(t.t) : '');
    row.appendChild(el('span', 's-row-t', when));
    row.appendChild(el('span', 's-row-sym', t.symbol || ''));
    var side = String(t.side || '').toLowerCase();
    row.appendChild(el('span', 's-side ' + (side === 'buy' ? 'buy' : side === 'sell' ? 'sell' : ''), side || '-'));
    row.appendChild(el('span', 's-row-qty', (t.qty !== undefined ? t.qty + ' @ ' : '') + fmtNum(Number(t.price))));
    if (t.note) row.appendChild(el('span', 's-row-note', t.note));
    if (t.review) { var rv = el('div', 's-row-review'); rv.appendChild(el('b', null, 'Maya: ')); rv.appendChild(document.createTextNode(String(t.review))); row.appendChild(rv); }
    return row;
  }
  function setJournal(args) {
    var entries = arr(args, 'entries', true);
    var stats = (args.stats && typeof args.stats === 'object') ? args.stats : {};
    var pairs = Object.keys(stats).map(function (k) {
      var v = stats[k]; var n = Number(v);
      var isP = /pnl|profit|loss|return/i.test(k) && isFinite(n) && typeof v !== 'string';
      return [k.replace(/_/g, ' '), isP ? (n >= 0 ? '+' : '') + fmtNum(n) : (typeof v === 'number' ? fmtNum(v, Number.isInteger(v) ? 0 : 2) : String(v)), isP ? signCls(n) : ''];
    });
    statRow($('#journalStats'), pairs);
    var rev = $('#journalReview');
    var text = args.review || (stats && stats.review) || '';
    if (text) { rev.innerHTML = ''; rev.appendChild(el('b', null, 'Maya ka review: ')); rev.appendChild(document.createTextNode(String(text))); rev.removeAttribute('hidden'); }
    else rev.setAttribute('hidden', '');
    var box = $('#journalEntries'); box.innerHTML = '';
    if (!entries.length) box.appendChild(el('div', 's-empty', 'Journal khali hai.'));
    entries.slice().reverse().forEach(function (e) { box.appendChild(tradeRow(e)); });
  }

  // ── command handlers: one per protocol.COMMANDS entry ────────────────────
  var HANDLERS = {
    set_symbol: function (args) {
      var symbol = str(args, 'symbol');
      var changed = symbol !== S.symbol;
      S.symbol = symbol;
      if (args.name !== undefined && args.name !== null) S.name = String(args.name);
      else if (changed) S.name = '';
      if (args.currency) S.currency = String(args.currency);
      S.venue = args.venue ? String(args.venue) : '';
      if (changed) {
        // the old symbol's bars, drawings and indicators mean nothing on the new one
        S.bars = {}; S.drawings = []; S.pulses = [];
        Object.keys(S.indicators).forEach(removeIndicator);
        requestRedraw();
      }
      var tf = normTf(args.tf);
      if (tf) {
        if (S.bars[tf]) showCandles(tf, S.bars[tf], true);
        else { S.tf = tf; S.pendingTf = tf; renderTfs(); }
      }
      renderSymbol();
    },
    set_candles: function (args) {
      var candles = cleanCandles(arr(args, 'candles'));
      var tf = normTf(args.tf) || S.tf;
      if (args.symbol && String(args.symbol) !== S.symbol) HANDLERS.set_symbol({ symbol: args.symbol, name: args.name });
      else if (args.name) { S.name = String(args.name); }
      if (args.currency) S.currency = String(args.currency);
      else if (!S.currency && /\.NS$|\.BO$|^\^NSE|^\^BSE/i.test(S.symbol)) S.currency = 'INR';
      ['provider', 'delay_label', 'market_state'].forEach(function (k) { if (args[k] !== undefined) S.status[k] = args[k]; });
      S.status.stale = !!args.stale;
      S.bars[tf] = candles;
      showCandles(tf, candles, true);
      renderSymbol(); renderStatus();
      log('candles', S.symbol, tf, candles.length);
    },
    update_bar: function (args) {
      var c = args.candle;
      if (!c || typeof c !== 'object') throw new Error('candle required');
      var clean = cleanCandles([c]);
      if (!clean.length) throw new Error('candle needs numeric t,o,h,l,c');
      var bar = clean[0], list = S.candles, n = list.length;
      if (n && bar.t < list[n - 1].t) throw new Error('candle older than the last bar');
      if (n && bar.t === list[n - 1].t) list[n - 1] = bar; else list.push(bar);
      S.bars[S.tf] = list;
      if (priceSeries) {
        priceSeries.update({ time: bar.t, open: bar.o, high: bar.h, low: bar.l, close: bar.c });
        if (bar.v !== null) volSeries.update({ time: bar.t, value: bar.v, color: bar.c >= bar.o ? 'rgba(34,201,138,0.35)' : 'rgba(244,85,106,0.35)' });
      }
      renderPrice(); renderOhlc(null); requestRedraw();
    },
    set_timeframe: function (args) {
      var tf = normTf(args.tf);
      if (!tf) throw new Error('tf must be one of ' + TFS.join(', '));
      if (tf === S.tf && S.candles.length) { renderTfs(); return; }
      if (S.bars[tf] && S.bars[tf].length) { showCandles(tf, S.bars[tf], true); log('timeframe', tf, '(cached)'); return; }
      requestCandles(tf);
      log('timeframe', tf, '- asked for candles');
    },
    show_indicator: showIndicator,
    hide_indicator: function (args) {
      var name = str(args, 'name');
      if (!removeIndicator(name)) log('hide_indicator: not shown:', name);
    },
    hline: function (args) {
      var price = num(args, 'price');
      var kind = args.kind ? String(args.kind) : 'level';
      addDrawing({
        id: idOf(args), kind: 'hline', price: price, label: args.label ? String(args.label) : '',
        color: args.color ? String(args.color) : (KIND_COLOR[kind] || CLR.accentHi), levelKind: kind,
        animMs: Math.max(0, num(args, 'animate_ms', true) === null ? 500 : num(args, 'animate_ms', true)),
        touchIdx: firstTouchIdx(price)
      });
    },
    trendline: function (args) {
      var t1 = num(args, 't1'), p1 = num(args, 'p1'), t2 = num(args, 't2'), p2 = num(args, 'p2');
      addDrawing({
        id: idOf(args), kind: 'trendline', t1: t1, p1: p1, t2: t2, p2: p2,
        idx1: idxOfTime(t1), idx2: idxOfTime(t2),
        label: args.label ? String(args.label) : '', color: args.color ? String(args.color) : CLR.accentHi,
        animMs: Math.max(0, num(args, 'animate_ms', true) === null ? 500 : num(args, 'animate_ms', true))
      });
    },
    zone: function (args) {
      var lo = num(args, 'p_lo'), hi = num(args, 'p_hi');
      if (hi < lo) { var tmp = lo; lo = hi; hi = tmp; }
      var tf = num(args, 't_from', true), tt = num(args, 't_to', true);
      addDrawing({
        id: idOf(args), kind: 'zone', pLo: lo, pHi: hi, tFrom: tf, tTo: tt,
        idxFrom: tf === null ? -1 : idxOfTime(tf), idxTo: tt === null ? -1 : idxOfTime(tt),
        label: args.label ? String(args.label) : '', color: args.color ? String(args.color) : CLR.warn,
        animMs: Math.max(0, num(args, 'animate_ms', true) === null ? 500 : num(args, 'animate_ms', true))
      });
    },
    marker: function (args) {
      var t = num(args, 't');
      var kind = str(args, 'kind');
      if (MARKER_KINDS.indexOf(kind) < 0) throw new Error('kind must be one of ' + MARKER_KINDS.join(', '));
      var dflt = kind === 'arrow_up' ? CLR.good : kind === 'arrow_down' ? CLR.bad : CLR.cyan;
      addDrawing({
        id: idOf(args), kind: 'marker', mkind: kind, t: t, idx: idxOfTime(t),
        text: args.text ? String(args.text) : '', color: args.color ? String(args.color) : dflt,
        animMs: Math.max(0, num(args, 'animate_ms', true) === null ? 350 : num(args, 'animate_ms', true))
      });
    },
    callout: function (args) {
      var t = num(args, 't'), price = num(args, 'price'), text = str(args, 'text');
      addDrawing({
        id: idOf(args), kind: 'callout', t: t, idx: idxOfTime(t), price: price, text: text,
        color: args.color ? String(args.color) : CLR.accentHi,
        animMs: Math.max(0, num(args, 'animate_ms', true) === null ? 350 : num(args, 'animate_ms', true))
      });
    },
    pulse: function (args) {
      var tFrom = num(args, 't_from'), tTo = num(args, 't_to', true);
      var ms = num(args, 'ms', true); if (ms === null) ms = 1200;
      S.pulses.push({ idxFrom: idxOfTime(tFrom), idxTo: idxOfTime(tTo === null ? tFrom : tTo),
                      ms: Math.max(0, ms), fadeMs: 400, elapsed: 0, startedAt: performance.now() });
      startLoop();
    },
    remove: function (args) {
      var id = str(args, 'id');
      var before = S.drawings.length;
      S.drawings = S.drawings.filter(function (d) { return d.id !== id; });
      if (S.drawings.length === before) throw new Error('no drawing with id ' + id);
      requestRedraw();
    },
    undo: function () {
      if (S.drawings.length) S.drawings.pop();
      requestRedraw();
    },
    clear: function () {
      S.drawings = []; S.pulses = [];
      requestRedraw();
    },
    set_view: function (args) {
      var view = str(args, 'view').toLowerCase();
      if (VIEWS.indexOf(view) < 0) throw new Error('view must be one of ' + VIEWS.join(', '));
      showView(view);
    },
    set_news: setNews,
    highlight_news: highlightNews,
    set_lesson: setLesson,
    set_board: setBoard,
    set_compare: setCompare,
    set_paper: setPaper,
    set_journal: setJournal,
    set_status: function (args) {
      ['provider', 'delay_label', 'market_state', 'note'].forEach(function (k) { if (args[k] !== undefined) S.status[k] = args[k]; });
      if (args.mode !== undefined) {
        var mode = String(args.mode || 'normal').toLowerCase();
        if (mode !== 'market' && mode !== 'normal') throw new Error('mode must be "market" or "normal"');
        S.status.mode = mode;
      }
      if (args.stale !== undefined) S.status.stale = !!args.stale;
      renderStatus();
    },
    say: function (args) {
      var text = args.text === undefined || args.text === null ? '' : String(args.text);
      showCaption(text);
    },
    reel: function (args) {
      var on = args.on;
      if (typeof on === 'string') on = on.toLowerCase() === 'true' || on === '1' || on.toLowerCase() === 'on';
      document.body.classList.toggle('reel', !!on);
      sizeOverlay(); requestRedraw();
    },
    freeze: function () { freezeAll(); },
    resume: function () { resumeAll(); },
    ping: function () { /* the ack is the answer */ }
  };

  // ── page events -> the socket ────────────────────────────────────────────
  function wireEvents() {
    var tfs = $('#tfs');
    tfs.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('.s-tf') : null;
      if (!b) return;
      var tf = b.getAttribute('data-tf');
      sendEvent('click', { target: 'tf', tf: tf });
      if (tf === S.tf && S.candles.length) return;
      if (S.bars[tf] && S.bars[tf].length) { showCandles(tf, S.bars[tf], true); return; }
      requestCandles(tf);
    });
    document.addEventListener('visibilitychange', function () {
      sendEvent(document.hidden ? 'hidden' : 'visible');
      if (!document.hidden) { sizeOverlay(); refitIfSparse(); requestRedraw(); }
    });
    window.addEventListener('pagehide', function () { sendEvent('closing'); });
    window.addEventListener('beforeunload', function () { sendEvent('closing'); });
  }

  // ── debug hook (a test reads the state, never a screenshot) ─────────────
  window.__studio = {
    state: function () {
      var st = {};
      for (var k in S.status) if (Object.prototype.hasOwnProperty.call(S.status, k)) st[k] = S.status[k];
      var sg = stage() ? stage().state() : { stage: null, quiz: null, note: null };
      return {
        stage: sg.stage, quiz: sg.quiz, note: sg.note,
        view: S.view, symbol: S.symbol, tf: S.tf, candles: S.candles.length,
        drawings: S.drawings.map(function (d) { return d.id; }),
        indicators: Object.keys(S.indicators),
        status: st,
        animating: anyRunning(performance.now()),
        connected: S.connected,
        acks: S.acks,
        panes: chart ? chart.panes().length : 0,
        loop: loopRunning,
        frozen: S.frozen,
        pulses: S.pulses.length,
        pendingTf: S.pendingTf,
        fitOk: !S.needsFit && !sparse(),
        visibleBars: visibleBars(),
        barSpacing: chart ? barSpacing() : null,
        hostWidth: host ? host.clientWidth : 0
      };
    },
    snapshotDrawing: function (id) {
      var d = findDrawing(String(id));
      return d ? progressOf(d, performance.now()) : null;
    },
    exec: function (cmd, args) { return exec(cmd, args || {}); },
    caption: function () { return $('#captionText').textContent; },
    // the stage's own probes (stage.js): a reveal's progress, the mind map's node positions, live smoke
    stageProgress: function (id) { return stage() ? stage().progress(id) : null; },
    stageLayout: function () { return stage() ? stage().layout() : {}; },
    stageValue: function (id) { return stage() ? stage().value(id) : null; },        // a dashboard KPI's shown number
    printReady: function () { return !!(stage() && stage().printReady()); },        // the card's print page has rendered
    smokeCount: function () { return stage() ? stage().smokeCount() : 0; }
  };

  // ── boot ─────────────────────────────────────────────────────────────────
  function boot() {
    initChart();
    if (stage()) stage().attach({ showView: showView, wake: startLoop });   // stage_set may switch the view; its tweens wake the loop
    renderSymbol(); renderPrice(); renderTfs(); renderStatus();
    if (CFG.reel) document.body.classList.add('reel');
    var v = String(CFG.view || 'chart').toLowerCase();
    showView(VIEWS.indexOf(v) >= 0 ? v : 'chart');
    wireEvents();
    connect();
    log('ready', { tab: CFG.tab, view: S.view, symbol: S.symbol, tf: S.tf, lwc: LWC ? LWC.version() : null });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
