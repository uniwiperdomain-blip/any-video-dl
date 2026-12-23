'use strict';
const express = require('express');
const resolver = require('./resolve');
const { walk, makeZip } = require('./zip');
const fs = require('node:fs');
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
// Pages are templated so canonical/OG URLs use whatever domain the site is served from.
const siteOrigin = req => (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
const pageCache = {};
const sendPage = file => (req, res) => {
  const f = path.join(__dirname, 'public', file);
  const html = (pageCache[file] = pageCache[file] || fs.readFileSync(f, 'utf8')).replace(/\{\{ORIGIN\}\}/g, siteOrigin(req));
  res.set('Cache-Control', 'public, max-age=300').type('html').send(html);
};
app.get(['/', '/index.html'], sendPage('index.html'));
app.get(['/extension', '/extension.html'], sendPage('extension.html'));
app.get('/robots.txt', (req, res) => res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /extension.zip\n\nSitemap: ${siteOrigin(req)}/sitemap.xml\n`));
const BUILT = new Date().toISOString().slice(0, 10);
app.get('/sitemap.xml', (req, res) => {
  const o = siteOrigin(req);
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    [['/', '1.0'], ['/extension', '0.7']].map(([p, pr]) => `  <url><loc>${o}${p}</loc><lastmod>${BUILT}</lastmod><priority>${pr}</priority></url>`).join('\n') + `\n</urlset>\n`);
});
app.use('/api', (_req, res, next) => { res.set('X-Robots-Tag', 'noindex, nofollow'); next(); });
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '1h' }));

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

// Cheap check used on every browser request: block localhost, .internal and private IP literals.
function isPublicSync(raw) {
  const u = new URL(raw);
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!/^https?:$/.test(u.protocol)) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return false;
  return !(net.isIP(h) && isPrivateIp(h));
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
const baseArgs = ['--no-playlist', '--no-cache-dir', '--no-warnings', '--no-mtime', '--ignore-config', '--socket-timeout', '15', ...(process.env.FORCE_IPV4 === '0' ? [] : ['--force-ipv4']), '--extractor-retries', '1', ...impersonate];
const procEnv = { ...process.env, HOME: '/tmp', XDG_CACHE_HOME: '/tmp' };

// Turn raw yt-dlp errors into something readable.
function friendlyError(raw, fallback) {
  const line = (String(raw).split('\n').filter(Boolean).pop() || fallback).replace(/^ERROR:\s*/, '');
  if (/anti-bot|cloudflare|HTTP Error 403/i.test(line)) return 'This site blocks automated downloads (bot protection), so it can\'t be fetched from the server.';
  if (/downloaded file is empty/i.test(line)) return 'The site returned an empty file — it is probably blocking this server. Try the browser extension instead.';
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

// Run `yt-dlp -J` and resolve { code, out, err }. job.p / job.aborted let the caller cancel it.
function runInfo(url, job, extra = [], timeoutMs = INFO_TIMEOUT_MS) {
  return new Promise(resolve => {
    let out = '', err = '', done = false, timedOut = false;
    const p = spawn(YTDLP, [...baseArgs, ...extra, '-J', '--no-playlist', '--skip-download', url], { env: procEnv });
    job.p = p;
    const timer = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, timeoutMs);
    const end = r => { if (done) return; done = true; clearTimeout(timer); resolve({ ...r, timedOut }); };
    p.stdout.on('data', d => { out += d; if (out.length > 30e6) p.kill('SIGKILL'); });
    p.stderr.on('data', d => { err += d; });
    p.on('error', () => end({ code: -1, out, err: 'yt-dlp is not available on the server', missing: true }));
    p.on('close', code => end({ code, out, err }));
  });
}
const parseInfo = r => { try { const d = buildInfo(JSON.parse(r.out)); return d.options.length ? d : null; } catch { return null; } };

app.post('/api/info', async (req, res) => {
  let url;
  try { url = await validateUrl(req.body && req.body.url); } catch (e) { return res.status(400).json({ error: e.message }); }

  const hit = infoCache.get(url);
  if (hit && Date.now() - hit.at < INFO_TTL_MS) return res.json(hit.data);

  const job = { p: null, aborted: false };
  res.on('close', () => { if (!res.writableEnded) { job.aborted = true; if (job.p) job.p.kill('SIGKILL'); } });
  await infoAcquire();
  const reply = (status, body) => { infoRelease(); if (!job.aborted && !res.headersSent) res.status(status).json(body); };
  if (job.aborted) return infoRelease();

  try {
    // 1) yt-dlp straight on the page URL (fast path)
    const r = await runInfo(url, job);
    if (job.aborted) return infoRelease();
    if (r.missing) return reply(500, { error: r.err });
    let data = r.code === 0 ? parseInfo(r) : null;
    if (data) { infoCache.set(url, { at: Date.now(), data }); return reply(200, data); }
    if (r.timedOut) return reply(408, { error: 'The site took too long to respond. Try again.' });

    // 2) headless browser: let the real player reveal its media URL, then hand that to yt-dlp
    if (resolver.ENABLED) {
      try {
        const found = await resolver.resolveMedia(url, { allowUrl: u => { try { return isPublicSync(u); } catch { return false; } } });
        for (const media of found.candidates) {
          if (job.aborted) return infoRelease();
          try { await validateUrl(media); } catch { continue; }
          const m = await runInfo(media, job, ['--referer', url]);
          const d = m.code === 0 ? parseInfo(m) : null;
          if (d) {
            data = { ...d, title: found.title || d.title, src: media, ref: url };
            infoCache.set(url, { at: Date.now(), data });
            return reply(200, data);
          }
        }
      } catch (e) { console.error('browser fallback failed:', e.message); }
    }
    return reply(422, { error: friendlyError(r.err, 'No downloadable video was found on that page.') });
  } catch (e) {
    return reply(500, { error: 'Unexpected error' });
  }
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

function formatFor(type, height, merge) {
  if (type === 'audio') return 'ba/b';
  if (!height) return 'b/bv*+ba';
  return merge ? `bv*[height<=${height}]+ba/b[height<=${height}]` : `b[height<=${height}]/bv*[height<=${height}]+ba/b`;
}

// The exact media link + headers/cookies yt-dlp would use for the chosen quality, so the user's browser
// (via the extension) can fetch it. Many sites bind these links to the requester's IP; the extension
// falls back to opening the page in the user's browser when that happens.
app.post('/api/direct', async (req, res) => {
  const b = req.body || {};
  let url, ref = null;
  try { url = await validateUrl(b.url); if (b.ref) ref = await validateUrl(b.ref); } catch (e) { return res.status(400).json({ error: e.message }); }
  const type = b.type === 'audio' ? 'audio' : 'video';
  const height = Math.min(Math.max(parseInt(b.height, 10) || 0, 0), 8640);
  const job = { p: null, aborted: false };
  res.on('close', () => { if (!res.writableEnded) { job.aborted = true; if (job.p) job.p.kill('SIGKILL'); } });
  await infoAcquire();
  try {
    if (job.aborted) return;
    const r = await runInfo(url, job, ['-f', formatFor(type, height, b.merge === true || b.merge === '1'), ...(ref ? ['--referer', ref] : [])]);
    if (r.code !== 0) return res.json({ fallback: true, reason: friendlyError(r.err, 'Could not resolve the link') });
    let j; try { j = JSON.parse(r.out); } catch { return res.json({ fallback: true }); }
    if (j._type === 'playlist' && j.entries && j.entries[0]) j = j.entries[0];
    const fmts = j.requested_formats || [j];
    const f = fmts[0];
    const proto = String(f.protocol || '');
    if (fmts.length !== 1 || !f.url || !/^(https?|m3u8|m3u8_native)$/.test(proto)) return res.json({ fallback: true, reason: 'separate video/audio streams' });
    try { await validateUrl(f.url); } catch { return res.json({ fallback: true }); }
    const headers = {};
    for (const [k, v] of Object.entries(f.http_headers || {})) if (typeof v === 'string') headers[k.toLowerCase()] = v;
    if (f.cookies && typeof f.cookies === 'string') headers.cookie = f.cookies;
    res.json({ url: f.url, protocol: /m3u8/.test(proto) ? 'hls' : 'http', ext: EXT_OK.has(f.ext) ? f.ext : 'mp4', headers, pageUrl: ref || url });
  } finally { infoRelease(); }
});

app.get('/api/download', async (req, res) => {
  const { type, title } = req.query;
  const ext = EXT_OK.has(req.query.ext) ? req.query.ext : 'mp4';
  const height = Math.min(Math.max(parseInt(req.query.height, 10) || 0, 0), 8640);
  const merge = req.query.merge === '1';
  let url, ref = null;
  try { url = await validateUrl(req.query.url); if (req.query.ref) ref = await validateUrl(req.query.ref); } catch (e) { return res.status(400).json({ error: e.message }); }

  const tid = String(req.query.ticket || '');
  const ticket = tickets.get(tid);
  if (!ticket || ticket.state !== 'ready') return res.status(410).json({ error: 'Your download slot expired, please try again' });
  ticket.state = 'active';

  const format = formatFor(type, height, merge);

  // Attempts, tried in order until one produces bytes: plain -> browser-like TLS fingerprint -> HLS-only formats.
  const hlsFormat = height
    ? `bv*[height<=${height}][protocol*=m3u8]+ba[protocol*=m3u8]/b[height<=${height}][protocol*=m3u8]/${format}`
    : `bv*[protocol*=m3u8]+ba[protocol*=m3u8]/b[protocol*=m3u8]/${format}`;
  const attempts = [[], ...(process.env.IMPERSONATE === '0' ? [] : [['--impersonate', 'chrome']]), ['-f', hlsFormat]];
  const RETRYABLE = /empty|403|forbidden|unable to download|HTTP Error|Connection|timed out|reset/i;

  let cur = null, started = false, finished = false;
  const done = () => { if (!finished) { finished = true; release(tid); } };
  // Stop work as soon as the browser goes away (cancelled download).
  res.on('close', () => { if (cur && cur.exitCode === null) cur.kill('SIGKILL'); done(); });

  const run = i => {
    const args = [...baseArgs, '-f', format, '--merge-output-format', 'mkv', '-o', '-', '--quiet', ...(ref ? ['--referer', ref] : []), ...attempts[i], url];
    const p = spawn(YTDLP, args, { env: procEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    cur = p;
    let err = '';
    p.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    p.on('error', () => { done(); if (!res.headersSent) res.status(500).json({ error: 'yt-dlp is not available on the server' }); });
    p.on('close', code => {
      if (p !== cur || finished) return;
      if (!started && !res.headersSent && i + 1 < attempts.length && RETRYABLE.test(err)) {
        console.error(`[download] attempt ${i + 1} failed (${String(err).trim().split('\n').slice(-1)[0]}), retrying`);
        return run(i + 1);
      }
      done();
      if (!started && !res.headersSent) {
        const msg = friendlyError(err, `Download failed (${code})`);
        console.error(`[download] failed code=${code} url=${url} :: ${String(err).trim().split('\n').slice(-3).join(' | ')}`);
        // NB: not 502/504 - Cloudflare replaces those with its own "Bad gateway" page and hides the message.
        if (req.accepts(['json', 'html']) === 'html') res.redirect(303, '/?error=' + encodeURIComponent(msg) + '&u=' + encodeURIComponent(ref || url) + '&t=' + encodeURIComponent(String(title || '').slice(0, 200)) + '&h=' + height);
        else res.status(422).json({ error: msg });
      } else if (!res.writableEnded) res.end();
    });
    // Send headers only after the first byte so failures return a clean error instead of a broken file.
    p.stdout.once('data', first => {
      if (p !== cur) return;
      started = true;
      const name = `${safeName(title)}.${ext}`;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');
      res.write(first);
      p.stdout.pipe(res);
    });
  };
  run(0);
});

const VERSION = (() => {
  const crypto = require('node:crypto'), fs = require('node:fs');
  const h = crypto.createHash('sha1');
  for (const f of ['server.js', 'resolve.js', 'public/index.html', 'package.json']) { try { h.update(fs.readFileSync(path.join(__dirname, f))); } catch {} }
  const commit = (process.env.SOURCE_COMMIT || process.env.GIT_SHA || process.env.COMMIT_SHA || '').slice(0, 7);
  return { version: require('./package.json').version, build: h.update('').digest('hex').slice(0, 7), commit: commit || null, started: new Date().toISOString(), browser: resolver.ENABLED };
})();
app.get('/api/version', (_req, res) => { res.set('Cache-Control', 'no-store'); res.json(VERSION); });

// ---------- browser extension (served as a zip, always the current code) ----------
const EXT_DIR = path.join(__dirname, 'extension');
const extVersion = () => { try { return JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8')).version; } catch { return null; } };
app.get('/api/extension-version', (_req, res) => { res.set('Cache-Control', 'no-store'); res.json({ version: extVersion() }); });
app.get('/extension.zip', (req, res) => {
  if (!extVersion()) return res.status(404).send('Extension not available');
  const origin = `${req.protocol}://${req.get('host')}`;
  const files = walk(EXT_DIR).filter(f => f.name !== 'config.json');
  files.push({ name: 'config.json', data: Buffer.from(JSON.stringify({ server: origin }, null, 2)) });
  res.set({ 'Content-Type': 'application/zip', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="any-video-downloader-extension-${extVersion()}.zip"` });
  res.end(makeZip(files));
});

app.get('/healthz', (_req, res) => res.send('ok'));

app.listen(PORT, () => console.log(`any-video-dl listening on :${PORT}`));
