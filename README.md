# any-video-dl

Lightweight video downloader website. Paste a URL, pick a quality, and the file is streamed
straight from [yt-dlp](https://github.com/yt-dlp/yt-dlp) to your browser. **Nothing is written to
disk or kept on the server** — the download is a live pipe that stops when you cancel.

- Backend: Node + Express (single dependency), `yt-dlp` + `ffmpeg` in the container
- Frontend: one static HTML page
- Guards: public http(s) URLs only (SSRF check), global + per-IP concurrency limits

## Run locally
```bash
docker build -t any-video-dl . && docker run --rm -p 3000:3000 any-video-dl
```

## Deploy on Dokploy
1. Create an **Application**, source = this GitHub repo, build type = **Dockerfile**.
2. Set the container port to `3000` and attach your domain (HTTPS via Traefik).
3. Optional env vars: `MAX_CONCURRENT` (default 4), `MAX_PER_IP` (default 2 downloads in progress or queued per visitor), `MAX_QUEUE` (default 50).
4. To pick up new yt-dlp releases (sites change often), just **redeploy/rebuild** — the Dockerfile fetches the latest binary.

## Browser extension
Chromium extension in `extension/`, served as a zip at `/extension.zip` with install instructions at `/extension`. Bump `extension/manifest.json` version when you change it: installed copies show a ↑ badge and can click-to-update from the site.

## SEO
Canonical/OG URLs use the request host automatically; set `SITE_URL` (e.g. `https://download-any-video.aussiemarketers.com.au`) to force one. `/robots.txt` and `/sitemap.xml` are generated.

## Notes
- If yt-dlp can't read a page, a headless Chromium (Playwright) opens it, waits for the player to request its video/stream, and hands that URL to yt-dlp. Disable with `BROWSER_FALLBACK=0`; `MAX_BROWSER` (default 1) caps parallel browser pages. Needs ~1 GB RAM headroom.
- The footer shows version, content-hash build id (changes on every code change) and start time, also at `/api/version`.
- Progressive formats download as their native container (mp4/webm). Higher qualities that need
  video+audio merging are streamed as `.mkv` (merging to a pipe can't produce a seekable mp4).
- Generic-extractor pages are fetched with a browser-like TLS fingerprint (curl_cffi); set `IMPERSONATE=0` to disable. Sites with stricter protection (or that block datacenter IPs) can still fail.
- Use only for content you are allowed to download.
