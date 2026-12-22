'use strict';
// Service worker: detects media requests per tab, sets Referer for downloads, checks for updates.

const key = id => `t${id}`;
let chain = Promise.resolve();
const enqueue = fn => (chain = chain.then(fn, fn));

async function getList(tabId) { const o = await chrome.storage.session.get(key(tabId)); return o[key(tabId)] || []; }
async function setList(tabId, list) {
  await chrome.storage.session.set({ [key(tabId)]: list });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#4f8cff' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: list.length ? String(list.length) : '' }).catch(() => {});
}

chrome.webRequest.onHeadersReceived.addListener(d => {
  if (d.tabId < 0 || d.method !== 'GET' || d.statusCode >= 400) return;
  const h = {};
  for (const x of d.responseHeaders || []) h[x.name.toLowerCase()] = x.value || '';
  const ct = (h['content-type'] || '').split(';')[0].trim().toLowerCase();
  const path = d.url.split(/[?#]/)[0].toLowerCase();
  let kind = null;
  if (/mpegurl/.test(ct) || path.endsWith('.m3u8')) kind = 'hls';
  else if (/dash\+xml/.test(ct) || path.endsWith('.mpd')) kind = 'dash';
  else if (ct === 'video/mp2t' || /\.(ts|m4s|cmfv|cmfa)$/.test(path)) return; // segments, not the video itself
  else if (/^video\//.test(ct) || /\.(mp4|webm|m4v|mov|mkv|flv)$/.test(path)) kind = 'video';
  else if (/^audio\//.test(ct) || /\.(mp3|m4a|ogg|opus)$/.test(path)) kind = 'audio';
  if (!kind) return;
  let size = parseInt(h['content-length'] || '0', 10) || 0;
  const m = /\/(\d+)$/.exec(h['content-range'] || '');
  if (m) size = +m[1];
  if ((kind === 'video' || kind === 'audio') && size && size < 150000) return; // pixels, previews, ads
  enqueue(async () => {
    const list = await getList(d.tabId);
    const i = list.findIndex(x => x.url === d.url);
    const item = { url: d.url, kind, size: size || (i >= 0 ? list[i].size : 0), ct, t: Date.now() };
    if (i >= 0) list[i] = item; else list.push(item);
    await setList(d.tabId, list.slice(-30));
  });
}, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] }, ['responseHeaders']);

chrome.webNavigation.onCommitted.addListener(d => { if (d.frameId === 0) enqueue(() => setList(d.tabId, [])); });
chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove(key(id)));

// ---- Referer/Origin rewriting so protected media hosts accept our requests ----
const hashId = s => { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return (h % 900000) + 100; };
async function allowReferer(hosts, ref) {
  if (!ref) return;
  let origin; try { origin = new URL(ref).origin; } catch { return; }
  const rules = hosts.map(host => ({
    id: hashId(host + '|' + ref), priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: [
      { header: 'referer', operation: 'set', value: ref },
      { header: 'origin', operation: 'set', value: origin } ] },
    condition: { requestDomains: [host], resourceTypes: ['xmlhttprequest', 'media', 'other'] }
  }));
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map(r => r.id), addRules: rules });
}

const safeName = s => (String(s || 'video').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100)) || 'video';

chrome.runtime.onMessage.addListener((msg, _s, send) => {
  (async () => {
    if (msg.type === 'referer') { await allowReferer(msg.hosts || [], msg.ref); return send({ ok: true }); }
    if (msg.type === 'download') {
      await allowReferer([new URL(msg.url).hostname], msg.ref);
      const ext = (new URL(msg.url).pathname.match(/\.([a-z0-9]{2,4})$/i) || [])[1] || 'mp4';
      const id = await chrome.downloads.download({ url: msg.url, filename: `${safeName(msg.title)}.${ext}` });
      return send({ ok: true, id });
    }
    send({ ok: false });
  })().catch(e => send({ ok: false, error: String(e.message || e) }));
  return true;
});

// ---- update check (see update.js): compares with the version the website serves ----
const isNewer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 4; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
async function checkUpdate() {
  try {
    const cfg = await (await fetch(chrome.runtime.getURL('config.json'))).json();
    const v = await (await fetch(cfg.server + '/api/extension-version', { cache: 'no-store' })).json();
    const cur = chrome.runtime.getManifest().version;
    const newer = isNewer(v.version, cur);
    await chrome.storage.local.set({ update: newer ? v.version : null });
    chrome.action.setBadgeText({ text: newer ? '↑' : '' }).catch(() => {});
  } catch { /* offline or no config */ }
}
chrome.runtime.onInstalled.addListener(() => { chrome.alarms.create('upd', { periodInMinutes: 360 }); checkUpdate(); });
chrome.runtime.onStartup.addListener(checkUpdate);
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'upd') checkUpdate(); });
