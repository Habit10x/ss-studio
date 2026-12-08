// Jobs: a job is an immutable code snapshot + inputs + resolved params + asset ids, plus state and logs.
// Edits made for one job never touch the master template. States: draft -> queued -> rendering ->
// completed | failed | cancelled. Rendering is done by a worker pool sized to the machine (RENDER_CONCURRENCY=auto, or a fixed number).
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRS, LIMITS, RENDER, PERF, RENDER_AUTO, RENDER_PLAN } from './config.js';
import { admit, MAX_PAGES } from '../agent/governor.mjs';
import { ApiError, CancelledError } from './errors.js';
import { assertId, safeJoin, readJson, writeJsonAtomic, listDirs, updateJson, uuid, exists, moveFileAtomic } from './store.js';
import * as agents from './agents.js';
import { canSee } from './people.js';
import { verifyOutput } from './ffmpeg.js';
import { runtime } from './runtime.js';
import { startSampler, buildReport, summaryLine, recordReport } from './metrics.js';
import { assemble, assetHashes } from './compose.js';
import { renderVideo, renderStills, registerPreviewSession, usedFontIds } from './renderer.js';
import { getTemplate, getVersion } from './templates.js';

const jdir = (id) => safeJoin(DIRS.jobs, assertId(id, 'jobId'));
const jobFile = (id) => path.join(jdir(id), 'job.json');
const now = () => new Date().toISOString();
const CODE_FILES = ['html', 'css', 'js', 'config'];

// ---------------------------------------------------------------- template files for a job
/** Master version files with job-only overrides applied (each override replaces one whole file). */
export async function resolveTemplateFiles({ templateId, version, overrides, template, forNewJob = false }) {
  if (template) return { files: { html: template.html, css: template.css, js: template.js, config: typeof template.config === 'string' ? template.config : JSON.stringify(template.config, null, 2) }, overridden: [], version: null, name: null };
  const meta = await getTemplate(templateId);
  if (forNewJob && meta.status === 'archived') throw new ApiError(409, 'TEMPLATE_ARCHIVED', `Template "${templateId}" is archived and cannot be used for new jobs`);
  const v = version ?? meta.latestVersion;
  if (!v) throw new ApiError(409, 'NOT_PUBLISHED', `Template "${templateId}" has no published version yet`);
  const ver = await getVersion(templateId, v);
  const files = { html: ver.html, css: ver.css, js: ver.js, config: ver.config };
  const overridden = [];
  for (const k of CODE_FILES) {
    const o = overrides?.[k];
    if (o === undefined || o === null) continue;
    const s = typeof o === 'string' ? o : JSON.stringify(o, null, 2);
    if (s.length > 400_000) throw new ApiError(400, 'INVALID_FIELD', `Override for ${k} is too large`, { field: `overrides.${k}` });
    if (s !== files[k]) { files[k] = s; overridden.push(k); }
  }
  return { files, overridden, version: ver.version, name: ver.name };
}

function layersFromBody(body) {
  if (body.layers) return body.layers;
  const ui = { ...(body.params || {}) };
  if (body.music !== undefined && body.music !== '') ui.musicId = body.music === null ? 'NONE' : body.music;
  if (body.originalVolume !== undefined && body.originalVolume !== '') ui.originalVolume = body.originalVolume;
  if (body.musicVolume !== undefined && body.musicVolume !== '') ui.musicVolume = body.musicVolume;
  return [{ name: 'ui', values: ui }];
}

const safeName = (s) => String(s || '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'x';

async function buildJobRecord(id, body, prev = null) {
  // A "draft sample" renders the editor's unpublished files, but only ever at preview quality and only kept with the job:
  // an unpublished draft can never produce a deliverable in outputs/.
  const draftSample = !!body.template && !prev;
  if (draftSample) await getTemplate(body.templateId);
  const resolved = await resolveTemplateFiles({ templateId: body.templateId, version: body.version ? Number(body.version) : undefined, overrides: body.overrides, template: draftSample ? body.template : undefined, forNewJob: !prev && !draftSample });
  const { files, overridden } = resolved;
  const version = draftSample ? 0 : resolved.version;
  const name = draftSample ? 'draft sample' : resolved.name;
  const layers = layersFromBody(body);
  const request = {
    templateId: body.templateId, version, sourceAssetId: body.sourceAssetId || null,
    inputs: { number: String(body.inputs?.number ?? ''), hookHtml: String(body.inputs?.hookHtml ?? ''), challengeHtml: String(body.inputs?.challengeHtml ?? '') },
    layers, overrides: Object.fromEntries(overridden.map((k) => [k, files[k]])), quality: draftSample || body.quality === 'preview' ? 'preview' : 'final',
    ...(body.params ? { params: body.params } : {}), ...(body.music !== undefined ? { music: body.music } : {}),
  };
  let validation;
  let asm = null;
  if (!request.sourceAssetId) {
    validation = { ok: false, errors: [{ code: 'SOURCE_REQUIRED', field: 'source', message: 'Choose or upload a source video' }], warnings: [] };
  } else {
    asm = await assemble({ template: files, inputs: request.inputs, layers, sourceAssetId: request.sourceAssetId });
    validation = { ok: asm.ok, errors: asm.errors, warnings: asm.warnings };
  }
  if (!validation.ok && !body.draft) throw new ApiError(400, 'VALIDATION_FAILED', validation.errors.map((e) => e.message).join('; '), { details: validation.errors });
  return {
    id, state: 'draft', createdAt: prev?.createdAt || now(), updatedAt: now(), startedAt: null, finishedAt: null,
    owner: body.owner ?? prev?.owner ?? '',
    batchId: body.batchId || prev?.batchId || null, row: body.row ?? prev?.row ?? null, attempt: body.attempt ?? prev?.attempt ?? 1,
    label: body.label ? String(body.label).slice(0, 80) : prev?.label || null,
    template: { id: body.templateId, version, name }, request,
    snapshot: files, overriddenFiles: overridden,
    resolved: asm?.ok ? { params: asm.params, sources: asm.sources, adjustments: asm.adjustments, inputs: asm.inputs } : null,
    validation, assetHashes: asm?.ok ? assetHashes(asm) : {},
    source: asm ? { assetId: asm.sourceAsset.id, name: asm.sourceAsset.name, width: asm.source.meta.width, height: asm.source.meta.height, duration: asm.source.meta.duration, hasAudio: asm.source.meta.hasAudio } : null,
    output: null, progress: null, logs: [], error: null, cancelRequested: false,
  };
}

export async function createJob(body) {
  assertId(body.templateId, 'templateId');
  const id = uuid();
  const job = await buildJobRecord(id, body);
  await writeJsonAtomic(jobFile(id), job);
  return job;
}

export async function updateDraftJob(id, body) {
  const cur = await readJson(jobFile(id), null);
  if (!cur) throw new ApiError(404, 'JOB_NOT_FOUND', `Job "${id}" does not exist`);
  if (cur.state !== 'draft') throw new ApiError(409, 'JOB_NOT_EDITABLE', `A ${cur.state} job cannot be edited. Duplicate it instead.`);
  const job = await buildJobRecord(id, { ...body, templateId: body.templateId || cur.template.id }, cur);
  await writeJsonAtomic(jobFile(id), job);
  return job;
}

export async function duplicateJob(id, owner) {
  const cur = await getJob(id);
  if (cur.template.version === 0) throw new ApiError(409, 'DRAFT_SAMPLE', 'A draft sample cannot be duplicated. Render a new sample from the template editor.');
  const body = { templateId: cur.template.id, version: cur.template.version, sourceAssetId: cur.request.sourceAssetId, inputs: cur.request.inputs, layers: cur.request.layers, overrides: cur.request.overrides, quality: cur.request.quality, draft: true, label: cur.label ? `${cur.label} copy` : null, owner: owner ?? cur.owner ?? '' };
  return createJob(body);
}

// ---------------------------------------------------------------- live state
const live = new Map(); // jobId -> { progress, logs, dirty }
const MAX_LOGS = 400;

export async function getJob(id) {
  const job = await readJson(jobFile(id), null);
  if (!job) throw new ApiError(404, 'JOB_NOT_FOUND', `Job "${id}" does not exist`);
  const l = live.get(id);
  if (l) { job.progress = l.progress; job.logs = l.logs.slice(-MAX_LOGS); }
  return job;
}

/** `forPerson` limits the list to that person's jobs (and any nobody owns); omit it for internal use. */
export async function listJobs({ batchId, limit = 100, forPerson } = {}) {
  const out = [];
  for (const id of await listDirs(DIRS.jobs)) {
    const j = await getJob(id).catch(() => null);
    if (!j || (batchId && j.batchId !== batchId)) continue;
    if (forPerson !== undefined && !canSee(j.owner, forPerson)) continue;
    out.push(j);
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return out.slice(0, limit);
}

const patchJob = (id, fn) => updateJson(jobFile(id), (j) => { fn(j); j.updatedAt = now(); return j; });

// ---------------------------------------------------------------- queue
const waiting = [];
const running = new Map(); // id -> AbortController

// Who may render right now: this server ('server'), nobody here ('agent'), or this server only while no agent is online ('auto').
// Who a waiting video belongs to (by job id). Only that person's computers may claim it.
const ownerOfJob = new Map();
const queuedAt = new Map(); // job id -> when it entered the queue (for the queue wait in the render report)
const queue = (id, owner, front = false) => { ownerOfJob.set(id, owner || ''); queuedAt.set(id, Date.now()); if (front) waiting.unshift(id); else waiting.push(id); };
// May THIS server render a video of this person? In 'server' mode always; in 'auto' mode only while that person has no
// computer online (their computer renders it when it is on, the server when it is off); in 'agent' mode never.
// auto: the server renders only while the owner has no computer that is online AND asking for work (one that is online but holding off, for example on battery or short of memory, does not block their video)
const serverMayRender = (owner) => RENDER.mode === 'server' || (RENDER.mode === 'auto' && !agents.hasReadyFor(owner));
const remote = new Map(); // jobId -> { agent, until, quality }: jobs currently leased to a render agent

// In auto mode (RENDER_CONCURRENCY=auto) the machine's threads are shared between the videos in flight: a lone video draws with
// several pages, a full queue gets one page each. A new video also waits while memory is tight (never when nothing is running,
// so the queue always moves). RENDER_PAGES, when set, pins the page count instead.
const runPages = new Map(); // id -> pages that video is drawing with
const pagesPinned = process.env.RENDER_PAGES !== undefined;
function pump() {
  while (running.size < LIMITS.renderConcurrency) {
    const at = waiting.findIndex((wid) => serverMayRender(ownerOfJob.get(wid)));
    if (at < 0) return;
    let perf = {};
    if (RENDER_AUTO) {
      const backlog = Math.min(LIMITS.renderConcurrency, running.size + waiting.filter((wid) => serverMayRender(ownerOfJob.get(wid))).length);
      const share = pagesPinned ? PERF.pages : Math.max(1, Math.min(MAX_PAGES, Math.floor(RENDER_PLAN.threadBudget / backlog)));
      const verdict = admit({ p: { slots: LIMITS.renderConcurrency, pages: share }, running: [...runPages.values()].map((pages) => ({ pages })), settings: { onlyWhenPluggedIn: false } });
      if (!verdict.ok && running.size > 0) return; // memory is tight: try again when a video finishes or on the next 3 s tick
      const pages = verdict.ok ? verdict.pages : 1;
      perf = { pages, ...(backlog > 1 ? { encoderThreads: Math.max(1, Math.floor(RENDER_PLAN.threadBudget / backlog)) } : {}) };
    }
    const [id] = waiting.splice(at, 1);
    const ac = new AbortController();
    running.set(id, ac);
    runPages.set(id, perf.pages ?? 1);
    runJob(id, ac.signal, perf).catch(() => {}).finally(() => { running.delete(id); runPages.delete(id); pump(); });
  }
}

export async function renderJob(id) {
  const job = await getJob(id);
  if (!['draft', 'failed', 'cancelled'].includes(job.state)) throw new ApiError(409, 'JOB_NOT_RENDERABLE', `A ${job.state} job cannot be rendered again. Duplicate it to render another copy.`);
  if (job.template.id && (await getTemplate(job.template.id)).status === 'archived') throw new ApiError(409, 'TEMPLATE_ARCHIVED', 'This template is archived');
  // Validate again now: assets or the source may have changed since the draft was saved.
  const asm = job.request.sourceAssetId ? await assemble({ template: job.snapshot, inputs: job.request.inputs, layers: job.request.layers, sourceAssetId: job.request.sourceAssetId }) : null;
  if (!asm || !asm.ok) {
    const errors = asm?.errors || [{ code: 'SOURCE_REQUIRED', field: 'source', message: 'Choose or upload a source video' }];
    throw new ApiError(400, 'VALIDATION_FAILED', errors.map((e) => e.message).join('; '), { details: errors });
  }
  live.set(id, { progress: { phase: 'queued', frame: 0, total: 0 }, logs: [{ t: now(), level: 'info', msg: 'Queued' }] });
  await patchJob(id, (j) => { j.state = 'queued'; j.error = null; j.cancelRequested = false; j.finishedAt = null; j.output = null; j.resolved = { params: asm.params, sources: asm.sources, adjustments: asm.adjustments, inputs: asm.inputs }; j.validation = { ok: true, errors: [], warnings: asm.warnings }; });
  queue(id, job.owner);
  pump();
  return getJob(id);
}

export async function cancelJob(id) {
  const job = await getJob(id);
  if (!['queued', 'rendering'].includes(job.state)) throw new ApiError(409, 'JOB_NOT_CANCELLABLE', `A ${job.state} job cannot be cancelled`);
  // Every path ends with the job marked cancelled RIGHT AWAY, whatever the server still remembers about it: a cancel must never leave a
  // video "rendering" or "queued" (it used to do nothing when the server had lost track of the job, for example after a restart).
  const done = (msg) => patchJob(id, (j) => { j.state = 'cancelled'; j.cancelRequested = true; j.finishedAt = now(); j.logs = [...(j.logs || []), { t: now(), level: 'info', msg }]; });
  const wi = waiting.indexOf(id);
  if (wi >= 0) {
    waiting.splice(wi, 1);
    live.delete(id);
    await done('Cancelled while queued');
  } else if (running.has(id)) {
    running.get(id).abort(); // the render stops within a moment and throws its work away
    await done('Cancelled');
  } else if (remote.has(id)) {
    // the agent's next progress report is refused (lease gone), which makes it stop and clean up
    remote.delete(id);
    live.delete(id);
    await done('Cancelled while rendering on another computer');
  } else {
    live.delete(id);
    await done('Cancelled (the Studio had lost track of this video)');
  }
  return getJob(id);
}

function outputNameFor(job) {
  const base = `${safeName(job.template.id)}-${job.template.version ? `v${job.template.version}` : 'draft'}-${safeName(job.request.inputs.number)}-${job.id.slice(0, 8)}`;
  return job.batchId ? `${job.batchId.slice(0, 8)}-r${job.row}-${base}.mp4` : `${base}.mp4`;
}

/** The render report for a video a helper rendered: what the helper sent (all optional, so older helpers work) plus its last heartbeat. */
function helperRenderReport({ id, job, agent, meta, totalFrames, info, queuedMs }) {
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  const nums = (o, keys) => Object.fromEntries(keys.map((k) => [k, num(o?.[k])]));
  const t = meta.timings?.seconds ? {
    seconds: nums(meta.timings.seconds, ['decode', 'browserAndAssets', 'draw', 'encodeFinish', 'verify']),
    msPerFrame: nums(meta.timings.msPerFrame, ['runTemplate', 'waitForPaint', 'applySourceFrame', 'pageCall', 'screenshot', 'feedEncoder']),
    screenshotBytesPerFrame: num(meta.timings.screenshotBytesPerFrame), spoolMB: num(meta.timings.spoolMB),
  } : undefined;
  const hb = agents.infoOf(agent.id) || {};
  return buildReport({
    id, job, status: 'completed', where: `helper: ${agent.name}`, queuedMs, wallMs: Number(meta.renderMs) || 0,
    result: {
      totalFrames, duration: Number(meta.duration) || totalFrames / 30, info, warnings: [], timings: t,
      engine: meta.engine === 'hybrid' ? 'hybrid' : meta.engine ? 'universal' : null, pages: num(meta.pages), encoder: meta.encoder ? String(meta.encoder).slice(0, 40) : null,
      hybrid: meta.hybrid?.coverage != null ? { coverage: num(meta.hybrid.coverage) ?? 0, worstSimilarity: num(meta.hybrid.worstSimilarity) } : null,
    },
    machine: { host: agent.name, os: hb.os ?? null, node: hb.node ?? null, cpuModel: null, cpuMhz: null, hostThreads: num(hb.cpus), threads: num(hb.cpus) ?? 1, ramMb: (num(hb.memGb) ?? 0) * 1024, gpu: hb.gpu ?? null, container: false, speedScore: null },
  });
}

/** Reads the few report facts the renderer only states in its log (why the fast renderer was skipped, what Rendi did). */
function scrapeNotes(n, msg) {
  let m;
  if ((m = /^Fast renderer not used: (.+)$/.exec(msg))) n.hybridReason = m[1];
  else if ((m = /^The fast renderer could not be used ((.+?)); rendering/.exec(msg))) n.hybridReason = `error: ${m[1]}`;
  else if (/^The fast render did not match the browser/.test(msg)) n.hybridReason = 'quality check failed';
  else if ((m = /^Encoded on Rendi (cloud): FFmpeg ran ([d.]+) s on (d+) vCPU; upload ([d.]+) s (([d.]+) MB), download ([d.]+) s/.exec(msg))) n.rendi = { runSeconds: +m[1], vcpu: +m[2], uploadMs: +m[3] * 1000, uploadedBytes: +m[4] * 1048576, downloadMs: +m[5] * 1000 };
  else if (/^Rendi could not encode this video/.test(msg)) n.rendi = { fellBack: true };
}

async function runJob(id, signal, perf = {}) {
  let job = await readJson(jobFile(id), null);
  if (!job || job.state === 'cancelled') return;
  const state = live.get(id) || { progress: null, logs: [] };
  live.set(id, state);
  const noted = { hybridReason: null, rendi: null }; // facts for the render report, read from the renderer's own log lines
  const log = (level, msg) => { state.logs.push({ t: now(), level, msg: String(msg).slice(0, 500) }); if (state.logs.length > MAX_LOGS) state.logs.shift(); scrapeNotes(noted, String(msg)); };
  const queuedMs = Date.now() - (queuedAt.get(id) ?? Date.now());
  queuedAt.delete(id);
  const runningAtStart = Math.max(0, running.size - 1);
  const backlog = running.size + waiting.length;
  const sampler = startSampler({ progress: () => state.progress });
  let resources = null;
  const stopSampler = () => { resources ||= sampler.stop(); return resources; };
  state.progress = { phase: 'decode', frame: 0, total: 0 };
  const flush = () => patchJob(id, (j) => { j.progress = state.progress; j.logs = state.logs.slice(-MAX_LOGS); }).catch(() => {});
  await patchJob(id, (j) => { j.state = 'rendering'; j.startedAt = now(); });
  const timer = setInterval(flush, 2000);
  const workDir = path.join(jdir(id), 'work');
  const t0 = Date.now();
  try {
    log('info', `Rendering ${job.template.id} v${job.template.version}${job.overriddenFiles.length ? ` with job-only overrides (${job.overriddenFiles.join(', ')})` : ''}`);
    const asm = await assemble({ template: job.snapshot, inputs: job.request.inputs, layers: job.request.layers, sourceAssetId: job.request.sourceAssetId });
    if (!asm.ok) throw Object.assign(new Error(asm.errors.map((e) => e.message).join('; ')), { code: 'VALIDATION_FAILED' });
    for (const a of asm.adjustments) log('warn', `${a.key}: ${a.from} -> ${a.to} (${a.reason})`);
    const quality = job.request.quality;
    const filename = outputNameFor(job);
    const outFile = quality === 'preview' ? path.join(jdir(id), 'preview.mp4') : path.join(DIRS.outputs, filename);
    const result = await renderVideo({
      template: asm.template, config: asm.config, inputs: asm.inputs, params: asm.params, source: asm.source, assets: asm.assets,
      comp: runtime.comp, quality, outFile, workDir, signal, log, onProgress: (p) => { state.progress = p; }, ...perf,
    });
    // cancelled while the last step was running: keep it cancelled and throw the video away
    if ((await readJson(jobFile(id), null))?.state === 'cancelled') { clearInterval(timer); await fs.rm(outFile, { force: true }).catch(() => {}); return; }
    log('info', `Done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    clearInterval(timer);
    const report = buildReport({ id, job, status: 'completed', result, resources: stopSampler(), queuedMs, wallMs: Date.now() - t0, perf, backlog, runningAtStart, sourceMeta: asm.source?.meta, ...noted });
    log('info', summaryLine(report));
    recordReport(report);
    state.progress = { phase: 'done', frame: result.totalFrames, total: result.totalFrames };
    await patchJob(id, (j) => {
      j.state = 'completed'; j.finishedAt = now(); j.progress = state.progress; j.logs = state.logs.slice(-MAX_LOGS);
      j.output = { quality, filename, kind: quality === 'preview' ? 'job' : 'outputs', info: result.info, layoutWarnings: result.layoutWarnings.map((w) => w.message), duration: result.duration, frames: result.totalFrames, renderMs: result.ms, report };
    });
  } catch (e) {
    clearInterval(timer);
    const cancelled = e instanceof CancelledError || signal.aborted;
    log(cancelled ? 'info' : 'error', cancelled ? 'Cancelled' : `${e.code || 'ERROR'}: ${e.message}`);
    recordReport(buildReport({ id, job, status: cancelled ? 'cancelled' : 'failed', error: cancelled ? null : e, resources: stopSampler(), queuedMs, wallMs: Date.now() - t0, perf, backlog, runningAtStart, ...noted }));
    await patchJob(id, (j) => {
      j.state = cancelled ? 'cancelled' : 'failed'; j.finishedAt = now(); j.progress = state.progress; j.logs = state.logs.slice(-MAX_LOGS);
      j.error = cancelled ? null : { code: e.code || 'RENDER_FAILED', message: e.message };
    });
  } finally {
    clearInterval(timer);
    stopSampler();
    live.delete(id);
    await fs.rm(workDir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }).catch(() => {});
  }
}

export async function jobOutput(id) {
  const job = await getJob(id);
  if (job.state !== 'completed' || !job.output) throw new ApiError(409, 'NO_OUTPUT', `This job is ${job.state}; there is no output to download`);
  const file = job.output.kind === 'job' ? path.join(jdir(id), 'preview.mp4') : path.join(DIRS.outputs, job.output.filename);
  if (!(await exists(file))) throw new ApiError(404, 'OUTPUT_MISSING', 'The output file is no longer on disk');
  return { file, name: job.output.filename };
}

// A video that was rendering when the server restarted goes back to the queue. If the render itself is what kills the server (out of memory or CPU
// on a small machine) that would repeat forever, so after this many restarts in the middle of rendering the video is failed with the reason.
const MAX_RECOVERIES = Math.max(0, Math.floor(Number(process.env.MAX_JOB_RECOVERIES ?? 2)));
/** What to do with a job found queued or rendering after a restart: 'requeue' or 'fail' (it was rendering during too many restarts already). */
export const recoveryVerdict = (job, max = MAX_RECOVERIES) => (job.state === 'rendering' && (job.recoveries || 0) >= max ? 'fail' : 'requeue');

/** After a restart: anything that was queued or rendering goes back into the queue (render is idempotent). */
export async function recoverJobs() {
  const ids = [];
  for (const id of await listDirs(DIRS.jobs)) {
    const j = await readJson(jobFile(id), null).catch(() => null);
    if (j && ['queued', 'rendering'].includes(j.state)) ids.push(j);
    await fs.rm(path.join(jdir(id), 'work'), { recursive: true, force: true }).catch(() => {});
  }
  ids.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  for (const j of ids) {
    if (j.cancelRequested) { await patchJob(j.id, (x) => { x.state = 'cancelled'; x.finishedAt = now(); }); continue; }
    if (recoveryVerdict(j) === 'fail') {
      await patchJob(j.id, (x) => { x.state = 'failed'; x.finishedAt = now(); x.error = { code: 'SERVER_RESTARTED', message: `The server restarted ${(j.recoveries || 0) + 1} times while rendering this video, usually because it ran out of memory or CPU. Try a smaller source video, render fewer videos at once, or use a larger server.` }; });
      continue;
    }
    live.set(j.id, { progress: { phase: 'queued', frame: 0, total: 0 }, logs: [{ t: now(), level: 'warn', msg: 'Recovered after a restart; rendering again from the start' }] });
    await patchJob(j.id, (x) => { if (x.state === 'rendering') x.recoveries = (x.recoveries || 0) + 1; x.state = 'queued'; });
    queue(j.id, j.owner);
  }
  await fs.rm(path.join(DIRS.data, 'tmp'), { recursive: true, force: true }).catch(() => {});
  pump();
  return ids.length;
}

/** Who owns a job ('' for none), or null when there is no such job. Reads only the job file. */
export async function jobOwner(id) {
  const j = await readJson(jobFile(id), null);
  return j ? (j.owner || '') : null;
}

/** Queue figures. With `forPerson` only that person's videos (and shared ones) are counted, so nobody sees the team's workload. */
export const queueStats = (forPerson) => {
  const mine = (id) => forPerson === undefined || canSee(ownerOfJob.get(id), forPerson);
  return {
    waiting: waiting.filter(mine).length, running: [...running.keys()].filter(mine).length, remoteRunning: [...remote.keys()].filter(mine).length,
    concurrency: LIMITS.renderConcurrency, mode: RENDER.mode, agentsOnline: agents.onlineCount(forPerson === undefined ? undefined : forPerson),
  };
};

// ---------------------------------------------------------------- render agents (other computers)
const specAsset = (a) => ({ id: a.id, kind: a.kind, name: a.name, family: a.family, weight: a.weight, style: a.style, mime: a.mime, ext: a.ext, sha256: a.sha256, size: a.size, gainDb: a.gainDb });
const logTo = (st, level, msg) => { st.logs.push({ t: now(), level, msg: String(msg).slice(0, 500) }); if (st.logs.length > MAX_LOGS) st.logs.shift(); };

/** An agent asks for work. Returns a self-contained render spec (no file paths), or null when there is nothing to do. */
export async function claimJob(agent) {
  agents.touch(agent.id);
  agents.noteClaim(agent.id); // it is asking for work: it is not holding off
  if (RENDER.mode === 'server') return null; // in server mode agents are ignored
  for (;;) {
    // only this computer's owner's videos: a colleague's source video is never sent to it
    const at = waiting.findIndex((wid) => agents.sameOwner(ownerOfJob.get(wid), agent.owner));
    if (at < 0) return null;
    const [id] = waiting.splice(at, 1);
    const job = await readJson(jobFile(id), null);
    if (!job || job.state !== 'queued') { live.delete(id); continue; }
    let asm;
    try { asm = await assemble({ template: job.snapshot, inputs: job.request.inputs, layers: job.request.layers, sourceAssetId: job.request.sourceAssetId }); } catch (e) { asm = { ok: false, errors: [{ message: e.message }] }; }
    if (!asm.ok) {
      live.delete(id);
      await patchJob(id, (j) => { j.state = 'failed'; j.finishedAt = now(); j.error = { code: 'VALIDATION_FAILED', message: asm.errors.map((e) => e.message).join('; ') }; });
      continue;
    }
    const st = live.get(id) || { progress: null, logs: [] };
    live.set(id, st);
    st.progress = { phase: 'decode', frame: 0, total: 0 };
    logTo(st, 'info', `Claimed by ${agent.name}`);
    remote.set(id, { agent, until: Date.now() + RENDER.leaseSeconds * 1000, quality: job.request.quality });
    await patchJob(id, (j) => { j.state = 'rendering'; j.startedAt = now(); j.agent = { id: agent.id, name: agent.name }; });
    const ids = new Set([...usedFontIds(asm.assets, asm.template, asm.config, asm.params), ...(asm.config.requiredAssets || []), ...(asm.config.optionalAssets || [])]);
    for (const v of Object.values(asm.params)) if (typeof v === 'string' && asm.assets[v]) ids.add(v);
    const assets = {};
    for (const aid of ids) if (asm.assets[aid]) assets[aid] = specAsset(asm.assets[aid]);
    return {
      jobId: id, quality: job.request.quality, filename: outputNameFor(job),
      template: { html: asm.template.html, css: asm.template.css, js: asm.template.js }, config: asm.config, inputs: asm.inputs, params: asm.params,
      source: { meta: asm.source.meta, normFrames: asm.source.normFrames, asset: specAsset(asm.sourceAsset) }, assets,
    };
  }
  return null;
}

function leaseOf(agent, id) {
  const r = remote.get(id);
  if (!r || r.agent.id !== agent.id) throw new ApiError(409, 'LEASE_LOST', 'This job is no longer assigned to this computer (cancelled, finished or handed to another computer). Stop working on it.');
  return r;
}

/** Progress + log lines from the agent. Doubles as the lease heartbeat: a job whose agent goes silent returns to the queue. */
export async function agentProgress(agent, id, body = {}) {
  const r = leaseOf(agent, id);
  r.until = Date.now() + RENDER.leaseSeconds * 1000;
  agents.touch(agent.id);
  const st = live.get(id);
  if (st) {
    const p = body.progress;
    if (p && typeof p === 'object') st.progress = { phase: String(p.phase || '').slice(0, 20), frame: Math.max(0, Number(p.frame) || 0), total: Math.max(0, Number(p.total) || 0) };
    for (const l of Array.isArray(body.logs) ? body.logs.slice(0, 50) : []) logTo(st, ['info', 'warn', 'error'].includes(l?.level) ? l.level : 'info', l?.msg ?? '');
  }
  return { ok: true };
}

async function finishRemote(id, mutate) {
  remote.delete(id);
  queuedAt.delete(id);
  const st = live.get(id);
  live.delete(id);
  await patchJob(id, (j) => { j.finishedAt = now(); if (st) { j.progress = st.progress; j.logs = st.logs.slice(-MAX_LOGS); } mutate(j, st); });
}

/** The agent finished: verify the uploaded MP4 ourselves before accepting it, then store it exactly like a local render. */
export async function agentComplete(agent, id, tmpFile, meta) {
  let r;
  try { r = leaseOf(agent, id); } catch (e) { await fs.rm(tmpFile, { force: true }); throw e; }
  const job = await getJob(id);
  const totalFrames = Number(meta.totalFrames);
  const verify = Number.isInteger(totalFrames) && totalFrames > 0 ? await verifyOutput(tmpFile, { totalFrames, quality: r.quality }) : { ok: false, problems: ['missing frame count'] };
  if (!verify.ok) {
    await fs.rm(tmpFile, { force: true });
    await finishRemote(id, (j) => { j.state = 'failed'; j.error = { code: 'VERIFY_FAILED', message: `The video uploaded by ${agent.name} did not pass verification: ${verify.problems.join('; ')}` }; });
    throw new ApiError(422, 'VERIFY_FAILED', `The uploaded video did not pass verification: ${verify.problems.join('; ')}`);
  }
  const filename = outputNameFor(job);
  const preview = r.quality === 'preview';
  await moveFileAtomic(tmpFile, preview ? path.join(jdir(id), 'preview.mp4') : path.join(DIRS.outputs, filename));
  const helperReport = helperRenderReport({ id, job, agent, meta, totalFrames, info: verify.info, queuedMs: Date.now() - (queuedAt.get(id) ?? Date.now()) });
  recordReport(helperReport);
  await finishRemote(id, (j, st) => {
    if (st) logTo(st, 'info', `Rendered on ${agent.name} in ${((Number(meta.renderMs) || 0) / 1000).toFixed(1)}s`);
    if (st) j.logs = st.logs.slice(-MAX_LOGS);
    j.state = 'completed';
    j.progress = { phase: 'done', frame: totalFrames, total: totalFrames };
    j.output = { quality: r.quality, filename, kind: preview ? 'job' : 'outputs', info: verify.info, layoutWarnings: (meta.layoutWarnings || []).map(String).slice(0, 20), duration: Number(meta.duration) || totalFrames / 30, frames: totalFrames, renderMs: Number(meta.renderMs) || 0, agent: agent.name, report: helperReport };
  });
  return getJob(id);
}

export async function agentFail(agent, id, body = {}) {
  leaseOf(agent, id);
  await finishRemote(id, (j, st) => {
    if (st) { logTo(st, 'error', `${body.code || 'ERROR'}: ${body.message || 'the computer reported a failure'}`); j.logs = st.logs.slice(-MAX_LOGS); }
    j.state = 'failed';
    j.error = { code: String(body.code || 'AGENT_FAILED').slice(0, 40), message: String(body.message || 'The computer that was rendering this job reported a failure').slice(0, 500) };
  });
  return { ok: true };
}

/** Jobs whose agent stopped reporting go back to the front of the queue. */
/** A computer hands a video back on purpose (for example it is running out of memory). It re-queues at once, at the front. */
export async function agentRelease(agent, id, body = {}) {
  leaseOf(agent, id);
  remote.delete(id);
  const st = live.get(id) || { progress: null, logs: [] };
  live.set(id, st);
  st.progress = { phase: 'queued', frame: 0, total: 0 };
  logTo(st, 'warn', `${agent.name} handed the job back (${String(body.reason || 'no reason given').slice(0, 120)}); it is back in the queue`);
  await patchJob(id, (j) => { j.state = 'queued'; j.agent = null; j.logs = st.logs.slice(-MAX_LOGS); });
  waiting.unshift(id);
  return { ok: true };
}
export async function reapLeases() {
  const t = Date.now();
  for (const [id, r] of [...remote]) {
    if (r.until >= t) continue;
    remote.delete(id);
    const st = live.get(id) || { progress: null, logs: [] };
    live.set(id, st);
    st.progress = { phase: 'queued', frame: 0, total: 0 };
    logTo(st, 'warn', `Lost contact with ${r.agent.name}; the job is back in the queue`);
    await patchJob(id, (j) => { j.state = 'queued'; j.agent = null; j.logs = st.logs.slice(-MAX_LOGS); });
    waiting.unshift(id);
  }
}
setInterval(() => { reapLeases().catch(() => {}); pump(); }, 3000).unref();

export async function waitForJobs(ids, { timeoutMs = 30 * 60 * 1000, pollMs = 500 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const jobs = await Promise.all(ids.map((i) => getJob(i)));
    if (jobs.every((j) => ['completed', 'failed', 'cancelled'].includes(j.state))) return jobs;
    if (Date.now() > end) throw new Error('timed out waiting for jobs');
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// ---------------------------------------------------------------- previews (shared by both studios)
async function previewAssembly(body) {
  const { files } = await resolveTemplateFiles({ templateId: body.templateId, version: body.version ? Number(body.version) : undefined, overrides: body.overrides, template: body.template });
  const layers = layersFromBody(body);
  return assemble({ template: files, inputs: body.inputs || {}, layers, sourceAssetId: body.sourceAssetId, lenient: true });
}

/** Sandboxed live preview session. Returns validation problems instead of throwing so the editor can show them. */
export async function createPreview(body) {
  if (!body.sourceAssetId) throw new ApiError(400, 'SOURCE_REQUIRED', 'Choose a source video', { field: 'sourceAssetId' });
  const asm = await previewAssembly(body);
  if (!asm.ok) return { valid: false, errors: asm.errors, warnings: asm.warnings };
  const s = registerPreviewSession({ template: asm.template, config: asm.config, inputs: asm.inputs, params: asm.params, source: asm.source, assets: asm.assets, comp: runtime.comp, previewFile: body.useOriginal ? asm.source.path : asm.previewFile });
  return { valid: true, token: s.token, url: s.url, source: { duration: asm.source.meta.duration, width: asm.source.meta.width, height: asm.source.meta.height, hasAudio: asm.source.meta.hasAudio }, warnings: asm.warnings, effective: { params: asm.params, sources: asm.sources, adjustments: asm.adjustments } };
}

/** Exact export-pipeline still at time t (what the MP4 will contain). */
export async function createPreviewFrame(body) {
  if (!body.sourceAssetId) throw new ApiError(400, 'SOURCE_REQUIRED', 'Choose a source video', { field: 'sourceAssetId' });
  const asm = await previewAssembly(body);
  if (!asm.ok) throw new ApiError(400, 'VALIDATION_FAILED', asm.errors.map((e) => e.message).join('; '), { details: asm.errors });
  const t = Number(body.t);
  if (!Number.isFinite(t) || t < 0) throw new ApiError(400, 'INVALID_VALUE', 't must be a number of seconds >= 0', { field: 't' });
  const work = path.join(DIRS.data, 'tmp', uuid());
  try {
    const r = await renderStills({ template: asm.template, config: asm.config, inputs: asm.inputs, params: asm.params, source: asm.source, assets: asm.assets, comp: runtime.comp, workDir: work, stills: [{ name: 'frame', t }] });
    return { png: r.stills[0].png, layoutWarnings: r.stills[0].layoutWarnings, frame: r.stills[0].frame, t: r.stills[0].t };
  } finally { await fs.rm(work, { recursive: true, force: true }).catch(() => {}); }
}
