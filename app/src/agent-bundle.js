// Works out which files the render helper needs (by following its imports) and packs them. Used by the Windows installer
// build and by the website's /install/agent.tgz, so a Mac always downloads the helper that matches the website.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DIRS } from './config.js';

export const AGENT_ENTRIES = ['agent/agent.mjs', 'agent/launch.mjs', 'agent/setup.mjs', 'agent/tune.mjs', 'agent/selftest.mjs', 'agent/updater.mjs', 'scripts/render-cli.mjs', 'scripts/perf-bench.mjs'];
const ALLOWED_PACKAGES = new Set(['playwright']);
const IMPORT = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

export const readAgentVersion = (app = DIRS.root) => /const VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(app, 'agent', 'agent.mjs'), 'utf8'))?.[1] || '0.0.0';

/** The app files (relative paths) the helper imports, and the npm packages it needs. Throws on a package nobody decided to bundle. */
export function traceAgentFiles(app = DIRS.root) {
  const files = new Set();
  const packages = new Set();
  const visit = (rel) => {
    if (files.has(rel)) return;
    const abs = path.join(app, rel);
    if (!fs.existsSync(abs)) throw new Error(`imported file is missing: ${rel}`);
    files.add(rel);
    for (const m of fs.readFileSync(abs, 'utf8').matchAll(IMPORT)) {
      const spec = m[1] || m[2] || m[3];
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) visit(path.relative(app, path.resolve(path.dirname(abs), spec)).replaceAll('\\', '/'));
      else packages.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
    }
  };
  AGENT_ENTRIES.forEach(visit);
  for (const p of packages) if (!ALLOWED_PACKAGES.has(p)) throw new Error(`the helper imports "${p}", which is not bundled; add it deliberately in src/agent-bundle.js`);
  return { files: [...files].sort(), packages: [...packages].sort() };
}

/** Copies the helper (its files, composition runner, seed templates, playwright) into `dest`, laid out as <dest>/agent, <dest>/src, ... */
export function stageAgentApp(dest, app = DIRS.root) {
  const { files } = traceAgentFiles(app);
  for (const f of files) { fs.mkdirSync(path.join(dest, path.dirname(f)), { recursive: true }); fs.copyFileSync(path.join(app, f), path.join(dest, f)); }
  for (const d of ['composition', 'seed', 'shared']) fs.cpSync(path.join(app, d), path.join(dest, d), { recursive: true });
  // the browser page that connects codes uses this file too
  fs.mkdirSync(path.join(dest, 'node_modules'), { recursive: true });
  for (const p of ['playwright', 'playwright-core']) fs.cpSync(path.join(app, 'node_modules', p), path.join(dest, 'node_modules', p), { recursive: true });
  const root = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({ name: 'speaksharp-render-helper', version: readAgentVersion(app), private: true, type: 'module', dependencies: { playwright: root.dependencies.playwright } }, null, 2));
  writeBundleManifest(dest, app);
}

/**
 * A fingerprint of what the helper IS: every file outside node_modules (path and content) plus the playwright version. A helper
 * compares it with the one the website advertises to know whether it is out of date. Written into the bundle as .bundle.json.
 */
export function writeBundleManifest(dest, app = DIRS.root) {
  const h = crypto.createHash('sha256');
  const walk = (dir, rel = '') => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (rel === '' && e.name === 'node_modules') continue;
      if (e.name === '.bundle.json') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else { h.update(r); h.update('\0'); h.update(crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, e.name))).digest()); }
    }
  };
  walk(dest);
  let playwright = '';
  try { playwright = JSON.parse(fs.readFileSync(path.join(dest, 'node_modules', 'playwright', 'package.json'), 'utf8')).version; } catch { /* no playwright */ }
  h.update(`playwright@${playwright}`);
  const manifest = { version: readAgentVersion(app), hash: h.digest('hex'), playwright, builtAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dest, '.bundle.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

let tarball = null;
let bundleInfo = null;
/** A .tgz of the staged helper, built once per process and kept in the data folder's tmp. */
export function agentTarball() {
  tarball ||= (async () => {
    const stage = await fsp.mkdtemp(path.join(os.tmpdir(), 'ss-agent-bundle-'));
    const out = path.join(DIRS.data, 'tmp', `agent-${readAgentVersion()}.tgz`);
    try {
      stageAgentApp(stage);
      const manifest = JSON.parse(await fsp.readFile(path.join(stage, '.bundle.json'), 'utf8'));
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await new Promise((resolve, reject) => {
        // a relative archive name: GNU tar (Git for Windows) reads "C:\..." as a remote host
        const t = spawn('tar', ['-czf', `${path.basename(out)}.part`, '-C', stage, '.'], { cwd: path.dirname(out), stdio: 'ignore', windowsHide: true });
        t.on('error', reject);
        t.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`tar exited with ${c}`))));
      });
      await fsp.rename(`${out}.part`, out);
      const st = await fsp.stat(out);
      const tarSha256 = await new Promise((resolve, reject) => { const hh = crypto.createHash('sha256'); fs.createReadStream(out).on('data', (c) => hh.update(c)).on('end', () => resolve(hh.digest('hex'))).on('error', reject); });
      bundleInfo = { version: manifest.version, hash: manifest.hash, playwright: manifest.playwright, tarSha256, size: st.size };
      return out;
    } finally { await fsp.rm(stage, { recursive: true, force: true }).catch(() => {}); }
  })().catch((e) => { tarball = null; throw e; });
  return tarball;
}

/** What the website advertises to helpers: { version, hash, playwright, tarSha256, size }. Builds the bundle if it is not built yet. */
export async function agentBundleInfo() { await agentTarball(); return bundleInfo; }
/** The same, or null while the bundle is still being built (a heartbeat must never wait for it). */
export const agentBundleInfoIfReady = () => bundleInfo;
