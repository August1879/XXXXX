/**
 * Maya Browser Bridge — MV3 service worker.
 *
 * Ye extension khud koi decision nahi leta. Ye sirf ek relay hai:
 * Maya (Python) <--WebSocket--> yahan <--chrome.debugger--> aapka asli Chrome tab.
 *
 * Isi wajah se Maya aapki apni profile me kaam karti hai — Gmail, WhatsApp Web,
 * sab pehle se logged-in. Koi profile copy nahi hoti, koi --remote-debugging-port
 * flag nahi chahiye (Chrome 136+ use asli profile par ignore kar deta hai).
 *
 * Protocol (JSON per WS frame)
 *   Maya  → ext : {id, op, ...params}
 *   ext   → Maya: {id, ok: true, result} | {id, ok: false, error}
 *   ext   → Maya: {ev: "cdp",      tabId, method, params}   (CDP event, unsolicited)
 *   ext   → Maya: {ev: "detached", tabId, reason}
 *   ext   → Maya: {ev: "tab-created", tabId, openerTabId, windowId}   (v2: a tab opened
 *                  FROM a tab Maya holds — whose browser job it belongs to)
 *   ext   → Maya: {ev: "hello",    version, extId}          (on connect)
 *   Maya  → ext : {ev: "hello-ack", pid, port}              (proof it's really Maya)
 *   ext   → Maya: {ev: "heartbeat"} / Maya → ext: {ev: "heartbeat-ack"}
 *
 * Protocol 2 (2026-10-16) — several browser jobs at once, each in its own tab:
 *   tabs.create  {url, active, windowId?, openerTabId?, group?}  group: into the "Maya"
 *                tab group of that window (created once, serially).
 *   tabs.list    each tab also carries openerTabId, windowId, groupId, maya (is it in a
 *                "Maya" group), audible.
 *   tabs.activate {tabId, focus?}  the tab comes to the front of ITS window; the window
 *                is focused only when focus === true. Every Maya click used to pull
 *                Chrome over whatever Boss was working in.
 *   tabs.ungroup {tabId}  a tab handed to Boss leaves Maya's group — it is his now.
 *   maya.close   {all, tabIds}  closes ONLY tabIds (the tabs Maya's jobs opened) and lets
 *                go of every other tab — never closes a tab of Boss's.
 * Maya checks `ping().version`; with an older extension it runs one job at a time.
 */
'use strict';

const PROTOCOL_VERSION = 2;
/** Maya's job tabs sit in a tab group of this name — also what marks a tab as hers. */
const MAYA_GROUP_TITLE = 'Maya';
// Maya HUD 7070 par hai; bridge 7071 se shuru. Extension env vars nahi padh sakta,
// isliye poori range probe karta hai — aur jo bhi port hello-ack de, uske saath
// judaa rehta hai (ek se zyada Maya ek saath chal sakti hain).
const PORTS = [7071, 7072, 7073, 7074, 7075, 7076, 7077, 7078, 7079, 7080];
const KEEPALIVE_ALARM = 'maya-keepalive';

// MV3 worker ~30s idle par marta hai. Socket ka khula rehna kaafi NAHI hai —
// Chrome 116+ idle timer sirf WebSocket **activity** par reset karta hai. Bina
// iske extension har 30s me marti-jeeti rehti thi (connect → 30s → disconnect,
// alarm se revive), aur us gap me Maya ko "extension connected nahi hai" milta
// tha. 20s < 30s, to har idle window me kam se kam ek heartbeat zaroor jaata hai.
const HEARTBEAT_MS = 20000;

// Ek Maya nahi — HAR Maya se juda raho.
//
// Pehle ye ek hi socket rakhta tha aur range ke pehle port par jo bhi TCP accept
// kar leta usi se chipak jaata tha. Asli failure: Maya ki do copies chal rahi
// thin, jisse user baat kar raha tha wo 7073 par thi aur 7071 par ek soyi hui
// copy baithi thi. Extension 7071 se juda, badge hara, sab theek dikha — par
// asli Maya ko extension kabhi mila hi nahi aur user ko haath se "reconnect"
// dabana pada. "Sahi wala port kaunsa hai" ka koi bharosemand jawab nahi hai,
// isliye ab wo sawaal hi khatam: jo bhi port `hello-ack` bhejta hai, uske saath
// ek socket rakh lo. Kaam jis Maya ko chahiye, wo apne socket par maang legi.
/** port -> { ws, acked, hbTimer, ackTimer } */
const peers = new Map();
/** port -> timestamp tak ise chhod do (wahan Maya nahi hai). */
const badUntil = new Map();
let sweepTimer = null;
/** tabIds jinpe humne debugger attach kiya hai. */
const attached = new Set();

/**
 * Jin ports par Maya kabhi mili thi, naya pehle. chrome.storage.local me rehta hai,
 * to Chrome restart ke baad bhi pata hota hai kahan dekhna hai.
 *
 * ISKI ZAROORAT KYUN — ek failed WebSocket connect ko JS me CHUPAYA NAHI JA SAKTA.
 * `new WebSocket()` khud throw nahi karta (wo safal hota hai; failure baad me async
 * aati hai), isliye niche wala try/catch use pakad hi nahi sakta — aur `onerror`
 * handle kar lene par bhi Chrome
 *   "WebSocket connection to 'ws://127.0.0.1:7071/maya-ext' failed:
 *    net::ERR_CONNECTION_REFUSED"
 * console aur chrome://extensions ke Errors panel me likh hi deta hai. Koi API
 * ise band nahi karti.
 *
 * Matlab: shor kam karne ka ek hi tareeka hai — aise connect KARNA HI KAM karo jo
 * fail honge. Pehle Maya band hone par har 10s me poori 10-port range try hoti thi:
 * ~60 error prati minute, jab tak Chrome khula hai. Ab yaad kiye hue port (aam taur
 * par ek) par dekhte hain, poori range kabhi-kabhi, aur khaali jaane par backoff.
 */
const LAST_PORTS_KEY = 'mayaLastPorts';
let knownPorts = [];
let sweepsSinceFull = 0;

// ── connection ─────────────────────────────────────────────────────────────

/** "edge" in Microsoft Edge, "chrome" in Chrome (and in any other Chromium: Brave,
 *  Vivaldi... which have no path of their own in Maya). Read once per worker start. */
function whichBrowser() {
  try {
    const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
    if (brands.some((b) => /microsoft edge/i.test(b.brand || ''))) return 'edge';
  } catch (_) { /* no userAgentData */ }
  try {
    if (/\bEdg(?:e|A|iOS)?\//.test(navigator.userAgent || '')) return 'edge';
  } catch (_) { /* no navigator */ }
  return 'chrome';
}

function liveCount() {
  let n = 0;
  for (const p of peers.values()) if (p.acked) n++;
  return n;
}

function setBadge() {
  const ok = liveCount() > 0;
  try {
    chrome.action.setBadgeText({ text: ok ? '' : '!' });
    chrome.action.setBadgeBackgroundColor({ color: ok ? '#22c55e' : '#9ca3af' });
  } catch (_) { /* action API missing during early startup */ }
}

function sendTo(peer, obj) {
  if (peer && peer.ws && peer.ws.readyState === WebSocket.OPEN) {
    try { peer.ws.send(JSON.stringify(obj)); } catch (_) { /* socket died mid-send */ }
  }
}

/** CDP events kis Maya ke liye hain ye pata nahi — sabko bhej do, wo filter karti hain. */
function broadcast(obj) {
  for (const peer of peers.values()) if (peer.acked) sendTo(peer, obj);
}

/**
 * Optional API listeners ko guard me lapeto.
 *
 * `chrome.runtime.onSuspend` MV3 service worker me maujood NAHI hai (wo MV2
 * event-page ka API tha). Bina guard ke `.addListener` par TypeError uthta hai —
 * aur wo TOP-LEVEL throw hota hai, jisse uske neeche ka poora script mar jaata
 * hai: onMessage register hi nahi hota (popup ka status kabhi nahi aata) aur
 * sabse aakhir wala connect() kabhi chalta hi nahi. Isliye HAR listener guard me.
 */
function on(name, evt, fn) {
  try {
    if (evt && typeof evt.addListener === 'function') { evt.addListener(fn); return; }
  } catch (e) {
    console.warn('[Maya] listener register failed:', name, e);
    return;
  }
  // Chup-chaap chhodo. Pehle yahan console.warn tha, jo har worker start par
  // chalta tha aur chrome://extensions ke "Errors" panel me ja kar baith jaata
  // tha — user ko lagta tha extension kharab hai, jabki sab theek chal raha tha.
  console.debug('[Maya] event unavailable, skipped:', name);
}


/**
 * Port sweeping.
 *
 * Har sweep me wo saare ports try hote hain jinpe abhi socket nahi hai aur jo
 * haal-filhaal "yahan Maya nahi hai" mark nahi hue. Localhost par ek band port
 * ka connect turant ECONNREFUSED deta hai, to poora sweep sasta hai.
 *
 * Jab tak ek bhi Maya nahi mili, tezi se dhoondte hain; mil jaane ke baad dheere
 * — sirf isliye ki koi NAYI Maya baad me start ho to wo bhi mil jaaye (yahi wo
 * case hai jisme pehle user ko haath se reconnect dabana padta tha).
 */
const SWEEP_FAST_MS = 3000;
const SWEEP_SLOW_MS = 15000;
/** hello-ack ka intezaar — itne me na aaye to wahan Maya nahi hai. */
const ACK_TIMEOUT_MS = 3000;
/**
 * Sirf IMPOSTER port ko chhutti milti hai — wo jisne connection accept kiya par
 * hello-ack nahi bheja (koi doosra local server). Uspe har sweep me 3s ka ack
 * timeout jalta hai, isliye use chhodna faydemand hai.
 *
 * Band port ko NAHI mark karte: localhost par refused connect turant aur muft
 * hai. Pehle dono ek jaise the, aur test ne pakda ki uska nateeja bura hai —
 * ek naye shuru hue Maya ko milne me 90s tak lag sakte the (60s ki chhutti +
 * sweep). User Maya start karke turant kaam bolta hai, 90s wahan bahut hai.
 */
const BAD_PORT_MS = 60000;
/** Maya ne extension ID reject ki — ye khud theek nahi hoga, lamba wait. */
const REJECTED_PORT_MS = 5 * 60 * 1000;

function markBad(port, ms) {
  badUntil.set(port, Date.now() + ms);
}

function dropPeer(port) {
  const peer = peers.get(port);
  if (!peer) return;
  if (peer.hbTimer) clearInterval(peer.hbTimer);
  if (peer.ackTimer) clearTimeout(peer.ackTimer);
  peers.delete(port);
  try { peer.ws.close(); } catch (_) {}
}

/**
 * Lagataar khaali sweeps ke baad thoda dheeme ho jao.
 *
 * Maya band ho aur Chrome khula pada ho — ye aam haal hai. Us waqt har 3s me
 * poori range try karte rehna 200+ connect prati minute banata hai. Har connect
 * localhost par muft-jaisa hai, par hamesha ke liye karna theek nahi. Pehle
 * kuch sweeps tez rakhte hain (yahi wo window hai jab user Maya start karta hai),
 * uske baad settle ho jaate hain — discovery phir bhi 10s me ho jaati hai.
 */
/**
 * Khaali sweeps par backoff. Pehle 3 tez (yahi wo window hai jab user Maya start
 * karta hai), phir dheere-dheere 60s tak. Chrome subah khula pada rahe aur Maya
 * band ho — us aam haal me ye ~60 error/min se ghat kar ~1 error/min kar deta hai.
 */
const EMPTY_BACKOFF_MS = [3000, 3000, 3000, 10000, 30000, 60000];

/**
 * PARKED: Maya kahin nahi mili aur backoff poora ho gaya — ab extension khud dhoondhna
 * BAND kar deta hai. 2026-10-17, Hunter ka Errors panel: 7071 se 7080 tak sau-sau
 * "WebSocket connection ... ERR_CONNECTION_REFUSED", Maya band ho tab bhi aur chalu ho
 * tab bhi. Ye error JS se chhupaya nahi ja sakta (upar dekho), to ek hi ilaaj hai: band
 * port pe connect hi mat karo. Maya ko jab browser chahiye, wo khud is extension ko
 * JAGATI hai (`browser_agent_tool.wake_extension` → popup.html?wake=1 → 'maya-wake'),
 * aur Chrome start (onStartup) / install / popup ka Reconnect bhi jagate hain.
 * `chrome.storage.session` me isliye ki worker ke har restart (30s alarm) par dobara
 * dhoondhna shuru na ho.
 */
const PARKED_KEY = 'mayaParked';
let parked = false;

async function loadParked() {
  try {
    const got = await chrome.storage.session.get(PARKED_KEY);
    parked = !!(got && got[PARKED_KEY]);
  } catch (_) { parked = false; }
}

function setParked(on) {
  parked = !!on;
  try { chrome.storage.session.set({ [PARKED_KEY]: parked }); } catch (_) {}
}
/** Itne narrow sweeps ke baad ek baar poori range — nayi/doosri Maya milti rahe. */
const FULL_SWEEP_EVERY = 10;
let emptySweeps = 0;

async function loadKnownPorts() {
  try {
    const got = await chrome.storage.local.get(LAST_PORTS_KEY);
    const saved = got && got[LAST_PORTS_KEY];
    if (Array.isArray(saved)) knownPorts = saved.filter((p) => PORTS.includes(p));
  } catch (_) { /* storage abhi ready nahi — poori range se kaam chal jayega */ }
}

function rememberPort(port) {
  if (knownPorts[0] === port) return;
  knownPorts = [port, ...knownPorts.filter((p) => p !== port)].slice(0, PORTS.length);
  try { chrome.storage.local.set({ [LAST_PORTS_KEY]: knownPorts }); } catch (_) {}
}

function scheduleSweep() {
  if (sweepTimer !== null) clearTimeout(sweepTimer);
  sweepTimer = null;
  if (liveCount() > 0) {
    // Maya mil gayi: doosre ports pe dhoondhna band. Ek doosri Maya (dev + installed)
    // khud extension ko jagati hai ('maya-wake'), tab poori range ek baar dekhte hain.
    return;
  }
  if (emptySweeps >= EMPTY_BACKOFF_MS.length) {
    setParked(true);
    setBadge();
    return;
  }
  const delay = EMPTY_BACKOFF_MS[Math.min(emptySweeps, EMPTY_BACKOFF_MS.length - 1)];
  sweepTimer = setTimeout(() => { sweepTimer = null; sweep(); }, delay);
}

/** Jagne ke baad yaad wale port pe Maya na mile to itni der baad poori range. */
const WAKE_FULL_AFTER_MS = 1500;

/**
 * Jagao: backoff reset, park khatam, jude hue Maya ko chhede bina. PEHLE sirf yaad
 * wale ports (aam taur par ek) — Maya wahin mili to ek bhi failed connect nahi, yani
 * Errors panel me ek bhi line nahi. Poori 10-port range sirf tab, jab yaad wale ports
 * pe koi nayi Maya na mile (pehli baar, ya Maya kisi naye port pe hai). 2026-10-17:
 * extension reload / Chrome start par seedha poori range jaati thi — har baar 9-10 error.
 */
async function wake(port) {
  badUntil.clear();
  emptySweeps = 0;
  sweepsSinceFull = 0;
  setParked(false);
  await loadKnownPorts();
  const before = liveCount();
  // Maya apna port wake page me bhejti hai (popup.html?wake=1&port=7071): seedha wahi.
  const exact = Number.isInteger(port) && PORTS.includes(port) ? [port] : null;
  const known = exact || (knownPorts.length ? knownPorts : PORTS);
  probe(known);
  if (known === PORTS) { setBadge(); scheduleSweep(); return; }
  setTimeout(() => {
    if (liveCount() > before) { setBadge(); scheduleSweep(); return; }   // yaad wale port pe mil gayi
    sweep(true);
  }, WAKE_FULL_AFTER_MS);
}

/**
 * Kaunse ports dekhne hain. Yaad kiya hua port ho to bas wahi — ek failed connect
 * ek console error hai, aur 10 ke bajaye 1 error hi asli farak hai. Poori range
 * tab hi jab kuch yaad na ho, ya har FULL_SWEEP_EVERY-veen baar.
 */
function portsToProbe(full) {
  if (full || !knownPorts.length || sweepsSinceFull >= FULL_SWEEP_EVERY) {
    sweepsSinceFull = 0;
    return PORTS;
  }
  sweepsSinceFull++;
  return knownPorts;
}

/** In ports pe connect try karo — jo pehle se jude hain ya "yahan Maya nahi" hain, unhe chhod ke. */
function probe(ports) {
  const now = Date.now();
  for (const port of ports) {
    if (peers.has(port)) continue;
    const bad = badUntil.get(port);
    if (bad && bad > now) continue;
    if (bad) badUntil.delete(port);
    connect(port);
  }
}

function sweep(full) {
  probe((liveCount() > 0 && !full) ? [] : portsToProbe(full));
  emptySweeps = liveCount() > 0 ? 0 : emptySweeps + 1;
  setBadge();
  scheduleSweep();
}

/** Pehla sweep storage padhne ke BAAD, warna pehli baar hamesha poori range jaati. */
async function bootSweep(full) {
  await loadKnownPorts();
  if (!full) {
    await loadParked();
    if (parked) { setBadge(); return; }   // jagaye jaane ka intezaar — koi probe nahi
  }
  sweep(full);
}

function connect(port) {
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${port}/maya-ext`);
  } catch (_) {
    return;   // agla sweep phir dekh lega
  }

  const peer = { ws: sock, acked: false, opened: false, hbTimer: null, ackTimer: null };
  peers.set(port, peer);

  sock.onopen = () => {
    peer.opened = true;
    // `browser`: which browser this extension runs in. The same extension loads in
    // Chrome and in Edge (same id), and Maya keeps one connection per browser, so she
    // must be told which one this is ("Edge me kholo" goes to Edge's).
    sendTo(peer, { ev: 'hello', version: PROTOCOL_VERSION, extId: chrome.runtime.id,
                   browser: whichBrowser() });
    // TCP accept ho jaana kaafi saboot NAHI hai ki udhar Maya hai — koi doosra
    // local server bhi ho sakta hai, ya Maya ki wo copy jo ab kaam ki nahi.
    // Sirf hello-ack ke baad hi is socket ko live maanenge.
    peer.ackTimer = setTimeout(() => {
      if (!peer.acked) { markBad(port, BAD_PORT_MS); dropPeer(port); setBadge(); }
    }, ACK_TIMEOUT_MS);
  };

  sock.onmessage = (e) => { handleMessage(e.data, peer, port); };

  sock.onclose = (e) => {
    const wasAcked = peer.acked;
    const wasOpened = peer.opened;
    dropPeer(port);
    if (e && e.code === 4403) {
      // Maya ne extension ID allowlist me nahi maani — ye khud theek nahi hoga.
      console.warn('[Maya] bridge ne extension reject ki (port ' + port + ')');
      markBad(port, REJECTED_PORT_MS);
    } else if (wasOpened && !wasAcked) {
      // Khula par Maya nahi nikla — imposter. Isi par 3s ack timeout jalta hai.
      markBad(port, BAD_PORT_MS);
    }
    // Connect hi refuse hua → kuch mark nahi karte, wo muft hai.
    setBadge();
    // Maya band/restart hui — thodi der tezi se dhoondho (restart aam taur par 20s me
    // wapas aata hai), phir park.
    if (wasAcked && liveCount() === 0) { emptySweeps = 0; setParked(false); scheduleSweep(); }
  };

  // onclose hamesha onerror ke baad aata hai — cleanup wahin hota hai.
  sock.onerror = () => {};
}

// ── chrome.debugger helpers ────────────────────────────────────────────────

/**
 * Us tab par Maya ka neon glow on/off karo.
 *
 * Chrome ka apna "started debugging this browser" infobar extension se style
 * nahi ho sakta — wo browser chrome hai, page nahi. Isliye page ke andar apna
 * border + badge dikhate hain, jisse saaf pata chale ki Maya KAUNSE tab par
 * kaam kar rahi hai (Chrome ka banner poore browser ki baat karta hai).
 *
 * Fail hona normal hai: chrome:// pages, PDF viewer, ya abhi tak content script
 * inject na hua ho — glow cosmetic hai, isse kuch rukna nahi chahiye.
 */
function glow(tabId, on) {
  try {
    chrome.tabs.sendMessage(tabId, { type: 'maya-glow', on: !!on }, () => {
      void chrome.runtime.lastError;   // "no receiving end" — chup-chaap chhodo
    });
  } catch (_) { /* tab ja chuka */ }
}

async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attached.add(tabId);
    glow(tabId, true);
  } catch (e) {
    const msg = String(e && e.message || e);
    // Pehle se attached (DevTools khula hai ya humne hi kiya tha) — usable hai.
    if (msg.includes('Already attached')) { attached.add(tabId); return; }
    throw new Error(
      msg.includes('Cannot access')
        ? `Is page par Maya attach nahi kar sakti (chrome:// ya Web Store page): ${msg}`
        : msg
    );
  }
}

async function detachTab(tabId) {
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  glow(tabId, false);
  try { await chrome.debugger.detach({ tabId }); } catch (_) { /* tab already gone */ }
}

async function detachAll() {
  await Promise.all([...attached].map(detachTab));
}

// ── the "Maya" tab group (protocol 2) ──────────────────────────────────────

/**
 * Group creation is serialised: two jobs opening their first tab in the same instant
 * would otherwise each find no group and make one — two "Maya" groups side by side.
 */
let groupChain = Promise.resolve();
function serial(fn) {
  const p = groupChain.then(fn, fn);
  groupChain = p.catch(() => {});
  return p;
}

async function mayaGroupIn(windowId) {
  if (!chrome.tabGroups || typeof chrome.tabGroups.query !== 'function') return null;
  try {
    const gs = await chrome.tabGroups.query({ windowId, title: MAYA_GROUP_TITLE });
    return gs && gs.length ? gs[0].id : null;
  } catch (_) { return null; }
}

/** Every "Maya" group id, in any window. */
async function mayaGroupIds() {
  if (!chrome.tabGroups || typeof chrome.tabGroups.query !== 'function') return new Set();
  try {
    const gs = await chrome.tabGroups.query({ title: MAYA_GROUP_TITLE });
    return new Set((gs || []).map((g) => g.id));
  } catch (_) { return new Set(); }
}

/** Put a tab in its window's "Maya" group. Cosmetic: a failure is -1, never an error. */
async function addToMayaGroup(tabId, windowId) {
  if (typeof chrome.tabs.group !== 'function') return -1;
  try {
    const existing = await mayaGroupIn(windowId);
    if (existing !== null) {
      await chrome.tabs.group({ tabIds: [tabId], groupId: existing });
      return existing;
    }
    const gid = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
    try {
      if (chrome.tabGroups && chrome.tabGroups.update) {
        await chrome.tabGroups.update(gid, { title: MAYA_GROUP_TITLE, color: 'cyan', collapsed: false });
      }
    } catch (_) { /* the group works without its name */ }
    return gid;
  } catch (_) { return -1; }   // a popup / app window has no tab strip to group in
}

// ── op handlers ────────────────────────────────────────────────────────────

// Chrome running with NO window (closed to the tray, "continue running background
// apps"): `tabs.create` has nowhere to put the tab and throws "No current window"
// (2026-10-22, a customer: every browser job failed so, and one song took 14 tool calls).
// Then the tab comes in a window of its own.
const NO_WINDOW = /no current window/i;

async function tabInNewWindow(props) {
  const w = await chrome.windows.create({ url: props.url, focused: props.active !== false });
  const t = (w && w.tabs && w.tabs[0]) || (await chrome.tabs.query({ windowId: w.id }))[0];
  if (!t) throw new Error('No current window, aur naya window bhi nahi bana');
  return t;
}

const OPS = {
  async ping() {
    return {
      pong: true, version: PROTOCOL_VERSION, extId: chrome.runtime.id, attached: [...attached],
      features: ['groups', 'opener', 'nofocus'], browser: whichBrowser(),
    };
  },

  /** Raw CDP passthrough — yahi 90% traffic hai. */
  async cdp({ tabId, method, params }) {
    await ensureAttached(tabId);
    const res = await chrome.debugger.sendCommand({ tabId }, method, params || {});
    // sendCommand void commands par undefined deta hai — JSON me null bhejo.
    return res === undefined ? null : res;
  },

  async attach({ tabId }) {
    await ensureAttached(tabId);
    return { tabId };
  },

  async detach({ tabId }) {
    if (tabId === undefined || tabId === null) { await detachAll(); return { detached: 'all' }; }
    await detachTab(tabId);
    return { tabId };
  },

  async 'tabs.list'() {
    const tabs = await chrome.tabs.query({});
    const maya = await mayaGroupIds();
    return tabs.map((t) => ({
      tabId: t.id, url: t.url || t.pendingUrl || '', title: t.title || '',
      active: !!t.active, windowId: t.windowId, status: t.status || '',
      // v2: whose tab is this (a link one job opened must never be adopted by another),
      // and is it in Maya's group (the proof a registered tab id is still hers).
      openerTabId: t.openerTabId === undefined ? null : t.openerTabId,
      groupId: t.groupId === undefined ? -1 : t.groupId,
      maya: t.groupId !== undefined && t.groupId !== -1 && maya.has(t.groupId),
      audible: !!t.audible,
    }));
  },

  async 'tabs.active'() {
    const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!t) {
      const all = await chrome.tabs.query({});
      const f = all.find((x) => x.active) || all[all.length - 1];
      if (!f) throw new Error('Koi tab khula hi nahi hai.');
      return { tabId: f.id, url: f.url || '', title: f.title || '' };
    }
    return { tabId: t.id, url: t.url || '', title: t.title || '' };
  },

  async 'tabs.create'({ url, active, windowId, openerTabId, group }) {
    const props = { url: url || 'about:blank', active: active !== false };
    if (Number.isInteger(windowId)) props.windowId = windowId;
    if (Number.isInteger(openerTabId)) props.openerTabId = openerTabId;
    let t;
    try {
      t = await chrome.tabs.create(props);
    } catch (e) {
      if (NO_WINDOW.test(String(e && e.message || e))) {
        t = await tabInNewWindow(props);
      } else {
        // The job's window was closed, or its opener left it: a plain tab, never a
        // failed job.
        if (props.windowId === undefined && props.openerTabId === undefined) throw e;
        delete props.windowId;
        delete props.openerTabId;
        try {
          t = await chrome.tabs.create(props);
        } catch (e2) {
          if (!NO_WINDOW.test(String(e2 && e2.message || e2))) throw e2;
          t = await tabInNewWindow(props);
        }
      }
    }
    let groupId = t.groupId === undefined ? -1 : t.groupId;
    if (group) groupId = await serial(() => addToMayaGroup(t.id, t.windowId));
    return { tabId: t.id, url: t.url || t.pendingUrl || '', windowId: t.windowId, groupId };
  },

  async 'tabs.activate'({ tabId, focus }) {
    const t = await chrome.tabs.update(tabId, { active: true });
    // v2: the window comes forward ONLY when asked. Maya activates a tab before every
    // click and keystroke (a background tab's renderer does not answer input), and the
    // old unconditional focus pulled Chrome over whatever Boss was doing, every click.
    if (focus === true) {
      try { await chrome.windows.update(t.windowId, { focused: true }); } catch (_) {}
    }
    return { tabId, windowId: t.windowId };
  },

  /** A tab handed to Boss (a login, a checkout he finishes himself) leaves Maya's group. */
  async 'tabs.ungroup'({ tabId }) {
    try { if (typeof chrome.tabs.ungroup === 'function') await chrome.tabs.ungroup(tabId); } catch (_) {}
    return { tabId };
  },

  async 'tabs.close'({ tabId }) {
    await detachTab(tabId);
    await chrome.tabs.remove(tabId);
    return { tabId };
  },

  /**
   * Maya ka kaam samet do: `tabIds` (sirf wo tabs jo Maya ke jobs ne khole) band
   * karo, aur baaki har attached tab se sirf detach (banner + glow hatta do).
   * `all: true` par poora browser band.
   *
   * Ye isliye chahiye tha ki `browser_close()` sirf Maya ki apni managed debug
   * Chrome band karta tha — aur extension wale raaste me aisi koi Chrome hoti
   * hi nahi. To wo kuch band kiye bina "band kar diya, Boss" bol deta tha.
   *
   * v1 har ATTACHED tab band karta tha — aur bole hue web_click ke baad us list
   * me Boss ka apna tab bhi hota tha. Ab attached hona saboot nahi hai: band sirf
   * wahi hota hai jiska naam Maya khud de.
   */
  async 'maya.close'({ all, tabIds }) {
    const mine = new Set(Array.isArray(tabIds) ? tabIds.filter(Number.isInteger) : []);
    let closed = 0;
    for (const tabId of mine) {
      await detachTab(tabId);
      try { await chrome.tabs.remove(tabId); closed++; } catch (_) { /* pehle hi ja chuka */ }
    }
    const others = [...attached];
    await Promise.all(others.map(detachTab));     // Boss ke tabs khule rehte hain
    if (!all) return { closed, detached: others.length + mine.size, windows: 0 };

    const wins = await chrome.windows.getAll({});
    let gone = 0;
    for (const w of wins) {
      try { await chrome.windows.remove(w.id); gone++; } catch (_) {}
    }
    return { closed, detached: others.length + mine.size, windows: gone };
  },

  /**
   * MAIN-world script injection. CDP Runtime.evaluate already MAIN world me
   * chalta hai, so ye sirf fallback hai — un pages ke liye jahan debugger
   * attach fail ho jaata hai but scripting allowed hai.
   */
  async inject({ tabId, code, args }) {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [code, args || null],
      func: (src, a) => {
        // eslint-disable-next-line no-new-func
        return new Function('args', src)(a);
      },
    });
    return res ? res.result : null;
  },
};

async function handleMessage(raw, peer, port) {
  let msg;
  try { msg = JSON.parse(raw); } catch (_) { return; }

  if (msg.ev === 'hello-ack') {
    // Ab pakka hai ki udhar Maya hai. Isi socket ko live maan lo.
    if (peer.ackTimer) { clearTimeout(peer.ackTimer); peer.ackTimer = null; }
    peer.acked = true;
    peer.pid = msg.pid;
    badUntil.delete(port);
    emptySweeps = 0;        // Maya mil gayi — agli baar phir tez dhoondhna
    rememberPort(port);     // agli baar seedha yahin dekho, poori range nahi
    setBadge();
    // MV3 worker ~30s idle par marta hai aur idle timer sirf WebSocket
    // **activity** par reset hota hai — socket khula rehna kaafi nahi.
    if (peer.hbTimer) clearInterval(peer.hbTimer);
    peer.hbTimer = setInterval(() => sendTo(peer, { ev: 'heartbeat' }), HEARTBEAT_MS);
    scheduleSweep();   // ab dheemi raftaar par
    return;
  }
  if (msg.ev === 'heartbeat-ack') return;   // sirf traffic ke liye tha

  const { id, op } = msg;
  const fn = OPS[op];
  if (!fn) { sendTo(peer, { id, ok: false, error: `Unknown op: ${op}` }); return; }
  try {
    const result = await fn(msg);
    sendTo(peer, { id, ok: true, result });
  } catch (e) {
    sendTo(peer, { id, ok: false, error: String(e && e.message || e) });
  }
}

// ── CDP events → Maya ──────────────────────────────────────────────────────

on('debugger.onEvent', chrome.debugger.onEvent, (source, method, params) => {
  if (source.tabId === undefined) return;
  broadcast({ ev: 'cdp', tabId: source.tabId, method, params: params || {} });
});

// Navigation par content script naya load hota hai aur glow gayab ho jaata hai —
// attached tab par use wapas laga do.
on('tabs.onUpdated', chrome.tabs.onUpdated, (tabId, info) => {
  if (info.status === 'complete' && attached.has(tabId)) glow(tabId, true);
});

on('debugger.onDetach', chrome.debugger.onDetach, (source, reason) => {
  if (source.tabId === undefined) return;
  attached.delete(source.tabId);
  glow(source.tabId, false);   // user ne banner ka "Cancel" dabaya ho sakta hai
  // reason "canceled_by_user" = user ne yellow infobar band kiya.
  broadcast({ ev: 'detached', tabId: source.tabId, reason: String(reason || '') });
});

on('tabs.onRemoved', chrome.tabs.onRemoved, (tabId) => {
  if (attached.delete(tabId)) broadcast({ ev: 'detached', tabId, reason: 'tab_closed' });
});

// v2: a tab opened FROM a tab Maya holds (a target=_blank link, a popup) is reported
// with its opener, so the browser job that clicked it — and no other — follows it.
// Tabs Boss opens himself are none of Maya's business and are not reported.
on('tabs.onCreated', chrome.tabs.onCreated, (t) => {
  if (!t || t.openerTabId === undefined || !attached.has(t.openerTabId)) return;
  broadcast({ ev: 'tab-created', tabId: t.id, openerTabId: t.openerTabId, windowId: t.windowId });
});

// ── lifecycle ──────────────────────────────────────────────────────────────

/**
 * MV3 service worker ~30s idle par mar jaata hai. Modern Chrome me WebSocket
 * activity timer reset karti hai, par guaranteed nahi — isliye alarm bhi.
 * Worker marna normal hai: koi persistent state nahi, reconnect automatic.
 */
// 0.5 = MV3 ka documented minimum. Isse kam dene par Chrome use clamp karke
// Errors panel me warning bhi likh deta hai.
try { chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 }); }
catch (e) { console.warn('[Maya] alarm create failed:', e); }
on('alarms.onAlarm', chrome.alarms.onAlarm, (a) => {
  // Alarm sirf worker ko zinda rakhne ke liye hai. Ye khud sweep NA kare — warna
  // backoff bekaar ho jaata hai: har 30s me ek jabardasti ka sweep chalta rehta.
  // scheduleSweep() ka apna timer hi asli sweeping karta hai; alarm bas itna dekhta
  // hai ki worker mar kar dobara jaga to timer wapas lag jaye.
  if (a.name !== KEEPALIVE_ALARM) return;
  if (sweepTimer === null && liveCount() === 0) bootSweep();   // parked ho to bootSweep kuch nahi karta
});

on('onStartup', chrome.runtime.onStartup, () => wake());
on('onInstalled', chrome.runtime.onInstalled, () => wake());
// NOTE: `chrome.runtime.onSuspend` yahan jaan-bujh kar NAHI hai — wo MV2
// event-page ka API tha aur MV3 service worker me maujood hi nahi. Register
// karne ki koshish sirf shor paida karti thi. Cleanup ki zaroorat bhi nahi:
// worker marne par Chrome khud debugger detach kar deta hai, aur onDetach
// hume bata deta hai.

// Popup "Test connection" ke liye.
on('onMessage', chrome.runtime.onMessage, (msg, _sender, reply) => {
  if (msg && msg.type === 'maya-status') {
    const live = [];
    for (const [port, p] of peers) if (p.acked) live.push(port);
    reply({
      connected: live.length > 0,
      port: live[0] || null,
      ports: live,
      extId: chrome.runtime.id,
      attached: [...attached],
    });
  }
  if (msg && msg.type === 'maya-wake') {
    // Maya ne khud jagaya (popup.html?wake=1): use abhi browser chahiye. Jo Maya pehle
    // se judi hai use mat todo — sirf dhoondho, aur port mila ho to sirf wahi.
    wake(Number(msg.port) || undefined);
    reply({ ok: true });
  }
  if (msg && msg.type === 'maya-reconnect') {
    // Sirf ek manual nudge — normally iski zaroorat nahi padni chahiye. User ne
    // khud maanga hai, to backoff reset karke poori range dekho.
    badUntil.clear();
    emptySweeps = 0;
    sweepsSinceFull = 0;
    for (const port of [...peers.keys()]) dropPeer(port);
    setParked(false);
    bootSweep(true);
    reply({ ok: true });
  }
  return true;  // async reply
});

setBadge();
// Worker har baar jagne par yahan se shuru hota hai. Yaad kiye hue port padho, phir
// wahi dekho — poori range nahi, warna har wake-up par 10 console errors girte hain.
bootSweep();
