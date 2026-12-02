// Template lifecycle: blank/duplicate -> draft -> publish check -> confirmed publish -> immutable version.
// Published versions are never modified. Editing a published template starts a draft from that version;
// publishing increments the version. Archiving hides a template from new jobs but never deletes versions.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DIRS, ENGINE_VERSION } from './config.js';
import { ApiError } from './errors.js';
import { assertId, safeJoin, readJson, writeJsonAtomic, listDirs, updateJson, exists, uuid } from './store.js';
import { runtime } from './runtime.js';
import { assemble, assetHashes, engineInfo } from './compose.js';
import { renderStills, getBrowser, analyzeFastRender } from './renderer.js';
import { listSeedTemplateIds, loadSeedTemplate } from './seed.js';
import { ensureDefaultSample, getAsset } from './library.js';
import { validateConfig } from '../shared/params.js';

const tdir = (id) => safeJoin(DIRS.templates, assertId(id, 'templateId'));
const metaFile = (id) => path.join(tdir(id), 'meta.json');
const draftFile = (id) => path.join(tdir(id), 'draft', 'draft.json');
const checksDir = (id) => path.join(tdir(id), 'draft', 'checks');
const versionDir = (id, v) => path.join(tdir(id), 'versions', String(Number(v)));

export const DEFAULT_SAMPLE_INPUTS = {
  number: '027',
  hookHtml: 'What would <span style="color:#ffda45">you</span> say?',
  challengeHtml: 'How would you <span style="color:#ffda45">respond</span> to this argument?',
};

const BLANK = {
  html: '<div id="video"></div>\n<section id="challenge"><div id="number"></div><h1 id="task"></h1></section>\n',
  css: `#stage { background: #101010; color: white; font-family: Inter, Arial, sans-serif; position: relative; overflow: hidden; width: 1080px; height: 1920px; }
#video { position: absolute; inset: 0; overflow: hidden; }
#video > * { width: 100%; height: 100%; object-fit: cover; }
#challenge { position: absolute; left: 60px; width: 960px; text-align: center; z-index: 2; }
#number { color: var(--p-highlightColor, #ffda45); font-size: 38px; font-weight: 800; letter-spacing: 3px; text-shadow: 0 2px 12px black; }
h1 { font-size: 72px; line-height: 1.1; margin: 24px 0; text-shadow: 0 4px 20px black; }
`,
  js: `// Blank template. Contract: export setup(ctx), renderAt(t, ctx), getDuration(ctx), getAudioEvents(ctx).
// renderAt must be a pure function of t: create animations paused ONCE in setup and seek them here.
let intro;
export function setup(ctx) {
  const q = (id) => ctx.stage.querySelector('#' + id);
  q('video').append(ctx.frame);
  ctx.setRichText(q('task'), ctx.inputs.challengeHtml);
  q('number').textContent = 'CHALLENGE #' + ctx.inputs.number;
  q('challenge').style.top = ctx.params.challengeTop + 'px';
  intro = q('challenge').animate([{ opacity: 0, transform: 'translateY(-30px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 500, fill: 'both', easing: 'ease-out' });
  intro.pause();
}
export function renderAt(t, ctx) {
  intro.currentTime = t * 1000;
}
export function getDuration(ctx) {
  return ctx.source.duration;
}
export function getAudioEvents(ctx) {
  return [];
}
`,
  config: JSON.stringify({
    id: 'BLANK', name: 'Untitled template', schemaVersion: 1,
    defaults: { challengeTop: 120, originalVolume: 1, musicVolume: 0.15, musicId: null },
    editableParameters: [
      { key: 'challengeTop', label: 'Challenge top', type: 'number', default: 120, min: 0, max: 500, step: 10, unit: 'px' },
      { key: 'highlightColor', label: 'Highlight colour', type: 'color', default: '#ffda45' },
    ],
    fonts: ['Inter'],
  }, null, 2),
};

export const contentHash = (t) => crypto.createHash('sha256').update(JSON.stringify([t.html, t.css, t.js, typeof t.config === 'string' ? t.config : JSON.stringify(t.config)])).digest('hex');
const asConfigString = (c) => (typeof c === 'string' ? c : JSON.stringify(c, null, 2));
const now = () => new Date().toISOString();

function summarize(meta, draft) {
  return { id: meta.id, name: meta.name, status: meta.status, latestVersion: meta.latestVersion, versions: meta.versions, hasDraft: !!draft, updatedAt: meta.updatedAt, createdAt: meta.createdAt };
}

export async function listTemplates() {
  const out = [];
  for (const id of await listDirs(DIRS.templates)) {
    const meta = await readJson(path.join(DIRS.templates, id, 'meta.json'), null).catch(() => null);
    if (!meta) continue;
    out.push(summarize(meta, await exists(draftFile(id))));
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

async function loadMeta(id) {
  const meta = await readJson(metaFile(id), null);
  if (!meta) throw new ApiError(404, 'TEMPLATE_NOT_FOUND', `Template "${id}" does not exist`);
  return meta;
}
const loadDraft = (id) => readJson(draftFile(id), null);

export async function getTemplate(id) {
  const meta = await loadMeta(id);
  const draft = await loadDraft(id);
  return { ...summarize(meta, !!draft), draft };
}

async function nextId() {
  const nums = (await listDirs(DIRS.templates)).map((d) => /^T(\d+)$/.exec(d)).filter(Boolean).map((m) => Number(m[1]));
  return `T${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(2, '0')}`;
}

async function writeNewDraft(id, files, extra = {}) {
  const draft = {
    name: files.name, html: files.html, css: files.css, js: files.js, config: asConfigString(files.config),
    sampleAssetId: extra.sampleAssetId || 'sample-default', sampleInputs: extra.sampleInputs || DEFAULT_SAMPLE_INPUTS,
    baseVersion: extra.baseVersion ?? null, updatedAt: now(), checked: null,
  };
  await writeJsonAtomic(draftFile(id), draft);
  return draft;
}

/** Blank template, or a duplicate of another template's draft / a published version. */
export async function createTemplate({ name, from } = {}) {
  let files = { ...BLANK, name: String(name || 'Untitled template').slice(0, 80) };
  let extra = {};
  if (from) {
    const src = await loadMeta(from.templateId);
    if (from.version === 'draft') {
      const d = await loadDraft(from.templateId);
      if (!d) throw new ApiError(404, 'DRAFT_NOT_FOUND', 'That template has no draft to duplicate');
      files = { ...d, name: name || `${d.name} copy` };
      extra = { sampleAssetId: d.sampleAssetId, sampleInputs: d.sampleInputs };
    } else {
      const v = await getVersion(from.templateId, from.version ?? src.latestVersion);
      files = { ...v, name: name || `${v.name} copy` };
      extra = { sampleAssetId: v.sampleAssetId, sampleInputs: v.sampleInputs };
    }
  }
  await fs.mkdir(DIRS.templates, { recursive: true });
  let id;
  for (let attempt = 0; attempt < 20; attempt++) {
    id = await nextId();
    try { await fs.mkdir(tdir(id)); break; } catch (e) { if (e.code !== 'EEXIST') throw e; id = null; }
  }
  if (!id) throw new ApiError(500, 'ID_ALLOCATION_FAILED', 'Could not allocate a template id');
  const meta = { id, name: files.name, status: 'active', createdAt: now(), updatedAt: now(), latestVersion: 0, versions: [] };
  await writeJsonAtomic(metaFile(id), meta);
  await writeNewDraft(id, files, extra);
  return getTemplate(id);
}

/** "Edit published template creates a draft from that version." */
export async function startDraft(id, fromVersion) {
  const meta = await loadMeta(id);
  if (await loadDraft(id)) throw new ApiError(409, 'DRAFT_EXISTS', 'This template already has a draft');
  const v = await getVersion(id, fromVersion ?? meta.latestVersion);
  await writeNewDraft(id, v, { sampleAssetId: v.sampleAssetId, sampleInputs: v.sampleInputs, baseVersion: v.version });
  return getTemplate(id);
}

export async function saveDraft(id, patch) {
  const meta = await loadMeta(id);
  if (!(await loadDraft(id))) throw new ApiError(409, 'NO_DRAFT', 'This template has no draft. Start a draft from a published version first.');
  const out = await updateJson(draftFile(id), (d) => {
    for (const k of ['html', 'css', 'js']) if (patch[k] !== undefined) { if (typeof patch[k] !== 'string' || patch[k].length > 400_000) throw new ApiError(400, 'INVALID_FIELD', `${k} must be text under 400 KB`, { field: k }); d[k] = patch[k]; }
    if (patch.config !== undefined) d.config = asConfigString(patch.config);
    if (patch.name !== undefined) d.name = String(patch.name).slice(0, 80) || d.name;
    if (patch.sampleAssetId !== undefined) d.sampleAssetId = String(patch.sampleAssetId);
    if (patch.sampleInputs !== undefined) d.sampleInputs = { number: String(patch.sampleInputs.number ?? ''), hookHtml: String(patch.sampleInputs.hookHtml ?? ''), challengeHtml: String(patch.sampleInputs.challengeHtml ?? '') };
    d.updatedAt = now();
    d.checked = null; // any edit invalidates the publish check
    return d;
  });
  await updateJson(metaFile(id), (m) => { m.name = out.name; m.updatedAt = now(); return m; });
  return { id, draft: out, name: out.name, status: meta.status };
}

export async function discardDraft(id) {
  const meta = await loadMeta(id);
  if (!meta.latestVersion) throw new ApiError(409, 'NOTHING_PUBLISHED', 'A template with no published version cannot lose its only draft');
  await fs.rm(path.join(tdir(id), 'draft'), { recursive: true, force: true });
  return getTemplate(id);
}

export async function setArchived(id, archived) {
  await loadMeta(id);
  await updateJson(metaFile(id), (m) => { m.status = archived ? 'archived' : 'active'; m.updatedAt = now(); return m; });
  return getTemplate(id);
}

export async function getVersion(id, v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ApiError(400, 'INVALID_VERSION', 'Version must be a positive integer', { field: 'version' });
  const ver = await readJson(path.join(versionDir(id, n), 'version.json'), null);
  if (!ver) throw new ApiError(404, 'VERSION_NOT_FOUND', `Template "${id}" has no published version ${n}`);
  if (ver.contentHash !== contentHash(ver)) throw new ApiError(500, 'VERSION_CORRUPT', `Published version ${n} of "${id}" no longer matches its recorded hash`);
  return ver;
}

/** The published templates available to new jobs. */
export async function listPublished() {
  return (await listTemplates()).filter((t) => t.status === 'active' && t.latestVersion > 0);
}

// ---------------------------------------------------------------- publish check + publish
async function sampleParts(draft) {
  let assetId = draft.sampleAssetId || 'sample-default';
  if (!(await getAsset(assetId))) assetId = await ensureDefaultSample();
  return { assetId, inputs: draft.sampleInputs || DEFAULT_SAMPLE_INPUTS };
}

/**
 * Validates, compiles and renders the sample at opening / reveal / end. Stores the three stills so the
 * human can confirm them before publishing. Returns the verdict; never publishes.
 */
export async function publishCheck(id) {
  const draft = await loadDraft(id);
  if (!draft) throw new ApiError(409, 'NO_DRAFT', 'There is no draft to check');
  const { assetId, inputs } = await sampleParts(draft);
  const template = { html: draft.html, css: draft.css, js: draft.js, config: draft.config };
  const hash = contentHash(draft);
  const asm = await assemble({ template, inputs, layers: [], sourceAssetId: assetId, lenient: false });
  const result = { ok: false, hash, errors: asm.errors, warnings: asm.warnings, stills: [], layoutWarnings: [] };
  if (!asm.ok) return result;
  const work = path.join(DIRS.data, 'tmp', uuid());
  try {
    let r;
    try {
      r = await renderStills({ template, config: asm.config, inputs: asm.inputs, params: asm.params, source: asm.source, assets: asm.assets, comp: runtime.comp, workDir: work,
        stills: [{ name: 'opening', t: 0 }, { name: 'reveal', t: { checkpoint: 'settled' } }, { name: 'end', t: { checkpoint: 'end' } }] });
    } catch (e) {
      result.errors = [...result.errors, { code: e.code || 'RENDER_FAILED', field: 'js', message: e.message }];
      return result;
    }
    await fs.rm(checksDir(id), { recursive: true, force: true });
    await fs.mkdir(checksDir(id), { recursive: true });
    for (const s of r.stills) {
      await fs.writeFile(path.join(checksDir(id), `${s.name}.png`), s.png);
      result.stills.push({ name: s.name, t: Number(s.t.toFixed(3)), url: `/api/templates/${id}/checks/${s.name}.png`, layoutWarnings: s.layoutWarnings });
      result.layoutWarnings.push(...s.layoutWarnings);
    }
    result.duration = r.info.duration;
    result.blockedRequests = r.blockedRequests;
    if (r.blockedRequests.length) result.warnings.push({ code: 'NETWORK_BLOCKED', field: 'js', message: `The template tried to reach the network (${r.blockedRequests.length} request(s) were blocked)` });
    // will the fast renderer build this template? (advice only: it never blocks publishing, the normal renderer always works)
    try { result.fastRender = await analyzeFastRender({ template, config: asm.config, inputs: asm.inputs, params: asm.params, source: asm.source, assets: asm.assets, comp: runtime.comp }); } catch { result.fastRender = null; }
    result.ok = true;
    await updateJson(draftFile(id), (d) => { if (contentHash(d) === hash) d.checked = { hash, at: now(), stills: result.stills.map((s) => s.name) }; return d; });
    return result;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

export async function publish(id, { confirmed } = {}) {
  const meta = await loadMeta(id);
  const draft = await loadDraft(id);
  if (!draft) throw new ApiError(409, 'NO_DRAFT', 'There is no draft to publish');
  if (confirmed !== true) throw new ApiError(409, 'CONFIRMATION_REQUIRED', 'Run the publish check and confirm the sample frames before publishing');
  if (!draft.checked || draft.checked.hash !== contentHash(draft)) throw new ApiError(409, 'CHECK_REQUIRED', 'The draft changed since the last publish check. Run the check again.');
  // Re-validate right before writing: publish can never succeed on a template that no longer lints.
  const check = await publishCheck(id);
  if (!check.ok) throw new ApiError(400, 'VALIDATION_FAILED', 'The template did not pass validation', { details: check.errors });
  const cfg = validateConfig(draft.config);
  const { assetId } = await sampleParts(draft);
  const asm = await assemble({ template: { html: draft.html, css: draft.css, js: draft.js, config: draft.config }, inputs: draft.sampleInputs, layers: [], sourceAssetId: assetId });
  const version = meta.latestVersion + 1;
  const info = await engineInfo();
  const browser = await getBrowser();
  const snapshot = {
    id, version, name: draft.name, html: draft.html, css: draft.css, js: draft.js, config: draft.config,
    sampleAssetId: assetId, sampleInputs: draft.sampleInputs, baseVersion: draft.baseVersion,
    engineVersion: ENGINE_VERSION, dependencies: { ...info.dependencies, chromium: browser.version(), ffmpeg: info.ffmpeg, node: info.node },
    assetHashes: assetHashes(asm), publishedAt: now(), configName: cfg.config?.name,
  };
  snapshot.contentHash = contentHash(snapshot);
  const dir = versionDir(id, version);
  await fs.mkdir(path.join(dir, 'checks'), { recursive: true });
  for (const s of check.stills) await fs.copyFile(path.join(checksDir(id), `${s.name}.png`), path.join(dir, 'checks', `${s.name}.png`));
  try { await fs.writeFile(path.join(dir, 'version.json'), JSON.stringify(snapshot, null, 2), { flag: 'wx' }); } // wx: a version is never overwritten
  catch (e) { if (e.code === 'EEXIST') throw new ApiError(409, 'VERSION_EXISTS', `Version ${version} already exists`); throw e; }
  await updateJson(metaFile(id), (m) => { m.latestVersion = version; m.versions.push({ version, publishedAt: snapshot.publishedAt }); m.name = draft.name; m.updatedAt = now(); return m; });
  await fs.rm(path.join(tdir(id), 'draft'), { recursive: true, force: true });
  return { id, version, publishedAt: snapshot.publishedAt, warnings: check.warnings };
}

export function checkImagePath(id, name) {
  if (!['opening', 'reveal', 'end'].includes(name)) throw new ApiError(404, 'NOT_FOUND', 'Unknown check image');
  return path.join(checksDir(id), `${name}.png`);
}

// ---------------------------------------------------------------- starter templates
/** First run: publish the starter templates as version 1 after running them through the same checks as any template. */
export async function seedTemplates() {
  const existing = new Set(await listDirs(DIRS.templates));
  await ensureDefaultSample();
  const created = [];
  for (const sid of await listSeedTemplateIds()) {
    if (existing.has(sid)) continue;
    const files = await loadSeedTemplate(sid);
    const cfg = JSON.parse(files.config);
    await fs.mkdir(tdir(sid), { recursive: true });
    await writeJsonAtomic(metaFile(sid), { id: sid, name: cfg.name, status: 'active', createdAt: now(), updatedAt: now(), latestVersion: 0, versions: [] });
    await writeNewDraft(sid, { ...files, name: cfg.name }, {});
    const check = await publishCheck(sid);
    if (!check.ok) throw new Error(`Starter template ${sid} failed its own publish check: ${check.errors.map((e) => e.message).join('; ')}`);
    await publish(sid, { confirmed: true });
    created.push(sid);
  }
  return created;
}
