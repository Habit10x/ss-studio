// Batch: CSV / XLSX rows -> validated jobs -> sequential rendering with a failure report.
// Spreadsheet contents are DATA, never code: no cell is ever evaluated, and code overrides can only come from
// a trusted, explicitly selected job preset, never from a cell.
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseCsv } from 'csv-parse/sync';
import * as XLSX from 'xlsx';
import { DIRS, LIMITS } from './config.js';
import { ApiError } from './errors.js';
import { assertId, safeJoin, readJson, writeJsonAtomic, listDirs, updateJson, uuid } from './store.js';
import { getTemplate } from './templates.js';
import { assemble } from './compose.js';
import { createAsset, getAsset, requireAsset } from './library.js';
import { createJob, renderJob, cancelJob, getJob, listJobs, resolveTemplateFiles } from './jobs.js';
import { safeDownload, extensionFor } from './netsafe.js';

const bdir = (id) => safeJoin(DIRS.batches, assertId(id, 'batchId'));
const batchFile = (id) => path.join(bdir(id), 'batch.json');
const now = () => new Date().toISOString();

export const STANDARD_COLUMNS = ['template_id', 'template_version', 'challenge_number', 'video_url', 'hook_html', 'challenge_html', 'music_id', 'sfx_id', 'overrides_json', 'row_id'];

export const EXAMPLE_CSV = `template_id,template_version,challenge_number,video_url,hook_html,challenge_html,music_id,params.revealTime,params.shrinkPercent,params.challengeTop,overrides_json
T01,1,001,inputs/video1.mp4,Watch carefully,Sell me this pen.,NONE,5,20,120,"{""cornerRadius"":40}"
T02,1,002,inputs/video2.mp4,,How would you respond?,NONE,,15,100,
`;

const normStandard = (h) => String(h).trim().toLowerCase().replace(/[\s-]+/g, '_');

// ---------------------------------------------------------------- parsing
/** Parses CSV / XLSX bytes into { headers, rows: string[][] } (everything stays text, so 001 stays 001). */
export function parseSheet(buffer, filename) {
  if (buffer.length > LIMITS.maxCsvBytes) throw new ApiError(413, 'FILE_TOO_LARGE', `The spreadsheet may be at most ${LIMITS.maxCsvBytes / 1048576} MB`, { field: 'file' });
  const ext = path.extname(filename || '').toLowerCase();
  let matrix;
  if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
    try {
      matrix = parseCsv(buffer, { bom: true, skip_empty_lines: true, relax_column_count: true, delimiter: ext === '.tsv' ? '\t' : ',', trim: false });
    } catch (e) {
      throw new ApiError(400, 'CSV_PARSE_ERROR', `The CSV could not be read${e.lines ? ` (line ${e.lines})` : ''}: ${e.message}`, { field: 'file' });
    }
  } else if (ext === '.xlsx' || ext === '.xls' || ext === '.xlsm') {
    try {
      const wb = XLSX.read(buffer, { type: 'buffer', cellFormula: false, cellHTML: false, cellStyles: false, sheetRows: LIMITS.maxBatchRows + 2 });
      const ws = wb.Sheets[wb.SheetNames[0]];
      if (!ws) throw new Error('the workbook has no sheets');
      matrix = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: false });
    } catch (e) {
      throw new ApiError(400, 'XLSX_PARSE_ERROR', `The workbook could not be read: ${e.message}`, { field: 'file' });
    }
  } else {
    throw new ApiError(400, 'UNSUPPORTED_TYPE', 'Upload a .csv or .xlsx file', { field: 'file' });
  }
  if (!matrix.length) throw new ApiError(400, 'EMPTY_FILE', 'The spreadsheet is empty', { field: 'file' });
  const headers = matrix[0].map((h) => String(h ?? '').trim());
  const rows = matrix.slice(1).map((r) => r.map((c) => String(c ?? '')));
  if (rows.length > LIMITS.maxBatchRows) throw new ApiError(400, 'TOO_MANY_ROWS', `A batch may have at most ${LIMITS.maxBatchRows} rows (found ${rows.length})`, { field: 'file' });
  return { headers, rows };
}

// ---------------------------------------------------------------- sources
function classifySource(value) {
  const v = value.trim();
  if (/^https?:\/\//i.test(v)) return { kind: 'url', value: v };
  if (/^asset:/i.test(v)) return { kind: 'asset', value: v.slice(6).trim() };
  return { kind: 'path', value: v };
}

async function importSource(src, cache) {
  const key = `${src.kind}:${src.value}`;
  if (cache.has(key)) return cache.get(key);
  const work = (async () => {
    if (src.kind === 'asset') return (await requireAsset(src.value, ['video'])).id;
    const tmpDir = path.join(DIRS.data, 'tmp');
    await fs.mkdir(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `${uuid()}.part`);
    if (src.kind === 'path') {
      if (/^[A-Za-z]:|^[\\/]|\.\.[\\/]|[\\/]\.\.(?:[\\/]|$)|^\.\.$/.test(src.value)) throw new ApiError(400, 'PATH_TRAVERSAL', 'Video paths must be relative to the inputs folder (no drive letters, absolute paths or "..")');
      // "inputs/video1.mp4" (as in the example CSV) and a bare "video1.mp4" both mean app/inputs/video1.mp4
      const rel = src.value.replace(/^\.[\\/]/, '').replace(/^inputs[\\/]/i, '');
      const file = safeJoin(DIRS.inputs, rel);
      try { await fs.copyFile(file, tmp); } catch { throw new ApiError(404, 'MISSING_ASSET', `The video "${src.value}" was not found in the inputs folder`); }
      return (await createAsset(tmp, { originalName: path.basename(file), kind: 'video', name: path.basename(file), dedupe: true, tags: ['batch'], license: 'Local file supplied by the operator' })).meta.id;
    }
    const dl = await safeDownload(src.value, tmp, { maxBytes: LIMITS.maxVideoBytes });
    const ext = extensionFor(src.value, dl.contentType) || '.mp4';
    const name = path.basename(new URL(src.value).pathname) || 'download';
    const res = await createAsset(tmp, { originalName: `${name}${path.extname(name) ? '' : ext}`, kind: 'video', name: name.slice(0, 100), sourceUrl: dl.finalUrl, dedupe: true, tags: ['batch', 'remote'], license: 'Imported from a direct URL supplied by the operator' });
    return res.meta.id;
  })();
  cache.set(key, work);
  return work;
}

// ---------------------------------------------------------------- validation
const colName = (field) => (field === 'number' ? 'challenge_number' : field === 'hookHtml' ? 'hook_html' : field === 'challengeHtml' ? 'challenge_html' : field === 'params.musicId' ? 'music_id' : field === 'params.sfxId' ? 'sfx_id' : field);

/** Validates a spreadsheet and stores it as a batch (state: validated). */
export async function validateBatch({ buffer, filename, fallbackTemplateId, mapping = {}, presetJobId, owner = '' }) {
  const { headers, rows } = parseSheet(buffer, filename);
  // column -> standard field
  const reverse = new Map(Object.entries(mapping).filter(([, h]) => h).map(([std, h]) => [String(h).trim(), std]));
  const colIndex = {};
  const paramCols = [];
  const unknown = [];
  headers.forEach((h, i) => {
    if (!h) return;
    const std = reverse.get(h) || normStandard(h);
    if (STANDARD_COLUMNS.includes(std)) { if (!(std in colIndex)) colIndex[std] = i; return; }
    if (/^params\./i.test(h)) { const key = h.slice(7).trim(); if (key) paramCols.push({ key, i }); else unknown.push(h); return; }
    unknown.push(h);
  });
  const missingCols = ['video_url', 'challenge_html'].filter((c) => !(c in colIndex));
  if (missingCols.length) throw new ApiError(400, 'MISSING_COLUMNS', `The spreadsheet needs these columns: ${missingCols.join(', ')} (found: ${headers.join(', ') || 'none'}). Use the mapping step if your headers are named differently.`, { field: 'file' });
  if (!('template_id' in colIndex) && !fallbackTemplateId) throw new ApiError(400, 'MISSING_COLUMNS', 'There is no template_id column, so choose a fallback template', { field: 'fallbackTemplateId' });

  let preset = null;
  if (presetJobId) { preset = await getJob(presetJobId); }
  const tmplCache = new Map();
  const getTmpl = async (id) => { if (!tmplCache.has(id)) tmplCache.set(id, getTemplate(id).catch(() => null)); return tmplCache.get(id); };
  const srcCache = new Map();
  const seenIds = new Map();
  const seenNumbers = new Map();
  const results = [];

  for (let n = 0; n < rows.length; n++) {
    const r = rows[n];
    const rowNum = n + 2;
    const cell = (std) => (std in colIndex ? String(r[colIndex[std]] ?? '') : '');
    const errors = [];
    const warnings = [];
    const err = (code, field, message) => errors.push({ code, field, message, row: rowNum });
    const warn = (code, field, message) => warnings.push({ code, field, message, row: rowNum });
    if (!r.some((c) => String(c).trim())) continue;
    if (r.length > headers.length) warn('EXTRA_CELLS', null, `Row has ${r.length} cells but there are only ${headers.length} headers; extra cells are ignored`);

    const number = cell('challenge_number').trim();
    const rowId = cell('row_id').trim();
    if (rowId) { if (seenIds.has(rowId)) err('DUPLICATE_ID', 'row_id', `row_id "${rowId}" is already used by row ${seenIds.get(rowId)}`); else seenIds.set(rowId, rowNum); }
    if (number) { if (seenNumbers.has(number)) warn('DUPLICATE_NUMBER', 'challenge_number', `challenge_number "${number}" is also used by row ${seenNumbers.get(number)}. Output files still get unique names.`); else seenNumbers.set(number, rowNum); }

    // template + version
    const templateId = cell('template_id').trim() || fallbackTemplateId || '';
    let version; let tmeta = null;
    if (!templateId) err('TEMPLATE_REQUIRED', 'template_id', 'template_id is blank and no fallback template was chosen');
    else {
      try { assertId(templateId, 'template_id'); tmeta = await getTmpl(templateId); } catch { tmeta = null; }
      if (!tmeta) err('TEMPLATE_NOT_FOUND', 'template_id', `Template "${templateId}" does not exist`);
      else if (tmeta.status === 'archived') err('TEMPLATE_ARCHIVED', 'template_id', `Template "${templateId}" is archived`);
      else if (!tmeta.latestVersion) err('NOT_PUBLISHED', 'template_id', `Template "${templateId}" has no published version`);
      else {
        const tv = cell('template_version').trim();
        if (tv && !/^\d+$/.test(tv)) err('INVALID_VALUE', 'template_version', `template_version "${tv}" is not a whole number`);
        else { version = tv ? Number(tv) : tmeta.latestVersion; if (!tmeta.versions.some((v) => v.version === version)) err('VERSION_NOT_FOUND', 'template_version', `Template "${templateId}" has no published version ${version}`); }
      }
    }

    // parameters: defaults < standard param columns < overrides_json
    const columnValues = {};
    for (const { key, i } of paramCols) { const v = String(r[i] ?? ''); if (v.trim() !== '') columnValues[key] = v.trim(); }
    const music = cell('music_id').trim();
    if (music) {
      if (music.toUpperCase() === 'NONE') columnValues.musicId = 'NONE';
      else { const a = await getAsset(music).catch(() => null); if (!a || !['music', 'sfx'].includes(a.kind)) err('MISSING_ASSET', 'music_id', `The music asset "${music}" does not exist in the library`); else columnValues.musicId = music; }
    }
    const sfx = cell('sfx_id').trim();
    if (sfx) {
      if (sfx.toUpperCase() === 'NONE') columnValues.sfxId = 'NONE';
      else { const a = await getAsset(sfx).catch(() => null); if (!a || a.kind !== 'sfx') err('MISSING_ASSET', 'sfx_id', `The sound effect "${sfx}" does not exist in the library`); else columnValues.sfxId = sfx; }
    }
    let overrideValues = {};
    const oj = cell('overrides_json').trim();
    if (oj) {
      try { const p = JSON.parse(oj); if (p === null || typeof p !== 'object' || Array.isArray(p)) throw new Error('it must be a JSON object'); overrideValues = p; }
      catch (e) { err('INVALID_JSON', 'overrides_json', `overrides_json is not a valid JSON object: ${e.message}`); }
    }

    // source
    let sourceAssetId = null;
    const vurl = cell('video_url').trim();
    if (!vurl) err('MISSING_ASSET', 'video_url', 'video_url is blank');
    else {
      try { sourceAssetId = await importSource(classifySource(vurl), srcCache); }
      catch (e) { err(e.code || 'MISSING_ASSET', 'video_url', e.message); }
    }

    // full validation through the same path a single job uses
    let resolved = null;
    if (version && sourceAssetId && !errors.length) {
      try {
        let overrides;
        if (preset && preset.template.id === templateId && preset.template.version === version) overrides = preset.request.overrides;
        const { files } = await resolveTemplateFiles({ templateId, version, overrides });
        const layers = [{ name: 'column', values: columnValues }, { name: 'override', values: overrideValues }];
        const asm = await assemble({ template: files, inputs: { number, hookHtml: cell('hook_html'), challengeHtml: cell('challenge_html') }, layers, sourceAssetId });
        const map = (e) => ({ code: e.code, field: colName(e.field), message: e.message, row: rowNum });
        errors.push(...asm.errors.map(map));
        warnings.push(...asm.warnings.map(map));
        if (asm.ok) resolved = { params: asm.params, adjustments: asm.adjustments, sources: asm.sources, presetApplied: !!overrides && Object.keys(overrides).length > 0 };
      } catch (e) { err(e.code || 'VALIDATION_FAILED', null, e.message); }
    }
    results.push({
      row: rowNum, ok: errors.length === 0, errors, warnings, jobId: null, attempt: 0,
      data: { templateId, version, number, hookHtml: cell('hook_html'), challengeHtml: cell('challenge_html'), sourceAssetId, sourceLabel: vurl.replace(/^(https?:\/\/[^/?#]+)[^]*$/i, '$1/...').slice(0, 100), music: music || null, columnValues, overrideValues, rowId: rowId || null },
      resolved,
    });
  }
  if (!results.length) throw new ApiError(400, 'EMPTY_FILE', 'The spreadsheet has a header but no data rows', { field: 'file' });

  const batch = {
    id: uuid(), owner, createdAt: now(), updatedAt: now(), filename: path.basename(filename || 'batch.csv'), fallbackTemplateId: fallbackTemplateId || null,
    presetJobId: presetJobId || null, columns: headers.filter(Boolean), unknownColumns: unknown, mapping, rows: results, state: 'validated',
  };
  await writeJsonAtomic(batchFile(batch.id), batch);
  return decorate(batch);
}

// ---------------------------------------------------------------- state
const DONE = ['completed', 'failed', 'cancelled'];

async function decorate(batch) {
  const jobs = new Map((await listJobs({ batchId: batch.id, limit: 5000 })).map((j) => [j.id, j]));
  const rows = batch.rows.map((r) => {
    const j = r.jobId ? jobs.get(r.jobId) : null;
    let status = r.ok ? 'ready' : 'invalid';
    if (j) status = j.state === 'draft' ? 'ready' : j.state;
    return {
      ...r, status,
      job: j ? { id: j.id, state: j.state, progress: j.progress, error: j.error, outputName: j.output?.filename || null, layoutWarnings: j.output?.layoutWarnings || [], attempt: j.attempt } : null,
    };
  });
  const count = (s) => rows.filter((r) => r.status === s).length;
  const summary = { total: rows.length, valid: rows.filter((r) => r.ok).length, invalid: count('invalid'), ready: count('ready'), queued: count('queued'), rendering: count('rendering'), completed: count('completed'), failed: count('failed'), cancelled: count('cancelled') };
  const active = summary.queued + summary.rendering > 0;
  const state = active ? 'running' : summary.completed + summary.failed + summary.cancelled > 0 ? 'finished' : 'validated';
  return { ...batch, rows, summary, state };
}

export async function getBatch(id) {
  const b = await readJson(batchFile(id), null);
  if (!b) throw new ApiError(404, 'BATCH_NOT_FOUND', `Batch "${id}" does not exist`);
  return decorate(b);
}

/** Who owns a batch ('' for none), or null when there is no such batch. */
export async function batchOwner(id) {
  const b = await readJson(batchFile(id), null).catch(() => null);
  return b ? (b.owner || '') : null;
}

export async function listBatches() {
  const out = [];
  for (const id of await listDirs(DIRS.batches)) {
    const b = await readJson(batchFile(id), null).catch(() => null);
    if (b) { const d = await decorate(b); out.push({ id: d.id, owner: b.owner || '', createdAt: d.createdAt, filename: d.filename, state: d.state, summary: d.summary }); }
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

async function startRow(batch, row, attempt) {
  const d = row.data;
  let overrides;
  if (batch.presetJobId) {
    const p = await getJob(batch.presetJobId).catch(() => null);
    if (p && p.template.id === d.templateId && p.template.version === d.version) overrides = p.request.overrides;
  }
  const job = await createJob({
    templateId: d.templateId, version: d.version, sourceAssetId: d.sourceAssetId, inputs: { number: d.number, hookHtml: d.hookHtml, challengeHtml: d.challengeHtml },
    layers: [{ name: 'column', values: d.columnValues }, { name: 'override', values: d.overrideValues }], overrides, batchId: batch.id, row: row.row, attempt, label: `row ${row.row}`, owner: batch.owner || '',
  });
  await renderJob(job.id);
  return job.id;
}

/** Queues every valid row (or the selected rows). Rows that fail to start are recorded, the rest continue. */
export async function renderBatch(id, { rows: selected } = {}) {
  const b = await readJson(batchFile(id), null);
  if (!b) throw new ApiError(404, 'BATCH_NOT_FOUND', `Batch "${id}" does not exist`);
  const want = selected ? new Set(selected.map(Number)) : null;
  const failures = [];
  for (const row of b.rows) {
    if (!row.ok || (want && !want.has(row.row)) || row.jobId) continue;
    try {
      const jobId = await startRow(b, row, 1);
      await updateJson(batchFile(id), (x) => { const t = x.rows.find((q) => q.row === row.row); t.jobId = jobId; t.attempt = 1; x.updatedAt = now(); return x; });
    } catch (e) {
      failures.push({ row: row.row, code: e.code, message: e.message });
      await updateJson(batchFile(id), (x) => { const t = x.rows.find((q) => q.row === row.row); t.ok = false; t.errors.push({ code: e.code || 'START_FAILED', field: null, message: e.message, row: row.row }); return x; });
    }
  }
  const out = await getBatch(id);
  return { ...out, startFailures: failures };
}

export async function retryFailed(id) {
  const b = await readJson(batchFile(id), null);
  if (!b) throw new ApiError(404, 'BATCH_NOT_FOUND', `Batch "${id}" does not exist`);
  const dec = await decorate(b);
  for (const row of dec.rows) {
    if (!['failed', 'cancelled'].includes(row.status)) continue;
    const src = b.rows.find((q) => q.row === row.row);
    try {
      const jobId = await startRow(b, src, (row.job?.attempt || 1) + 1);
      await updateJson(batchFile(id), (x) => { const t = x.rows.find((q) => q.row === row.row); t.jobId = jobId; t.attempt = (row.job?.attempt || 1) + 1; return x; });
    } catch (e) { /* stays failed; visible in the report */ }
  }
  return getBatch(id);
}

export async function cancelBatch(id) {
  const dec = await getBatch(id);
  for (const r of dec.rows) if (r.job && ['queued', 'rendering'].includes(r.job.state)) await cancelJob(r.job.id).catch(() => {});
  return getBatch(id);
}

// ---------------------------------------------------------------- results
const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never let a cell be read as a spreadsheet formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function batchReport(id) {
  const b = await getBatch(id);
  const rows = b.rows.map((r) => ({
    row: r.row, challenge_number: r.data.number, template: `${r.data.templateId}${r.data.version ? ` v${r.data.version}` : ''}`, status: r.status,
    problems: [...r.errors.map((e) => `${e.field ? e.field + ': ' : ''}${e.message}`), ...(r.job?.error ? [r.job.error.message] : [])].join(' | '),
    warnings: [...r.warnings.map((w) => w.message), ...(r.job?.layoutWarnings || [])].join(' | '), output_file: r.job?.outputName || '',
  }));
  const cols = ['row', 'challenge_number', 'template', 'status', 'problems', 'warnings', 'output_file'];
  const csv = `${cols.join(',')}\n${rows.map((r) => cols.map((c) => csvCell(r[c])).join(',')).join('\n')}\n`;
  return { json: { batchId: b.id, filename: b.filename, summary: b.summary, rows }, csv };
}

/** Completed outputs of a batch (for the ZIP download). */
export async function batchOutputs(id) {
  const b = await getBatch(id);
  const out = [];
  for (const r of b.rows) {
    if (r.status !== 'completed' || !r.job?.outputName) continue;
    const file = path.join(DIRS.outputs, r.job.outputName);
    try { const st = await fs.stat(file); out.push({ name: r.job.outputName, path: file, size: st.size, mtime: st.mtime }); } catch { /* removed from disk */ }
  }
  return out;
}
