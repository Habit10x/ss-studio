// Batch acceptance suite: A07 (CSV edge cases, good rows render despite failures, unique names), XLSX,
// column mapping, ZIP integrity, retry, trusted job preset, cancel and CSV-injection hygiene.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { SAMPLES, APP, assert, eq, sleep, waitJob } from './harness.mjs';
import { ffprobeJson, readZip } from './lib.mjs';

const cell = (v) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const csv = (rows) => rows.map((r) => r.map(cell).join(',')).join('\n') + '\n';
const HEAD = ['template_id', 'template_version', 'challenge_number', 'video_url', 'hook_html', 'challenge_html', 'music_id', 'params.revealTime', 'params.shrinkPercent', 'params.challengeTop', 'overrides_json', 'row_id', 'bogus_col'];

export async function batch({ api, server, test, state }) {
  const validate = async (text, fields = {}, name = 'rows.csv') => api.uploadBuffer('/api/batches/validate', Buffer.from(text), name, fields);
  const waitBatch = async (id, { timeoutMs = 10 * 60 * 1000 } = {}) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const b = (await api.get(`/api/batches/${id}`)).data;
      if (b.summary.queued + b.summary.rendering === 0) return b;
      if (Date.now() > end) throw new Error('batch did not finish');
      await sleep(700);
    }
  };

  const rows = [
    HEAD,
    ['T01', '1', '001', 'inputs/short.mp4', 'Watch carefully', 'Sell me this pen.', 'NONE', '0.5', '20', '120', '{"cornerRadius":40}', 'id-a', 'junk'],   // 2 good: leading zeros, params, overrides
    ['T02', '1', '002', 'inputs/short.mp4', '', 'How would you respond?', '', '', '15', '100', '', 'id-b', ''],                                          // 3 good: blank hook hides, blank cells inherit
    ['T01', '', '003', 'short.mp4', 'Hi', 'Zero reveal', 'NONE', '0', '', '', '', 'id-c', ''],                                                        // 4 good: 0 is a value, bare path, blank version = latest
    ['T01', '1', '004', 'inputs/short.mp4', 'Hi', 'Bad json', '', '', '', '', '{not json', 'id-d', ''],                                                // 5 invalid JSON
    ['T01', '1', '005', 'inputs/missing.mp4', 'Hi', 'Missing asset', '', '', '', '', '', 'id-e', ''],                                                  // 6 missing asset
    ['T01', '1', '001', 'inputs/short.mp4', 'Hi', 'Duplicate ids', '', '', '', '', '', 'id-a', ''],                                                    // 7 duplicate row_id (+ duplicate number)
    ['T01', '1', '006', '../secrets.mp4', 'Hi', 'Traversal', '', '', '', '', '', 'id-f', ''],                                                          // 8 path traversal
    ['T01', '1', '007', 'inputs/short.mp4', 'Hi', 'Unknown override', '', '', '', '', '{"nope":1}', 'id-g', ''],                                        // 9 unknown param
    ['T01', '1', '008', 'inputs/short.mp4', 'Hi', 'Bad enum', '', '', '', '', '{"hookPosition":"left"}', 'id-h', ''],                                    // 10 bad enum
    ['T01', '1', '009', 'inputs/short.mp4', 'Hi', '', '', '', '', '', '', 'id-i', ''],                                                                  // 11 blank challenge
    ['T99', '1', '010', 'inputs/short.mp4', 'Hi', 'Unknown template', '', '', '', '', '', 'id-j', ''],                                                  // 12 unknown template
    ['T01', '1', '011', 'inputs/short.mp4', 'Hi', 'Bad music', 'does-not-exist', '', '', '', '', 'id-k', ''],                                           // 13 missing music asset
    ['T01', '1', '012', 'inputs/short.mp4', 'Hi', 'Code in a cell', '', '', '', '', '{"js":"export function setup(){}"}', 'id-l', ''],                  // 14 code can never come from a cell
    ['T01', '1', '=1+1', 'inputs/short.mp4', 'Hi', 'Formula-looking number', 'NONE', '0.5', '', '', '', 'id-m', ''],                                    // 15 good: a formula-looking value is only text
    ['T01', '1', '013', 'inputs/short.mp4', 'Hi', 'Reveal 0', 'NONE', 'abc', '', '', '', 'id-n', ''],                                                   // 16 non-numeric param
  ];
  const codesOf = (r) => r.errors.map((e) => e.code).sort().join(',');

  await test('A07', 'CSV validation: blank / default, zero, bare paths, invalid JSON, missing asset, duplicate ids, traversal, unknown params, code in cells, unknown template / music', async () => {
    const v = await validate(csv(rows), { fallbackTemplateId: 'T01' });
    assert(v.ok, `validate: ${v.error?.message}`);
    const b = v.data;
    state.batch = b;
    const R = (n) => b.rows.find((r) => r.row === n);
    eq(b.summary.total, 15, 'rows (blank lines skipped)');
    assert(b.unknownColumns.includes('bogus_col'), 'an unknown column is reported (warning), not fatal');
    assert(R(2).ok && R(2).data.number === '001', 'leading zeros kept as text');
    eq(R(2).resolved.params.shrinkPercent, 20, 'explicit column value'); eq(R(2).data.overrideValues.cornerRadius, 40, 'overrides_json parsed');
    assert(R(3).ok && R(3).data.hookHtml === '' && R(3).resolved.params.shrinkPercent === 15 && R(3).resolved.params.challengeTop === 100, 'blank hook / blank cells inherit; columns apply');
    assert(R(4).ok && R(4).data.version === 1 && R(4).resolved.params.revealTime === 0, 'zero is a real value; blank template_version = latest; bare file name resolves in inputs/');
    eq(codesOf(R(5)), 'INVALID_JSON', 'row 5'); eq(codesOf(R(6)), 'MISSING_ASSET', 'row 6');
    assert(R(7).errors.some((e) => e.code === 'DUPLICATE_ID') && R(7).warnings.some((w) => w.code === 'DUPLICATE_NUMBER'), 'row 7 duplicate id (error) and duplicate number (warning)');
    eq(codesOf(R(8)), 'PATH_TRAVERSAL', 'row 8'); eq(codesOf(R(9)), 'UNKNOWN_PARAM', 'row 9'); eq(codesOf(R(10)), 'INVALID_VALUE', 'row 10');
    eq(codesOf(R(11)), 'CHALLENGE_REQUIRED', 'row 11'); eq(codesOf(R(12)), 'TEMPLATE_NOT_FOUND', 'row 12'); eq(codesOf(R(13)), 'MISSING_ASSET', 'row 13');
    eq(codesOf(R(14)), 'UNKNOWN_PARAM', 'row 14: code in overrides_json is refused, never executed');
    assert(R(15).ok && R(15).data.number === '=1+1', 'a formula-looking value is plain text');
    eq(codesOf(R(16)), 'INVALID_VALUE', 'row 16');
    assert(b.rows.every((r) => r.errors.every((e) => e.row === r.row)), 'every error carries its row number');
    eq(b.summary.valid, 4, 'valid rows (2, 3, 4, 15)');
    return `${b.summary.valid} valid, ${b.summary.invalid} invalid, codes: ${[...new Set(b.rows.flatMap((r) => r.errors.map((e) => e.code)))].join(' ')}`;
  });

  await test('A07', 'good rows render despite failures; output names are unique; no job is created for invalid rows', async () => {
    const id = state.batch.id;
    const r = await api.post('/api/batches/render', { batchId: id });
    assert(r.ok, `render: ${r.error?.message}`);
    const b = await waitBatch(id);
    state.batchDone = b;
    eq(b.summary.completed, 4, 'four valid rows completed');
    eq(b.summary.failed, 0, 'no render failures');
    assert(b.rows.filter((x) => !x.ok).every((x) => !x.job), 'invalid rows never became jobs');
    const names = b.rows.filter((x) => x.job?.outputName).map((x) => x.job.outputName);
    eq(new Set(names).size, names.length, 'unique output names');
    assert(names.every((n) => n.includes(`-r${b.rows.find((x) => x.job?.outputName === n).row}-`)), 'names carry the row number');
    const outs = fs.readdirSync(server.outDir);
    assert(names.every((n) => outs.includes(n)), 'files exist in outputs/');
    for (const x of b.rows.filter((q) => q.job?.outputName)) {
      const dl = await api.get(`/api/jobs/${x.job.id}/output`, { raw: true });
      const f = path.join(os.tmpdir(), `ss-batch-${process.pid}-${x.row}.mp4`);
      fs.writeFileSync(f, dl.buffer);
      const v = ffprobeJson(f).streams.find((s) => s.codec_type === 'video');
      assert(v.width === 1080 && v.height === 1920, `row ${x.row} output is 1080x1920`);
      fs.rmSync(f, { force: true });
    }
    // rows share a validated template version but each gets its own parameters
    const j2 = (await api.get(`/api/jobs/${b.rows.find((x) => x.row === 2).job.id}`)).data;
    const j3 = (await api.get(`/api/jobs/${b.rows.find((x) => x.row === 3).job.id}`)).data;
    assert(j2.resolved.params.shrinkPercent === 20 && j3.resolved.params.shrinkPercent === 15 && j2.template.id === 'T01' && j3.template.id === 'T02', 'each job kept its own template and parameters');
    return `${names.length} videos: ${names.map((n) => n.slice(0, 18)).join(', ')}`;
  });

  await test('A07', 'failure report (CSV + JSON) lists every bad row with its reason and neutralises formula-looking cells; ZIP contains each finished video plus the report', async () => {
    const id = state.batch.id;
    const rep = await api.get(`/api/batches/${id}/report`, { raw: true });
    const text = rep.buffer.toString('utf8');
    assert(/^row,challenge_number,template,status,problems,warnings,output_file/.test(text), 'header');
    assert(text.includes('overrides_json is not a valid JSON object') && text.includes('PATH') || text.includes('relative to the inputs folder'), 'reasons are listed');
    assert(/(^|,)'=1\+1,/m.test(text), "a leading '=' is neutralised with a quote so spreadsheets will not evaluate it");
    const j = (await api.get(`/api/batches/${id}/report?format=json`)).data;
    eq(j.rows.length, 15, 'json rows'); assert(j.rows.filter((r) => r.status === 'invalid').length === 11, 'eleven invalid rows in the report');
    const zip = await api.get(`/api/batches/${id}/zip`, { raw: true });
    assert(zip.ok && /zip/.test(zip.headers.get('content-type')), 'zip served');
    const entries = readZip(zip.buffer);
    assert(entries.every((e) => e.crcOk && e.method === 0), 'every entry passes its CRC32');
    eq(entries.filter((e) => e.name.endsWith('.mp4')).length, 4, 'four videos in the archive');
    assert(entries.some((e) => e.name === 'batch-report.csv'), 'report included');
    const sizes = Object.fromEntries(fs.readdirSync(server.outDir).map((n) => [n, fs.statSync(path.join(server.outDir, n)).size]));
    assert(entries.filter((e) => e.name.endsWith('.mp4')).every((e) => sizes[e.name] === e.size), 'archived sizes equal the files on disk');
    eq((await api.get(`/api/batches/${id}/zip?part=9`)).error?.code, 'NO_SUCH_PART', 'unknown part');
    return `${entries.length} entries, all CRCs verified`;
  });

  await test('A07', 'XLSX: text cells keep leading zeros, number-formatted cells render as shown, formulas are never evaluated', async () => {
    const aoa = [['template_id', 'challenge_number', 'video_url', 'hook_html', 'challenge_html'],
      ['T01', { t: 's', v: '007' }, 'inputs/short.mp4', { t: 's', v: '=HYPERLINK("http://evil.example","x")' }, 'XLSX row one'],
      ['T02', { t: 'n', v: 8, z: '000' }, 'inputs/short.mp4', '', { t: 'n', f: '1+1', v: 2 }]];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const f = path.join(os.tmpdir(), `ss-${process.pid}.xlsx`); fs.writeFileSync(f, buf);
    const r = await api.upload('/api/batches/validate', f, {}, { name: 'rows.xlsx' });
    fs.rmSync(f, { force: true });
    assert(r.ok, `xlsx validate: ${r.error?.message}`);
    const rr = r.data.rows;
    eq(rr[0].data.number, '007', 'text cell keeps its zeros'); eq(rr[1].data.number, '008', 'a number formatted as 000 reads as 008');
    eq(rr[0].data.hookHtml, '=HYPERLINK("http://evil.example","x")', 'a formula-looking string stays a string');
    assert(rr[1].data.challengeHtml === '2', 'a formula cell yields its stored value; nothing is evaluated or executed');
    assert(rr.every((x) => x.ok), `rows valid: ${JSON.stringify(rr.map((x) => x.errors))}`);
    eq((await api.uploadBuffer('/api/batches/validate', Buffer.from('PK\x03\x04 not really a workbook'), 'x.xlsx', {})).error?.code, 'XLSX_PARSE_ERROR', 'a corrupt workbook is a clean error');
    eq((await validate('a,b\n"unclosed,quote\n1,2')).error?.code, 'CSV_PARSE_ERROR', 'a broken CSV is a clean error');
    eq((await api.uploadBuffer('/api/batches/validate', Buffer.from('x'), 'x.exe', {})).error?.code, 'UNSUPPORTED_TYPE', 'other file types refused');
    return 'text, number format and formulas behave';
  });

  await test('A07', 'column mapping: differently named headers map onto the standard fields; missing columns are explained', async () => {
    const text = csv([['Template', 'No', 'Clip', 'Challenge'], ['T01', '77', 'inputs/short.mp4', 'Mapped challenge']]);
    const bad = await validate(text, { fallbackTemplateId: 'T01' });
    eq(bad.error?.code, 'MISSING_COLUMNS', 'without mapping');
    const good = await validate(text, { mapping: JSON.stringify({ template_id: 'Template', challenge_number: 'No', video_url: 'Clip', challenge_html: 'Challenge' }) });
    assert(good.ok && good.data.rows[0].ok && good.data.rows[0].data.number === '77', `mapped: ${good.error?.message}`);
    eq((await validate(csv([HEAD.slice(0, 5), ['T01', '1', 'x', 'y', 'z']]))).error?.code, 'MISSING_COLUMNS', 'video_url / challenge_html missing');
    return 'mapping works';
  });

  await test('A07', 'trusted job preset: code overrides apply only from a selected preset (same template version), never from cells', async () => {
    const t01 = (await api.get('/api/templates/T01/versions/1')).data;
    const short = state.shortAsset;
    const preset = (await api.post('/api/jobs', { templateId: 'T01', version: 1, sourceAssetId: short.id, inputs: { number: '1', hookHtml: 'x', challengeHtml: 'y' }, overrides: { css: t01.css.replace('#101010', '#0a2540') }, draft: true, label: 'preset' })).data;
    assert(preset.overriddenFiles.join() === 'css', 'preset has a css override');
    const text = csv([HEAD, ['T01', '1', 'P1', 'inputs/short.mp4', 'Hi', 'Preset row', 'NONE', '0.5', '', '', '', '', ''], ['T02', '1', 'P2', 'inputs/short.mp4', '', 'Other template', 'NONE', '', '', '', '', '', '']]);
    const v = (await validate(text, { presetJobId: preset.id })).data;
    assert(v.rows[0].resolved.presetApplied === true && v.rows[1].resolved.presetApplied === false, 'preset applies to the matching template version only');
    const r = await api.post('/api/batches/render', { batchId: v.id, rows: [2] });
    assert(r.ok, r.error?.message);
    const b = await waitBatch(v.id);
    const job = (await api.get(`/api/jobs/${b.rows[0].job.id}`)).data;
    assert(job.state === 'completed' && job.overriddenFiles.join() === 'css' && job.snapshot.css.includes('#0a2540'), 'the preset override reached the job');
    assert(b.rows[1].status === 'ready', 'the unselected row was not started');
    return 'preset applied to row 2 only';
  });

  await test('A07', 'a row that fails at render time does not stop the others; retry-failed re-runs only that row', async () => {
    // a unique source so it can be sabotaged without touching shared fixtures
    const silent = (await api.upload('/api/assets', path.join(SAMPLES, 'silent.mp4'), { kind: 'video', name: 'sabotage me', license: 'generated' })).data.meta;
    const text = csv([HEAD, ['T02', '1', 'S1', 'inputs/short.mp4', '', 'Healthy row', 'NONE', '', '', '', '', '', ''], ['T02', '1', 'S2', `asset:${silent.id}`, '', 'Doomed row', 'NONE', '', '', '', '', '', '']]);
    const v = (await validate(text)).data;
    assert(v.summary.valid === 2, `both rows validate: ${JSON.stringify(v.rows.map((r) => r.errors))}`);
    const assetFile = path.join(server.dataDir, 'assets', silent.id, 'content.mp4');
    fs.renameSync(assetFile, `${assetFile}.hidden`); // vanishes between validation and rendering
    await api.post('/api/batches/render', { batchId: v.id });
    let b = await waitBatch(v.id);
    eq(b.rows[0].status, 'completed', 'the healthy row still finished'); eq(b.rows[1].status, 'failed', 'the doomed row failed');
    assert(/./.test(b.rows[1].job.error?.message || ''), `the failure has a reason: ${b.rows[1].job.error?.message}`);
    fs.renameSync(`${assetFile}.hidden`, assetFile);
    const healthyJob = b.rows[0].job.id;
    await api.post(`/api/batches/${v.id}/retry-failed`);
    b = await waitBatch(v.id);
    eq(b.rows[1].status, 'completed', 'retry completed the failed row'); eq(b.rows[1].attempt, 2, 'attempt counter');
    eq(b.rows[0].job.id, healthyJob, 'the healthy row was not re-run');
    return 'retried row 3 only (attempt 2)';
  });

  await test('A07', 'cancel stops a running batch; nothing is left rendering', async () => {
    const text = csv([HEAD, ['T01', '1', 'C1', 'inputs/video1.mp4', 'Hi', 'Cancel me one', 'NONE', '', '', '', '', '', ''], ['T01', '1', 'C2', 'inputs/video1.mp4', 'Hi', 'Cancel me two', 'NONE', '', '', '', '', '', '']]);
    const v = (await validate(text)).data;
    await api.post('/api/batches/render', { batchId: v.id });
    for (let i = 0; i < 120; i++) { const b = (await api.get(`/api/batches/${v.id}`)).data; if (b.rows[0].job?.progress?.frame > 10) break; await sleep(500); }
    await api.post(`/api/batches/${v.id}/cancel`);
    const b = await waitBatch(v.id, { timeoutMs: 60000 });
    assert(b.summary.cancelled === 2 && b.summary.completed === 0, `both cancelled: ${JSON.stringify(b.summary)}`);
    assert(!fs.readdirSync(server.outDir).some((n) => n.includes('-rC') || b.rows.some((r) => r.job?.outputName === n)), 'no output file was produced');
    return 'cancelled';
  });
  void APP; void waitJob;
}
