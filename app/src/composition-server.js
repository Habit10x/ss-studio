// Composition server: a second listener on its own origin (127.0.0.1:3001) that serves the runner page, the
// pinned local libraries and, per render/preview session, the payload, template module, source frames and
// assets. Template code runs on this origin, never on the admin origin, so it shares no cookies or
// privileges with the Studio UI. It is NOT a full security boundary (see README).
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DIRS, HOST, PUBLIC } from './config.js';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
};
export const mimeFor = (file) => MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';

const STATIC = {
  '/runner.html': path.join(DIRS.composition, 'runner.html'),
  '/runner.js': path.join(DIRS.composition, 'runner.js'),
  '/vendor/anime.esm.min.js': path.join(DIRS.composition, 'vendor', 'anime.esm.min.js'),
  '/shared/sanitize.js': path.join(DIRS.shared, 'sanitize.js'),
  '/shared/segments.js': path.join(DIRS.shared, 'segments.js'),
};

function runnerCsp() {
  const html = fs.readFileSync(STATIC['/runner.html'], 'utf8');
  const m = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html);
  const hash = m ? `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'` : '';
  return [
    "default-src 'none'",
    `script-src 'self' ${hash}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
  ].join('; ');
}

async function sendFile(req, res, file, mime, { range = false, headers = {} } = {}) {
  let st;
  try { st = await fsp.stat(file); } catch { res.statusCode = 404; return res.end('not found'); }
  if (!st.isFile()) { res.statusCode = 404; return res.end('not found'); }
  res.setHeader('Content-Type', mime);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  let start = 0;
  let end = st.size - 1;
  if (range) {
    res.setHeader('Accept-Ranges', 'bytes');
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); } else { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); }
      if (start > end || start >= st.size) { res.statusCode = 416; res.setHeader('Content-Range', `bytes */${st.size}`); return res.end(); }
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
    }
  }
  res.setHeader('Content-Length', end - start + 1);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

export const EMBEDDED_LOCAL_HOST = 'render.internal';

/**
 * @param embedded  true = no listener of its own: the admin server hands it the requests it owns
 *                  (single-port hosting such as Railway). In host mode the local render address is render.internal:<port>,
 *                  which the headless Chromium maps to loopback (see renderer.js).
 * @param mode      'host' (default) = told apart from the app by hostname; 'path' = told apart by URL path, on the SAME
 *                  origin as the app (no domain available). The preview iframe is then isolated only by its sandbox attribute.
 * @param hostAllowed  path mode: which Host headers are acceptable (same set as the app)
 */
export function createCompositionServer({ port, host = HOST, embedded = false, mode = 'host', hostAllowed = () => true } = {}) {
  const sessions = new Map();
  const inflight = new Map();
  let csp = runnerCsp();
  let actualPort = port; // port 0 = pick a free one (used by the CLI and tests)
  // loopback names always work (the renderer and local users); the public render hostname only when configured
  const pathMode = embedded && mode === 'path';
  const localName = embedded && !pathMode ? EMBEDDED_LOCAL_HOST : '127.0.0.1';
  const hostOk = (h) => (pathMode
    ? hostAllowed(h)
    : (embedded
      ? h === `${EMBEDDED_LOCAL_HOST}:${actualPort}`
      : h === `127.0.0.1:${actualPort}` || h === `localhost:${actualPort}`) || (!!PUBLIC.composition && h === PUBLIC.composition.host));
  const sessionPath = /^\/s\/[A-Za-z0-9-]{8,64}\//;

  const handle = async (req, res) => {
    try {
      if (!hostOk(req.headers.host)) { res.statusCode = 403; return res.end('forbidden host'); }
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) { res.statusCode = 405; return res.end(); }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') { res.setHeader('Access-Control-Allow-Headers', 'range'); res.statusCode = 204; return res.end(); }
      const url = new URL(req.url, `http://${req.headers.host}`);
      const pathname = url.pathname;

      if (Object.hasOwn(STATIC, pathname)) {
        const extra = pathname === '/runner.html' ? { 'Content-Security-Policy': csp } : {};
        return sendFile(req, res, STATIC[pathname], mimeFor(STATIC[pathname]), { headers: extra });
      }
      const m = /^\/s\/([A-Za-z0-9-]{8,64})\/(.+)$/.exec(pathname);
      if (!m) { res.statusCode = 404; return res.end('not found'); }
      const session = sessions.get(m[1]);
      if (!session) { res.statusCode = 404; return res.end('unknown session'); }
      session.lastUsed = Date.now();
      const rest = m[2];

      if (rest === 'payload.json') { res.setHeader('Content-Type', MIME['.json']); return res.end(session.payloadJson); }
      if (rest === 'template.js') { res.setHeader('Content-Type', MIME['.js']); return res.end(session.templateJs); }
      if (rest === 'source' && session.sourceFile) return sendFile(req, res, session.sourceFile, mimeFor(session.sourceFile), { range: true });

      const fm = /^frames\/(\d{6})\.png$/.exec(rest);
      if (fm && (session.framesDir || session.frameProvider)) {
        const n = Number(fm[1]);
        let file = session.framesDir ? path.join(session.framesDir, `${fm[1]}.png`) : null;
        if (file && fs.existsSync(file)) return sendFile(req, res, file, MIME['.png']);
        if (session.frameProvider) {
          const key = `${m[1]}:${n}`;
          if (!inflight.has(key)) inflight.set(key, Promise.resolve(session.frameProvider(n)).finally(() => inflight.delete(key)));
          file = await inflight.get(key);
          if (file) return sendFile(req, res, file, MIME['.png']);
        }
        res.statusCode = 404;
        return res.end('no such frame');
      }

      const am = /^assets\/([A-Za-z0-9._-]{1,80})$/.exec(rest);
      if (am && session.assetFiles.has(am[1])) {
        const a = session.assetFiles.get(am[1]);
        const headers = a.path.toLowerCase().endsWith('.svg') ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {};
        return sendFile(req, res, a.path, a.mime || mimeFor(a.path), { range: true, headers });
      }
      res.statusCode = 404;
      res.end('not found');
    } catch (e) {
      if (!res.headersSent) res.statusCode = 500;
      res.end('server error');
    }
  };
  const server = embedded ? null : http.createServer(handle);

  const sweeper = setInterval(() => {
    const cutoff = Date.now() - 20 * 60 * 1000;
    for (const [token, s] of sessions) if (s.ephemeral && s.lastUsed < cutoff) drop(token);
  }, 60 * 1000);
  sweeper.unref();

  function register(s) {
    const token = s.token || crypto.randomUUID();
    sessions.set(token, {
      ephemeral: false, framesDir: null, frameProvider: null, sourceFile: null, onDrop: null,
      ...s,
      assetFiles: s.assetFiles || new Map(),
      payloadJson: JSON.stringify(s.payload),
      lastUsed: Date.now(),
    });
    return token;
  }
  function drop(token) {
    const s = sessions.get(token);
    if (!s) return;
    sessions.delete(token);
    Promise.resolve(s.onDrop?.()).catch(() => {});
  }

  return {
    server, sessions, register, drop, handle, embedded,
    /** true when this Host header belongs to the composition origin (used by the embedded dispatcher) */
    owns: (hostHeader) => hostOk(hostHeader),
    /** embedded dispatcher: does this request belong to the sandbox host (by hostname, or by path in path mode)? */
    ownsRequest: (req) => {
      if (!pathMode) return hostOk(req.headers.host);
      const p = String(req.url || '').split('?')[0];
      return Object.hasOwn(STATIC, p) || sessionPath.test(p);
    },
    listen: () => (embedded ? Promise.resolve(actualPort) : new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { actualPort = server.address().port; resolve(actualPort); }); })),
    close: () => new Promise((resolve) => { clearInterval(sweeper); if (!server) return resolve(); server.closeAllConnections?.(); server.close(resolve); }),
    // LOCAL address: what the headless renderer navigates to and what its request guard allows
    runnerUrl: (token, mode = 'export') => `http://${localName}:${actualPort}/runner.html?s=${token}&mode=${mode}`,
    // address the USER's browser loads the preview iframe from (the public render hostname when hosted)
    publicRunnerUrl: (token, mode = 'preview') => `${pathMode && PUBLIC.admin ? PUBLIC.admin.origin : PUBLIC.composition ? PUBLIC.composition.origin : `http://${localName}:${actualPort}`}/runner.html?s=${token}&mode=${mode}`,
    get origin() { return `http://${localName}:${actualPort}`; },
    get port() { return actualPort; },
    reloadCsp: () => { csp = runnerCsp(); },
  };
}
