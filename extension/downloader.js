'use strict';
// Downloads an HLS stream segment by segment in the user's own browser and writes it straight to disk.
const q = new URLSearchParams(location.search);
const SRC = q.get('src'), REF = q.get('ref') || '', TITLE = (q.get('title') || 'video').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').trim().slice(0, 100) || 'video';
const HD = (() => { try { return JSON.parse(q.get('hd') || '{}'); } catch { return {}; } })();
const $ = id => document.getElementById(id);
const abs = (u, base) => new URL(u, base).toString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fail = m => { $('err').textContent = m; };
$('t').textContent = TITLE;
$('src').textContent = SRC;

async function allowReferer(urls) {
  if (!REF && !Object.keys(HD).length) return;
  const hosts = [...new Set(urls.map(u => new URL(u).hostname))];
  await chrome.runtime.sendMessage({ type: 'referer', hosts, ref: REF, headers: HD });
}
async function getText(u) {
  await allowReferer([u]);
  const r = await fetch(u, { credentials: 'include' });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' while loading the playlist');
  return r.text();
}
function attrs(s) {
  const o = {}, re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g; let m;
  while ((m = re.exec(s))) o[m[1]] = m[3] !== undefined ? m[3] : m[2];
  return o;
}
function parseMaster(txt, base) {
  const lines = txt.split(/\r?\n/), variants = [], audios = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#EXT-X-STREAM-INF:')) {
      const a = attrs(l.slice(18)); let j = i + 1;
      while (j < lines.length && (!lines[j].trim() || lines[j].startsWith('#'))) j++;
      if (lines[j]) variants.push({ bw: +a.BANDWIDTH || 0, res: a.RESOLUTION || '', audio: a.AUDIO, url: abs(lines[j].trim(), base) });
    } else if (l.startsWith('#EXT-X-MEDIA:')) {
      const a = attrs(l.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) audios.push({ group: a['GROUP-ID'], url: abs(a.URI, base), def: a.DEFAULT === 'YES' });
    }
  }
  variants.sort((x, y) => y.bw - x.bw);
  return { variants, audios };
}
function parseMedia(txt, base) {
  const segs = []; let seq = 0, key = null, map = null, range = null, lastEnd = 0, ended = false, dur = 0, nextDur = 0;
  for (const raw of txt.split(/\r?\n/)) {
    const l = raw.trim(); if (!l) continue;
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = +l.split(':')[1] || 0;
    else if (l.startsWith('#EXT-X-KEY:')) { const a = attrs(l.slice(11)); key = a.METHOD === 'NONE' ? null : { method: a.METHOD, uri: a.URI ? abs(a.URI, base) : null, iv: a.IV || null }; }
    else if (l.startsWith('#EXT-X-MAP:')) { const a = attrs(l.slice(11)); map = { url: abs(a.URI, base), range: a.BYTERANGE || null }; }
    else if (l.startsWith('#EXT-X-BYTERANGE:')) { const [n, o] = l.slice(17).split('@'); const off = o !== undefined ? +o : lastEnd; range = [off, off + +n - 1]; lastEnd = off + +n; }
    else if (l.startsWith('#EXTINF:')) nextDur = parseFloat(l.slice(8)) || 0;
    else if (l === '#EXT-X-ENDLIST') ended = true;
    else if (!l.startsWith('#')) { segs.push({ url: abs(l, base), key, idx: seq + segs.length, range }); dur += nextDur; range = null; }
  }
  return { segs, map, ended, dur };
}

// ---- sinks ----
async function fileSink(name, mime) {
  if (window.showSaveFilePicker) {
    const ext = name.slice(name.lastIndexOf('.'));
    const h = await showSaveFilePicker({ suggestedName: name, types: [{ description: 'Video', accept: { [mime]: [ext] } }] });
    const w = await h.createWritable();
    return { write: u => w.write(u), close: () => w.close(), abort: () => w.abort().catch(() => {}) };
  }
  return blobSink(name, mime);
}
function blobSink(name, mime) {
  const parts = [];
  return { write: u => { parts.push(u); }, abort: () => {}, close: () => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(parts, { type: mime })); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  } };
}

// ---- segment fetching / decrypting ----
const keyCache = new Map();
async function getKey(uri) {
  if (!keyCache.has(uri)) keyCache.set(uri, (async () => {
    await allowReferer([uri]);
    const r = await fetch(uri, { credentials: 'include' }); if (!r.ok) throw new Error('Could not load the decryption key (HTTP ' + r.status + ')');
    return crypto.subtle.importKey('raw', await r.arrayBuffer(), 'AES-CBC', false, ['decrypt']);
  })());
  return keyCache.get(uri);
}
function ivFor(seg) {
  if (seg.key.iv) { const h = seg.key.iv.replace(/^0x/i, '').padStart(32, '0'); return Uint8Array.from(h.match(/../g).map(x => parseInt(x, 16))); }
  const iv = new Uint8Array(16); new DataView(iv.buffer).setUint32(12, seg.idx); return iv;
}
async function getBytes(url, range, signal) {
  const headers = range ? { Range: `bytes=${range[0]}-${range[1]}` } : {};
  for (let a = 0; ; a++) {
    try {
      const r = await fetch(url, { credentials: 'include', headers, signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return new Uint8Array(await r.arrayBuffer());
    } catch (e) { if (signal.aborted || a >= 3) throw e; await sleep(800 * (a + 1)); }
  }
}
async function getSeg(seg, signal) {
  let b = await getBytes(seg.url, seg.range, signal);
  if (seg.key) {
    if (seg.key.method !== 'AES-128') throw new Error('This stream uses ' + seg.key.method + ' encryption (DRM), which cannot be downloaded.');
    b = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg) }, await getKey(seg.key.uri), b));
  }
  return b;
}

// ---- main download of one media playlist into a sink ----
let ctl = null;
async function downloadPlaylist(playlistUrl, sink, { raw, label }) {
  const pl = parseMedia(await getText(playlistUrl), playlistUrl);
  if (!pl.segs.length) throw new Error('The playlist has no segments.');
  await allowReferer([...pl.segs.map(s => s.url), ...(pl.map ? [pl.map.url] : [])]);
  const fmp4 = !!pl.map || /\.(m4s|mp4|cmfv|cmfa)(\?|$)/i.test(pl.segs[0].url);
  const convert = !fmp4 && !raw;
  let tx = null, outBuf = [], first = true;
  if (convert) {
    tx = new muxjs.mp4.Transmuxer();
    tx.on('data', s => {
      if (first) { const c = new Uint8Array(s.initSegment.byteLength + s.data.byteLength); c.set(s.initSegment, 0); c.set(s.data, s.initSegment.byteLength); outBuf.push(c); first = false; }
      else outBuf.push(s.data);
    });
  }
  const emit = async u => {
    if (!convert) return sink.write(u);
    tx.push(u); tx.flush();
    for (const o of outBuf.splice(0)) await sink.write(o);
  };
  if (pl.map) await sink.write(await getBytes(pl.map.url, pl.map.range ? (() => { const [n, o] = pl.map.range.split('@'); return [+o, +o + +n - 1]; })() : null, ctl.signal));

  const N = pl.segs.length, results = new Map(); let next = 0, done = 0, bytes = 0, err = null; const t0 = Date.now();
  const worker = async () => {
    while (!err) {
      const i = next++; if (i >= N) return;
      while (i - done > 12 && !err) await sleep(40);
      try { results.set(i, await getSeg(pl.segs[i], ctl.signal)); } catch (e) { err = err || e; }
    }
  };
  const workers = Array.from({ length: 4 }, worker);
  for (let i = 0; i < N; i++) {
    while (!results.has(i)) { if (err) break; await sleep(25); }
    if (err) break;
    const u = results.get(i); results.delete(i);
    await emit(u); bytes += u.byteLength; done = i + 1;
    $('pt').textContent = `${label}: segment ${done} of ${N}`;
    $('pb').style.width = (done / N * 100).toFixed(1) + '%';
    $('ps').textContent = `${(bytes / 1e6).toFixed(1)} MB · ${(bytes / 1e6 / ((Date.now() - t0) / 1000 || 1)).toFixed(1)} MB/s`;
  }
  await Promise.allSettled(workers);
  if (err) throw err;
  if (convert && first) throw new Error('Could not convert this stream to MP4 (unsupported codec). Try again with “Keep as raw .ts”.');
  return { fmp4, convert };
}

// ---- single-file mode (mp4/webm...): fetch with the right headers, stream to disk ----
const FILE_MODE = q.get('mode') === 'file';
const FILE_EXT = (q.get('ext') || 'mp4').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'mp4';
async function openPageInstead(why) {
  // The site refused the link: open the page in this browser so the extension can sniff the video itself.
  const pageUrl = REF || '';
  if (!pageUrl) return fail(why);
  $('setup').hidden = true; $('prog').hidden = true;
  $('err').textContent = why + ' Opening the video page instead…';
  await chrome.runtime.sendMessage({ type: 'grab', url: pageUrl, title: TITLE, height: parseInt(q.get('h'), 10) || 0 });
}
async function fileMain() {
  $('q').closest('label').hidden = true; $('rawRow').hidden = true; $('audioRow').hidden = true;
  $('go').textContent = 'Choose where to save & start';
  await allowReferer([SRC]);
  try {
    const r = await fetch(SRC, { credentials: 'include' });
    const bad = !r.ok || r.headers.get('content-length') === '0';
    if (r.body) r.body.cancel().catch(() => {});
    if (bad) return openPageInstead(r.ok ? 'The site returned an empty file.' : `The site rejected the link (HTTP ${r.status}).`);
    const len = +r.headers.get('content-length') || 0;
    $('info').textContent = (len ? `${(len / 1e6).toFixed(1)} MB. ` : '') + 'The file is saved directly to the location you choose. Keep this tab open until it finishes.';
    $('setup').hidden = false;
  } catch (e) { return openPageInstead('Could not reach the file (' + e.message + ').'); }
  $('go').onclick = async () => {
    const name = `${TITLE}.${FILE_EXT}`;
    let sink;
    try { sink = await fileSink(name, 'application/octet-stream'); } catch (e) { return fail(e.name === 'AbortError' ? 'Save cancelled.' : e.message); }
    ctl = new AbortController(); $('setup').hidden = true; $('prog').hidden = false; $('err').textContent = '';
    try {
      const r = await fetch(SRC, { credentials: 'include', signal: ctl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const total = +r.headers.get('content-length') || 0, rd = r.body.getReader(), t0 = Date.now(); let got = 0;
      for (;;) {
        const { done, value } = await rd.read(); if (done) break;
        await sink.write(value); got += value.byteLength;
        if (total) $('pb').style.width = (got / total * 100).toFixed(1) + '%';
        $('pt').textContent = total ? `${(got / 1e6).toFixed(1)} of ${(total / 1e6).toFixed(1)} MB` : `${(got / 1e6).toFixed(1)} MB`;
        $('ps').textContent = `${(got / 1e6 / ((Date.now() - t0) / 1000 || 1)).toFixed(1)} MB/s`;
      }
      if (!got) { await sink.abort(); return openPageInstead('The site returned an empty file.'); }
      await sink.close(); $('pt').textContent = 'Done ✔ saved as ' + name; $('pb').style.width = '100%'; $('cancel').hidden = true;
    } catch (e) { await sink.abort(); $('cancel').hidden = true; fail(ctl.signal.aborted ? 'Cancelled.' : 'Download failed: ' + e.message); }
  };
}

// ---- UI flow ----
let master = null;
(async () => {
  if (FILE_MODE) return fileMain();
  try {
    const txt = await getText(SRC);
    if (txt.includes('#EXT-X-STREAM-INF')) {
      master = parseMaster(txt, SRC);
      $('q').replaceChildren(...master.variants.map((v, i) => {
        const o = document.createElement('option'); o.value = i;
        o.textContent = `${v.res || 'Auto'} · ${(v.bw / 1e6).toFixed(1)} Mbps`; return o;
      }));
    } else {
      master = { variants: [{ url: SRC, bw: 0, res: 'Single quality' }], audios: [] };
      $('q').replaceChildren(new Option('Single quality', 0));
    }
    // The website told us which quality the user picked: preselect the closest one not above it.
    const want = parseInt(q.get('h'), 10) || 0;
    if (want && master.variants.length > 1) {
      const hs = master.variants.map((v, i) => ({ i, h: parseInt((v.res.split('x')[1]) || '0', 10) })).filter(x => x.h);
      const best = hs.filter(x => x.h <= want).sort((a, b) => b.h - a.h)[0] || hs.sort((a, b) => a.h - b.h)[0];
      if (best) $('q').value = best.i;
    }
    const upd = () => {
      const v = master.variants[$('q').value];
      const a = v.audio && master.audios.find(x => x.group === v.audio);
      $('audioRow').hidden = !a;
    };
    $('q').onchange = upd; upd();
    $('rawRow').hidden = false;
    $('info').textContent = 'Files are written directly to the location you choose. Keep this tab open until it finishes.';
    $('setup').hidden = false;
  } catch (e) { fail('Could not read the stream: ' + e.message); }
})();

$('go').onclick = async () => {
  const v = master.variants[$('q').value], raw = $('raw').checked;
  const fmp4Hint = /\.(m4s|mp4)(\?|$)/i.test(v.url);
  const ext = raw && !fmp4Hint ? 'ts' : 'mp4';
  const name = `${TITLE}.${ext}`;
  $('err').textContent = '';
  let sink;
  try { sink = await fileSink(name, ext === 'ts' ? 'video/mp2t' : 'video/mp4'); } catch (e) { return fail(e.name === 'AbortError' ? 'Save cancelled.' : e.message); }
  ctl = new AbortController(); $('setup').hidden = true; $('prog').hidden = false;
  try {
    await downloadPlaylist(v.url, sink, { raw, label: 'Video' });
    await sink.close();
    const a = v.audio && master.audios.find(x => x.group === v.audio);
    if (a && $('audio').checked) {
      const s2 = blobSink(`${TITLE} (audio).mp4`, 'audio/mp4');
      await downloadPlaylist(a.url, s2, { raw: false, label: 'Audio' }); s2.close();
    }
    $('pt').textContent = 'Done ✔ saved as ' + name; $('pb').style.width = '100%'; $('cancel').hidden = true;
  } catch (e) {
    await sink.abort(); $('cancel').hidden = true;
    fail(ctl.signal.aborted ? 'Cancelled.' : 'Download failed: ' + e.message);
  }
};
$('cancel').onclick = () => ctl && ctl.abort();
