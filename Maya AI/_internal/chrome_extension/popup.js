'use strict';

const $ = (id) => document.getElementById(id);

function render(s) {
  const ok = s && s.connected;
  $('dot').className = 'dot ' + (ok ? 'on' : 'off');
  $('status').textContent = ok ? 'Maya se connected' : 'Maya se connected nahi';
  // Ek se zyada Maya ek saath chal sakti hain (dev me aam hai) — extension
  // sabse juda rehta hai, isliye saare live ports dikha do.
  const ports = (s && s.ports && s.ports.length) ? s.ports : (s && s.port ? [s.port] : []);
  $('port').textContent = ports.length
    ? `Port: 127.0.0.1:${ports.join(', ')}`
    : '';
  $('extid').textContent = s ? `ID: ${s.extId}` : '';
  $('hint').textContent = ok
    ? (s.attached && s.attached.length
        ? `${s.attached.length} tab par active hai.`
        : 'Ready — Maya isi Chrome me kaam karegi, aapke apne logins ke saath.')
    : 'Maya chal rahi hai? App start karein — extension khud connect ho jayega.';
}

function refresh() {
  chrome.runtime.sendMessage({ type: 'maya-status' }, (s) => {
    if (chrome.runtime.lastError) { render(null); return; }
    render(s);
  });
}

$('reconnect').addEventListener('click', () => {
  $('status').textContent = 'Reconnecting…';
  chrome.runtime.sendMessage({ type: 'maya-reconnect' }, () => setTimeout(refresh, 700));
});

// Wake mode — Maya opened this page herself (`chrome-extension://…/popup.html?wake=1`)
// because she needs the bridge NOW. Opening the page already woke the worker; asking it
// to reconnect skips whatever backoff timer it was sitting on (up to 60 s). Once it is
// connected, or after 20 s, the tab closes itself: it was never Boss's tab.
const WAKE = new URLSearchParams(location.search).has('wake');
if (WAKE) {
  document.title = 'Maya — connecting…';
  // 'maya-wake', not 'maya-reconnect': a wake must not drop a Maya already connected
  // (dev + installed can both be running).
  const port = Number(new URLSearchParams(location.search).get('port')) || undefined;
  chrome.runtime.sendMessage({ type: 'maya-wake', port }, () => { void chrome.runtime.lastError; });
  const started = Date.now();
  // Never the LAST tab of its window: closing it closes the window, and the last window
  // takes the browser — and this extension — down with it. 2026-12-07, the fleet: a closed
  // Chrome started with only this page dropped the bridge 0.1 s after it connected, so
  // "gaana chalao" failed whenever Chrome was closed. Alone in its window, the page turns
  // into a New Tab page instead.
  const closeMe = () => {
    try {
      chrome.tabs.getCurrent((t) => {
        if (!t || t.id == null) return;
        chrome.tabs.query({ windowId: t.windowId }, (tabs) => {
          void chrome.runtime.lastError;
          if (tabs && tabs.length > 1) { chrome.tabs.remove(t.id); return; }
          chrome.tabs.update(t.id, { url: 'chrome://newtab/' }, () => { void chrome.runtime.lastError; });
        });
      });
    } catch (_) { /* not a tab (the real popup) — nothing to close */ }
  };
  const poll = setInterval(() => {
    chrome.runtime.sendMessage({ type: 'maya-status' }, (s) => {
      void chrome.runtime.lastError;
      if ((s && s.connected) || Date.now() - started > 20000) {
        clearInterval(poll);
        setTimeout(closeMe, 400);
      }
    });
  }, 300);
}

refresh();
setInterval(refresh, 1500);
