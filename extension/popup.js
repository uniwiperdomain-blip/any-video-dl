'use strict';
const $ = id => document.getElementById(id);
$('ver').textContent = chrome.runtime.getManifest().version;
const isNewer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
async function checkNow() {
  $('chk').textContent = 'Checking…';
  try {
    const cfg = await (await fetch(chrome.runtime.getURL('config.json'))).json();
    const v = (await (await fetch(cfg.server + '/api/extension-version', { cache: 'no-store' })).json()).version;
    const newer = isNewer(v, chrome.runtime.getManifest().version);
    await chrome.storage.local.set({ update: newer ? v : null });
    chrome.action.setBadgeText({ text: newer ? '↑' : '' }).catch(() => {});
    $('upd').hidden = !newer; $('uv').textContent = 'v' + v;
    $('chk').textContent = newer ? 'Update available' : 'Up to date ✔';
  } catch { $('chk').textContent = 'Could not check'; }
}
$('chk').onclick = e => { e.preventDefault(); checkNow(); };
checkNow();

const fmtSize = n => !n ? '' : n > 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1e3) + ' KB';
const LABEL = { hls: 'HLS stream', dash: 'DASH stream', video: 'Video', audio: 'Audio' };

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const key = 't' + tab.id;
  const list = ((await chrome.storage.session.get(key))[key] || []).slice();
  // Also look inside the page (video tags, og:video) for sources the network log can't see.
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
      const out = [];
      document.querySelectorAll('video,video source,audio,audio source,meta[property="og:video"],meta[property="og:video:url"]').forEach(e => out.push(e.currentSrc || e.src || e.content));
      return out.filter(u => u && /^https?:/i.test(u));
    } });
    for (const r of res) for (const u of r.result || []) if (!list.some(x => x.url === u)) list.push({ url: u, kind: /\.m3u8/i.test(u) ? 'hls' : 'video', size: 0 });
  } catch { /* restricted page */ }

  const title = (tab.title || 'video').replace(/\s*[-|–].*$/, '').trim() || 'video';
  if (!list.length) $('empty').hidden = false;
  for (const it of list.reverse()) {
    const el = document.createElement('div'); el.className = 'item';
    let name; try { const u = new URL(it.url); name = u.hostname + u.pathname; } catch { name = it.url; }
    el.innerHTML = `<span class="tag">${LABEL[it.kind] || it.kind}</span><span class="mute small">${fmtSize(it.size)}</span><b></b><div class="row"></div>`;
    el.querySelector('b').textContent = name.length > 90 ? name.slice(0, 45) + '…' + name.slice(-40) : name;
    const row = el.querySelector('.row');
    const msg = document.createElement('span'); msg.className = 'small';
    if (it.kind === 'dash') { msg.className += ' mute'; msg.textContent = 'DASH is not supported yet'; row.append(msg); }
    else {
      const b = document.createElement('button'); b.textContent = it.kind === 'hls' ? 'Download…' : 'Download';
      b.onclick = async () => {
        if (it.kind === 'hls') {
          chrome.tabs.create({ url: chrome.runtime.getURL('downloader.html') + '?' + new URLSearchParams({ src: it.url, ref: tab.url, title }) });
        } else {
          b.disabled = true;
          const r = await chrome.runtime.sendMessage({ type: 'download', url: it.url, ref: tab.url, title });
          msg.textContent = r.ok ? 'Started — see your downloads.' : (r.error || 'Failed'); msg.className = 'small ' + (r.ok ? 'mute' : 'err');
          setTimeout(() => { b.disabled = false; }, 1500);
        }
      };
      const c = document.createElement('button'); c.className = 'alt'; c.textContent = 'Copy link';
      c.onclick = () => navigator.clipboard.writeText(it.url).then(() => { c.textContent = 'Copied'; setTimeout(() => c.textContent = 'Copy link', 1200); });
      row.append(b, c, msg);
    }
    $('list').append(el);
  }
})();
