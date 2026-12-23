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
    await maybeStart(d.tabId, item);
  });
}, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] }, ['responseHeaders']);

chrome.webNavigation.onCommitted.addListener(d => { if (d.frameId === 0) enqueue(() => setList(d.tabId, [])); });
chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove(key(id)));

// ---- Referer/Origin rewriting so protected media hosts accept our requests ----
const hashId = s => { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return (h % 900000) + 100; };
const HDR_OK = new Set(['referer', 'origin', 'user-agent', 'cookie', 'accept', 'accept-language']);
async function allowReferer(hosts, ref, headers) {
  const set = [];
  for (const [k, v] of Object.entries(headers || {})) {
    const n = k.toLowerCase();
    if (HDR_OK.has(n) && typeof v === 'string' && v.length < 4000 && /^[\x20-\x7e]*$/.test(v)) set.push({ header: n, operation: 'set', value: v });
  }
  if (ref) {
    let origin = null; try { origin = new URL(ref).origin; } catch {}
    if (origin && !set.some(h => h.header === 'referer')) set.push({ header: 'referer', operation: 'set', value: ref });
    if (origin && !set.some(h => h.header === 'origin')) set.push({ header: 'origin', operation: 'set', value: origin });
  }
  if (!set.length) return;
  const tag = JSON.stringify(set);
  const rules = hosts.map(host => ({
    id: hashId(host + '|' + tag), priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: set },
    condition: { requestDomains: [host], resourceTypes: ['xmlhttprequest', 'media', 'other'] }
  }));
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map(r => r.id), addRules: rules });
}

// ---- "grab" requests from the website: open the page, wait for the video, download it automatically ----
const gkey = id => `g${id}`;
const ALLOWED_EXT = new Set(['mp4', 'webm', 'm4v', 'mov', 'mkv', 'flv', 'mp3', 'm4a', 'ogg', 'opus']);
async function maybeStart(tabId, item) {
  if (item.kind === 'dash') return;
  const k = gkey(tabId);
  const g = (await chrome.storage.session.get(k))[k];
  if (!g) return;
  await chrome.storage.session.remove(k);
  if (Date.now() - g.t > 180000) return;
  const tab = await chrome.tabs.get(tabId);
  // Prefer the title the website already showed the user; fall back to the tab title.
  const title = g.title || (tab.title || 'video').replace(/\s*[-|–].*$/, '').trim() || 'video';
  if (item.kind === 'hls') {
    const params = { src: item.url, ref: tab.url, title };
    if (g.height) params.h = String(g.height);
    await chrome.tabs.create({ url: chrome.runtime.getURL('downloader.html') + '?' + new URLSearchParams(params) });
  } else {
    const e = ((new URL(item.url).pathname.match(/\.([a-z0-9]{2,4})$/i) || [])[1] || '').toLowerCase();
    await chrome.tabs.create({ url: chrome.runtime.getURL('downloader.html') + '?' + new URLSearchParams({ src: item.url, ref: tab.url, title, mode: 'file', ext: ALLOWED_EXT.has(e) ? e : 'mp4' }) });
  }
  chrome.scripting.executeScript({ target: { tabId }, func: () => { const b = document.getElementById('avdl-banner'); if (b) b.remove(); } }).catch(() => {});
}
async function grab(url, title, height) {
  let u; try { u = new URL(url); } catch { return { ok: false, error: 'Invalid link' }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, error: 'Invalid link' };
  const tab = await chrome.tabs.create({ url: u.toString(), active: true });
  await chrome.storage.session.set({ [gkey(tab.id)]: { t: Date.now(), title: String(title || '').slice(0, 200), height: Math.max(0, Math.min(Number(height) || 0, 8640)) } });
  return { ok: true };
}
function pageAssist() { // runs inside the grabbed page: banner + try to start the player
  if (window === top && !document.getElementById('avdl-banner')) {
    const d = document.createElement('div'); d.id = 'avdl-banner';
    d.textContent = 'Any Video Downloader is waiting for the video… press play if it does not start by itself.';
    d.style.cssText = 'position:fixed;z-index:2147483647;left:50%;top:8px;transform:translateX(-50%);background:#4f8cff;color:#fff;font:600 13px system-ui;padding:8px 14px;border-radius:8px;box-shadow:0 2px 10px #0006';
    document.documentElement.appendChild(d);
  }
  document.querySelectorAll('video').forEach(v => { v.muted = true; v.play().catch(() => {}); });
  for (const s of ['.vjs-big-play-button', '.jw-icon-display', '.plyr__control--overlaid', 'button[aria-label*="play" i]', '[class*="play-button" i]']) {
    const el = document.querySelector(s); if (el) { el.click(); break; }
  }
}
chrome.tabs.onUpdated.addListener((id, info) => {
  if (info.status !== 'complete') return;
  chrome.storage.session.get(gkey(id)).then(o => {
    if (!o[gkey(id)]) return;
    const go = () => chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, func: pageAssist }).catch(() => {});
    go(); setTimeout(go, 3000);
  });
});
chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove(gkey(id)));

async function registerSite() {
  try {
    const cfg = await (await fetch(chrome.runtime.getURL('config.json'))).json();
    if (!cfg.server) return;
    await chrome.scripting.unregisterContentScripts({ ids: ['site'] }).catch(() => {});
    await chrome.scripting.registerContentScripts([{ id: 'site', matches: [new URL(cfg.server).origin + '/*'], js: ['content-site.js'], runAt: 'document_start', persistAcrossSessions: true }]);
  } catch { /* no server configured */ }
}

// ---- "direct": the website already resolved the media link + headers on its server ----
// Files are fetched from an extension page (declarativeNetRequest header rewriting applies to fetch(),
// but NOT to chrome.downloads, which ignores it). If the site rejects the link, the page falls back to grab.
async function direct(m) {
  let u; try { u = new URL(m.url); } catch { return { ok: false, error: 'Invalid link' }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, error: 'Invalid link' };
  const params = { src: m.url, ref: m.pageUrl || '', title: String(m.title || 'video').slice(0, 200), hd: JSON.stringify(m.headers || {}) };
  if (m.protocol !== 'hls') { params.mode = 'file'; params.ext = ALLOWED_EXT.has(String(m.ext)) ? m.ext : 'mp4'; }
  if (m.height) params.h = String(m.height);
  await chrome.tabs.create({ url: chrome.runtime.getURL('downloader.html') + '?' + new URLSearchParams(params) });
  return { ok: true };
}

const safeName = s => (String(s || 'video').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100)) || 'video';

chrome.runtime.onMessage.addListener((msg, _s, send) => {
  (async () => {
    if (msg.type === 'referer') { await allowReferer(msg.hosts || [], msg.ref, msg.headers); return send({ ok: true }); }
    if (msg.type === 'openUpdate') { await chrome.tabs.create({ url: chrome.runtime.getURL('update.html') }); return send({ ok: true }); }
    if (msg.type === 'grab') return send(await grab(msg.url, msg.title, msg.height));
    if (msg.type === 'direct') return send(await direct(msg));
    if (msg.type === 'download') {
      const e = ((new URL(msg.url).pathname.match(/\.([a-z0-9]{2,4})$/i) || [])[1] || '').toLowerCase();
      await chrome.tabs.create({ url: chrome.runtime.getURL('downloader.html') + '?' + new URLSearchParams({ src: msg.url, ref: msg.ref || '', title: msg.title || 'video', mode: 'file', ext: ALLOWED_EXT.has(e) ? e : 'mp4' }) });
      return send({ ok: true });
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
chrome.runtime.onInstalled.addListener(() => { chrome.alarms.create('upd', { periodInMinutes: 360 }); checkUpdate(); registerSite(); });
chrome.runtime.onStartup.addListener(() => { checkUpdate(); registerSite(); });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'upd') checkUpdate(); });
