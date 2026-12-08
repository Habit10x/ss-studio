// Bulk tab: spreadsheet -> validated rows -> sequential renders. Spreadsheet cells are data, never code.
import { h, clear, toast, pill, problemList, stateClass } from './ui.js';
import { get, post, upload, errMsg, outputUrl } from './api.js';

const STANDARD = ['template_id', 'template_version', 'challenge_number', 'video_url', 'hook_html', 'challenge_html', 'music_id', 'sfx_id', 'overrides_json', 'row_id'];

export function createBulk({ getPublished, preview, listPresets, onJobsChanged }) {
  const B = { batch: null, file: null, selected: new Set(), poll: null, previewRow: null };
  const el = h('div');
  const result = h('div'); const msg = h('div');

  const fallback = h('select', {}); const fileIn = h('input', { type: 'file', accept: '.csv,.tsv,.xlsx,.xls', onChange: (e) => { B.file = e.target.files[0] || null; } });
  const preset = h('select', {});
  const mapInputs = Object.fromEntries(STANDARD.map((k) => [k, h('input', { placeholder: `column for ${k}` })]));
  const validateBtn = h('button', { class: 'primary', text: 'Validate rows', onClick: validate });

  el.append(
    h('label', { text: 'Fallback template (used when a row has no template_id)' }), fallback,
    h('label', { text: 'Upload CSV or XLSX' }), fileIn,
    h('div', { class: 'note' }, 'Standard columns: ', h('span', { class: 'mono', text: 'template_id, template_version, challenge_number, video_url, hook_html, challenge_html, music_id, sfx_id, params.<key>, overrides_json' }),
      '. A blank cell inherits the default, 0 is a real value, NONE disables music. Leading zeros in challenge_number are kept as text. Spreadsheet contents are data; they are never executed. ', h('a', { href: '/api/batches/example.csv', text: 'Download example CSV' }), '. Relative video paths are read from the inputs/ folder.'),
    h('details', {}, h('summary', { text: 'Column mapping (only if your headers are named differently)' }), h('div', { class: 'grid2' }, STANDARD.map((k) => h('div', {}, h('label', { text: k }), mapInputs[k])))),
    h('label', { text: 'Trusted job preset for code overrides (optional)' }), preset,
    h('div', { class: 'note', text: 'Code overrides are never read from spreadsheet cells. A preset is a saved job whose code edits you have reviewed; it applies to rows using the same template version.' }),
    h('div', { class: 'toolbar' }, h('span'), validateBtn), msg, result);

  function refreshSelects() {
    const cur = fallback.value;
    clear(fallback).append(h('option', { value: '', text: 'None (use the template_id column)' }), getPublished().map((t) => h('option', { value: t.id, text: `${t.id} · ${t.name} (v${t.latestVersion})` })));
    fallback.value = cur || '';
    clear(preset).append(h('option', { value: '', text: 'None' }), listPresets().map((j) => h('option', { value: j.id, text: `${j.label || j.id.slice(0, 8)}: ${j.template.id} v${j.template.version}, edits: ${j.overriddenFiles.join(', ')}` })));
  }

  async function validate() {
    if (!B.file) return toast('Choose a CSV or XLSX file first', 'error');
    validateBtn.disabled = true; clear(msg).append(h('p', { class: 'muted', text: 'Validating rows (videos are probed, URLs imported)...' }));
    const mapping = Object.fromEntries(Object.entries(mapInputs).filter(([, i]) => i.value.trim()).map(([k, i]) => [k, i.value.trim()]));
    try {
      B.batch = await upload('/api/batches/validate', B.file, { fallbackTemplateId: fallback.value, mapping: JSON.stringify(mapping), presetJobId: preset.value });
      B.selected = new Set(B.batch.rows.filter((r) => r.ok).map((r) => r.row));
      clear(msg); renderBatch(); toast(`${B.batch.summary.valid} of ${B.batch.summary.total} rows are valid`, B.batch.summary.invalid ? 'info' : 'success');
    } catch (e) { clear(msg).append(problemList([{ message: errMsg(e) }], 'bad', 'Could not read the spreadsheet') || ''); clear(result); } finally { validateBtn.disabled = false; }
  }

  function stopPoll() { clearInterval(B.poll); B.poll = null; }
  function startPoll() {
    stopPoll();
    B.poll = setInterval(async () => {
      try { B.batch = await get(`/api/batches/${B.batch.id}`); } catch { return; }
      renderBatch();
      if (!B.batch.summary.queued && !B.batch.summary.rendering) { stopPoll(); onJobsChanged?.(); }
    }, 1000);
  }

  async function act(fn, okMsg) { try { B.batch = await fn(); renderBatch(); if (okMsg) toast(okMsg, 'success', 2000); if (B.batch.summary.queued || B.batch.summary.rendering) startPoll(); onJobsChanged?.(); } catch (e) { toast(errMsg(e), 'error'); } }

  function renderBatch() {
    clear(result);
    const b = B.batch;
    if (!b) return;
    const s = b.summary;
    const running = s.queued + s.rendering > 0;
    const total = s.completed + s.failed + s.cancelled + s.queued + s.rendering;
    const done = s.completed + s.failed + s.cancelled;
    result.append(
      h('h2', { text: `${b.filename}` }),
      h('div', {}, pill(`${s.total} rows`, 'gray'), pill(`${s.valid} valid`), s.invalid ? pill(`${s.invalid} invalid`, 'bad') : null, s.completed ? pill(`${s.completed} done`) : null, s.failed ? pill(`${s.failed} failed`, 'bad') : null, running ? pill(`${s.rendering} rendering / ${s.queued} queued`, 'info') : null),
      total ? h('div', { class: `progress${!running && s.failed === 0 ? ' done' : ''}` }, h('div', { style: { width: `${Math.round((done / total) * 100)}%` } })) : null,
      b.unknownColumns?.length ? h('div', { class: 'note warn', text: `Ignored columns (not standard and not params.<key>): ${b.unknownColumns.join(', ')}` }) : null,
      h('div', { class: 'row', style: { margin: '8px 0' } },
        h('button', { class: 'primary', text: 'Generate selected valid rows', disabled: running || ![...B.selected].some((r) => b.rows.find((x) => x.row === r && x.status === 'ready')), onClick: () => act(() => post('/api/batches/render', { batchId: b.id, rows: [...B.selected] }).then((r) => { if (r.startFailures?.length) toast(`${r.startFailures.length} row(s) could not start; see the table`, 'error'); return r; })) }),
        h('button', { text: 'Retry failed', disabled: running || !s.failed && !s.cancelled, onClick: () => act(() => post(`/api/batches/${b.id}/retry-failed`)) }),
        h('button', { class: 'danger', text: 'Cancel', disabled: !running, onClick: () => act(() => post(`/api/batches/${b.id}/cancel`)) })),
      h('div', { class: 'row' },
        b.zipParts ? Array.from({ length: b.zipParts }, (_, i) => h('a', { href: `/api/batches/${b.id}/zip?part=${i + 1}` }, h('button', { text: b.zipParts > 1 ? `Download ZIP part ${i + 1}/${b.zipParts}` : 'Download ZIP of finished videos' }))) : null,
        h('a', { href: `/api/batches/${b.id}/report` }, h('button', { text: 'Download failure report (CSV)' }))),
      table(b));
  }

  function table(b) {
    return h('div', { style: { overflowX: 'auto', marginTop: '10px' } }, h('table', { class: 'bulk-table' },
      h('thead', {}, h('tr', {}, ['', 'Row', 'No.', 'Template', 'Status', 'Problems / progress', 'Output', ''].map((c) => h('th', { text: c })))),
      h('tbody', {}, b.rows.map((r) => {
        const j = r.job;
        const can = r.status === 'ready';
        const cb = h('input', { type: 'checkbox', checked: B.selected.has(r.row), disabled: !can, 'aria-label': `Select row ${r.row}`, onChange: (e) => { if (e.target.checked) B.selected.add(r.row); else B.selected.delete(r.row); renderBatch(); } });
        const pct = j?.progress?.total ? Math.round((j.progress.frame / j.progress.total) * 100) : 0;
        return h('tr', { class: B.previewRow === r.row ? 'sel' : '' },
          h('td', {}, cb), h('td', { text: String(r.row) }), h('td', { text: r.data.number || '-' }), h('td', { text: `${r.data.templateId || '?'}${r.data.version ? ` v${r.data.version}` : ''}` }),
          h('td', {}, pill(r.status, stateClass(r.status)), r.attempt > 1 ? pill(`try ${r.attempt}`, 'gray') : null),
          h('td', {}, r.errors.map((e) => h('div', { style: { color: '#a12622' }, text: `${e.field ? e.field + ': ' : ''}${e.message}` })),
            j?.error ? h('div', { style: { color: '#a12622' }, text: j.error.message }) : null,
            j && ['queued', 'rendering'].includes(j.state) ? h('div', {}, h('small', { text: `${j.progress?.phase || 'queued'}${j.progress?.total ? ` ${j.progress.frame}/${j.progress.total}` : ''}` }), h('div', { class: 'progress' }, h('div', { style: { width: `${pct}%` } }))) : null,
            r.warnings.length ? h('details', {}, h('summary', { text: `${r.warnings.length} warning(s)` }), r.warnings.map((w) => h('div', { style: { color: '#8a5a00' }, text: w.message }))) : null,
            j?.layoutWarnings?.length ? h('details', {}, h('summary', { text: `${j.layoutWarnings.length} layout warning(s)` }), j.layoutWarnings.map((m) => h('div', { style: { color: '#8a5a00' }, text: m }))) : null),
          h('td', {}, j?.state === 'completed' ? h('a', { href: outputUrl(j.id), text: 'Download' }) : ''),
          h('td', {}, r.data.sourceAssetId && r.data.version ? h('button', { class: 'small', text: 'Preview', onClick: () => previewRow(r.row) }) : ''));
      }))));
  }

  async function previewRow(row) {
    B.previewRow = row; renderBatch();
    try { await preview.loadSession(await post(`/api/batches/${B.batch.id}/preview`, { row })); } catch (e) { toast(errMsg(e), 'error'); }
  }

  return { el, activate() { refreshSelects(); if (B.batch && (B.batch.summary.queued || B.batch.summary.rendering)) startPoll(); }, deactivate: stopPoll };
}
