'use strict';
// Click-to-update for an unpacked extension: download the latest zip from the website, write the files
// over the extension folder (picked once by the user), then reload the extension.
const $ = id => document.getElementById(id);
const cur = chrome.runtime.getManifest().version;
$('cur').textContent = 'v' + cur;
let server = '', latest = null, dir = null;

const idb = () => new Promise((res, rej) => { const r = indexedDB.open('avdl', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const idbGet = async k => { const db = await idb(); return new Promise(res => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(null); }); };
const idbSet = async (k, v) => { const db = await idb(); return new Promise(res => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); }); };

async function checkDir(h) {
  try { const f = await (await h.getFileHandle('manifest.json')).getFile(); return JSON.parse(await f.text()).name === chrome.runtime.getManifest().name; } catch { return false; }
}
function refresh() {
  $('go').disabled = !(dir && latest);
  $('folderInfo').textContent = dir ? 'Folder: ' + dir.name : 'No folder selected yet.';
}

(async () => {
  try {
    server = (await (await fetch(chrome.runtime.getURL('config.json'))).json()).server;
    latest = (await (await fetch(server + '/api/extension-version', { cache: 'no-store' })).json()).version;
    $('latest').textContent = 'v' + latest + (latest === cur ? ' (up to date)' : '');
  } catch { $('latest').textContent = 'could not reach the website'; }
  dir = await idbGet('dir');
  if (dir && !(await checkDir(dir))) dir = null;
  refresh();
})();

$('pick').onclick = async () => {
  try {
    const h = await showDirectoryPicker({ id: 'avdl-ext', mode: 'readwrite' });
    if (!(await checkDir(h))) { $('msg').textContent = 'That folder does not contain this extension’s manifest.json.'; return; }
    dir = h; await idbSet('dir', h); $('msg').textContent = ''; refresh();
  } catch { /* cancelled */ }
};

async function unzip(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  let e = buf.byteLength - 22; while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('Not a zip file');
  const n = dv.getUint16(e + 10, true); let p = dv.getUint32(e + 16, true); const out = [];
  for (let i = 0; i < n; i++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    if (name.endsWith('/')) continue;
    const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
    let data = u8.subarray(start, start + csize);
    if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    else if (method !== 0) throw new Error('Unsupported zip method');
    out.push({ name, data });
  }
  return out;
}

$('go').onclick = async () => {
  $('go').disabled = true; $('msg').textContent = 'Downloading…';
  try {
    if ((await dir.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('Write permission was not granted.');
    const r = await fetch(server + '/extension.zip', { cache: 'no-store' }); if (!r.ok) throw new Error('Download failed (HTTP ' + r.status + ')');
    const files = await unzip(await r.arrayBuffer());
    if (!files.some(f => f.name === 'manifest.json')) throw new Error('The update package is invalid.');
    $('msg').textContent = 'Installing…';
    for (const f of files) {
      const parts = f.name.split('/'); let d = dir;
      for (const part of parts.slice(0, -1)) d = await d.getDirectoryHandle(part, { create: true });
      const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
      await w.write(f.data); await w.close();
    }
    $('msg').textContent = 'Updated — reloading the extension…';
    setTimeout(() => chrome.runtime.reload(), 600);
  } catch (e) { $('msg').textContent = 'Update failed: ' + e.message; $('go').disabled = false; }
};
