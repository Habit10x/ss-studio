// Video Studio: apply a published template to a source video (single) or to a spreadsheet of rows (bulk).
// Edits here only ever change a job-only copy; the published version is never touched.
import { h, clear, toast, debounce, pill, problemList, stateClass, fmtBytes } from './ui.js';
import { get, post, put, upload, errMsg, outputUrl } from './api.js';
import { validateConfig, resolveParams, applySourcePolicy, coerceValue, reconcileParams } from '/shared/params.js';
import { createPreviewPanel } from './preview.js';
import { createBulk } from './bulk.js';

const DEDICATED = new Set(['musicId', 'sfxId', 'originalVolume', 'musicVolume']);
// options of an asset picker, grouped by the pack they came from (the library can hold thousands of sounds)
const grouped = (list, value) => {
  const by = new Map();
  for (const a of list) { const k = a.packName || ''; if (!by.has(k)) by.set(k, []); by.get(k).push(a); }
  return [...by].map(([k, items]) => { const opts = items.map((a) => h('option', { value: a.id, selected: a.id === value, text: a.name })); return k ? h('optgroup', { label: k }, opts) : opts; });
};
const CODE_TABS = [['html', 'HTML'], ['css', 'CSS'], ['js', 'JS'], ['config', 'JSON'], ['params', 'Params JSON']];

export function createVideoStudio({ library }) {
  const V = {
    mode: 'single', published: [], jobs: [], videos: [], audio: [], motion: [], images: [], families: [],
    templateId: null, version: null, meta: null, ver: null, config: null, configErr: null,
    sourceAssetId: null, number: '001', hook: '', challenge: 'How would you respond?',
    music: '', sfx: '', params: {}, sources: {}, code: null, base: null, codeTab: 'js', jobId: null, job: null, poll: null,
  };
  const root = h('div', { class: 'ws' });
  const tplList = h('div'); const jobList = h('div');
  const center = h('section', { class: 'panel' });
  const single = h('div'); const bulkHost = h('div', { class: 'hidden' });
  const status = h('div', { id: 'vstatus', role: 'status' });
  const modeTabs = h('div', { class: 'tabs' });

  const clipBtn = h('button', { text: 'Render preview clip', title: 'Low-resolution render with audio', onClick: () => renderJob('preview') });
  const preview = createPreviewPanel({ buildRequest: () => (V.templateId && V.sourceAssetId && V.ver ? previewBody() : null), extraButtons: [clipBtn] });
  const bulk = createBulk({ getPublished: () => V.published, preview, listPresets: () => V.jobs.filter((j) => j.overriddenFiles?.length), onJobsChanged: () => loadJobs() });

  root.append(
    h('aside', {}, h('b', { text: 'Published templates' }), tplList, h('div', { class: 'note', text: 'Jobs use independent copies of a published version.' }), h('h3', { text: 'Recent jobs' }), jobList),
    center, h('section', { class: 'panel' }, preview.el));
  center.append(h('h1', { text: 'Generate creative' }), h('div', { class: 'muted', text: 'Adjust a copy of a published template.' }), modeTabs, single, bulkHost, status);
  bulkHost.append(bulk.el);

  function renderModeTabs() {
    clear(modeTabs).append(
      h('button', { class: V.mode === 'single' ? 'active' : '', text: 'Single video', onClick: () => { V.mode = 'single'; applyMode(); } }),
      h('button', { class: V.mode === 'bulk' ? 'active' : '', text: 'Bulk CSV / XLSX', onClick: () => { V.mode = 'bulk'; applyMode(); } }));
  }
  function applyMode() { renderModeTabs(); single.classList.toggle('hidden', V.mode !== 'single'); bulkHost.classList.toggle('hidden', V.mode !== 'bulk'); clipBtn.classList.toggle('hidden', V.mode !== 'single'); if (V.mode === 'bulk') bulk.activate(); }

  // ------------------------------------------------------------ data
  async function loadPublished() { V.published = await get('/api/published'); renderTplList(); }
  async function loadJobs() {
    try { V.jobs = await get('/api/jobs?limit=25'); } catch { return; }
    clear(jobList);
    if (!V.jobs.length) jobList.append(h('small', { class: 'muted', text: 'No jobs yet.' }));
    for (const j of V.jobs) {
      jobList.append(h('div', { class: `item${j.id === V.jobId ? ' selected' : ''}`, onClick: () => openJob(j.id) },
        h('div', { text: j.label || `${j.template.id} #${j.request.inputs.number || '-'}` }),
        h('small', {}, pill(j.state, stateClass(j.state)), j.request.quality === 'preview' ? pill('preview', 'gray') : null, j.batchId ? pill('batch', 'gray') : null)));
    }
  }
  async function loadSources() {
    V.videos = await get('/api/assets?kind=video');
    V.audio = [...(await get('/api/assets?kind=music')), ...(await get('/api/assets?kind=sfx'))];
    V.motion = (await get('/api/library/assets?kind=motion&limit=500')).items;
    V.images = (await get('/api/library/assets?kind=image&limit=500')).items;
    V.families = await get('/api/library/families');
  }
  function renderTplList() {
    clear(tplList);
    if (!V.published.length) tplList.append(h('p', { class: 'muted', text: 'Nothing published yet. Publish a template in Template Studio.' }));
    for (const t of V.published) tplList.append(h('div', { class: `item${t.id === V.templateId ? ' selected' : ''}`, onClick: () => selectTemplate(t.id) }, h('div', { text: `${t.id} · ${t.name}` }), h('small', {}, pill(`v${t.latestVersion}`))));
  }

  async function selectTemplate(id, version) {
    const meta = await get(`/api/templates/${id}`);
    if (!meta.latestVersion) return toast('That template has no published version', 'error');
    V.templateId = id; V.meta = meta; V.version = version || meta.latestVersion;
    V.ver = await get(`/api/templates/${id}/versions/${V.version}`);
    const cfg = validateConfig(V.ver.config);
    V.config = cfg.config; V.configErr = cfg.ok ? null : cfg.errors;
    V.base = { html: V.ver.html, css: V.ver.css, js: V.ver.js, config: V.ver.config };
    V.code = { ...V.base };
    V.params = {}; V.sources = {}; V.music = ''; V.sfx = '';
    if (!V.sourceAssetId && V.ver.sampleAssetId) V.sourceAssetId = V.videos.find((a) => a.id === V.ver.sampleAssetId)?.id || V.videos[0]?.id || null;
    V.jobId = null; V.job = null; stopPoll();
    renderTplList(); renderSingle(); preview.refresh();
    library?.setContext?.({ fonts: V.config?.fonts || [], requiredAssets: V.config?.requiredAssets || [] });
  }

  // ------------------------------------------------------------ request
  const overridesNow = () => Object.fromEntries(['html', 'css', 'js', 'config'].filter((k) => V.code[k] !== V.base[k]).map((k) => [k, V.code[k]]));
  const uiValues = () => ({ ...V.params, ...(V.music !== '' ? { musicId: V.music } : {}), ...(V.sfx !== '' ? { sfxId: V.sfx } : {}) });
  function body(extra = {}) {
    const ov = overridesNow();
    return { templateId: V.templateId, version: V.version, sourceAssetId: V.sourceAssetId, inputs: { number: V.number, hookHtml: V.hook, challengeHtml: V.challenge }, params: V.params, music: V.music !== '' ? V.music : undefined, ...(V.sfx !== '' ? { params: { ...V.params, sfxId: V.sfx } } : {}), overrides: Object.keys(ov).length ? ov : undefined, ...extra };
  }
  const previewBody = () => body();
  const sourceMeta = () => V.videos.find((a) => a.id === V.sourceAssetId)?.preview || null;

  const onChange = debounce(() => { renderEffective(); preview.refresh(); }, 500);

  // ------------------------------------------------------------ form
  const effectiveBox = h('div'); const controlsBox = h('div'); const codeBox = h('div'); const jobBox = h('div'); const cfgNote = h('div');
  const syncers = [];

  function renderSingle() {
    clear(single); syncers.length = 0;
    if (!V.templateId || !V.ver) { single.append(h('p', { class: 'muted', text: 'Pick a published template on the left to start.' })); return; }
    const versions = V.meta.versions || [];
    single.append(
      h('div', { class: 'row' },
        h('div', {}, h('label', { text: 'Published template' }), h('select', { onChange: (e) => selectTemplate(e.target.value) }, V.published.map((t) => h('option', { value: t.id, selected: t.id === V.templateId, text: `${t.id} · ${t.name}` })))),
        h('div', { class: 'fixed' }, h('label', { text: 'Version' }), h('select', { onChange: (e) => selectTemplate(V.templateId, Number(e.target.value)) }, versions.map((v) => h('option', { value: v.version, selected: v.version === V.version, text: `v${v.version}` }))))),
      sourcePicker(),
      h('div', { class: 'grid2' }, h('div', {}, h('label', { text: 'Challenge number (text)' }), h('input', { value: V.number, maxlength: 16, onInput: (e) => { V.number = e.target.value; onChange(); } })), h('div', {})),
      h('label', { text: 'Hook HTML (optional)' }), h('textarea', { placeholder: 'Leave blank to hide the hook', onInput: (e) => { V.hook = e.target.value; onChange(); } }, V.hook),
      h('label', { text: 'Challenge HTML' }), h('textarea', { onInput: (e) => { V.challenge = e.target.value; onChange(); } }, V.challenge),
      h('div', { class: 'note', text: 'Only span, b, strong, em, br and safe colour / font styles are kept. Scripts, links and handlers are removed.' }),
      audioPicker(), cfgNote, h('h2', { text: 'Video-specific adjustments' }), controlsBox, h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { text: 'Reset all settings', onClick: resetAll }), h('span')),
      effectiveBox, advanced(), h('div', { class: 'toolbar' },
        h('button', { text: 'Save job draft', onClick: saveDraft }),
        h('button', { class: 'primary', text: 'Generate (render MP4)', onClick: () => renderJob('final') }),
        h('button', { text: 'Duplicate job', onClick: duplicateJob })),
      jobBox);
    renderControls(); renderEffective(); renderCode(); renderJobBox();
    if (V.configErr) cfgNote.append(problemList(V.configErr, 'bad', 'This version’s config is invalid') || '');
  }

  function sourcePicker() {
    const fileIn = h('input', { type: 'file', accept: 'video/*', onChange: async (e) => {
      const f = e.target.files[0]; if (!f) return;
      status.textContent = `Uploading ${f.name}...`;
      try { const r = await upload('/api/assets', f, { kind: 'video', name: f.name, dedupe: 'true', license: 'Local source footage' }); await loadSources(); V.sourceAssetId = r.meta.id; status.textContent = `Source ready: ${r.meta.name}`; renderSingle(); preview.refresh(); } catch (err) { status.textContent = errMsg(err); toast(errMsg(err), 'error'); }
    } });
    const urlIn = h('input', { placeholder: 'or paste a direct media URL (https://...)' });
    const urlBtn = h('button', { class: 'fixed', text: 'Import', onClick: async () => {
      if (!urlIn.value.trim()) return;
      urlBtn.disabled = true; status.textContent = 'Downloading...';
      try { const r = await post('/api/assets/import-url', { url: urlIn.value.trim(), kind: 'video' }); await loadSources(); V.sourceAssetId = r.meta.id; status.textContent = `Imported ${r.meta.name}`; renderSingle(); preview.refresh(); } catch (err) { status.textContent = errMsg(err); toast(errMsg(err), 'error'); } finally { urlBtn.disabled = false; }
    } });
    const m = sourceMeta();
    return h('div', {}, h('label', { text: 'Source video' }),
      h('select', { onChange: (e) => { V.sourceAssetId = e.target.value; renderEffective(); preview.refresh(); } }, !V.sourceAssetId ? h('option', { value: '', text: 'Choose a source...' }) : null,
        V.videos.map((a) => h('option', { value: a.id, selected: a.id === V.sourceAssetId, text: `${a.name} (${a.preview?.duration?.toFixed?.(1)}s, ${a.preview?.width}x${a.preview?.height}${a.preview?.hasAudio ? '' : ', silent'})` }))),
      h('div', { class: 'row' }, fileIn), h('div', { class: 'row' }, urlIn, urlBtn),
      m ? h('small', { class: 'muted', text: `${m.width}x${m.height}, ${m.duration.toFixed(2)}s, ${m.hasAudio ? 'has audio' : 'no audio track'}, ${m.fps?.toFixed?.(1)} fps` }) : null);
  }

  function audioPicker() {
    const mus = V.audio.filter((a) => a.kind === 'music'); const sfx = V.audio.filter((a) => a.kind === 'sfx');
    const defMusic = V.config?.defaults?.musicId;
    const sel = (value, set, list, inheritLabel) => h('select', { onChange: (e) => { set(e.target.value); onChange(); } },
      h('option', { value: '', selected: value === '', text: inheritLabel }), h('option', { value: 'NONE', selected: value === 'NONE', text: 'NONE (no track)' }), grouped(list, value));
    const vol = (key, label) => {
      const spec = { key, type: 'number', min: 0, max: 1, step: 0.05, label };
      const def = V.config?.defaults?.[key] ?? (key === 'musicVolume' ? 0.15 : 1);
      const cur = Object.hasOwn(V.params, key) ? V.params[key] : def;
      const out = h('span', { class: 'mono', text: String(cur) });
      const rng = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: cur, onInput: (e) => { const r = coerceValue(spec, Number(e.target.value)); if (r.ok) { if (r.value === def) delete V.params[key]; else V.params[key] = r.value; V.sources[key] = 'ui'; out.textContent = String(r.value); onChange(); } } });
      syncers.push(() => { const c = Object.hasOwn(V.params, key) ? V.params[key] : def; rng.value = c; out.textContent = String(c); });
      return h('div', {}, h('label', { text: label }), h('div', { class: 'row' }, rng, h('span', { class: 'fixed' }, out)));
    };
    return h('div', {}, h('h2', { text: 'Audio' }),
      h('div', { class: 'row' }, h('div', {}, h('label', { text: 'Background music' }), sel(V.music, (v) => { V.music = v; }, mus, defMusic ? `Template default (${defMusic})` : 'Template default (none)')),
        (sfx.length || 'sfxId' in (V.config?.defaults || {})) ? h('div', {}, h('label', { text: 'Sound effect' }), sel(V.sfx, (v) => { V.sfx = v; }, sfx, 'Template default')) : null),
      h('div', { class: 'row' }, vol('originalVolume', 'Source volume'), vol('musicVolume', 'Music volume')),
      !mus.length ? h('div', { class: 'note', text: 'No music imported yet. Open the Shared library → Music to import a track you are licensed to use.' }) : null);
  }

  // ---- generated controls
  function renderControls() {
    clear(controlsBox);
    const specs = (V.config?.editableParameters || []).filter((s) => !DEDICATED.has(s.key));
    if (!specs.length) controlsBox.append(h('small', { class: 'muted', text: 'This template exposes no extra settings.' }));
    for (const spec of specs) controlsBox.append(control(spec));
  }

  function control(spec) {
    const key = spec.key; const def = V.config.defaults[key];
    const msg = h('small', { class: 'bad', style: { color: '#a12622' } });
    const src = h('span', { class: 'src' }); const resetBtn = h('button', { class: 'small', text: 'Reset', title: 'Restore the template default', onClick: () => { delete V.params[key]; delete V.sources[key]; sync(); onChange(); } });
    const cur = () => (Object.hasOwn(V.params, key) ? V.params[key] : def);
    const commit = (raw) => { const r = coerceValue(spec, raw); if (!r.ok) { msg.textContent = r.error; return false; } msg.textContent = ''; if (r.value === def) delete V.params[key]; else V.params[key] = r.value; V.sources[key] = 'ui'; sync(false); onChange(); return true; };
    let inputs; let update;
    const unit = spec.unit ? h('span', { class: 'fixed muted', text: spec.unit }) : null;
    if (spec.type === 'number' || spec.type === 'range') {
      const num = h('input', { type: 'number', min: spec.min, max: spec.max, step: spec.step ?? 'any', onChange: (e) => { commit(e.target.value); } });
      const rng = spec.min != null && spec.max != null ? h('input', { type: 'range', min: spec.min, max: spec.max, step: spec.step ?? 'any', onInput: (e) => { num.value = e.target.value; commit(e.target.value); } }) : null;
      inputs = [rng, num, unit]; update = () => { num.value = cur(); if (rng) rng.value = cur(); };
    } else if (spec.type === 'select') {
      const sel = h('select', { onChange: (e) => commit(e.target.value) }, spec.options.map((o) => h('option', { value: o, text: o })));
      inputs = [sel]; update = () => { sel.value = cur(); };
    } else if (spec.type === 'font') {
      const sel = h('select', { onChange: (e) => commit(e.target.value) }, V.families.map((f) => h('option', { value: f.family, text: f.family })));
      inputs = [sel]; update = () => { const c = String(cur()); if (![...sel.options].some((o) => o.value === c)) sel.append(h('option', { value: c, text: `${c} (not in the library)` })); sel.value = c; };
    } else if (spec.type === 'checkbox') {
      const cb = h('input', { type: 'checkbox', onChange: (e) => commit(e.target.checked) });
      inputs = [h('label', { class: 'inline' }, cb, spec.label)]; update = () => { cb.checked = !!cur(); };
    } else if (spec.type === 'color') {
      const pick = h('input', { type: 'color', onInput: (e) => { txt.value = e.target.value; commit(e.target.value); } });
      const txt = h('input', { placeholder: '#rrggbb', onChange: (e) => commit(e.target.value) });
      inputs = [pick, txt]; update = () => { const v = String(cur()); txt.value = v; if (/^#[0-9a-f]{6}$/i.test(v)) pick.value = v; };
    } else if (spec.type === 'asset') {
      const list = spec.assetKind === 'motion' ? V.motion : spec.assetKind === 'image' ? V.images : V.audio.filter((a) => (spec.assetKind === 'sfx' ? a.kind === 'sfx' : a.kind === 'music' || a.kind === 'sfx'));
      const sel = h('select', { onChange: (e) => commit(e.target.value === '' ? def : e.target.value) }, h('option', { value: '', text: 'Template default' }), h('option', { value: 'NONE', text: 'NONE' }), grouped(list, ''));
      inputs = [sel]; update = () => { sel.value = Object.hasOwn(V.params, key) ? (V.params[key] === null ? 'NONE' : V.params[key]) : ''; };
    } else {
      const txt = h('input', { maxlength: spec.maxLength ?? 200, onInput: (e) => commit(e.target.value) });
      inputs = [txt]; update = () => { txt.value = cur(); };
    }
    function sync(writeInputs = true) {
      if (writeInputs) update();
      const changed = Object.hasOwn(V.params, key);
      src.textContent = changed ? `changed (${V.sources[key] === 'json' ? 'JSON' : 'you'}) · default ${JSON.stringify(def)}` : `default ${JSON.stringify(def)}`;
      src.className = `src${changed ? ' changed' : ''}`;
      resetBtn.disabled = !changed;
    }
    syncers.push(() => sync(true));
    sync(true);
    return h('div', { class: 'ctl' }, h('div', { class: 'head' }, spec.type === 'checkbox' ? h('span') : h('label', { text: spec.label }), src, resetBtn), h('div', { class: 'inputs' }, inputs), msg);
  }

  function resetAll() {
    V.params = {}; V.sources = {}; V.music = ''; V.sfx = '';
    V.code = { ...V.base };
    renderSingle(); preview.refresh();
    toast('Everything is back to the published version', 'success', 2000);
  }

  // ---- effective settings
  function renderEffective() {
    clear(effectiveBox);
    if (!V.config) return;
    const r = resolveParams(V.config, [{ name: 'ui', values: uiValues() }]);
    const m = sourceMeta();
    const pol = applySourcePolicy(r.params, m ? { duration: m.duration } : null);
    const keys = [...new Set([...V.config.editableParameters.map((p) => p.key), 'musicId', 'sfxId', 'originalVolume', 'musicVolume'])].filter((k) => k in pol.params);
    effectiveBox.append(h('details', { open: true }, h('summary', { text: 'Effective settings (what will be rendered)' }),
      problemList(r.errors, 'bad'), problemList(pol.adjustments.map((a) => ({ message: `${a.key} will be changed from ${a.from} to ${a.to}: ${a.reason}` })), 'warn', 'Automatic adjustment'),
      h('table', {}, h('thead', {}, h('tr', {}, ['Setting', 'Value', 'From'].map((c) => h('th', { text: c })))),
        h('tbody', {}, keys.map((k) => {
          const adj = pol.adjustments.find((a) => a.key === k);
          const from = adj ? 'adjusted' : r.sources[k] === 'default' ? 'template default' : V.sources[k] === 'json' ? 'JSON edit' : 'your setting';
          return h('tr', {}, h('td', { text: V.config.editableParameters.find((p) => p.key === k)?.label || k }), h('td', { class: 'mono', text: String(pol.params[k]) }), h('td', { text: from }));
        })))));
  }

  // ---- advanced (job-only code + params JSON)
  function advanced() { return h('details', {}, h('summary', { text: 'Template code / advanced overrides (this job only)' }), h('div', { class: 'note', text: 'Edits here are saved with this job only. The published template is never changed. Each file replaces the original file; nothing is concatenated.' }), codeBox); }
  function renderCode() {
    clear(codeBox);
    if (!V.code) return;
    const changed = (k) => (k === 'params' ? false : V.code[k] !== V.base[k]);
    const ta = h('textarea', { class: 'code', spellcheck: 'false' });
    const problems = h('div');
    const text = () => (V.codeTab === 'params' ? JSON.stringify({ ...V.params, ...(V.music !== '' ? { musicId: V.music === 'NONE' ? null : V.music } : {}) }, null, 2) : V.code[V.codeTab]);
    ta.value = text();
    ta.addEventListener('keydown', (e) => { if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); ta.dispatchEvent(new Event('input')); } });
    ta.addEventListener('input', debounce(() => {
      if (V.codeTab === 'params') return;
      V.code[V.codeTab] = ta.value;
      if (V.codeTab === 'config') {
        const c = validateConfig(ta.value);
        clear(problems);
        if (!c.ok) { problems.append(problemList(c.errors, 'bad', 'config.json needs fixing') || ''); return; }
        const rec = reconcileParams(V.params, c.config);
        const dropped = [...rec.dropped, ...rec.reset];
        V.config = c.config; V.params = Object.fromEntries(Object.entries(rec.params).filter(([k, v]) => v !== c.config.defaults[k]));
        if (dropped.length) problems.append(problemList([{ message: `Dropped or reset because they no longer fit the new config: ${dropped.join(', ')}` }], 'warn', 'Settings changed') || '');
        renderControls(); renderEffective();
      }
      renderTabsOnly(); onChange();
    }, 600));
    const tabs = h('div', { class: 'tabs' }, CODE_TABS.map(([k, label]) => h('button', { class: V.codeTab === k ? 'active' : '', text: label + (changed(k) ? ' *' : ''), onClick: () => { V.codeTab = k; renderCode(); } })));
    function renderTabsOnly() { [...tabs.children].forEach((b, i) => { const k = CODE_TABS[i][0]; b.textContent = CODE_TABS[i][1] + (changed(k) ? ' *' : ''); }); }
    const apply = V.codeTab === 'params' ? h('button', { text: 'Apply parameters JSON', onClick: () => {
      try {
        const parsed = JSON.parse(ta.value);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('it must be a JSON object');
        const { musicId, ...rest } = parsed;
        const r = resolveParams(V.config, [{ name: 'ui', values: { ...rest, ...(musicId !== undefined ? { musicId } : {}) } }]);
        if (r.errors.length) { clear(problems).append(problemList(r.errors, 'bad', 'Not applied') || ''); return; }
        V.params = {}; V.sources = {};
        for (const [k, v] of Object.entries(r.params)) if (v !== V.config.defaults[k] && k !== 'musicId') { V.params[k] = v; V.sources[k] = 'json'; }
        if (musicId !== undefined) V.music = musicId === null ? 'NONE' : musicId;
        clear(problems).append(h('div', { class: 'note ok', text: 'Applied. The controls above now show these values (marked "JSON"); the last edit wins.' }));
        syncers.forEach((s) => s()); renderControls(); renderEffective(); onChange();
      } catch (e) { clear(problems).append(problemList([{ message: `Invalid JSON: ${e.message}` }], 'bad') || ''); }
    } }) : null;
    codeBox.append(tabs, ta, problems, h('div', { class: 'row' }, apply, V.codeTab !== 'params' ? h('button', { text: `Reset ${V.codeTab} to v${V.version}`, disabled: !changed(V.codeTab), onClick: () => { V.code[V.codeTab] = V.base[V.codeTab]; if (V.codeTab === 'config') { const c = validateConfig(V.code.config); V.config = c.config; renderControls(); renderEffective(); } renderCode(); onChange(); } }) : null,
      V.codeTab !== 'params' ? h('button', { text: 'Reset all code to the version', disabled: !['html', 'css', 'js', 'config'].some(changed), onClick: () => { V.code = { ...V.base }; const c = validateConfig(V.base.config); V.config = c.config; renderControls(); renderEffective(); renderCode(); onChange(); } }) : null));
  }

  // ------------------------------------------------------------ jobs
  async function saveDraft() {
    try {
      const b = body({ draft: true });
      const j = V.jobId && V.job?.state === 'draft' ? await put(`/api/jobs/${V.jobId}`, b) : await post('/api/jobs', b);
      V.jobId = j.id; V.job = j; renderJobBox(); loadJobs();
      toast(j.validation.ok ? 'Job draft saved' : 'Draft saved, but it still has problems', j.validation.ok ? 'success' : 'info');
    } catch (e) { toast(errMsg(e), 'error'); }
  }

  async function renderJob(quality) {
    if (!V.sourceAssetId) return toast('Choose a source video first', 'error');
    status.textContent = '';
    try {
      let job;
      if (quality === 'final' && V.jobId && V.job?.state === 'draft') job = await put(`/api/jobs/${V.jobId}`, body({ quality }));
      else job = await post('/api/jobs', body({ quality }));
      job = await post(`/api/jobs/${job.id}/render`);
      V.jobId = job.id; V.job = job;
      renderJobBox(); loadJobs(); startPoll();
      get('/api/render-status').then((s) => { if (s.mode === 'agent' && !s.agentsOnline) toast('No render computer is connected, so this video waits in the queue until one connects (see Render locally at the top).', 'error'); }).catch(() => {});
    } catch (e) {
      status.textContent = errMsg(e);
      const det = e.details?.map((d) => ({ message: d.message, field: d.field }));
      clear(jobBox).append(problemList(det?.length ? det : [{ message: errMsg(e) }], 'bad', 'Cannot render yet') || '');
      toast(errMsg(e), 'error');
    }
  }
  async function duplicateJob() {
    if (!V.jobId) return saveDraft();
    try { const j = await post(`/api/jobs/${V.jobId}/duplicate`); toast('Duplicated as a new draft', 'success', 2000); await loadJobs(); await openJob(j.id); } catch (e) { toast(errMsg(e), 'error'); }
  }
  async function cancelJob() {
    V.cancelling = true; renderJobBox(); // say so at once: the button changes while the server answers
    try { V.job = await post(`/api/jobs/${V.jobId}/cancel`); } catch (e) { toast(errMsg(e), 'error'); } finally { V.cancelling = false; }
    renderJobBox();
    if (V.job && ['completed', 'failed', 'cancelled'].includes(V.job.state)) { stopPoll(); loadJobs(); }
  }

  function stopPoll() { clearInterval(V.poll); V.poll = null; }
  function startPoll() {
    stopPoll();
    V.poll = setInterval(async () => {
      try { V.job = await get(`/api/jobs/${V.jobId}`); } catch { return; }
      renderJobBox();
      if (['completed', 'failed', 'cancelled'].includes(V.job.state)) { stopPoll(); loadJobs(); }
    }, 1000);
  }

  // a queued video in 'agent' mode renders only on its owner's own computer: say clearly when that computer is not there
  function queuedNote() {
    const note = h('div', { class: 'note hidden' });
    get('/api/render-status').then((st) => {
      if (st.mode === 'server') return;
      const holding = (st.agents || []).filter((a) => a.online && a.holding);
      if (st.mine === 0) note.textContent = 'Waiting for your computer. Your videos render only on your own computer, and none of yours is online. Turn it on (the helper starts when you log in) or connect one under "Render locally" at the top. The video stays queued until then.';
      else if (holding.length) {
        const a = holding[0];
        note.textContent = `Your computer "${a.name}" is connected but is not taking videos right now${a.holdReason ? `: ${a.holdReason}` : ' (usually it is on battery power, short of free memory or disk space, or still setting itself up)'}. ${st.mode === 'auto' ? 'The server will render this video instead in a moment.' : 'The video stays queued: plug the computer in or close other programs, and it will start by itself.'}`;
      } else note.textContent = 'Waiting for your computer to pick this video up.';
      note.classList.remove('hidden');
    }).catch(() => {});
    return note;
  }

  // The progress line: phase and frame, plus a time estimate from the recent pace, or a warning when the count has not moved for a while
  function progressText(j) {
    const p = j.progress;
    if (!p) return 'waiting...';
    const text = `${p.phase}${p.total ? ` · frame ${p.frame}/${p.total}` : ''}`;
    if (!p.total || p.frame >= p.total) return text;
    const now = Date.now();
    if (V.pace?.id !== j.id || V.pace.phase !== p.phase || p.frame < (V.pace.last?.frame ?? 0)) V.pace = { id: j.id, phase: p.phase, samples: [], last: null };
    const pace = V.pace;
    if (!pace.last || p.frame !== pace.last.frame) { pace.last = { frame: p.frame, at: now }; pace.samples.push(pace.last); if (pace.samples.length > 12) pace.samples.shift(); }
    const idle = Math.round((now - pace.last.at) / 1000);
    if (p.frame > 0 && idle >= 20) return `${text} · no progress for ${idle} s (the server is busy or restarting)`;
    const first = pace.samples[0];
    if (pace.samples.length >= 3 && pace.last.at - first.at >= 3000 && pace.last.frame > first.frame) {
      const left = Math.round((p.total - p.frame) / ((pace.last.frame - first.frame) / ((pace.last.at - first.at) / 1000)));
      return `${text} · about ${left >= 90 ? `${Math.round(left / 60)} min` : `${left} s`} left`;
    }
    return text;
  }

  function renderJobBox() {
    clear(jobBox);
    const j = V.job;
    if (!j) return;
    const p = j.progress; const pct = p?.total ? Math.round((p.frame / p.total) * 100) : j.state === 'completed' ? 100 : 0;
    const active = ['queued', 'rendering'].includes(j.state);
    jobBox.append(...[h('h2', { text: 'Job' }),
      h('div', {}, pill(j.state, stateClass(j.state)), j.request.quality === 'preview' ? pill('preview quality', 'gray') : null, (j.agent || j.output?.agent) ? pill(`on ${j.agent?.name || j.output.agent}`, 'info') : null, h('small', { class: 'muted', text: ` ${j.id.slice(0, 8)}${j.overriddenFiles?.length ? ` · code overrides: ${j.overriddenFiles.join(', ')}` : ''}` })),
      active || j.state === 'completed' ? h('div', { class: `progress${j.state === 'completed' ? ' done' : ''}` }, h('div', { style: { width: `${pct}%` } })) : null,
      active ? h('div', { class: 'row' }, h('small', { class: 'muted', text: progressText(j) }), h('button', { class: 'danger small fixed', text: V.cancelling ? 'Cancelling...' : 'Cancel', disabled: !!V.cancelling, onClick: cancelJob })) : null,
      j.state === 'queued' ? queuedNote() : null,
      j.state === 'failed' ? h('div', { class: 'note bad', text: `Failed: ${j.error?.message || 'unknown error'}` }) : null,
      j.state === 'cancelled' ? h('div', { class: 'note', text: 'Cancelled.' }) : null,
      problemList((j.validation?.warnings || []).map((w) => ({ message: w.message })), 'warn', 'Warnings'),
      problemList((j.output?.layoutWarnings || []).map((m) => ({ message: m })), 'warn', 'Layout checks'),
      j.state === 'completed' ? h('div', {}, h('video', { controls: true, src: outputUrl(j.id, true), style: { width: '100%', maxWidth: '260px', borderRadius: '8px', background: '#000' } }),
        h('div', { class: 'row' }, h('a', { href: outputUrl(j.id), download: j.output.filename }, h('button', { class: 'primary', text: `Download ${j.output.filename}` })), h('small', { class: 'muted', text: `${j.output.info.width}x${j.output.info.height} · ${j.output.info.codec} · ${j.output.info.audio} · ${fmtBytes(j.output.info.bytes)} · rendered in ${(j.output.renderMs / 1000).toFixed(1)}s` }))) : null,
      h('details', {}, h('summary', { text: `Log (${j.logs?.length || 0})` }), h('div', { class: 'logbox' }, (j.logs || []).map((l) => h('div', { class: l.level, text: `${l.t.slice(11, 19)} ${l.msg}` }))))].filter(Boolean)); // append() would print a null child as the word "null"
  }

  async function openJob(id) {
    try {
      const j = await get(`/api/jobs/${id}`);
      V.mode = 'single'; applyMode();
      await selectTemplate(j.template.id, j.template.version);
      V.sourceAssetId = j.request.sourceAssetId || V.sourceAssetId;
      V.number = j.request.inputs.number; V.hook = j.request.inputs.hookHtml; V.challenge = j.request.inputs.challengeHtml;
      const vals = {}; for (const l of j.request.layers || []) Object.assign(vals, l.values);
      const { musicId, sfxId, ...rest } = vals;
      V.params = {}; V.sources = {};
      for (const [k, v] of Object.entries(rest)) if (v !== '' && v !== V.config.defaults[k]) { const r = coerceValue((V.config.editableParameters.find((s) => s.key === k)) || { type: 'number', min: 0, max: 1 }, v); V.params[k] = r.ok ? r.value : v; V.sources[k] = 'ui'; }
      V.music = musicId === undefined ? '' : musicId === null ? 'NONE' : String(musicId); V.sfx = sfxId === undefined ? '' : sfxId === null ? 'NONE' : String(sfxId);
      for (const [k, v] of Object.entries(j.request.overrides || {})) V.code[k] = v;
      V.jobId = j.id; V.job = j;
      const c = validateConfig(V.code.config); if (c.ok) V.config = c.config;
      renderSingle(); preview.refresh(); loadJobs();
      if (['queued', 'rendering'].includes(j.state)) startPoll();
    } catch (e) { toast(errMsg(e), 'error'); }
  }

  return {
    el: root,
    async activate() {
      try { await Promise.all([loadSources(), loadPublished(), loadJobs()]); renderModeTabs(); applyMode(); if (!V.templateId && V.published.length) await selectTemplate(V.published[0].id); else if (V.templateId) { renderSingle(); preview.refresh(); } } catch (e) { toast(errMsg(e), 'error'); }
    },
    deactivate() { preview.stop(); stopPoll(); },
  };
}
