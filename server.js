'use strict';
const express = require('express');
const { spawn } = require('node:child_process');
const dns = require('node:dns').promises;
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 3000;
const MAX_JOBS = Number(process.env.MAX_CONCURRENT) || 4; // simultaneous downloads (global)
const MAX_JOBS_PER_IP = Number(process.env.MAX_PER_IP) || 2;
const INFO_TIMEOUT_MS = 40_000;
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const EXT_OK = new Set(['mp4', 'webm', 'mkv', 'm4a', 'mp3', 'opus', 'ogg', 'aac', 'mov', 'flv', 'ts', 'wav']);

const app = express();
app.set('trust proxy', true); // behind Dokploy/Traefik
app.disable('x-powered-by');
app.use(express.json({ limit: '4kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- helpers ----------
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

// Only public http(s) URLs (basic SSRF guard).
async function validateUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new Error('Invalid URL'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs are supported');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error('Could not resolve host');
  if (addrs.some(a => isPrivateIp(a.address))) throw new Error('URL points to a private address');
  return u.toString();
}

// IMPERSONATE=0 disables the browser-like TLS fingerprint used for the generic extractor.
const impersonate = process.env.IMPERSONATE === '0' ? [] : ['--extractor-args', 'generic:impersonate', '--js-runtimes', 'node'];
const baseArgs = ['--no-playlist', '--no-cache-dir', '--no-warnings', '--no-mtime', '--ignore-config', '--socket-timeout', '15', '--extractor-retries', '1', ...impersonate];
const procEnv = { ...process.env, HOME: '/tmp', XDG_CACHE_HOME: '/tmp' };

// Turn raw yt-dlp errors into something readable.
function friendlyError(raw, fallback) {
  const line = (String(raw).split('\n').filter(Boolean).pop() || fallback).replace(/^ERROR:\s*/, '');
  if (/anti-bot|cloudflare|HTTP Error 403/i.test(line)) return 'This site blocks automated downloads (bot protection), so it can\'t be fetched from the server.';
  if (/Unsupported URL|no video formats|Unable to extract/i.test(line)) return 'No downloadable video was found on that page.';
  return line;
}

const safeName = s => (String(s || 'video').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120)) || 'video';

// ---------- queue ----------
// A "ticket" is a download slot reservation. States: waiting -> ready (slot granted, must be claimed
// within READY_TTL_MS) -> active (download streaming). Waiting tickets expire if the client stops polling.
const MAX_QUEUE = Number(process.env.MAX_QUEUE) || 50;
const POLL_TTL_MS = 15_000, READY_TTL_MS = 30_000;
const tickets = new Map(); // id -> { ip, state, seen, readyAt }
const queue = []; // ids of waiting tickets, FIFO
const slotsUsed = () => { let n = 0; for (const t of tickets.values()) if (t.state !== 'waiting') n++; return n; };
function pump() {
  while (queue.length && slotsUsed() < MAX_JOBS) {
    const t = tickets.get(queue.shift());
    if (t) { t.state = 'ready'; t.readyAt = Date.now(); }
  }
}
function release(id) {
  const i = queue.indexOf(id);
  if (i >= 0) queue.splice(i, 1);
  tickets.delete(id);
  pump();
}
setInterval(() => {
  const now = Date.now();
  for (const [id, t] of tickets) {
    if ((t.state === 'waiting' && now - t.seen > POLL_TTL_MS) || (t.state === 'ready' && now - t.readyAt > READY_TTL_MS)) release(id);
  }
  pump();
}, 5000).unref();

// ---------- API ----------
const infoCache = new Map(); // url -> { at, data }   (metadata only, never video data)
const INFO_TTL_MS = 5 * 60_000, MAX_INFO = Number(process.env.MAX_INFO) || 4;
let infoActive = 0;
const infoWaiters = [];
const infoAcquire = () => infoActive < MAX_INFO ? (infoActive++, Promise.resolve()) : new Promise(r => infoWaiters.push(r));
const infoRelease = () => { const n = infoWaiters.shift(); if (n) n(); else infoActive--; };
setInterval(() => { const now = Date.now(); for (const [k, v] of infoCache) if (now - v.at > INFO_TTL_MS) infoCache.delete(k); }, 60_000).unref();

const okExt = (e, d) => (EXT_OK.has(e) ? e : d);

function buildInfo(j) {
  if (j._type === 'playlist' && j.entries && j.entries.length) j = { ...j.entries[0], title: j.entries[0].title || j.title };
  const fmts = (j.formats && j.formats.length ? j.formats : (j.url ? [j] : [])).filter(f => f && (f.url || f.manifest_url || f.fragments));
  const isNone = c => c === 'none';
  const hasV = f => !isNone(f.vcodec) && (f.vcodec || f.height || f.width || f.video_ext !== 'none');
  const audioOnlyF = f => isNone(f.vcodec) && !isNone(f.acodec);
  const videoOnlyF = f => !isNone(f.vcodec) && isNone(f.acodec) && f.vcodec;
  const audioOnly = fmts.filter(audioOnlyF);
  const videoOnly = fmts.filter(videoOnlyF);
  // anything else with video (incl. unknown codecs, direct files, HLS) counts as a complete download
  const progressive = fmts.filter(f => !audioOnlyF(f) && !videoOnlyF(f) && hasV(f));

  const options = [];
  const heights = [...new Set([...progressive, ...videoOnly].map(f => f.height).filter(Boolean))].sort((a, b) => b - a);
  for (const h of heights) {
    const prog = progressive.filter(f => f.height === h).sort((a, b) => (b.tbr || 0) - (a.tbr || 0))[0];
    if (prog) options.push({ type: 'video', height: h, merge: false, ext: okExt(prog.ext, 'mp4') });
    else if (audioOnly.length) options.push({ type: 'video', height: h, merge: true, ext: 'mkv' });
  }
  // No usable heights (direct links, unknown metadata): offer the extractor's best pick.
  if (!options.length && fmts.length) {
    const best = progressive[progressive.length - 1] || fmts[fmts.length - 1];
    options.push({ type: 'video', height: 0, merge: false, ext: okExt(best.ext || j.ext, 'mp4') });
  }
  if (audioOnly.length) {
    const best = [...audioOnly].sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
    options.push({ type: 'audio', ext: okExt(best.ext, 'm4a') });
  }
  return { title: j.title || 'video', thumbnail: j.thumbnail || null, duration: j.duration || null, uploader: j.uploader || null, site: j.extractor_key || null, options };
}

app.post('/api/info', async (req, res) => {
  let url;
  try { url = await validateUrl(req.body && req.body.url); } catch (e) { return res.status(400).json({ error: e.message }); }

  const hit = infoCache.get(url);
  if (hit && Date.now() - hit.at < INFO_TTL_MS) return res.json(hit.data);

  let aborted = false, p = null;
  res.on('close', () => { if (!res.writableEnded) { aborted = true; if (p) p.kill('SIGKILL'); } });
  await infoAcquire();
  if (aborted) return infoRelease();

  let out = '', err = '', settled = false;
  const finish = (status, body) => {
    if (settled) return; settled = true; clearTimeout(timer); infoRelease();
    if (!aborted && !res.headersSent) res.status(status).json(body);
  };
  p = spawn(YTDLP, [...baseArgs, '-J', '--no-playlist', '--skip-download', url], { env: procEnv });
  const timer = setTimeout(() => { p.kill('SIGKILL'); finish(504, { error: 'The site took too long to respond. Try again.' }); }, INFO_TIMEOUT_MS);
  p.stdout.on('data', d => { out += d; if (out.length > 30e6) p.kill('SIGKILL'); });
  p.stderr.on('data', d => { err += d; });
  p.on('error', () => finish(500, { error: 'yt-dlp is not available on the server' }));
  p.on('close', code => {
    if (code !== 0) return finish(422, { error: friendlyError(err, 'Could not read this URL') });
    let data;
    try { data = buildInfo(JSON.parse(out)); } catch { return finish(500, { error: 'Unexpected response from extractor' }); }
    if (!data.options.length) return finish(422, { error: 'No downloadable video was found on that page.' });
    infoCache.set(url, { at: Date.now(), data });
    finish(200, data);
  });
});

app.post('/api/queue/join', (req, res) => {
  const ip = req.ip;
  let mine = 0;
  for (const t of tickets.values()) if (t.ip === ip) mine++;
  if (mine >= MAX_JOBS_PER_IP) return res.status(429).json({ error: `You already have ${mine} download(s) in progress or queued` });
  if (queue.length >= MAX_QUEUE) return res.status(503).json({ error: 'The queue is full, please try again later' });
  const id = randomUUID();
  tickets.set(id, { ip, state: 'waiting', seen: Date.now(), readyAt: 0 });
  queue.push(id);
  pump();
  res.json({ id, ...ticketStatus(id) });
});
function ticketStatus(id) {
  const t = tickets.get(id);
  if (!t) return { state: 'gone' };
  return { state: t.state, position: t.state === 'waiting' ? queue.indexOf(id) + 1 : 0, queued: queue.length };
}
app.get('/api/queue/:id', (req, res) => {
  const t = tickets.get(req.params.id);
  if (t) t.seen = Date.now();
  res.json(ticketStatus(req.params.id));
});
app.delete('/api/queue/:id', (req, res) => {
  const t = tickets.get(req.params.id);
  if (t && t.state !== 'active') release(req.params.id);
  res.json({ ok: true });
});

app.get('/api/download', async (req, res) => {
  const { type, title } = req.query;
  const ext = EXT_OK.has(req.query.ext) ? req.query.ext : 'mp4';
  const height = Math.min(Math.max(parseInt(req.query.height, 10) || 0, 0), 8640);
  const merge = req.query.merge === '1';
  let url;
  try { url = await validateUrl(req.query.url); } catch (e) { return res.status(400).json({ error: e.message }); }

  const tid = String(req.query.ticket || '');
  const ticket = tickets.get(tid);
  if (!ticket || ticket.state !== 'ready') return res.status(410).json({ error: 'Your download slot expired, please try again' });
  ticket.state = 'active';

  let format;
  if (type === 'audio') format = 'ba/b';
  else if (!height) format = 'b/bv*+ba';
  else format = merge ? `bv*[height<=${height}]+ba/b[height<=${height}]` : `b[height<=${height}]/bv*[height<=${height}]+ba/b`;

  const args = [...baseArgs, '-f', format, '--merge-output-format', 'mkv', '-o', '-', '--quiet', url];
  const p = spawn(YTDLP, args, { env: procEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '', started = false, finished = false;
  const done = () => { if (!finished) { finished = true; release(tid); } };
  p.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-10000); });
  p.on('error', () => { done(); if (!res.headersSent) res.status(500).json({ error: 'yt-dlp is not available on the server' }); });
  p.on('close', code => {
    done();
    if (!started && !res.headersSent) res.status(502).json({ error: friendlyError(err, `Download failed (${code})`) });
    else if (!res.writableEnded) res.end();
  });
  // Stop work as soon as the browser goes away (cancelled download).
  res.on('close', () => { if (p.exitCode === null) p.kill('SIGKILL'); });

  // Send headers only after the first byte so failures return a clean JSON error.
  p.stdout.once('data', first => {
    started = true;
    const name = `${safeName(title)}.${ext}`;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    res.write(first);
    p.stdout.pipe(res);
  });
});

app.get('/healthz', (_req, res) => res.send('ok'));

app.listen(PORT, () => console.log(`any-video-dl listening on :${PORT}`));
