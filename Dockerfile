FROM node:22-slim

# yt-dlp (pip, with curl_cffi so it can present a real-browser TLS fingerprint to sites that
# reject plain scripts, and yt-dlp-ejs for JS-based extractors) + ffmpeg for merging/HLS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates python3 python3-venv \
 && python3 -m venv /opt/ytdlp \
 && /opt/ytdlp/bin/pip install --no-cache-dir "yt-dlp[default,curl-cffi]" \
 && ln -s /opt/ytdlp/bin/yt-dlp /usr/local/bin/yt-dlp \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npm install --omit=dev && npm cache clean --force \
 && npx playwright-core install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* && chmod -R a+rX /ms-playwright
COPY server.js resolve.js zip.js ./
COPY extension ./extension
COPY public ./public

ENV NODE_ENV=production PORT=3000
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
