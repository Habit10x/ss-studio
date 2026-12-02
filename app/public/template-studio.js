// Template Studio: author, preview, check and publish templates.
import { h, clear, toast, debounce, pill, problemList, stateClass } from './ui.js';
import { get, post, put, del, upload, errMsg, outputUrl } from './api.js';
import { validateConfig } from '/shared/params.js';
import { createPreviewPanel } from './preview.js';

const TABS = [['html', 'HTML'], ['css', 'CSS'], ['js', 'JS'], ['config', 'JSON']];
const DEFAULT_INPUTS = { number: '027', hookHtml: 'What would <span style="color:#ffda45">you</span> say?', challengeHtml: 'How would you <span style="color:#ffda45">respond</span> to this argument?' };

export function createTemplateStudio({ library }) {
  const S = { templates: [], id: null, meta: null, view: 'draft', versionData: null, ed: null, tab: 'html', videos: [], dirty: false, saving: false };
  const root = h('div', { class: 'ws' });
  const listEl = h('div', { id: 'tplList' });
  const editor = h('div');
  const status = h('div', { id: 'status', role: 'status' });
  const modalHost = h('div');

  const sampleBtn = h('button', { text: 'Render sample clip', title: 'Low-resolution MP4 of this template with the sample footage and audio', onClick: () => renderSample() });
  const preview = createPreviewPanel({
    buildRequest: () => {
      if (!S.ed || !S.ed.sampleAssetId) return null;
      return { template: { html: S.ed.html, css: S.ed.css, js: S.ed.js, config: S.ed.config }, inputs: S.ed.sampleInputs, sourceAssetId: S.ed.sampleAssetId, params: {} };
    },
    extraButtons: [sampleBtn],
  });

  root.append(
    h('aside', {}, h('div', { class: 'row' }, h('b', { text: 'Templates' }), h('button', { class: 'fixed', text: '+ New', onClick: () => createNew() })), listEl,
      h('div', { class: 'note', text: 'Published versions are immutable. Video jobs use independent copies.' }),
      h('button', { text: 'Duplicate selected', onClick: () => duplicate() })),
    h('section', { class: 'panel' }, editor, status, modalHost),
    h('section', { class: 'panel' }, preview.el));

  // ------------------------------------------------------------ list
  async function loadList(selectId) {
    S.templates = await get('/api/templates');
    renderList();
    const id = selectId || S.id || S.templates[0]?.id;
    if (id) await select(id); else clear(editor).append(h('p', { class: 'muted', text: 'No templates yet. Click + New.' }));
  }
  function renderList() {
    clear(listEl);
    for (const t of S.templates) {
      listEl.append(h('div', { class: `item${t.id === S.id ? ' selected' : ''}`, onClick: () => select(t.id) },
        h('div', { text: `${t.id} · ${t.name}` }),
        h('small', {},
          t.latestVersion ? pill(`Published v${t.latestVersion}`) : pill('Draft only', 'draft'),
          t.hasDraft && t.latestVersion ? pill('draft in progress', 'draft') : null,
          t.status === 'archived' ? pill('archived', 'gray') : null)));
    }
  }

  async function select(id) {
    await flush();
    S.id = id;
    const t = await get(`/api/templates/${id}`);
    S.meta = t;
    S.versionData = null;
    S.view = t.draft ? 'draft' : `v${t.latestVersion}`;
    if (t.draft) S.ed = { name: t.draft.name, html: t.draft.html, css: t.draft.css, js: t.draft.js, config: t.draft.config, sampleAssetId: t.draft.sampleAssetId, sampleInputs: t.draft.sampleInputs || DEFAULT_INPUTS };
    else await showVersion(t.latestVersion);
    S.videos = (await get('/api/assets?kind=video')).filter((a) => !a.tags?.includes('batch'));
    renderList();
    renderEditor();
    syncLibraryContext();
    preview.refresh();
  }

  async function showVersion(v) {
    const ver = await get(`/api/templates/${S.id}/versions/${v}`);
    S.versionData = ver;
    S.view = `v${v}`;
    S.ed = { name: ver.name, html: ver.html, css: ver.css, js: ver.js, config: ver.config, sampleAssetId: ver.sampleAssetId, sampleInputs: ver.sampleInputs || DEFAULT_INPUTS };
  }

  const readOnly = () => S.view !== 'draft';

  // ------------------------------------------------------------ saving
  const saveNow = async () => {
    if (!S.dirty || readOnly() || !S.id) return;
    S.saving = true;
    try {
      await put(`/api/templates/${S.id}/draft`, { name: S.ed.name, html: S.ed.html, css: S.ed.css, js: S.ed.js, config: S.ed.config, sampleAssetId: S.ed.sampleAssetId, sampleInputs: S.ed.sampleInputs });
      S.dirty = false;
      status.textContent = `Draft saved ${new Date().toLocaleTimeString()}.`;
      const row = S.templates.find((t) => t.id === S.id);
      if (row) { row.name = S.ed.name; renderList(); }
    } catch (e) { status.textContent = `Could not save: ${errMsg(e)}`; toast(errMsg(e), 'error'); } finally { S.saving = false; }
  };
  const autosave = debounce(saveNow, 800);
  const autopreview = debounce(() => preview.refresh(), 1300);
  async function flush() { if (S.dirty) await saveNow(); }
  const changed = () => { S.dirty = true; status.textContent = 'Unsaved changes...'; autosave(); autopreview(); renderConfigProblems(); syncLibraryContext(); };

  function syncLibraryContext() {
    try { const c = JSON.parse(S.ed.config); library?.setContext?.({ fonts: c.fonts || [], requiredAssets: c.requiredAssets || [] }); } catch { library?.setContext?.(null); }
  }

  // ------------------------------------------------------------ editor
  const configProblems = h('div');
  function renderConfigProblems() {
    clear(configProblems);
    if (!S.ed) return;
    const r = validateConfig(S.ed.config);
    if (!r.ok) configProblems.append(problemList(r.errors.map((e) => ({ ...e, field: 'config' })), 'bad', 'config.json needs fixing') || '');
  }

  function renderEditor() {
    clear(editor);
    if (!S.meta || !S.ed) return;
    const ro = readOnly();
    const t = S.meta;
    const versions = t.versions || [];
    editor.append(
      h('h1', { text: ro ? 'Published template' : 'Template editor' }),
      h('div', { class: 'muted', text: ro ? 'Read-only. Edit as a draft to change it; publishing creates a new version.' : 'Design once. Publish for production.' }),
      h('div', { class: 'row', style: { margin: '10px 0' } },
        h('div', {}, h('label', { text: 'Viewing' }), h('select', { onChange: async (e) => { await flush(); const v = e.target.value; if (v === 'draft') { S.view = 'draft'; const tt = await get(`/api/templates/${S.id}`); S.ed = { name: tt.draft.name, html: tt.draft.html, css: tt.draft.css, js: tt.draft.js, config: tt.draft.config, sampleAssetId: tt.draft.sampleAssetId, sampleInputs: tt.draft.sampleInputs || DEFAULT_INPUTS }; } else await showVersion(Number(v.slice(1))); renderEditor(); preview.refresh(); } },
          t.draft || (S.meta.hasDraft) ? h('option', { value: 'draft', selected: S.view === 'draft', text: `Draft${t.draft?.baseVersion ? ` (from v${t.draft.baseVersion})` : ''}` }) : null,
          versions.map((v) => h('option', { value: `v${v.version}`, selected: S.view === `v${v.version}`, text: `Published v${v.version}` })))),
        h('div', {}, h('label', { text: 'Template name' }), h('input', { value: S.ed.name, readOnly: ro, maxlength: 80, onInput: (e) => { S.ed.name = e.target.value; changed(); } }))),
      ro ? h('div', { class: 'note ok' }, S.meta.status === 'archived' ? pill('archived', 'gray') : null, ` Showing ${S.view}. `, S.meta.hasDraft ? 'A draft is in progress: pick it in "Viewing".' : h('button', { class: 'primary small', text: `Edit as a new draft (from ${S.view})`, onClick: startDraft })) : null,
      h('label', { text: 'Sample source video' }),
      h('div', { class: 'row' },
        h('select', { disabled: ro, onChange: (e) => { S.ed.sampleAssetId = e.target.value; changed(); } },
          S.videos.map((a) => h('option', { value: a.id, selected: a.id === S.ed.sampleAssetId, text: `${a.name} (${a.preview?.duration?.toFixed?.(1) ?? '?'}s, ${a.preview?.width}x${a.preview?.height})` }))),
        h('input', { type: 'file', accept: 'video/*', disabled: ro, class: 'fixed', style: { maxWidth: '190px' }, onChange: uploadSample })),
      h('div', { class: 'note', text: 'Upload any local clip to test real footage. The default sample is a generated test pattern.' }),
      h('div', { class: 'grid2' },
        h('div', {}, h('label', { text: 'Test challenge number' }), h('input', { value: S.ed.sampleInputs.number, readOnly: ro, onInput: (e) => { S.ed.sampleInputs.number = e.target.value; changed(); } })),
        h('div', {})),
      h('label', { text: 'Test hook HTML (optional)' }), h('textarea', { readOnly: ro, onInput: (e) => { S.ed.sampleInputs.hookHtml = e.target.value; changed(); } }, S.ed.sampleInputs.hookHtml),
      h('label', { text: 'Test challenge HTML' }), h('textarea', { readOnly: ro, onInput: (e) => { S.ed.sampleInputs.challengeHtml = e.target.value; changed(); } }, S.ed.sampleInputs.challengeHtml),
      h('div', { class: 'tabs' }, TABS.map(([k, label]) => h('button', { class: S.tab === k ? 'active' : '', text: label, onClick: () => { S.tab = k; renderEditor(); } }))),
      codeArea(ro), configProblems,
      h('div', { class: 'toolbar' },
        h('button', { text: 'Validate + check frames', disabled: ro, onClick: () => runCheck(false) }),
        h('button', { text: 'Save draft', disabled: ro, onClick: async () => { S.dirty = true; await saveNow(); toast('Draft saved', 'success', 1500); } }),
        h('button', { class: 'primary', text: 'Publish...', disabled: ro, onClick: () => runCheck(true) }),
        h('button', { class: S.meta.status === 'archived' ? '' : 'danger', text: S.meta.status === 'archived' ? 'Unarchive' : 'Archive', onClick: toggleArchive })),
      h('div', { id: 'checkOut' }));
    renderConfigProblems();
  }

  function codeArea(ro) {
    const ta = h('textarea', { class: 'code', spellcheck: 'false', readOnly: ro, 'aria-label': `${S.tab} source` });
    ta.value = S.ed[S.tab];
    ta.addEventListener('input', () => { S.ed[S.tab] = ta.value; changed(); });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab' && !ro) { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('  ', s, ta.selectionEnd, 'end'); ta.dispatchEvent(new Event('input')); }
    });
    return ta;
  }

  async function uploadSample(e) {
    const f = e.target.files[0];
    if (!f) return;
    status.textContent = `Uploading ${f.name}...`;
    try {
      const r = await upload('/api/assets', f, { kind: 'video', name: f.name, dedupe: 'true', license: 'Uploaded sample footage' });
      S.videos = (await get('/api/assets?kind=video')).filter((a) => !a.tags?.includes('batch'));
      S.ed.sampleAssetId = r.meta.id;
      changed();
      renderEditor();
      status.textContent = `Sample ${r.reused ? 'already uploaded' : 'uploaded'}: ${r.meta.name}.`;
    } catch (err) { status.textContent = errMsg(err); toast(errMsg(err), 'error'); }
  }

  // ------------------------------------------------------------ actions
  async function createNew() { try { const t = await post('/api/templates', { name: 'Untitled template' }); await loadList(t.id); toast(`Created ${t.id}`, 'success', 2000); } catch (e) { toast(errMsg(e), 'error'); } }
  async function duplicate() {
    if (!S.id) return;
    try { const t = await post('/api/templates', { name: `${S.ed.name} copy`, from: { templateId: S.id, version: S.view === 'draft' ? 'draft' : Number(S.view.slice(1)) } }); await loadList(t.id); toast(`Duplicated as ${t.id}`, 'success', 2000); } catch (e) { toast(errMsg(e), 'error'); }
  }
  async function startDraft() {
    try { await post(`/api/templates/${S.id}/draft`, { fromVersion: S.versionData?.version }); await loadList(S.id); toast('Draft created from the published version', 'success'); } catch (e) { toast(errMsg(e), 'error'); }
  }
  async function toggleArchive() {
    try { await post(`/api/templates/${S.id}/${S.meta.status === 'archived' ? 'unarchive' : 'archive'}`); await loadList(S.id); toast(S.meta.status === 'archived' ? 'Archived: hidden from new jobs, versions kept' : 'Unarchived', 'success'); } catch (e) { toast(errMsg(e), 'error'); }
  }

  /** Renders the editor's current files as a low-resolution sample MP4 (never a deliverable, never in outputs/). */
  async function renderSample() {
    if (!S.ed?.sampleAssetId) return toast('Choose a sample source first', 'error');
    await flush();
    sampleBtn.disabled = true;
    try {
      sampleBtn.textContent = 'Starting...';
      let job = await post('/api/jobs', { templateId: S.id, template: { html: S.ed.html, css: S.ed.css, js: S.ed.js, config: S.ed.config }, sourceAssetId: S.ed.sampleAssetId, inputs: S.ed.sampleInputs, quality: 'preview' });
      job = await post(`/api/jobs/${job.id}/render`);
      while (!['completed', 'failed', 'cancelled'].includes(job.state)) {
        await new Promise((r) => setTimeout(r, 1000));
        job = await get(`/api/jobs/${job.id}`);
        const p = job.progress;
        sampleBtn.textContent = p?.total ? `Rendering ${Math.round((p.frame / p.total) * 100)}%` : 'Rendering...';
      }
      if (job.state !== 'completed') throw new Error(job.error?.message || `The sample ${job.state}`);
      const close = () => clear(modalHost);
      clear(modalHost).append(h('div', { class: 'modal', onClick: (e) => { if (e.target.classList.contains('modal')) close(); } }, h('div', {},
        h('div', { class: 'row' }, h('h1', { text: 'Sample clip' }), h('button', { class: 'fixed', text: 'Close', onClick: close })),
        h('p', { class: 'muted', text: `Low-resolution render of the current files with the sample footage (${(job.output.renderMs / 1000).toFixed(1)}s). It is not saved to outputs/; publish and use Video Studio for the real MP4.` }),
        problemList((job.output.layoutWarnings || []).map((m) => ({ message: m })), 'warn', 'Layout checks'),
        h('video', { controls: true, src: outputUrl(job.id, true), style: { maxHeight: '70vh', maxWidth: '100%', display: 'block', margin: '10px auto', borderRadius: '8px', background: '#000' } }))));
    } catch (e) { toast(errMsg(e), 'error'); } finally { sampleBtn.disabled = false; sampleBtn.textContent = 'Render sample clip'; }
  }

  // advice from the publish check: does the fast renderer (about 4x quicker) build this template?
  function fastRenderNote(f) {
    if (!f) return null;
    if (f.eligible) return h('div', { class: 'note ok', text: `Fast render: yes. ${Math.round(f.coverage * 100)}% of the frames are built by the fast renderer; the browser draws the other ${f.browserFrames} of ${f.totalFrames}.` });
    return problemList([{ message: `${f.reason}. This template will render with the slower normal renderer (a 60 s video takes about 4 minutes instead of 1). See "Make it fast to render" in ENGINE_CONTRACT.md.` }], 'warn', 'Fast render: no');
  }

  async function runCheck(thenPublish) {
    await flush();
    const out = document.getElementById('checkOut');
    if (out) clear(out).append(h('p', { class: 'muted', text: 'Validating, compiling and rendering the sample at opening / reveal / end...' }));
    let r;
    try { r = await post(`/api/templates/${S.id}/publish-check`); } catch (e) { toast(errMsg(e), 'error'); if (out) clear(out); return; }
    const body = h('div', {},
      problemList(r.errors, 'bad', 'Cannot publish yet'),
      problemList(r.warnings, 'warn', 'Warnings'),
      problemList(r.layoutWarnings.map((w) => ({ message: w.message })), 'warn', 'Layout checks'),
      fastRenderNote(r.fastRender),
      r.stills.length ? h('div', { class: 'frames' }, r.stills.map((s) => h('figure', {}, h('img', { src: `${s.url}?t=${Date.now()}`, alt: `${s.name} frame` }), h('figcaption', { class: 'muted', text: `${s.name} (${s.t}s)` })))) : null,
      r.ok ? h('div', { class: 'note ok', text: 'The template compiled and rendered all three checkpoints.' }) : null);
    if (!thenPublish) { if (out) clear(out).append(body); return; }
    if (out) clear(out);
    const nextV = (S.meta.latestVersion || 0) + 1;
    const approve = h('input', { type: 'checkbox' });
    const pubBtn = h('button', { class: 'primary', text: `Publish v${nextV}`, disabled: true, onClick: async () => {
      pubBtn.disabled = true;
      try { const p = await post(`/api/templates/${S.id}/publish`, { confirmed: true }); close(); toast(`Published ${S.id} v${p.version}`, 'success'); await loadList(S.id); } catch (e) { toast(errMsg(e), 'error'); pubBtn.disabled = false; }
    } });
    approve.addEventListener('change', () => { pubBtn.disabled = !(approve.checked && r.ok); });
    const close = () => clear(modalHost);
    clear(modalHost).append(h('div', { class: 'modal' }, h('div', {},
      h('div', { class: 'row' }, h('h1', { text: `Publish ${S.id} as v${nextV}` }), h('button', { class: 'fixed', text: 'Close', onClick: close })),
      body,
      h('label', { class: 'inline' }, approve, 'I have looked at these frames and approve this sample. Published versions can never be edited.'),
      h('div', { class: 'toolbar' }, h('span'), pubBtn))));
  }

  return {
    el: root,
    async activate() { try { await loadList(); } catch (e) { toast(errMsg(e), 'error'); } },
    deactivate() { preview.stop(); flush(); },
  };
}
