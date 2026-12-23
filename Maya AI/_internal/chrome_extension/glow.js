/**
 * glow.js — content script jo Maya ka neon border page par chadhata hai.
 *
 * Background worker `maya-glow` message bhejta hai jab Maya kisi tab par kaam
 * shuru/khatam karti hai. Yahan ka kaam sirf itna hai: ek overlay banao ya hatao.
 * Poora animation CSS me hai (glow.css), yahan koi loop nahi chalta.
 *
 * Shadow DOM me rakha hai taaki page ki CSS ise chhoo na sake aur hamari CSS
 * page ko na bigaade — kuch sites `* { animation: none }` jaisa likhti hain.
 */
'use strict';

(function () {
  const ROOT_ID = 'maya-glow-host';
  let host = null;

  function build() {
    if (host && document.documentElement.contains(host)) return;

    host = document.createElement('div');
    host.id = ROOT_ID;
    // Host khud layout se bilkul bahar — page ka scroll/height na badle.
    host.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;pointer-events:none;' +
      'border:0;margin:0;padding:0;background:none';

    const shadow = host.attachShadow({ mode: 'open' });

    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = chrome.runtime.getURL('glow.css');

    const root = document.createElement('div');
    root.id = 'maya-glow-root';
    root.innerHTML =
      '<div class="maya-rim"></div>' +
      '<div class="maya-runner top"></div>' +
      '<div class="maya-runner right"></div>' +
      '<div class="maya-runner bottom"></div>' +
      '<div class="maya-runner left"></div>' +
      '<div class="maya-badge">' +
        '<i class="maya-dot"></i><b>MAYA</b><span>is working on this tab</span>' +
      '</div>';

    shadow.appendChild(link);
    shadow.appendChild(root);
    (document.body || document.documentElement).appendChild(host);
  }

  function destroy() {
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'maya-glow') return;
    if (msg.on) build();
    else destroy();
  });

  // Navigation ke baad content script naya lagta hai; background phir se
  // 'maya-glow' bhej dega, isliye yahan koi state yaad rakhne ki zaroorat nahi.
})();
