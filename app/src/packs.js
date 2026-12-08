// Library packs: the importer that fills the shared library from approved sources.
//
// A pack is a JSON file in seed/packs/ that says where files come from, which licence covers them, and which files to take.
// Every file goes through createAsset() (library.js), so the same rules apply as for a manual upload: content checks, sha256,
// a licence record, immutability. On top of that the importer
//   - only takes sources whose licence is on the approved list, or that an administrator confirmed by hand,
//   - re-reads the licence from the source's own page before it imports (when the pack names that page),
//   - gives every asset a stable, readable id (sfx-oga100v2-air-01), so a CSV can name it and a re-run adds nothing twice,
//   - skips files that are already in the library (same id, or the same bytes),
//   - levels audio (the gain is stored, the file is never changed),
//   - never stops for one bad file: it reports what it added, what was already there and what it rejected, and why.
//
// Sources: url-zip (download and unpack), manual-zip (the administrator downloads it; needed when the site hands out
// short-lived links or blocks scripts), fontsource (Google Fonts and others, per family), lucide (icons), animate-css (motion
// presets). Wikimedia Commons is search-and-select (searchCommons / importCommons).
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRS, LIMITS } from './config.js';
import { ApiError, RenderError } from './errors.js';
import { safeDownload } from './netsafe.js';
import { uuid, exists, readJson, writeJsonAtomic } from './store.js';
import { createAsset, getAsset, listAssets, packCounts, fontFamilies, EXTENSIONS } from './library.js';
import { listZip, extractZipEntry } from './unzip.js';
import { parseAnimateCss } from './motion.js';

// ---------------------------------------------------------------- licences
const CC = (id, name, by) => ({ name, url: `https://creativecommons.org/licenses/${id}/`, attributionRequired: by });
/** Licences an import may rely on without anyone confirming it by hand. Anything else needs `acknowledge`. */
export const APPROVED_LICENSES = {
  'CC0-1.0': { name: 'Creative Commons Zero 1.0 (public domain dedication)', url: 'https://creativecommons.org/publicdomain/zero/1.0/', attributionRequired: false, allowedUse: 'Free for any use, including commercial use and use inside videos. No credit needed.' },
  PD: { name: 'Public domain', url: 'https://creativecommons.org/publicdomain/mark/1.0/', attributionRequired: false, allowedUse: 'Public domain: free for any use. Check the file page for any other rights (trademarks, people).' },
  'OFL-1.1': { name: 'SIL Open Font License 1.1', url: 'https://openfontlicense.org/', attributionRequired: false, allowedUse: 'Free for personal and commercial use, including text rendered into video. Do not sell the font files on their own.' },
  'Apache-2.0': { name: 'Apache License 2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0', attributionRequired: false, allowedUse: 'Free for commercial use, including text rendered into video. Keep the licence notice with redistributed copies.' },
  'UFL-1.0': { name: 'Ubuntu Font Licence 1.0', url: 'https://ubuntu.com/legal/font-licence', attributionRequired: false, allowedUse: 'Free for commercial use, including text rendered into video. Do not sell the font files on their own.' },
  MIT: { name: 'MIT License', url: 'https://opensource.org/license/mit', attributionRequired: false, allowedUse: 'Free for commercial use. Keep the licence notice with redistributed copies.' },
  ISC: { name: 'ISC License', url: 'https://opensource.org/license/isc-license-txt', attributionRequired: false, allowedUse: 'Free for commercial use. Keep the ISC licence notice with redistributed copies.' },
  Unlicense: { name: 'The Unlicense (public domain)', url: 'https://unlicense.org/', attributionRequired: false, allowedUse: 'Free for any use.' },
  'CC-BY-4.0': { ...CC('by/4.0', 'Creative Commons Attribution 4.0', true), allowedUse: 'Free for commercial use if you credit the author (the credit line is stored with the asset).' },
  'CC-BY-3.0': { ...CC('by/3.0', 'Creative Commons Attribution 3.0', true), allowedUse: 'Free for commercial use if you credit the author (the credit line is stored with the asset).' },
  'CC-BY-2.5': { ...CC('by/2.5', 'Creative Commons Attribution 2.5', true), allowedUse: 'Free for commercial use if you credit the author (the credit line is stored with the asset).' },
  'CC-BY-2.0': { ...CC('by/2.0', 'Creative Commons Attribution 2.0', true), allowedUse: 'Free for commercial use if you credit the author (the credit line is stored with the asset).' },
};
const LICENSE_ALIASES = { cc0: 'CC0-1.0', 'cc0-1.0': 'CC0-1.0', mit: 'MIT', 'ofl-1.1': 'OFL-1.1', 'apache-2.0': 'Apache-2.0', 'ufl-1.0': 'UFL-1.0', isc: 'ISC', unlicense: 'Unlicense', pd: 'PD' };
export const normalizeLicenseId = (id) => LICENSE_ALIASES[String(id || '').toLowerCase()] || String(id || '');
export const isApproved = (id) => Object.hasOwn(APPROVED_LICENSES, normalizeLicenseId(id));

/** Maps the licence name Wikimedia Commons shows ("CC BY-SA 4.0", "Public domain") to one of our ids; '' when unknown. */
export function commonsLicenseId(short) {
  const s = String(short || '').trim();
  if (/^CC0/i.test(s)) return 'CC0-1.0';
  if (/^(public domain|pd\b|pdm)/i.test(s)) return 'PD';
  let m = /^CC[- ]BY[- ](\d\.\d)(?:\b|$)/i.exec(s);
  if (m && !/-SA|-NC|-ND/i.test(s)) return `CC-BY-${m[1]}`;
  m = /^CC[- ]BY[- ]SA[- ](\d\.\d)/i.exec(s);
  if (m) return `CC-BY-SA-${m[1]}`;
  return '';
}

// ---------------------------------------------------------------- pack definitions
const GROUPS = ['fonts', 'sfx', 'music', 'icons', 'illustrations', 'motion'];
const ID_PART = /^[a-z0-9][a-z0-9-]{0,30}$/;
const KIND_OF_GROUP = { fonts: 'font', sfx: 'sfx', music: 'music', icons: 'image', illustrations: 'image', motion: 'motion' };

/** Throws when a pack file is malformed, so a typo is found at start-up rather than half way through an import. */
export function validatePackDef(d, file = 'pack') {
  const fail = (m) => { throw new Error(`${file}: ${m}`); };
  if (!d || typeof d !== 'object') fail('must be a JSON object');
  if (d.schemaVersion !== 1) fail('schemaVersion must be 1');
  if (typeof d.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(d.id)) fail('id must be lower case letters, digits and dashes');
  if (!GROUPS.includes(d.group)) fail(`group must be one of ${GROUPS.join(', ')}`);
  if (d.kind !== KIND_OF_GROUP[d.group]) fail(`kind must be "${KIND_OF_GROUP[d.group]}" for group ${d.group}`);
  if (typeof d.name !== 'string' || !d.name.trim()) fail('name is required');
  if (!['url-zip', 'manual-zip', 'fontsource', 'lucide', 'animate-css'].includes(d.source?.type)) fail('source.type is not supported');
  if (d.source.type === 'url-zip' && !/^https:\/\//.test(d.source.url || '')) fail('source.url must be an https:// address');
  if (d.source.type === 'fontsource' && (!Array.isArray(d.source.families) || !d.source.families.length)) fail('source.families must list the families');
  if (!d.license?.id) fail('license.id is required');
  if (!d.license.ask && !isApproved(d.license.id) && !d.license.name) fail('a licence that is not on the approved list needs license.name (and license.url)');
  if (d.license.ask && d.source.type !== 'manual-zip') fail('license.ask only makes sense for manual-zip packs');
  if (d.idPrefix !== undefined && !/^[a-z0-9-]{2,30}$/.test(d.idPrefix)) fail('idPrefix must be lower case letters, digits and dashes');
  if (['url-zip', 'manual-zip'].includes(d.source.type) && !d.idPrefix) fail('idPrefix is required for zip packs');
  return d;
}

export async function loadPackDefs() {
  const dir = path.join(DIRS.seed, 'packs');
  let names = [];
  try { names = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  const out = [];
  for (const f of names) out.push(validatePackDef(JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')), `seed/packs/${f}`));
  return out;
}

export async function getPackDef(id) {
  const d = (await loadPackDefs()).find((p) => p.id === id);
  if (!d) throw new ApiError(404, 'PACK_NOT_FOUND', `There is no library pack "${id}"`);
  return d;
}

/** What the pack list shows. */
export async function listPacks() {
  const counts = await packCounts();
  return (await loadPackDefs()).map((d) => {
    const lic = APPROVED_LICENSES[normalizeLicenseId(d.license.id)];
    return {
      id: d.id, name: d.name, group: d.group, kind: d.kind, description: d.description || '', pageUrl: d.pageUrl || '',
      license: { id: d.license.id, name: d.license.name || lic?.name || d.license.id, url: d.license.url || lic?.url || '', attributionRequired: d.license.attributionRequired ?? lic?.attributionRequired ?? false, approved: isApproved(d.license.id) && !d.license.ask, ask: !!d.license.ask },
      needsFile: d.source.type === 'manual-zip', instructions: d.source.instructions || '', checksLicence: !!d.licenseCheck,
      estimated: d.estimated || (d.source.families ? d.source.families.length : 0), installed: counts[d.id] || 0,
    };
  });
}

// ---------------------------------------------------------------- helpers
const TMP = () => path.join(DIRS.data, 'tmp');
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => { for (;;) { const k = i++; if (k >= items.length) return; await fn(items[k], k); } }));
}
async function tmpFile(ext = '') {
  await fs.mkdir(TMP(), { recursive: true });
  return path.join(TMP(), `${uuid()}${ext}`);
}
/** Downloads a small public file and returns its text. */
async function fetchText(url, deps, maxBytes = 5 * 1024 ** 2) {
  const f = await tmpFile('.part');
  try {
    await (deps?.download || safeDownload)(url, f, { maxBytes });
    return await fs.readFile(f, 'utf8');
  } finally { await fs.rm(f, { force: true }); }
}
const fetchJson = async (url, deps, maxBytes) => JSON.parse(await fetchText(url, deps, maxBytes));
const slug = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const humanize = (s) => { const t = String(s).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : 'Untitled'; };
const GENERIC_DIRS = new Set(['audio', 'sounds', 'sound', 'sfx', 'ogg', 'wav', 'mp3', 'flac', 'export', 'exports', 'data', 'files', 'svg', 'assets', 'icons', 'music', 'tracks', 'source', 'sources', 'final', 'main', 'master']);

function globToRe(g) {
  const e = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0001/g, '(?:.*/)?');
  return new RegExp(`^${e}$`, 'i');
}

/** Tags from the folders and words of a file name, so a search for "door" or "explosion" finds it. */
export function deriveTags(relPath, def) {
  const parts = relPath.split('/');
  const base = path.basename(parts.pop(), path.extname(relPath));
  const tags = new Set((def.tags || []).map(String));
  for (const d of parts) { const s = slug(d); if (s.length >= 3 && !GENERIC_DIRS.has(s) && s.length <= 30) tags.add(s); }
  const skip = new Set([def.idPrefix, 'sfx', 'sound', 'audio', 'the', 'and', 'wav', 'ogg', 'mp3']);
  for (const w of base.split(/[\s_\-.()[\]]+/).map((x) => x.toLowerCase())) if (w.length >= 3 && !/\d/.test(w) && !skip.has(w)) tags.add(w);
  return [...tags].slice(0, 10);
}

/** Packs often name every file the same way ("sfx100v2_air_01", "sfx100v2_door_01"): drop the shared leading words from ids, names and tags. */
export function stripSharedPrefix(bases) {
  if (bases.length < 3) return bases;
  const tokens = bases.map((b) => b.split(/[_\s-]+/).filter(Boolean));
  let n = 0;
  while (tokens.every((t) => t.length > n + 1 && t[n].toLowerCase() === tokens[0][n].toLowerCase())) n++;
  return n ? tokens.map((t) => t.slice(n).join('_')) : bases;
}

const FORMAT_PREFERENCE = ['.ogg', '.mp3', '.wav', '.flac', '.m4a', '.aac'];
/** When the same sound ships in several formats (ogg and wav), keep one: the first in FORMAT_PREFERENCE. */
export function preferOneFormat(cands) {
  const best = new Map();
  for (const c of cands) {
    const ext = path.extname(c.name).toLowerCase();
    if (!FORMAT_PREFERENCE.includes(ext)) { best.set(`${c.name}`, c); continue; }
    const key = c.name.slice(0, c.name.length - ext.length).toLowerCase();
    const cur = best.get(key);
    if (!cur || FORMAT_PREFERENCE.indexOf(ext) < FORMAT_PREFERENCE.indexOf(path.extname(cur.name).toLowerCase())) best.set(key, c);
  }
  return [...best.values()];
}

// ---------------------------------------------------------------- file sources (zip / folder)
async function walk(dir, rel = '', out = []) {
  for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
    if (e.isSymbolicLink() || e.name.startsWith('.')) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (e.name !== '__MACOSX') await walk(dir, r, out); } else out.push(r);
    if (out.length > 20000) throw new ApiError(400, 'TOO_MANY_FILES', 'The folder holds more than 20,000 files');
  }
  return out;
}

async function candidatesFrom(from, def) {
  const st = await fs.stat(from).catch(() => null);
  if (!st) throw new ApiError(400, 'FILE_NOT_FOUND', `"${from}" does not exist`);
  let cands;
  if (st.isDirectory()) {
    const files = await walk(from);
    const sizes = await Promise.all(files.map((f) => fs.stat(path.join(from, f)).then((s) => s.size)));
    cands = files.map((name, i) => ({ name, size: sizes[i], extract: (dest) => fs.copyFile(path.join(from, name), dest) }));
  } else {
    const entries = await listZip(from);
    cands = entries.filter((e) => !path.basename(e.name).startsWith('.')).map((e) => ({ name: e.name, size: e.size, extract: (dest) => extractZipEntry(from, e, dest, { maxBytes: 300 * 1024 ** 2 }) }));
  }
  const exts = new Set(EXTENSIONS[def.kind]);
  const include = (def.select?.include || ['**/*']).map(globToRe);
  const exclude = (def.select?.exclude || []).map(globToRe);
  cands = cands.filter((c) => exts.has(path.extname(c.name).toLowerCase()) && include.some((r) => r.test(c.name)) && !exclude.some((r) => r.test(c.name)));
  if (def.kind === 'sfx' || def.kind === 'music') cands = preferOneFormat(cands);
  return cands.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- the importer
const running = new Set();
const newReport = (def) => ({ pack: def.id, name: def.name, added: 0, existing: 0, duplicates: 0, rejected: [], samples: [], bytes: 0, startedAt: new Date().toISOString() });
const reject = (rep, name, e) => rep.rejected.push({ name, reason: String(e?.message || e).slice(0, 240) });

function effectiveLicense(def, o) {
  const base = def.license;
  if (!base.ask) {
    const known = APPROVED_LICENSES[normalizeLicenseId(base.id)];
    return { id: normalizeLicenseId(base.id), name: base.name || known?.name || base.id, url: base.url || known?.url || '', attributionRequired: base.attributionRequired ?? known?.attributionRequired ?? false, allowedUse: base.allowedUse || known?.allowedUse || '', attribution: base.attribution || '', approved: !!known };
  }
  const id = normalizeLicenseId(o.licenseId);
  const known = APPROVED_LICENSES[id];
  if (!known) throw new ApiError(400, 'LICENSE_REQUIRED', `Choose the licence of this collection from the approved list (${Object.keys(APPROVED_LICENSES).join(', ')}). Anything else cannot be imported in bulk.`, { field: 'licenseId' });
  if (known.attributionRequired && !String(o.attribution || '').trim()) throw new ApiError(400, 'ATTRIBUTION_REQUIRED', `${known.name} needs a credit line. Enter the author or collection name to credit.`, { field: 'attribution' });
  return { id, name: known.name, url: known.url, attributionRequired: known.attributionRequired, allowedUse: known.allowedUse, attribution: String(o.attribution || '').slice(0, 300), approved: true };
}

async function checkLicenceOnPage(def, deps) {
  const c = def.licenseCheck;
  if (!c) return;
  let text;
  try { text = await fetchText(c.url, deps, 3 * 1024 ** 2); } catch (e) {
    throw new ApiError(409, 'LICENSE_CHECK_FAILED', `Could not read the licence on ${c.url} (${e.message}). Nothing was imported. If you have checked the licence yourself, run the import again with skipLicenseCheck.`);
  }
  if (!new RegExp(c.pattern, 'i').test(text)) throw new ApiError(409, 'LICENSE_CHANGED', `The page ${c.url} no longer shows the licence this pack was approved for (${def.license.id}). Nothing was imported: look at the page, then update the pack file.`);
}

/**
 * Imports one pack.
 * @param o { from, acknowledge, dryRun, limit, skipLicenseCheck, licenseId, attribution, sourceUrl, onProgress, deps }
 *   from: a zip file or folder on this computer (required for manual-zip packs, optional override for url-zip packs)
 */
export async function importPack(id, o = {}) {
  const def = typeof id === 'string' ? await getPackDef(id) : id;
  if (running.has(def.id)) throw new ApiError(409, 'IMPORT_RUNNING', `"${def.name}" is already being imported`);
  running.add(def.id);
  const progress = o.onProgress || (() => {});
  const rep = newReport(def);
  rep.dryRun = !!o.dryRun;
  try {
    const lic = effectiveLicense(def, o);
    if (!lic.approved && !o.acknowledge) throw new ApiError(409, 'LICENSE_ACK_REQUIRED', `The licence of "${def.name}" (${lic.name}) is not one the library approves automatically. Read the terms at ${lic.url || def.pageUrl || 'the source'} and confirm them to import.`, { licenseUrl: lic.url });
    if (!o.skipLicenseCheck) await checkLicenceOnPage(def, o.deps);
    rep.license = { id: lic.id, name: lic.name, verified: !!def.licenseCheck && !o.skipLicenseCheck };
    const ctx = { def, lic, o, rep, progress, deps: o.deps };
    const t = def.source.type;
    if (t === 'fontsource') await importFontsource(ctx, def.source.families, def.source.weights);
    else if (t === 'lucide') await importLucide(ctx, null);
    else if (t === 'animate-css') await importAnimateCss(ctx);
    else await importFiles(ctx);
    rep.finishedAt = new Date().toISOString();
    if (!o.dryRun) await saveReport(rep);
    return rep;
  } finally { running.delete(def.id); }
}

async function saveReport(rep) {
  try {
    const dir = path.join(DIRS.library, 'reports');
    await writeJsonAtomic(path.join(dir, `${rep.startedAt.replace(/[:.]/g, '-')}-${rep.pack}.json`), rep);
  } catch { /* a report is a convenience */ }
}

const assetOpts = (ctx, extra) => ({
  pack: ctx.def.id, packName: ctx.def.name, license: ctx.lic.name, licenseId: ctx.lic.id, attributionRequired: ctx.lic.attributionRequired,
  attribution: ctx.lic.attribution, allowedUse: ctx.lic.allowedUse, sourceUrl: ctx.o.sourceUrl || ctx.def.pageUrl || '', dedupe: true, ...extra,
});

/** One file into the library, counting the outcome. */
async function addOne(ctx, name, tmp, opts) {
  try {
    const r = await createAsset(tmp, opts);
    if (r.reused) ctx.rep.duplicates++; else { ctx.rep.added++; ctx.rep.bytes += r.meta.size; if (ctx.rep.samples.length < 12) ctx.rep.samples.push(r.meta.id); }
  } catch (e) {
    if (e instanceof ApiError || e instanceof RenderError) reject(ctx.rep, name, e); else throw e;
  } finally { await fs.rm(tmp, { force: true }); }
}

async function importFiles(ctx) {
  const { def, o, rep, progress } = ctx;
  let from = o.from;
  let downloaded = null;
  try {
    if (!from) {
      if (def.source.type === 'manual-zip') throw new ApiError(400, 'FILE_REQUIRED', def.source.instructions || `Download the files from ${def.pageUrl || 'the source'} and choose the ZIP file.`, { field: 'from' });
      if (o.dryRun) { rep.note = 'Dry run: the pack would be downloaded from its source first, so no file list is shown.'; return; }
      progress({ phase: 'download', message: `Downloading ${def.name}…` });
      downloaded = await tmpFile('.zip');
      await (o.deps?.download || safeDownload)(def.source.url, downloaded, { maxBytes: 600 * 1024 ** 2, timeoutMs: 60000 });
      from = downloaded;
    }
    let cands = await candidatesFrom(from, def);
    if (o.limit) cands = cands.slice(0, Number(o.limit));
    const max = def.select?.maxFiles || 3000;
    if (cands.length > max) { rep.note = `The pack holds ${cands.length} matching files; only the first ${max} were taken (select.maxFiles).`; cands = cands.slice(0, max); }
    progress({ phase: 'import', total: cands.length, done: 0 });
    if (!cands.length) { rep.note = rep.note || 'No file in the archive matched the pack\'s selection.'; return; }

    const used = new Set();
    const shortBases = stripSharedPrefix(cands.map((c) => path.basename(c.name, path.extname(c.name))));
    const planned = cands.map((c, i) => {
      const ext = path.extname(c.name).toLowerCase();
      const base = slug(shortBases[i]) || 'item';
      let id = `${def.idPrefix}-${base}`.slice(0, 64).replace(/-+$/, '');
      for (let n = 2; used.has(id); n++) id = `${`${def.idPrefix}-${base}`.slice(0, 60)}-${n}`.replace(/-+-/g, '-');
      used.add(id);
      return { c, ext, id, short: shortBases[i] };
    });
    if (o.dryRun) { rep.wouldImport = planned.length; rep.samples = planned.slice(0, 12).map((p) => p.id); return; }

    let done = 0;
    await pool(planned, 3, async ({ c, ext, id, short }) => {
      if (await exists(path.join(DIRS.assets, id, 'meta.json'))) rep.existing++;
      else {
        const tmp = await tmpFile(ext);
        try { await c.extract(tmp); } catch (e) { reject(rep, c.name, e); await fs.rm(tmp, { force: true }); done++; progress({ done, added: rep.added }); return; }
        await addOne(ctx, c.name, tmp, assetOpts(ctx, { id, originalName: `${path.basename(c.name)}`, kind: def.kind, name: humanize(short), tags: deriveTags(c.name.replace(/[^/]*$/, short), def), normalize: def.normalize !== false && (def.kind === 'music' || def.kind === 'sfx') }));
      }
      done++;
      progress({ done, added: rep.added, existing: rep.existing, duplicates: rep.duplicates, rejected: rep.rejected.length });
    });
  } finally { if (downloaded) await fs.rm(downloaded, { force: true }); }
}

// ---------------------------------------------------------------- fonts (Fontsource)
const FONTSOURCE_API = 'https://api.fontsource.org/v1/fonts';
const DAY = 24 * 3600 * 1000;

async function cachedJson(name, ttlMs, load) {
  const file = path.join(DIRS.library, 'cache', name);
  try { const c = await readJson(file, null); if (c && Date.now() - c.at < ttlMs) return c.data; } catch { /* rebuilt below */ }
  try {
    const data = await load();
    await writeJsonAtomic(file, { at: Date.now(), data });
    return data;
  } catch (e) {
    const stale = await readJson(file, null).catch(() => null);
    if (stale) return stale.data; // an old catalogue beats none when the source is down
    throw e;
  }
}

/** The Fontsource catalogue (about 2,000 families with Latin support), slimmed down. Cached for a week. */
export async function fontCatalog(deps) {
  return cachedJson('fontsource-latin.json', 7 * DAY, async () => (await fetchJson(`${FONTSOURCE_API}?subsets=latin`, deps, 20 * 1024 ** 2))
    .map((f) => ({ id: f.id, family: f.family, category: f.category, weights: f.weights, styles: f.styles, license: f.license, type: f.type, defSubset: f.defSubset || 'latin' })));
}

export async function searchFontCatalog({ q = '', category = '', limit = 40, offset = 0, deps } = {}) {
  const cat = await fontCatalog(deps);
  const have = new Set((await fontFamilies()).map((f) => f.toLowerCase()));
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const hits = cat.filter((f) => (!category || f.category === category) && words.every((w) => `${f.family} ${f.id} ${f.category}`.toLowerCase().includes(w)));
  const lim = Math.min(200, Math.max(1, Number(limit) || 40));
  const off = Math.max(0, Number(offset) || 0);
  return {
    total: hits.length, offset: off, limit: lim, categories: [...new Set(cat.map((f) => f.category))].sort(),
    items: hits.slice(off, off + lim).map((f) => ({ ...f, licenseId: normalizeLicenseId(f.license), approved: isApproved(f.license), installed: have.has(f.family.toLowerCase()) })),
  };
}

const fontsourceId = (s) => slug(s);
function pickWeights(wanted, available) {
  const w = (wanted?.length ? wanted : [400, 700]).filter((x) => available.includes(x));
  if (w.length) return w;
  return [available.reduce((best, x) => (Math.abs(x - 400) < Math.abs(best - 400) ? x : best), available[0])];
}

async function importFontsource(ctx, families, weights) {
  const { def, o, rep, progress, deps } = ctx;
  const cat = new Map((await fontCatalog(deps)).map((f) => [f.id, f]));
  const todo = [...new Set(families.map(fontsourceId))];
  let done = 0;
  progress({ phase: 'import', total: todo.length, done: 0 });
  await pool(todo, 3, async (fid) => {
    const entry = cat.get(fid);
    try {
      if (!entry) throw new Error(`"${fid}" is not in the Fontsource catalogue`);
      const licenseId = normalizeLicenseId(entry.license);
      if (!isApproved(licenseId)) throw new Error(`its licence (${entry.license}) is not on the approved list`);
      const lic = APPROVED_LICENSES[licenseId];
      const ws = pickWeights(weights, entry.weights);
      const missing = [];
      for (const w of ws) if (await exists(path.join(DIRS.assets, `font-${fid}-${w}`, 'meta.json'))) rep.existing++; else missing.push(w);
      if (o.dryRun) { rep.wouldImport = (rep.wouldImport || 0) + missing.length; return; }
      if (!missing.length) return;
      const meta = await fetchJson(`${FONTSOURCE_API}/${fid}`, deps, 10 * 1024 ** 2);
      const subset = meta.defSubset || 'latin';
      let licenseText = ''; let attribution = `${entry.family} authors`;
      try {
        licenseText = (await fetchText(`https://cdn.jsdelivr.net/npm/@fontsource/${fid}/LICENSE`, deps, 200 * 1024)).slice(0, 50000);
        attribution = licenseText.split('\n').find((l) => /^copyright/i.test(l.trim()))?.trim().slice(0, 300) || attribution;
      } catch { /* the licence text is kept when available */ }
      for (const w of missing) {
        const url = meta.variants?.[String(w)]?.normal?.[subset]?.url?.woff2;
        if (!url) { reject(rep, `${entry.family} ${w}`, 'no regular (non-italic) woff2 file'); continue; }
        const tmp = await tmpFile('.woff2');
        try { await (deps?.download || safeDownload)(url, tmp, { maxBytes: LIMITS.maxFontBytes, timeoutMs: 30000 }); } catch (e) { reject(rep, `${entry.family} ${w}`, e); await fs.rm(tmp, { force: true }); continue; }
        await addOne(ctx, `${entry.family} ${w}`, tmp, {
          id: `font-${fid}-${w}`, kind: 'font', originalName: `${fid}-${subset}-${w}-normal.woff2`, name: `${entry.family} ${w}`, family: entry.family, weight: w, style: 'normal',
          tags: ['font', entry.category, subset].filter(Boolean), pack: def.id, packName: def.name, license: lic.name, licenseId, attributionRequired: false, attribution, licenseText,
          sourceUrl: entry.type === 'google' ? `https://fonts.google.com/specimen/${encodeURIComponent(entry.family).replace(/%20/g, '+')}` : `https://fontsource.org/fonts/${fid}`, allowedUse: lic.allowedUse,
        });
      }
    } catch (e) { reject(rep, entry?.family || fid, e); }
    done++;
    progress({ done, added: rep.added, existing: rep.existing, rejected: rep.rejected.length });
  });
}

/** On-demand: import chosen families from the catalogue (admin picks them in the Fonts tab). */
export async function importFontFamilies(ids, o = {}) {
  const def = { id: 'fontsource-catalogue', name: 'Fontsource catalogue (picked one by one)', group: 'fonts', kind: 'font', source: { type: 'fontsource', families: ids }, license: { id: 'OFL-1.1' } };
  return runCustomFonts(def, o);
}
async function runCustomFonts(def, o) {
  if (running.has(def.id)) throw new ApiError(409, 'IMPORT_RUNNING', 'A catalogue import is already running');
  running.add(def.id);
  const rep = newReport(def);
  rep.dryRun = !!o.dryRun;
  try {
    await importFontsource({ def, lic: APPROVED_LICENSES['OFL-1.1'], o, rep, progress: o.onProgress || (() => {}), deps: o.deps }, def.source.families, o.weights);
    rep.finishedAt = new Date().toISOString();
    if (!o.dryRun) await saveReport(rep);
    return rep;
  } finally { running.delete(def.id); }
}

// ---------------------------------------------------------------- icons (Lucide)
export const LUCIDE_VERSION = '1.83.0';
const lucideLocal = () => path.join(DIRS.root, 'node_modules', 'lucide-static');

/** Names of all Lucide icons: from the installed package when there is one (development), otherwise from the CDN listing. */
export async function iconCatalog(deps) {
  return cachedJson(`lucide-${LUCIDE_VERSION}.json`, 30 * DAY, async () => {
    try { return (await fs.readdir(path.join(lucideLocal(), 'icons'))).filter((f) => f.endsWith('.svg')).map((f) => f.slice(0, -4)).sort(); } catch { /* use the CDN */ }
    const j = await fetchJson(`https://data.jsdelivr.com/v1/package/npm/lucide-static@${LUCIDE_VERSION}/flat`, deps, 10 * 1024 ** 2);
    return j.files.map((f) => /^\/icons\/([a-z0-9-]+)\.svg$/.exec(f.name)?.[1]).filter(Boolean).sort();
  });
}

export async function searchIconCatalog({ q = '', limit = 60, offset = 0, deps } = {}) {
  const names = await iconCatalog(deps);
  const have = new Set((await listAssets({ kind: 'image' })).map((a) => a.id));
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const hits = names.filter((n) => words.every((w) => n.includes(w)));
  const lim = Math.min(300, Math.max(1, Number(limit) || 60));
  const off = Math.max(0, Number(offset) || 0);
  return { total: hits.length, offset: off, limit: lim, version: LUCIDE_VERSION, items: hits.slice(off, off + lim).map((name) => ({ name, id: `icon-${name}`, installed: have.has(`icon-${name}`), previewUrl: `/api/library/catalog/icons/${name}/preview.svg` })) };
}

/** A local file with the icon's SVG, for the picker's thumbnails (the browser may only load images from this site). */
export async function iconPreviewFile(name, deps) {
  if (!/^[a-z0-9-]{1,60}$/.test(String(name))) throw new ApiError(400, 'INVALID_ID', 'Invalid icon name');
  const local = path.join(lucideLocal(), 'icons', `${name}.svg`);
  if (await exists(local)) return local;
  const cached = path.join(DIRS.library, 'cache', 'icons', `${name}.svg`);
  if (await exists(cached)) return cached;
  if (!(await iconCatalog(deps)).includes(name)) throw new ApiError(404, 'ICON_NOT_FOUND', 'No such Lucide icon');
  await fs.mkdir(path.dirname(cached), { recursive: true });
  const part = `${cached}.${uuid().slice(0, 8)}.part`;
  try {
    await (deps?.download || safeDownload)(`https://cdn.jsdelivr.net/npm/lucide-static@${LUCIDE_VERSION}/icons/${name}.svg`, part, { maxBytes: 200 * 1024, timeoutMs: 20000 });
    await fs.rename(part, cached);
  } finally { await fs.rm(part, { force: true }); }
  return cached;
}

async function importLucide(ctx, names) {
  const { def, o, rep, progress, deps } = ctx;
  const all = await iconCatalog(deps);
  const set = new Set(all);
  const todo = names ? [...new Set(names.map((n) => slug(n)))] : all;
  let licenseText = '';
  try { licenseText = await fs.readFile(path.join(lucideLocal(), 'LICENSE'), 'utf8'); } catch { licenseText = await fetchText(`https://cdn.jsdelivr.net/npm/lucide-static@${LUCIDE_VERSION}/LICENSE`, deps, 100 * 1024).catch(() => ''); }
  progress({ phase: 'import', total: todo.length, done: 0 });
  let done = 0;
  await pool(todo, 6, async (name) => {
    const id = `icon-${name}`;
    try {
      if (!set.has(name)) throw new Error('no such Lucide icon');
      if (await exists(path.join(DIRS.assets, id, 'meta.json'))) { rep.existing++; return; }
      if (o.dryRun) { rep.wouldImport = (rep.wouldImport || 0) + 1; return; }
      const tmp = await tmpFile('.svg');
      try {
        try { await fs.copyFile(path.join(lucideLocal(), 'icons', `${name}.svg`), tmp); } catch { await (deps?.download || safeDownload)(`https://cdn.jsdelivr.net/npm/lucide-static@${LUCIDE_VERSION}/icons/${name}.svg`, tmp, { maxBytes: 200 * 1024, timeoutMs: 20000 }); }
      } catch (e) { reject(rep, name, e); await fs.rm(tmp, { force: true }); return; }
      await addOne(ctx, name, tmp, {
        id, kind: 'image', originalName: `${name}.svg`, name: `Lucide ${name}`, tags: ['icon', 'lucide', ...name.split('-')].slice(0, 10), pack: def.id, packName: def.name,
        license: 'ISC', licenseId: 'ISC', attributionRequired: false, attribution: 'Lucide Icons and Contributors', allowedUse: APPROVED_LICENSES.ISC.allowedUse, licenseText,
        sourceUrl: `https://lucide.dev/icons/${name}`, dedupe: false,
      });
    } catch (e) { reject(rep, name, e); } finally {
      done++;
      if (done % 25 === 0 || done === todo.length) progress({ done, added: rep.added, existing: rep.existing, rejected: rep.rejected.length });
    }
  });
}

/** On-demand: import chosen Lucide icons by name. */
export async function importIcons(names, o = {}) {
  const def = { id: 'lucide-picked', name: 'Lucide icons (picked one by one)', group: 'icons', kind: 'image', source: { type: 'lucide' }, license: { id: 'ISC' } };
  if (running.has(def.id)) throw new ApiError(409, 'IMPORT_RUNNING', 'An icon import is already running');
  running.add(def.id);
  const rep = newReport(def);
  rep.dryRun = !!o.dryRun;
  try { await importLucide({ def, lic: APPROVED_LICENSES.ISC, o, rep, progress: o.onProgress || (() => {}), deps: o.deps }, names); rep.finishedAt = new Date().toISOString(); return rep; } finally { running.delete(def.id); }
}

// ---------------------------------------------------------------- motion presets (Animate.css)
async function importAnimateCss(ctx) {
  const { def, o, rep, progress, deps } = ctx;
  const ver = def.source.version || '4.1.1';
  const css = await fetchText(`https://cdn.jsdelivr.net/npm/animate.css@${ver}/animate.css`, deps, 2 * 1024 ** 2);
  const presets = parseAnimateCss(css);
  if (!presets.length) throw new ApiError(502, 'NO_PRESETS', 'No animations were found in the Animate.css file');
  const licenseText = await fetchText(`https://cdn.jsdelivr.net/npm/animate.css@${ver}/LICENSE`, deps, 200 * 1024).catch(() => '');
  progress({ phase: 'import', total: presets.length, done: 0 });
  let done = 0;
  for (const p of presets) {
    const id = `anim-${slug(p.name.replace(/([a-z0-9])([A-Z])/g, '$1-$2'))}`.slice(0, 64);
    if (await exists(path.join(DIRS.assets, id, 'meta.json'))) rep.existing++;
    else if (o.dryRun) rep.wouldImport = (rep.wouldImport || 0) + 1;
    else {
      const tmp = await tmpFile('.json');
      await fs.writeFile(tmp, JSON.stringify({ schemaVersion: 1, keyframes: p.keyframes, options: p.options, ...(p.transformOrigin ? { transformOrigin: p.transformOrigin } : {}) }, null, 1));
      await addOne(ctx, p.name, tmp, assetOpts(ctx, {
        id, kind: 'motion', originalName: `${id}.json`, name: p.label, tags: ['animate.css', 'motion', p.direction, p.family], licenseText, dedupe: false,
        attribution: 'Animate.css, Copyright Daniel Eden (animate.style)', sourceUrl: 'https://animate.style/',
      }));
    }
    done++;
  }
  progress({ done, added: rep.added, existing: rep.existing, rejected: rep.rejected.length });
}

// ---------------------------------------------------------------- Wikimedia Commons (search and select)
const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

function commonsUrl(params) {
  const u = new URL(COMMONS_API);
  for (const [k, v] of Object.entries({ action: 'query', format: 'json', formatversion: '2', prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiextmetadatafilter: 'LicenseShortName|LicenseUrl|UsageTerms|AttributionRequired|Artist|Credit|ObjectName|Restrictions|NonFree', ...params })) u.searchParams.set(k, String(v));
  return u.href;
}

function commonsItem(p) {
  const ii = p.imageinfo?.[0];
  if (!ii) return null;
  const x = ii.extmetadata || {};
  const short = stripHtml(x.LicenseShortName?.value);
  const licenseId = commonsLicenseId(short);
  const nonFree = /^(true|1|yes)$/i.test(String(x.NonFree?.value || ''));
  const usable = !!licenseId && isApproved(licenseId) && !nonFree && /^image\/(png|jpeg|webp|svg\+xml)$/.test(ii.mime);
  const reason = usable ? '' : nonFree ? 'marked as non-free' : !licenseId ? `licence "${short || 'unknown'}" is not recognised` : !isApproved(licenseId) ? `${short}: share-alike and similar terms need a person to review them` : `file type ${ii.mime} is not supported`;
  return {
    pageId: p.pageid, title: p.title, name: stripHtml(x.ObjectName?.value) || p.title.replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, ''), pageUrl: ii.descriptionurl, thumbUrl: ii.thumburl || ii.url,
    url: ii.url, width: ii.width, height: ii.height, size: ii.size, mime: ii.mime, license: short, licenseId, licenseUrl: stripHtml(x.LicenseUrl?.value),
    artist: stripHtml(x.Artist?.value).slice(0, 200), credit: stripHtml(x.Credit?.value).slice(0, 200), restrictions: stripHtml(x.Restrictions?.value),
    attributionRequired: licenseId ? APPROVED_LICENSES[licenseId]?.attributionRequired ?? true : true, usable, reason,
  };
}

/** Searches Wikimedia Commons. `type`: 'photo' (JPEG, PNG, WebP) or 'drawing' (SVG). */
export async function searchCommons({ q, type = 'photo', limit = 24, offset = 0, deps } = {}) {
  const query = String(q || '').trim();
  if (query.length < 2) throw new ApiError(400, 'QUERY_REQUIRED', 'Type at least two letters to search', { field: 'q' });
  const lim = Math.min(50, Math.max(1, Number(limit) || 24));
  const j = await fetchJson(commonsUrl({ generator: 'search', gsrsearch: `${query} filetype:${type === 'drawing' ? 'drawing' : 'bitmap'}`, gsrnamespace: 6, gsrlimit: lim, gsroffset: Math.max(0, Number(offset) || 0), iiurlwidth: 320 }), deps, 5 * 1024 ** 2);
  const pages = [...(j.query?.pages || [])].sort((a, b) => (a.index || 0) - (b.index || 0));
  return { items: pages.map(commonsItem).filter(Boolean), next: j.continue?.gsroffset ?? null };
}

/** Imports chosen Commons files by title. The licence is read again from Commons here; nothing sent by the browser is trusted. */
export async function importCommons(titles, o = {}) {
  const def = { id: 'wikimedia-commons', name: 'Wikimedia Commons', group: 'illustrations', kind: 'image' };
  const list = [...new Set((titles || []).map((t) => String(t)).filter((t) => /^File:.{1,240}$/.test(t)))].slice(0, 50);
  if (!list.length) throw new ApiError(400, 'NOTHING_CHOSEN', 'Choose at least one file', { field: 'titles' });
  if (running.has(def.id)) throw new ApiError(409, 'IMPORT_RUNNING', 'A Commons import is already running');
  running.add(def.id);
  const rep = newReport(def);
  try {
    const j = await fetchJson(commonsUrl({ titles: list.join('|'), iiurlwidth: 1920 }), o.deps, 5 * 1024 ** 2);
    const byTitle = new Map((j.query?.pages || []).map((p) => [p.title, p]));
    for (const title of list) {
      const p = byTitle.get(title);
      const item = p && commonsItem(p);
      if (!item) { reject(rep, title, 'not found on Wikimedia Commons'); continue; }
      if (!item.usable) { reject(rep, title, item.reason); continue; }
      const id = `commons-${item.pageId}`;
      if (await exists(path.join(DIRS.assets, id, 'meta.json'))) { rep.existing++; continue; }
      const raster = item.mime !== 'image/svg+xml';
      const src = raster && item.width > 1920 ? p.imageinfo[0].thumburl || item.url : item.url;
      const ext = raster ? (item.mime === 'image/png' ? '.png' : item.mime === 'image/webp' ? '.webp' : '.jpg') : '.svg';
      const tmp = await tmpFile(ext);
      try { await (o.deps?.download || safeDownload)(src, tmp, { maxBytes: LIMITS.maxImageBytes, timeoutMs: 40000 }); } catch (e) { reject(rep, title, e); await fs.rm(tmp, { force: true }); continue; }
      const credit = `${item.artist || item.credit || 'Unknown author'} / Wikimedia Commons (${item.license})`;
      await addOne({ def, rep }, title, tmp, {
        id, kind: 'image', originalName: `commons-${item.pageId}${ext}`, name: item.name.slice(0, 120), tags: ['wikimedia', 'commons', raster ? 'photo' : 'drawing'], pack: def.id, packName: def.name,
        license: item.license, licenseId: item.licenseId, attributionRequired: item.attributionRequired, attribution: credit.slice(0, 300), sourceUrl: item.pageUrl,
        allowedUse: `${APPROVED_LICENSES[item.licenseId].allowedUse}${item.restrictions ? ` Restrictions noted on Commons: ${item.restrictions.slice(0, 160)}` : ''}`, licenseText: `${item.license}\n${item.licenseUrl}\n${item.pageUrl}`, dedupe: true,
      });
    }
    rep.finishedAt = new Date().toISOString();
    return rep;
  } finally { running.delete(def.id); }
}

// ---------------------------------------------------------------- credits
/** Credit lines for the assets (by id) whose licence asks for one, ready to paste into a video description. */
export async function creditsFor(ids) {
  const lines = [];
  for (const id of [...new Set(ids)]) {
    const a = await getAsset(id).catch(() => null);
    if (!a || !a.attributionRequired) continue;
    lines.push(`${a.name}: ${a.attribution || 'author not recorded'} · ${a.license}${a.sourceUrl ? ` · ${a.sourceUrl}` : ''}`);
  }
  return lines;
}

// ---------------------------------------------------------------- background runs for the web UI
const runs = new Map();
/** Starts `fn(onProgress)` in the background; the UI polls getRun(). Finished runs are kept for an hour. */
export function startRun(label, fn) {
  for (const [k, r] of runs) if (r.finishedAt && Date.now() - r.finishedAt > 3600_000) runs.delete(k);
  const run = { id: uuid().slice(0, 8), label, state: 'running', phase: '', message: '', total: 0, done: 0, added: 0, existing: 0, duplicates: 0, rejected: 0, startedAt: Date.now(), report: null, error: null };
  runs.set(run.id, run);
  Promise.resolve().then(() => fn((p) => Object.assign(run, p))).then(
    (rep) => { run.state = 'done'; run.report = rep; run.added = rep.added; run.existing = rep.existing; run.duplicates = rep.duplicates; run.rejected = rep.rejected.length; },
    (e) => { run.state = 'failed'; run.error = { code: e.code || 'IMPORT_FAILED', message: String(e.message || e).slice(0, 600) }; },
  ).finally(() => { run.finishedAt = Date.now(); });
  return run;
}
export const getRun = (id) => runs.get(id) || null;
