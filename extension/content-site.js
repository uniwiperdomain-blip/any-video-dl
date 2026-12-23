'use strict';
// Runs only on the downloader website (registered from background.js using config.json).
// Lets the page detect the extension and hand over a link.
document.documentElement.dataset.avdlExt = chrome.runtime.getManifest().version;
window.addEventListener('message', e => {
  if (e.source === window && e.data && e.data.avdl === 'req' && e.data.type === 'update') { chrome.runtime.sendMessage({ type: 'openUpdate' }); return; }
  if (e.source !== window || !e.data || e.data.avdl !== 'req' || (e.data.type !== 'grab' && e.data.type !== 'direct')) return;
  const kind = e.data.type;
  const reply = r => window.postMessage({ avdl: 'res', type: kind, ok: !!(r && r.ok), error: r && r.error }, '*');
  const d = e.data;
  const m = kind === 'direct'
    ? { type: 'direct', url: String(d.url || ''), protocol: d.protocol === 'hls' ? 'hls' : 'http', ext: String(d.ext || ''), headers: d.headers && typeof d.headers === 'object' ? d.headers : {}, pageUrl: String(d.pageUrl || ''), title: String(d.title || ''), height: Number(d.height) || 0 }
    : { type: 'grab', url: String(d.url || ''), title: String(d.title || ''), height: Number(d.height) || 0 };
  chrome.runtime.sendMessage(m).then(reply).catch(err => reply({ ok: false, error: String(err.message || err) }));
});
document.dispatchEvent(new CustomEvent('avdl-ready'));
