'use strict';
// Headless-browser fallback: open the page like a real visitor, wait for the player to request its
// media (mp4 / HLS / DASH), and return those URLs so yt-dlp can download them.
// Nothing is saved; each visit uses a throw-away browser context.
let chromium;
try { ({ chromium } = require('playwright-core')); } catch { /* optional dependency */ }

const ENABLED = !!chromium && process.env.BROWSER_FALLBACK !== '0';
const MAX_PAGES = Number(process.env.MAX_BROWSER) || 1;
const IDLE_CLOSE_MS = 60_000;
const MEDIA_RE = /\.(m3u8|mp4|webm|mpd|m4v|mov)(?:$|[?#])/i;
const MEDIA_CT = /mpegurl|dash\+xml|^video\/|octet-stream.*\.(mp4|m3u8)/i;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let browser = null, idleTimer = null, active = 0;
const waiters = [];
const acquire = () => active < MAX_PAGES ? (active++, Promise.resolve()) : new Promise(r => waiters.push(r));
const release = () => { const n = waiters.shift(); if (n) n(); else active--; };

async function getBrowser() {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
    browser.on('disconnected', () => { browser = null; });
  }
  return browser;
}
function scheduleIdleClose() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!active && browser) browser.close().catch(() => {}); }, IDLE_CLOSE_MS);
  idleTimer.unref();
}

const rank = u => (/\.m3u8/i.test(u) ? 0 : /\.mpd/i.test(u) ? 1 : /\.mp4/i.test(u) ? 2 : 3);

/**
 * @param {string} pageUrl
 * @param {{timeoutMs?:number, allowUrl?:(u:string)=>boolean}} opts
 * @returns {Promise<{title:string, candidates:string[]}>}
 */
async function resolveMedia(pageUrl, { timeoutMs = 25_000, allowUrl = () => true } = {}) {
  if (!ENABLED) throw new Error('browser fallback disabled');
  await acquire();
  let ctx;
  try {
    const b = await getBrowser();
    ctx = await b.newContext({ userAgent: UA, viewport: { width: 1280, height: 720 }, locale: 'en-US', ignoreHTTPSErrors: true });
    const found = new Set();
    const add = u => { if (/^https?:/i.test(u) && allowUrl(u)) found.add(u); };

    await ctx.route('**/*', route => {
      const req = route.request(), u = req.url(), type = req.resourceType();
      if (!/^https?:/i.test(u)) return route.abort().catch(() => {});
      if (type === 'media' || (type !== 'document' && type !== 'script' && MEDIA_RE.test(u))) { add(u); return route.abort().catch(() => {}); }
      if (type === 'image' || type === 'font' || type === 'stylesheet') return route.abort().catch(() => {});
      route.continue().catch(() => {});
    });
    const page = await ctx.newPage();
    page.on('response', r => { try { if (MEDIA_CT.test(r.headers()['content-type'] || '')) add(r.url()); } catch {} });

    const deadline = Date.now() + timeoutMs;
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});

    const scanDom = () => page.evaluate(() => {
      const out = [];
      document.querySelectorAll('video, video source, source[type^="video"], meta[property="og:video"], meta[property="og:video:url"], meta[name="twitter:player:stream"]')
        .forEach(e => out.push(e.currentSrc, e.src, e.content));
      return out.filter(x => x && !x.startsWith('blob:'));
    }).catch(() => []);
    const tryPlay = () => page.evaluate(() => {
      document.querySelectorAll('video').forEach(v => { v.muted = true; v.play().catch(() => {}); });
      const sel = ['.vjs-big-play-button', '.jw-icon-display', '.plyr__control--overlaid', '[class*="play" i][role="button"]', 'button[aria-label*="play" i]', '[class*="play-button" i]'];
      for (const s of sel) { const el = document.querySelector(s); if (el) { el.click(); break; } }
    }).catch(() => {});

    for (let i = 0; Date.now() < deadline; i++) {
      (await scanDom()).forEach(add);
      if (found.size && i >= 2) break;           // give HLS masters a moment to show up
      if (i === 1 || i === 4 || i === 8) await tryPlay();
      await page.waitForTimeout(1000);
    }
    const title = (await page.title().catch(() => '')) || '';
    return { title: title.trim(), candidates: [...found].sort((a, b) => rank(a) - rank(b)).slice(0, 4) };
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    release();
    scheduleIdleClose();
  }
}

module.exports = { resolveMedia, ENABLED };
