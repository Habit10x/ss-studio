// SpeakSharp Studio: local-first Express API + static UI. Binds to 127.0.0.1 only.
import express from 'express';
import Busboy from 'busboy';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { DIRS, PORTS, HOST, IS_LOOPBACK_BIND, PUBLIC, AUTH, SINGLE_PORT, SINGLE_ORIGIN, RENDER, LIMITS, ENGINE_VERSION, BIN } from './config.js';
import * as auth from './auth.js';
import * as users from './users.js';
import { readiness } from './readiness.js';
import * as agents from './agents.js';
import { agentTarball, agentBundleInfoIfReady } from './agent-bundle.js';
import { ApiError, RenderError } from './errors.js';
import { uuid, dirSize, listDirs, readJson } from './store.js';
import { createCompositionServer } from './composition-server.js';
import { runtime } from './runtime.js';
import { closeBrowser } from './renderer.js';
import { killAllChildren } from './ffmpeg.js';
import { safeDownload, extensionFor } from './netsafe.js';
import { createAsset, getAsset, listAssets, searchAssets, requireAsset, assetFile, seedLibrary, libraryCounts, fontCatalogue } from './library.js';
import * as packs from './packs.js';
import * as templates from './templates.js';
import * as jobs from './jobs.js';
import * as batch from './batch.js';
import { writeZip, planZipParts } from './zip.js';
import { engineInfo } from './compose.js';
import { serveLink, markHosting } from './rendi-files.js';
import { readReports, toCsv, scheduleSpeedScore, machineInfo } from './metrics.js';

const ok = (res, data, status = 200) => res.status(status).json({ ok: true, data });
const dataFrom = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

// ---------------------------------------------------------------- multipart
function readMultipart(req, { field = 'file', maxFileBytes = LIMITS.maxVideoBytes } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^multipart\/form-data/i.test(req.headers['content-type'] || '')) return reject(new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected multipart/form-data'));
    const bb = Busboy({ headers: req.headers, limits: { files: 1, fields: 40, fileSize: maxFileBytes, fieldSize: 200 * 1024 } });
    const fields = {};
    let file = null;
    let tmp = null;
    let done = false;
    let writing = null;
    const fail = (e) => { if (done) return; done = true; req.unpipe(bb); if (tmp) fs.rm(tmp, { force: true }).catch(() => {}); reject(e); };
    bb.on('field', (n, v) => { fields[n] = v; });
    bb.on('file', (name, stream, info) => {
      if (name !== field) { stream.resume(); return; }
      const dir = path.join(DIRS.data, 'tmp', 'uploads');
      fssync.mkdirSync(dir, { recursive: true });
      tmp = path.join(dir, `${uuid()}.part`);
      const ws = fssync.createWriteStream(tmp);
      stream.on('limit', () => { stream.unpipe(ws); ws.destroy(); fail(new ApiError(413, 'FILE_TOO_LARGE', `The upload is larger than the ${Math.round(maxFileBytes / 1048576)} MB limit`, { field: 'file' })); });
      writing = new Promise((r) => ws.on('close', r));
      stream.pipe(ws);
      file = { path: tmp, filename: path.basename(String(info.filename || 'upload')), mimeType: info.mimeType };
    });
    bb.on('close', async () => { if (done) return; done = true; if (writing) await writing; resolve({ fields, file }); });
    bb.on('error', (e) => fail(new ApiError(400, 'BAD_UPLOAD', `The upload could not be read: ${e.message}`)));
    req.pipe(bb);
  });
}
const rmQuiet = (p) => (p ? fs.rm(p, { force: true }).catch(() => {}) : undefined);

// ---------------------------------------------------------------- app
/** Host headers the app answers to: loopback names, plus the public address when hosted. */
function adminHosts() {
  const hosts = new Set([`127.0.0.1:${PORTS.admin}`, `localhost:${PORTS.admin}`]);
  if (PUBLIC.admin) hosts.add(PUBLIC.admin.host);
  return hosts;
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  if (PUBLIC.trustProxy) app.set('trust proxy', 1); // behind Caddy / nginx: req.ip is the real client
  const hosts = adminHosts();
  const origins = new Set([...hosts].map((h) => `http://${h}`));
  if (PUBLIC.admin) { hosts.add(PUBLIC.admin.host); origins.add(PUBLIC.admin.origin); }
  const compOrigins = [`http://127.0.0.1:${PORTS.composition}`, `http://localhost:${PORTS.composition}`];
  if (PUBLIC.composition) compOrigins.push(PUBLIC.composition.origin);
  if (SINGLE_ORIGIN) compOrigins.push("'self'"); // the sandboxed preview iframe comes from the same origin

  // Liveness probe for Docker / Railway health checks. Registered before the Host check because platform probes send their
  // own Host header. Reveals nothing.
  app.get('/healthz', (req, res) => res.type('text').send('ok'));
  // Secret one-run download links for the files a cloud encode needs (see rendi-files.js): the random token is the credential, so no login
  app.get('/rendi-in/:token/:name', serveLink);
  markHosting();
  // Readiness: 503 until first-run seeding (starter fonts, sample clip, starter templates) and job recovery are done.
  app.get('/readyz', (req, res) => res.status(runtime.ready ? 200 : 503).type('text').send(runtime.ready ? 'ready' : 'starting'));

  // Local only: refuse unknown Host headers (DNS rebinding) and cross-site mutations (CSRF).
  app.use((req, res, next) => {
    if (!hosts.has(req.headers.host)) return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN_HOST', message: 'This server does not answer on that host name' } });
    if (!['GET', 'HEAD'].includes(req.method)) {
      const origin = req.headers.origin;
      const site = req.headers['sec-fetch-site'];
      if (origin ? !origins.has(origin) : site && !['same-origin', 'none'].includes(site)) return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN_ORIGIN', message: 'Cross-site requests are not allowed' } });
    }
    res.set({
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-src ${compOrigins.join(' ')}; object-src 'none'; base-uri 'none'; form-action 'self'`,
    });
    next();
  });
  app.use(express.json({ limit: '6mb' }));

  // ---- login (only when STUDIO_PASSWORD is set). Everything except the login page, its assets, the auth
  // endpoints and /healthz needs a valid session cookie.
  const publicMe = (req) => users.publicUser(auth.userOf(req));
  app.get('/api/auth/status', (req, res) => ok(res, { enabled: auth.authEnabled(), mode: auth.authMode(), authenticated: auth.isAuthenticated(req), user: publicMe(req) }));
  app.post('/api/auth/login', async (req, res) => {
    if (!auth.authEnabled()) return ok(res, { enabled: false });
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON');
    const b = dataFrom(req);
    const who = auth.accountsEnabled() ? `u:${users.normalizeUsername(b.username).slice(0, 40)}` : null; // with accounts, failures are also counted per username
    const wait = Math.max(auth.throttle(req.ip), who ? auth.throttle(who) : 0);
    if (wait) { res.set('Retry-After', String(wait)); throw new ApiError(429, 'TOO_MANY_ATTEMPTS', `Too many failed attempts. Try again in ${Math.ceil(wait / 60)} minute(s).`); }
    let user = null;
    let good;
    if (auth.accountsEnabled()) { user = await users.verifyLogin(b.username, b.password); good = !!user; } else good = auth.passwordMatches(b.password);
    if (!good) {
      auth.recordFailure(req.ip);
      if (who) auth.recordFailure(who);
      await new Promise((r) => setTimeout(r, 500)); // slows guessing even before the limit is reached
      throw new ApiError(401, auth.accountsEnabled() ? 'BAD_LOGIN' : 'BAD_PASSWORD', auth.accountsEnabled() ? 'That username or password is not correct' : 'That password is not correct');
    }
    auth.clearFailures(req.ip);
    if (who) auth.clearFailures(who);
    res.set('Set-Cookie', auth.sessionCookie(user));
    if (user) users.recordLogin(user.username);
    ok(res, { enabled: true, authenticated: true, mode: auth.authMode(), user: users.publicUser(user) });
  });
  app.post('/api/auth/logout', (req, res) => { res.set('Set-Cookie', auth.clearCookie()); ok(res, { authenticated: false }); });
  app.get('/login', (req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(path.join(DIRS.public, 'login.html')); });
  app.use((req, res, next) => {
    if (auth.isAuthenticated(req) || auth.isOpenPath(req.path) || req.path.startsWith('/api/agent/') || req.path.startsWith('/install/')) return next(); // /api/agent/* checks its own bearer token; /install/* is the Mac installer: scripts and helper code, no secrets
    if (req.path.startsWith('/api/')) return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'Please log in' } });
    return res.redirect(302, '/login');
  });

  // someone who has only their first password (chosen by an administrator) must choose their own before anything else works
  app.use((req, res, next) => {
    const u = auth.userOf(req);
    if (u?.mustChange && req.path.startsWith('/api/') && !['/api/auth/password', '/api/auth/status', '/api/auth/logout'].includes(req.path)) return res.status(403).json({ ok: false, error: { code: 'PASSWORD_CHANGE_REQUIRED', message: 'Choose your own password first' } });
    next();
  });

  // ---- employee accounts (these need a login)
  const requireAdmin = (req) => { const u = auth.userOf(req); if (!u || u.role !== 'admin') throw new ApiError(403, 'ADMIN_ONLY', 'Only an administrator can do this'); return u; };
  app.post('/api/auth/password', async (req, res) => {
    const me = auth.userOf(req);
    if (!me) throw new ApiError(400, 'ACCOUNTS_OFF', 'Passwords are managed per employee only when employee accounts are switched on');
    const b = dataFrom(req);
    const updated = await users.changeOwnPassword(me.username, b.current, b.next);
    res.set('Set-Cookie', auth.sessionCookie(updated)); // every other session of this person ends; this one continues
    ok(res, { changed: true });
  });
  app.get('/api/users', async (req, res) => {
    requireAdmin(req);
    const all = await agents.listAgents(); // every computer: an administrator manages people and their computers, not their videos
    const bundle = agentBundleInfoIfReady();
    ok(res, users.listUsers().map((u) => {
      const mine = all.filter((a) => !a.pending && agents.sameOwner(a.owner, u.username));
      return {
        ...u, computers: mine.length, computersOnline: mine.filter((c) => c.online).length,
        machines: mine.map((c) => ({ name: c.name, online: c.online, lastSeen: c.lastSeen, os: c.info?.os || '', agentVersion: c.info?.agentVersion || '', update: c.info?.update || '', selfTest: c.info?.selfTest || '' })),
        readiness: readiness(u, mine, bundle),
      };
    }));
  });
  app.post('/api/users', async (req, res) => { requireAdmin(req); const b = dataFrom(req); ok(res, await users.createUser({ username: b.username, displayName: b.displayName, password: b.password, role: b.role }), 201); });
  app.put('/api/users/:username', async (req, res) => {
    const me = requireAdmin(req);
    const b = dataFrom(req);
    const target = users.normalizeUsername(req.params.username);
    if (target === me.username && (b.disabled === true || (b.role !== undefined && b.role !== 'admin'))) throw new ApiError(409, 'NOT_YOURSELF', 'You cannot disable or demote your own account. Ask another administrator.');
    const updated = await users.updateUser(target, { displayName: b.displayName, password: b.password, disabled: b.disabled, role: b.role });
    if (b.disabled === true) await agents.revokeOwner(target); // a disabled person's computers stop working with their account
    ok(res, updated);
  });

  // Until startup work is finished the API would show empty lists and fail renders: say so instead.
  app.use('/api', (req, res, next) => {
    if (runtime.ready || req.path.startsWith('/auth/')) return next();
    res.set('Retry-After', '5');
    return res.status(503).json({ ok: false, error: { code: 'STARTING', message: 'The Studio is still starting up (the first start publishes the starter templates). Try again in a few seconds.' } });
  });

  // ---- render metrics: one report per video (see metrics.js). JSON by default, ?format=csv for a spreadsheet.
  app.get('/api/metrics', async (req, res) => {
    const limit = Math.max(1, Math.min(1000, Math.floor(Number(req.query.limit)) || 200));
    const reports = await readReports({ person: personOf(req), limit });
    if (req.query.format === 'csv') { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="render-metrics.csv"', 'Cache-Control': 'no-store' }); return res.send(toCsv(reports)); }
    ok(res, { machine: machineInfo(), count: reports.length, reports });
  });

  // ---- meta
  app.get('/api/health', async (req, res) => {
    const info = await engineInfo();
    ok(res, { engineVersion: ENGINE_VERSION, ...info, queue: jobs.queueStats(), remoteImport: LIMITS.remoteImport, compositionOrigin: runtime.comp.origin });
  });

  app.get('/api/storage', async (req, res) => {
    let free = null;
    try { const s = await fs.statfs(DIRS.data); free = Number(s.bavail) * Number(s.bsize); } catch { /* unsupported */ }
    ok(res, { assets: await dirSize(DIRS.assets), jobs: await dirSize(DIRS.jobs), outputs: await dirSize(DIRS.outputs), templates: await dirSize(DIRS.templates), tmp: await dirSize(path.join(DIRS.data, 'tmp')), freeBytes: free, policy: 'Published templates, assets and finished outputs are never deleted automatically. Cleanup only removes temporary render files.' });
  });
  app.post('/api/storage/cleanup', async (req, res) => {
    const active = new Set((await jobs.listJobs({ limit: 5000 })).filter((j) => ['queued', 'rendering'].includes(j.state)).map((j) => j.id));
    let removed = 0;
    for (const id of await listDirs(DIRS.jobs)) if (!active.has(id)) { await fs.rm(path.join(DIRS.jobs, id, 'work'), { recursive: true, force: true }); removed++; }
    if (!active.size) await fs.rm(path.join(DIRS.data, 'tmp'), { recursive: true, force: true });
    ok(res, { cleaned: removed, skippedActive: active.size });
  });

  // The library is searched a page at a time (/api/library/assets): it can hold thousands of fonts, icons and sounds.
  // Importing is for administrators; when employee accounts are off, everyone who can open the Studio is one.
  const libraryAdmin = (req) => { if (auth.accountsEnabled()) requireAdmin(req); };
  const canManageLibrary = (req) => !auth.accountsEnabled() || auth.userOf(req)?.role === 'admin';
  app.get('/api/library', async (req, res) => {
    const read = (f) => readJson(path.join(DIRS.seed, f), {});
    const [manifest, recipes, counts] = await Promise.all([read('library_manifest.json'), read('recipes.json'), libraryCounts()]);
    ok(res, { catalogues: manifest.catalogues || [], note: manifest.note, recipes, counts, canManage: canManageLibrary(req) });
  });
  app.get('/api/library/assets', async (req, res) => {
    const kind = String(req.query.kind || '');
    ok(res, await searchAssets({ kind: kind && kind !== 'any' ? kind : undefined, q: req.query.q ? String(req.query.q) : undefined, pack: req.query.pack ? String(req.query.pack) : undefined, forPerson: personOf(req), limit: req.query.limit, offset: req.query.offset }));
  });
  app.get('/api/library/families', async (req, res) => ok(res, await fontCatalogue()));
  app.get('/api/library/packs', async (req, res) => ok(res, { canManage: canManageLibrary(req), packs: await packs.listPacks() }));
  app.get('/api/library/runs/:id', (req, res) => {
    const r = packs.getRun(String(req.params.id));
    if (!r) throw new ApiError(404, 'RUN_NOT_FOUND', 'That import is no longer known (the server may have restarted). Open the pack list to see what was imported.');
    ok(res, { ...r, report: r.report && { ...r.report, rejected: r.report.rejected.slice(0, 50) } });
  });
  app.post('/api/library/packs/:id/import', async (req, res) => {
    libraryAdmin(req);
    const b = dataFrom(req);
    const def = await packs.getPackDef(String(req.params.id));
    ok(res, packs.startRun(def.name, (onProgress) => packs.importPack(def, { acknowledge: b.acknowledge === true, licenseId: b.licenseId, attribution: b.attribution, onProgress })), 202);
  });
  // a pack the administrator downloaded by hand (Kenney, Wyzowl, a collection of their own): the ZIP is uploaded and then imported
  app.post('/api/library/packs/:id/upload', async (req, res) => {
    libraryAdmin(req);
    const def = await packs.getPackDef(String(req.params.id));
    const { fields, file } = await readMultipart(req, { maxFileBytes: 600 * 1024 ** 2 });
    if (!file) throw new ApiError(400, 'NO_FILE', 'Choose the ZIP file', { field: 'file' });
    const run = packs.startRun(def.name, async (onProgress) => {
      try { return await packs.importPack(def, { from: file.path, acknowledge: fields.acknowledge === 'true', licenseId: fields.licenseId, attribution: fields.attribution, onProgress }); } finally { await rmQuiet(file.path); }
    });
    ok(res, run, 202);
  });
  app.get('/api/library/catalog/fonts', async (req, res) => ok(res, await packs.searchFontCatalog({ q: req.query.q, category: req.query.category, limit: req.query.limit, offset: req.query.offset })));
  app.post('/api/library/catalog/fonts/import', async (req, res) => {
    libraryAdmin(req);
    const ids = Array.isArray(dataFrom(req).families) ? dataFrom(req).families.map(String).slice(0, 40) : [];
    if (!ids.length) throw new ApiError(400, 'NOTHING_CHOSEN', 'Choose at least one font', { field: 'families' });
    ok(res, packs.startRun('Fonts', (onProgress) => packs.importFontFamilies(ids, { onProgress })), 202);
  });
  app.get('/api/library/catalog/icons', async (req, res) => ok(res, await packs.searchIconCatalog({ q: req.query.q, limit: req.query.limit, offset: req.query.offset })));
  app.post('/api/library/catalog/icons/import', async (req, res) => {
    libraryAdmin(req);
    const names = Array.isArray(dataFrom(req).names) ? dataFrom(req).names.map(String).slice(0, 200) : [];
    if (!names.length) throw new ApiError(400, 'NOTHING_CHOSEN', 'Choose at least one icon', { field: 'names' });
    ok(res, packs.startRun('Icons', (onProgress) => packs.importIcons(names, { onProgress })), 202);
  });
  app.get('/api/library/catalog/icons/:name/preview.svg', async (req, res) => {
    const file = await packs.iconPreviewFile(String(req.params.name));
    res.set({ 'Content-Type': 'image/svg+xml', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    res.sendFile(file);
  });
  // thumbnails of Wikimedia Commons search results: the page may only load images from this site, so the server fetches them (Wikimedia hosts only)
  app.get('/api/library/catalog/commons/thumb', async (req, res) => {
    let u;
    try { u = new URL(String(req.query.u || '')); } catch { throw new ApiError(400, 'URL_INVALID', 'Not a valid address'); }
    if (u.protocol !== 'https:' || !['upload.wikimedia.org', 'thumb.wikimedia.org'].includes(u.hostname)) throw new ApiError(400, 'URL_NOT_ALLOWED', 'Only Wikimedia pictures can be shown here');
    await fs.mkdir(path.join(DIRS.data, 'tmp'), { recursive: true });
    const tmp = path.join(DIRS.data, 'tmp', `${uuid()}.img`);
    try { await safeDownload(u.href, tmp, { maxBytes: 3 * 1024 ** 2 }); } catch (e) { await rmQuiet(tmp); throw e; }
    const ext = path.extname(u.pathname).toLowerCase();
    res.set({ 'Content-Type': ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    res.sendFile(tmp, () => rmQuiet(tmp));
  });
  app.get('/api/library/catalog/commons', async (req, res) => ok(res, await packs.searchCommons({ q: req.query.q, type: req.query.type === 'drawing' ? 'drawing' : 'photo', offset: req.query.offset })));
  app.post('/api/library/catalog/commons/import', async (req, res) => {
    libraryAdmin(req);
    const titles = Array.isArray(dataFrom(req).titles) ? dataFrom(req).titles.map(String) : [];
    ok(res, packs.startRun('Wikimedia Commons', () => packs.importCommons(titles)), 202);
  });
  app.post('/api/library/credits', async (req, res) => ok(res, { lines: await packs.creditsFor((Array.isArray(dataFrom(req).assetIds) ? dataFrom(req).assetIds : []).map(String).slice(0, 200)) }));

  // the name comes in a header; the video player and Download link are plain browser requests that cannot send one, so for GET
  // they pass it as ?person= (the name is a team label, not a secret)
  // With employee accounts the person is the signed-in employee and nothing the browser sends can change that.
  const personOf = (req) => (auth.accountsEnabled() ? (auth.userOf(req)?.username || '') : agents.cleanPerson(req.headers['x-studio-person'] ?? (req.method === 'GET' ? req.query.person : undefined)));

  // ---- render agents: other computers that render queued jobs. These endpoints use a bearer token, not the login cookie.
  const agentAuth = async (req, res, next) => {
    const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '');
    const a = m ? await agents.authenticate(m[1]) : null;
    if (!a) return res.status(401).json({ ok: false, error: { code: 'BAD_AGENT_TOKEN', message: 'Missing, wrong or revoked agent token' } });
    req.agent = a;
    agents.touch(a.id, undefined, a.owner);
    next();
  };
  const short = (v, n = 80) => String(v ?? '').slice(0, n);
  app.post('/api/agent/heartbeat', agentAuth, (req, res) => {
    const i = dataFrom(req).info || {};
    agents.touch(req.agent.id, { os: short(i.os), cpus: Number(i.cpus) || 0, memGb: Number(i.memGb) || 0, node: short(i.node, 20), ffmpeg: short(i.ffmpeg, 60), agentVersion: short(i.agentVersion, 20), gpu: short(i.gpu, 40), perf: short(i.perf, 100), busy: Number(i.busy) || 0, update: short(i.update, 130), selfTest: short(i.selfTest, 130) });
    // the helper bundle this website serves: a helper whose own copy differs downloads it and installs it when idle (null while it is being built, or when updates are off)
    ok(res, { mode: RENDER.mode, leaseSeconds: RENDER.leaseSeconds, minAgentVersion: RENDER.minAgentVersion, bundle: process.env.AGENT_UPDATE === 'off' ? null : agentBundleInfoIfReady() });
  });
  // A connection code is redeemed once for the permanent token. No login and no token yet, so it is rate-limited per address.
  const pairTries = new Map();
  app.post('/api/agent/pair', async (req, res) => {
    const now = Date.now();
    const mine = (pairTries.get(req.ip) || []).filter((t) => now - t < 60_000);
    mine.push(now);
    pairTries.set(req.ip, mine);
    if (pairTries.size > 5000) pairTries.clear();
    if (mine.length > 10) return res.status(429).json({ ok: false, error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Wait a minute and try again.' } });
    const r = await agents.redeemPairing(dataFrom(req).secret);
    if (!r) return res.status(400).json({ ok: false, error: { code: 'PAIR_CODE_INVALID', message: 'This connection code was not accepted. It may already have been used, cancelled or expired.' } });
    ok(res, r);
  });
  // the helper's uninstaller removes this computer from the list
  app.post('/api/agent/disconnect', agentAuth, async (req, res) => { await agents.revokeAgent(req.agent.id); ok(res, { revoked: true }); });
  app.post('/api/agent/claim', agentAuth, async (req, res) => ok(res, { job: await jobs.claimJob(req.agent) }));
  app.get('/api/agent/assets/:id', agentAuth, async (req, res) => {
    const a = await requireAsset(req.params.id);
    res.set({ 'Content-Type': a.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    res.sendFile(assetFile(a));
  });
  app.post('/api/agent/jobs/:id/progress', agentAuth, async (req, res) => ok(res, await jobs.agentProgress(req.agent, req.params.id, dataFrom(req))));
  app.post('/api/agent/jobs/:id/fail', agentAuth, async (req, res) => ok(res, await jobs.agentFail(req.agent, req.params.id, dataFrom(req))));
  app.post('/api/agent/jobs/:id/release', agentAuth, async (req, res) => ok(res, await jobs.agentRelease(req.agent, req.params.id, dataFrom(req))));
  app.put('/api/agent/jobs/:id/output', agentAuth, async (req, res) => {
    const tmpDir = path.join(DIRS.data, 'tmp');
    await fs.mkdir(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `${uuid()}.agent.part`);
    let meta = {};
    try { meta = JSON.parse(Buffer.from(String(req.headers['x-studio-meta'] || ''), 'base64').toString('utf8')); } catch { /* verified below */ }
    if (Number(req.headers['content-length']) > RENDER.maxOutputBytes) throw new ApiError(413, 'FILE_TOO_LARGE', 'The video is larger than this server accepts');
    try {
      await new Promise((resolve, reject) => {
        let bytes = 0;
        const ws = fssync.createWriteStream(tmp);
        req.on('data', (c) => { bytes += c.length; if (bytes > RENDER.maxOutputBytes) req.destroy(new ApiError(413, 'FILE_TOO_LARGE', 'The video is larger than this server accepts')); });
        req.on('error', reject);
        req.on('aborted', () => reject(new ApiError(400, 'UPLOAD_ABORTED', 'The upload was interrupted')));
        ws.on('error', reject);
        ws.on('finish', resolve);
        req.pipe(ws);
      });
    } catch (e) { await fs.rm(tmp, { force: true }); throw e; }
    const job = await jobs.agentComplete(req.agent, req.params.id, tmp, meta);
    ok(res, { state: job.state, filename: job.output?.filename });
  });

  // ---- Mac installer: a one-line command downloads these (no login: a Terminal has none, and nothing here is secret)
  const siteOrigin = (req) => PUBLIC.admin?.origin || `${req.protocol}://${req.get('host')}`;
  const macFile = (name) => path.join(DIRS.root, 'installer', 'mac', name);
  app.get('/install/mac.sh', async (req, res) => res.set({ 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Cache-Control': 'no-store' }).send((await fs.readFile(macFile('mac.sh'), 'utf8')).replaceAll('__SITE__', siteOrigin(req))));
  app.get('/install/mac-uninstall.sh', (req, res) => res.set({ 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Cache-Control': 'no-store' }).sendFile(macFile('uninstall.sh')));
  app.get('/install/agent.tgz', async (req, res) => res.set({ 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store' }).sendFile(await agentTarball()));

  // ---- managing render computers from the Studio (these need the normal login)
  app.get('/api/render-status', async (req, res) => {
    const who = personOf(req);
    const visible = await agents.listAgents(who); // yours, plus any nobody owns: other people's computers are not shown
    const hold = agents.holdingIds(who); // online computers of yours that are idle but not taking videos, with the reason they gave
    ok(res, { mode: RENDER.mode, agentsOnline: visible.filter((a) => a.online).length, person: who, mine: agents.onlineCount(who), agents: visible.map((a) => ({ ...a, holding: hold.has(a.id), holdReason: hold.get(a.id) || '' })), queue: jobs.queueStats(who), installerUrl: RENDER.installerUrl, pairDays: RENDER.pairDays });
  });
  app.get('/api/agents', async (req, res) => ok(res, await agents.listAgents(personOf(req))));
  app.post('/api/agents', async (req, res) => {
    const b = dataFrom(req);
    const who = personOf(req);
    if (b.pairing) {
      if (!who) throw new ApiError(400, 'PERSON_REQUIRED', 'Enter your name first, so this computer renders only your videos', { field: 'person' });
      return ok(res, await agents.createPairing(b.name, who), 201);
    }
    ok(res, await agents.createAgent(b.name, who), 201);
  });
  app.delete('/api/agents/:id', async (req, res) => { await agents.revokeAgent(req.params.id, personOf(req)); ok(res, { revoked: true }); });

  // ---- templates
  app.get('/api/templates', async (req, res) => ok(res, await templates.listTemplates()));
  app.get('/api/published', async (req, res) => ok(res, await templates.listPublished()));
  app.post('/api/templates', async (req, res) => ok(res, await templates.createTemplate(dataFrom(req)), 201));
  app.get('/api/templates/:id', async (req, res) => ok(res, await templates.getTemplate(req.params.id)));
  app.post('/api/templates/:id/draft', async (req, res) => ok(res, await templates.startDraft(req.params.id, dataFrom(req).fromVersion), 201));
  app.put('/api/templates/:id/draft', async (req, res) => ok(res, await templates.saveDraft(req.params.id, dataFrom(req))));
  app.delete('/api/templates/:id/draft', async (req, res) => ok(res, await templates.discardDraft(req.params.id)));
  app.post('/api/templates/:id/publish-check', async (req, res) => ok(res, await templates.publishCheck(req.params.id)));
  app.post('/api/templates/:id/publish', async (req, res) => ok(res, await templates.publish(req.params.id, dataFrom(req))));
  app.post('/api/templates/:id/archive', async (req, res) => ok(res, await templates.setArchived(req.params.id, true)));
  app.post('/api/templates/:id/unarchive', async (req, res) => ok(res, await templates.setArchived(req.params.id, false)));
  app.get('/api/templates/:id/versions/:v', async (req, res) => ok(res, await templates.getVersion(req.params.id, req.params.v)));
  app.get('/api/templates/:id/checks/:name', async (req, res) => {
    const file = templates.checkImagePath(req.params.id, req.params.name.replace(/\.png$/, ''));
    res.set('Cache-Control', 'no-store');
    res.sendFile(file, (e) => { if (e && !res.headersSent) res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'No check image yet' } }); });
  });

  // ---- assets
  // a source video belongs to whoever uploaded it; fonts, music, images and the like are the shared library
  const assertAssetVisible = (req, a) => { if (a.kind === 'video' && !agents.canSee(a.owner, personOf(req))) throw new ApiError(404, 'ASSET_NOT_FOUND', `Asset "${a.id}" does not exist`); return a; };
  app.get('/api/assets', async (req, res) => ok(res, await listAssets({ forPerson: personOf(req), kind: req.query.kind ? String(req.query.kind) : undefined, q: req.query.q ? String(req.query.q) : undefined })));
  app.post('/api/assets', async (req, res) => {
    const { fields, file } = await readMultipart(req);
    if (!file) throw new ApiError(400, 'NO_FILE', 'Choose a file to upload', { field: 'file' });
    try {
      const r = await createAsset(file.path, {
        originalName: file.filename, kind: fields.kind, name: fields.name, tags: String(fields.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
        license: fields.license, sourceUrl: fields.sourceUrl, attribution: fields.attribution, allowedUse: fields.allowedUse, licenseText: fields.licenseText,
        family: fields.family, weight: fields.weight, style: fields.style, dedupe: fields.dedupe === 'true', owner: personOf(req),
      });
      ok(res, r, r.reused ? 200 : 201);
    } catch (e) { await rmQuiet(file.path); throw e; }
  });
  app.post('/api/assets/import-url', async (req, res) => {
    const b = dataFrom(req);
    await fs.mkdir(path.join(DIRS.data, 'tmp'), { recursive: true });
    const tmp = path.join(DIRS.data, 'tmp', `${uuid()}.part`);
    try {
      const dl = await safeDownload(String(b.url || ''), tmp, {});
      const kind = b.kind || 'video';
      const ext = extensionFor(b.url, dl.contentType);
      const name = path.basename(new URL(b.url).pathname) || 'download';
      const r = await createAsset(tmp, { originalName: path.extname(name) ? name : `${name}${ext}`, kind, name: b.name || name, tags: b.tags, license: b.license || (kind === 'video' ? 'Imported from a direct URL supplied by the operator' : ''), sourceUrl: dl.finalUrl, attribution: b.attribution, allowedUse: b.allowedUse, dedupe: true });
      ok(res, r, r.reused ? 200 : 201);
    } catch (e) { await rmQuiet(tmp); throw e; }
  });
  app.get('/api/assets/:id', async (req, res) => ok(res, assertAssetVisible(req, await requireAsset(req.params.id))));
  const sendAsset = async (req, res, proxy) => {
    const a = assertAssetVisible(req, await requireAsset(req.params.id));
    let file = assetFile(a);
    let mime = a.mime;
    if (proxy && a.preview?.proxy) { file = path.join(path.dirname(file), a.preview.proxy); mime = 'video/mp4'; }
    res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    if (a.ext === '.svg') res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.sendFile(file);
  };
  app.get('/api/assets/:id/content', (req, res) => sendAsset(req, res, false));
  app.get('/api/assets/:id/proxy', (req, res) => sendAsset(req, res, true));

  // ---- previews
  app.post('/api/preview', async (req, res) => { const b = dataFrom(req); if (b.sourceAssetId) assertAssetVisible(req, await requireAsset(String(b.sourceAssetId))); ok(res, await jobs.createPreview(b)); });
  app.post('/api/preview/frame', async (req, res) => {
    const pb = dataFrom(req);
    if (pb.sourceAssetId) assertAssetVisible(req, await requireAsset(String(pb.sourceAssetId)));
    const r = await jobs.createPreviewFrame(pb);
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Studio-Warnings': encodeURIComponent(JSON.stringify(r.layoutWarnings.map((w) => w.message)).slice(0, 4000)), 'X-Studio-Frame': String(r.frame) });
    res.send(r.png);
  });

  // ---- jobs
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // someone else's job answers "not found", whatever the route (view, render, cancel, download ...)
  app.use('/api/jobs/:id', async (req, res, next) => {
    if (!UUID.test(req.params.id)) return next();
    const owner = await jobs.jobOwner(req.params.id);
    if (owner !== null && !agents.canSee(owner, personOf(req))) throw new ApiError(404, 'JOB_NOT_FOUND', `Job "${req.params.id}" does not exist`);
    next();
  });
  app.post('/api/jobs', async (req, res) => { const b = dataFrom(req); if (b.sourceAssetId) assertAssetVisible(req, await requireAsset(String(b.sourceAssetId))); const j = await jobs.createJob({ ...b, owner: personOf(req) }); ok(res, j, 201); });
  app.get('/api/jobs', async (req, res) => ok(res, await jobs.listJobs({ forPerson: personOf(req), batchId: req.query.batchId ? String(req.query.batchId) : undefined, limit: Math.min(500, Number(req.query.limit) || 50) })));
  app.get('/api/jobs/:id', async (req, res) => ok(res, await jobs.getJob(req.params.id)));
  app.put('/api/jobs/:id', async (req, res) => ok(res, await jobs.updateDraftJob(req.params.id, dataFrom(req))));
  app.post('/api/jobs/:id/render', async (req, res) => ok(res, await jobs.renderJob(req.params.id)));
  app.post('/api/jobs/:id/cancel', async (req, res) => ok(res, await jobs.cancelJob(req.params.id)));
  app.post('/api/jobs/:id/duplicate', async (req, res) => ok(res, await jobs.duplicateJob(req.params.id, personOf(req)), 201));
  app.get('/api/jobs/:id/output', async (req, res) => {
    const { file, name } = await jobs.jobOutput(req.params.id);
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    if (req.query.inline === '1') { res.type('video/mp4'); return res.sendFile(file); }
    res.download(file, name);
  });

  // ---- batches
  app.get('/api/batches/example.csv', (req, res) => { res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="batch_example.csv"' }); res.send(batch.EXAMPLE_CSV); });
  app.post('/api/batches/validate', async (req, res) => {
    const { fields, file } = await readMultipart(req, { maxFileBytes: LIMITS.maxCsvBytes });
    if (!file) throw new ApiError(400, 'NO_FILE', 'Choose a CSV or XLSX file', { field: 'file' });
    try {
      let mapping = {};
      if (fields.mapping) { try { mapping = JSON.parse(fields.mapping); } catch { throw new ApiError(400, 'INVALID_JSON', 'mapping must be JSON', { field: 'mapping' }); } }
      ok(res, await batch.validateBatch({ buffer: await fs.readFile(file.path), filename: file.filename, fallbackTemplateId: fields.fallbackTemplateId || undefined, mapping, presetJobId: fields.presetJobId || undefined, owner: personOf(req) }), 201);
    } finally { await rmQuiet(file.path); }
  });
  app.post('/api/batches/render', async (req, res) => { const b = dataFrom(req); const bo = await batch.batchOwner(String(b.batchId || '')); if (bo !== null && !agents.canSee(bo, personOf(req))) throw new ApiError(404, 'BATCH_NOT_FOUND', 'That batch does not exist'); ok(res, await batch.renderBatch(String(b.batchId || ''), { rows: b.rows })); });
  app.get('/api/batches', async (req, res) => ok(res, (await batch.listBatches()).filter((b) => agents.canSee(b.owner, personOf(req))).map(({ owner, ...rest }) => rest)));
  app.use('/api/batches/:id', async (req, res, next) => {
    if (!UUID.test(req.params.id)) return next(); // example.csv, validate, render
    const owner = await batch.batchOwner(req.params.id);
    if (owner !== null && !agents.canSee(owner, personOf(req))) throw new ApiError(404, 'BATCH_NOT_FOUND', `Batch "${req.params.id}" does not exist`);
    next();
  });
  app.get('/api/batches/:id', async (req, res) => {
    const b = await batch.getBatch(req.params.id);
    const outs = await batch.batchOutputs(req.params.id);
    ok(res, { ...b, zipParts: outs.length ? planZipParts(outs).length : 0 });
  });
  app.post('/api/batches/:id/retry-failed', async (req, res) => ok(res, await batch.retryFailed(req.params.id)));
  app.post('/api/batches/:id/cancel', async (req, res) => ok(res, await batch.cancelBatch(req.params.id)));
  app.post('/api/batches/:id/preview', async (req, res) => {
    const b = await batch.getBatch(req.params.id);
    const row = b.rows.find((r) => r.row === Number(dataFrom(req).row));
    if (!row) throw new ApiError(404, 'ROW_NOT_FOUND', 'No such row', { field: 'row' });
    if (!row.data.sourceAssetId || !row.data.version) throw new ApiError(400, 'ROW_INVALID', 'This row has no usable template or video yet');
    let overrides;
    if (b.presetJobId) { const p = await jobs.getJob(b.presetJobId).catch(() => null); if (p && p.template.id === row.data.templateId && p.template.version === row.data.version) overrides = p.request.overrides; }
    ok(res, await jobs.createPreview({ templateId: row.data.templateId, version: row.data.version, overrides, sourceAssetId: row.data.sourceAssetId, inputs: { number: row.data.number, hookHtml: row.data.hookHtml, challengeHtml: row.data.challengeHtml }, layers: [{ name: 'column', values: row.data.columnValues }, { name: 'override', values: row.data.overrideValues }] }));
  });
  app.get('/api/batches/:id/report', async (req, res) => {
    const r = await batch.batchReport(req.params.id);
    if (req.query.format === 'json') return ok(res, r.json);
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="batch-report.csv"' });
    res.send(r.csv);
  });
  app.get('/api/batches/:id/zip', async (req, res) => {
    const outs = await batch.batchOutputs(req.params.id);
    if (!outs.length) throw new ApiError(409, 'NO_OUTPUT', 'No finished videos in this batch yet');
    const parts = planZipParts(outs);
    const part = Math.max(1, Number(req.query.part) || 1);
    if (part > parts.length) throw new ApiError(404, 'NO_SUCH_PART', `This batch has ${parts.length} download part(s)`);
    const entries = parts[part - 1].map((e) => ({ name: e.name, path: e.path, mtime: e.mtime }));
    if (part === 1) entries.push({ name: 'batch-report.csv', data: Buffer.from((await batch.batchReport(req.params.id)).csv) });
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="batch-${req.params.id.slice(0, 8)}${parts.length > 1 ? `-part${part}` : ''}.zip"`, 'X-Zip-Parts': String(parts.length) });
    await writeZip(res, entries);
  });

  // Nothing under /api may ever fall through to static files.
  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: `No such endpoint: ${req.method} ${req.path}` } }));
  app.use(express.static(DIRS.public, { index: 'index.html', etag: false, setHeaders: (r) => r.set('Cache-Control', 'no-store') }));
  app.use('/shared', express.static(DIRS.shared, { etag: false, setHeaders: (r) => r.set('Cache-Control', 'no-store') }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return res.destroy();
    let status = 500;
    let body = { code: 'INTERNAL', message: 'Something went wrong on the server. Check the server log.' };
    if (err instanceof ApiError) { status = err.status; body = { code: err.code, message: err.message, field: err.field, row: err.row, details: err.details }; }
    else if (err instanceof RenderError) { status = 422; body = { code: err.code, message: err.message }; }
    else if (err?.type === 'entity.too.large') { status = 413; body = { code: 'PAYLOAD_TOO_LARGE', message: 'The request body is too large' }; }
    else if (err instanceof SyntaxError && err.status === 400) { status = 400; body = { code: 'INVALID_JSON', message: 'The request body is not valid JSON' }; }
    else console.error('[server]', req.method, req.path, err);
    res.status(status).json({ ok: false, error: body });
  });
  return app;
}

// ---------------------------------------------------------------- startup
export async function start() {
  if (!IS_LOOPBACK_BIND && !auth.authEnabled()) throw new Error(`Refusing to listen on ${HOST} without a login. Set STUDIO_ADMIN_USER and STUDIO_ADMIN_PASSWORD (employee accounts) or STUDIO_PASSWORD (one shared password, at least 8 characters), or leave BIND_HOST unset to listen on this machine only.`);
  if (SINGLE_ORIGIN && SINGLE_PORT) throw new Error('Choose one: SINGLE_ORIGIN=1 (no domain of your own, one address) or SINGLE_PORT=1 (two hostnames).');
  if (SINGLE_ORIGIN && PUBLIC.composition) throw new Error('SINGLE_ORIGIN=1 serves the sandbox from the same address; do not set COMPOSITION_PUBLIC_URL.');
  if (SINGLE_ORIGIN && !PUBLIC.admin) throw new Error('SINGLE_ORIGIN=1 needs PUBLIC_URL (your public https address). On Railway it is picked up from RAILWAY_PUBLIC_DOMAIN once you have generated a domain for the service; on Render from RENDER_EXTERNAL_URL.');
  if (SINGLE_PORT && !(PUBLIC.admin && PUBLIC.composition)) throw new Error('SINGLE_PORT=1 needs PUBLIC_URL and COMPOSITION_PUBLIC_URL (two hostnames that both point at this service).');
  if (PUBLIC.admin && !PUBLIC.composition && !SINGLE_ORIGIN) throw new Error('PUBLIC_URL is set but COMPOSITION_PUBLIC_URL is not. Template code must run on its own separate address; set both.');
  if (PUBLIC.admin && PUBLIC.composition && PUBLIC.admin.origin === PUBLIC.composition.origin) throw new Error('PUBLIC_URL and COMPOSITION_PUBLIC_URL must be different origins (for example studio.example.com and render.example.com).');
  for (const d of [DIRS.data, DIRS.templates, DIRS.assets, DIRS.jobs, DIRS.batches, DIRS.outputs, DIRS.inputs]) await fs.mkdir(d, { recursive: true });
  await auth.initAuth();
  const embedded = SINGLE_PORT || SINGLE_ORIGIN;
  const hostSet = adminHosts();
  const comp = createCompositionServer({ port: embedded ? PORTS.admin : PORTS.composition, embedded, mode: SINGLE_ORIGIN ? 'path' : 'host', hostAllowed: (h) => hostSet.has(h) });
  runtime.comp = comp;
  try { await comp.listen(); } catch (e) { throw new Error(e.code === 'EADDRINUSE' ? `Port ${PORTS.composition} is already in use. Set COMPOSITION_PORT to another port.` : e.message); }
  // Listen FIRST, then seed: in single-port mode the renderer reaches its own sandbox host through this very listener,
  // and a hosting platform's health check can succeed while the first-run seeding is still going.
  const app = createApp();
  const server = await new Promise((resolve, reject) => {
    // single-port hosting: requests for the render hostname go to the sandbox host, everything else to the app
    const s = embedded ? http.createServer((req, res) => (comp.ownsRequest(req) ? comp.handle(req, res) : app(req, res))) : http.createServer(app);
    s.listen(PORTS.admin, HOST, () => resolve(s));
    s.once('error', (e) => reject(new Error(e.code === 'EADDRINUSE' ? `Port ${PORTS.admin} is already in use. Set PORT to another port.` : e.message)));
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  const seeded = await seedLibrary();
  const created = await templates.seedTemplates();
  const recovered = await jobs.recoverJobs();
  runtime.ready = true;
  if (process.env.AGENT_UPDATE !== 'off') agentTarball().catch(() => {}); // build the helper bundle now so no heartbeat has to wait for it
  scheduleSpeedScore(() => jobs.queueStats().running > 0); // one short encode benchmark per machine, run while idle
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await comp.close();
    killAllChildren();
    await closeBrowser();
  };
  return { server, comp, stop, info: { url: `http://${IS_LOOPBACK_BIND ? '127.0.0.1' : HOST}:${PORTS.admin}`, loginRequired: auth.authEnabled(), seededAssets: seeded, createdTemplates: created, recoveredJobs: recovered, ffmpeg: BIN.ffmpeg } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().then(({ stop, info }) => {
    console.log(`SpeakSharp Studio is running at ${info.url}${info.loginRequired ? '  (login required)' : ''}`);
    if (info.createdTemplates.length) console.log(`  first run: published starter templates ${info.createdTemplates.join(', ')}`);
    if (info.recoveredJobs) console.log(`  re-queued ${info.recoveredJobs} job(s) interrupted by the last shutdown`);
    console.log('  press Ctrl+C to stop');
    let stopping = false;
    const bye = async () => { if (stopping) return; stopping = true; console.log('\nshutting down...'); await stop().catch(() => {}); process.exit(0); };
    process.on('SIGINT', bye);
    process.on('SIGTERM', bye);
  }).catch((e) => { console.error(`Could not start: ${e.message}`); process.exit(1); });
}
