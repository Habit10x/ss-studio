# SpeakSharp Studio: hosted image (Railway, Docker Compose, any container host).
# Playwright's image already contains Node, Chromium (matching the pinned Playwright 1.65.1) and its system libraries.
# FFmpeg comes from Ubuntu (libx264 + AAC included).
FROM mcr.microsoft.com/playwright:v1.65.1-noble

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/* \
 && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libx264

WORKDIR /srv/studio
COPY package.json package-lock.json ./
# production dependencies only; the vendoring step runs after the sources are copied
RUN npm ci --omit=dev --ignore-scripts
COPY . .
RUN node scripts/vendor.mjs \
 && sed -i 's/\r$//' docker-entrypoint.sh \
 && chmod +x docker-entrypoint.sh \
 && mkdir -p /data /srv/studio/inputs \
 && chown -R pwuser:pwuser /data /srv/studio/inputs

ENV NODE_ENV=production \
    BIND_HOST=0.0.0.0 \
    PORT=3000 \
    COMPOSITION_PORT=3001 \
    STUDIO_DATA_DIR=/data/data \
    STUDIO_OUTPUT_DIR=/data/outputs \
    CHROMIUM_NO_SANDBOX=1

# The entrypoint starts as root only to fix volume ownership (hosts mount volumes as root), then runs the server as pwuser.
EXPOSE 3000 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/srv/studio/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
