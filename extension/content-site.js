'use strict';
// Runs only on the downloader website (registered from background.js using config.json).
// Lets the page detect the extension and hand over a link.
document.documentElement.dataset.avdlExt = chrome.runtime.getManifest().version;
window.addEventListener('message', e => {
  if (e.source === window && e.data && e.data.avdl === 'req' && e.data.type === 'update') { chrome.runtime.sendMessage({ type: 'openUpdate' }); return; }
  if (e.source !== window || !e.data || e.data.avdl !== 'req' || e.data.type !== 'grab') return;
  const reply = r => window.postMessage({ avdl: 'res', type: 'grab', ok: !!(r && r.ok), error: r && r.error }, '*');
  chrome.runtime.sendMessage({ type: 'grab', url: String(e.data.url || ''), title: String(e.data.title || ''), height: Number(e.data.height) || 0 }).then(reply).catch(err => reply({ ok: false, error: String(err.message || err) }));
});
document.dispatchEvent(new CustomEvent('avdl-ready'));
