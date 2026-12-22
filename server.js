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
const INFO_TIMEOUT_MS = 45_000;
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
const baseArgs = ['--no-playlist', '--no-cache-dir', '--no-warnings', '--no-mtime', '--ignore-config', ...impersonate];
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
app.post('/api/info', async (req, res) => {
  let url;
  try { url = await validateUrl(req.body && req.body.url); } catch (e) { return res.status(400).json({ error: e.message }); }

  const p = spawn(YTDLP, [...baseArgs, '-J', url], { env: procEnv });
  let out = '', err = '';
  const timer = setTimeout(() => p.kill('SIGKILL'), INFO_TIMEOUT_MS);
  p.stdout.on('data', d => { out += d; if (out.length > 30e6) p.kill('SIGKILL'); });
  p.stderr.on('data', d => { err += d; });
  p.on('error', () => { clearTimeout(timer); res.status(500).json({ error: 'yt-dlp is not available on the server' }); });
  p.on('close', code => {
    clearTimeout(timer);
    if (res.headersSent) return;
    if (code !== 0) return res.status(422).json({ error: friendlyError(err, 'Could not read this URL') });
    let j;
    try { j = JSON.parse(out); } catch { return res.status(500).json({ error: 'Unexpected response from extractor' }); }
    const fmts = j.formats || (j.url ? [{ ...j }] : []);
    const hasV = f => f.vcodec && f.vcodec !== 'none';
    const hasA = f => f.acodec && f.acodec !== 'none';
    const progressive = fmts.filter(f => hasV(f) && (hasA(f) || f.acodec === undefined));
    const videoOnly = fmts.filter(f => hasV(f) && !hasA(f) && f.acodec === 'none');
    const audioOnly = fmts.filter(f => hasA(f) && !hasV(f));

    const heights = [...new Set([...progressive, ...videoOnly].map(f => f.height).filter(Boolean))].sort((a, b) => b - a);
    const options = [];
    for (const h of heights) {
      const prog = progressive.filter(f => f.height === h).sort((a, b) => (b.tbr || 0) - (a.tbr || 0))[0];
      if (prog) options.push({ type: 'video', height: h, merge: false, ext: EXT_OK.has(prog.ext) ? prog.ext : 'mp4' });
      else if (audioOnly.length) options.push({ type: 'video', height: h, merge: true, ext: 'mkv' });
    }
    if (!options.length && fmts.length) options.push({ type: 'video', height: 0, merge: false, ext: EXT_OK.has(j.ext) ? j.ext : 'mp4' });
    if (audioOnly.length) {
      const best = audioOnly.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
      options.push({ type: 'audio', ext: EXT_OK.has(best.ext) ? best.ext : 'm4a' });
    }
    res.json({ title: j.title || 'video', thumbnail: j.thumbnail || null, duration: j.duration || null, uploader: j.uploader || null, site: j.extractor_key || null, options });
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
