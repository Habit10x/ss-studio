// Shared Library drawer: Motion, Fonts, Music, SFX, Images/icons, Typography and Packs.
// Assets are addressed by stable ids; every import records its licence. The library can hold thousands of assets, so lists are
// searched and loaded a page at a time. Bulk imports (packs, the font and icon catalogues, Wikimedia Commons) are for
// administrators and run in the background on the server; this drawer shows their progress.
import { h, clear, toast, copyText, fmtBytes, pill, problemList, debounce } from './ui.js';
import { get, upload, post, errMsg } from './api.js';

const TABS = ['Motion', 'Fonts', 'Music', 'SFX', 'Images', 'Typography', 'Packs'];
const CATALOGUE_KINDS = { Motion: ['motion'], Fonts: ['font'], Music: ['music'], SFX: ['sound'], Images: ['icon', 'image'], Typography: ['font'] };
const KIND_OF_TAB = { Fonts: 'font', Music: 'music', SFX: 'sfx', Images: 'image', Motion: 'motion' };
const PAGE = 40;
const GROUP_TITLES = { fonts: 'Fonts', sfx: 'Sound effects', music: 'Music', icons: 'Icons', illustrations: 'Illustrations and images', motion: 'Animations' };

export function createLibrary(host) {
  const S = {
    tab: 'Motion', q: '', sum: null, ctx: null, fontSample: 'How would you respond?', canManage: false,
    pages: {}, pack: {}, packs: null, missing: [], run: null, cat: { fonts: null, icons: null, commons: null }, picked: { fonts: new Set(), icons: new Set(), commons: new Map() },
    catQ: { fonts: '', icons: '', commons: '' }, commonsType: 'photo', fontCategory: '',
  };
  let token = 0;
  const body = h('div');
  const search = h('input', { placeholder: 'Search the library by name, tag, pack or licence', onInput: (e) => { S.q = e.target.value.toLowerCase(); reloadSoon(); } });
  const tabs = h('div', { class: 'tabs' });
  host.append(h('div', { class: 'row' }, h('h1', { text: 'Shared library' }), h('button', { class: 'fixed', text: 'Close', onClick: () => close() })), tabs, search, body);

  const kindOfTab = () => KIND_OF_TAB[S.tab];
  const matches = (...parts) => !S.q || parts.join(' ').toLowerCase().includes(S.q);

  // ---- data
  async function load() {
    try { S.sum = await get('/api/library'); S.canManage = !!S.sum.canManage; } catch (e) { toast(errMsg(e), 'error'); }
    S.pages = {};
    await loadTab();
    refreshMissing();
  }
  async function loadTab() {
    const t = ++token;
    try {
      const kind = kindOfTab();
      if (kind) await loadPage(kind, true);
      else if (S.tab === 'Packs' && !S.packs) { const r = await get('/api/library/packs'); S.packs = r.packs; S.canManage = r.canManage; }
    } catch (e) { toast(errMsg(e), 'error'); }
    if (t === token) render();
  }
  const reloadSoon = debounce(() => { S.pages = {}; loadTab(); }, 250);
  async function loadPage(kind, reset) {
    const st = (S.pages[kind] = reset || !S.pages[kind] ? { items: [], total: 0, packs: [] } : S.pages[kind]);
    const qs = new URLSearchParams({ kind, limit: String(PAGE), offset: String(st.items.length) });
    if (S.q) qs.set('q', S.q);
    if (S.pack[kind]) qs.set('pack', S.pack[kind]);
    const r = await get(`/api/library/assets?${qs}`);
    st.items.push(...r.items); st.total = r.total; st.packs = r.packs;
  }
  async function refreshMissing() {
    if (!S.ctx) { S.missing = []; return; }
    try {
      const fams = new Set((await get('/api/library/families')).map((f) => f.family.toLowerCase()));
      const gone = [];
      for (const id of S.ctx.requiredAssets) { try { await get(`/api/assets/${encodeURIComponent(id)}`); } catch { gone.push(id); } }
      S.missing = [
        ...gone.map((id) => ({ message: `Asset "${id}" is required by the open template but is not in the library. Renders will be blocked until it is imported.` })),
        ...S.ctx.fonts.filter((f) => !fams.has(String(f).toLowerCase())).map((f) => ({ message: `Font "${f}" is listed by the open template but not imported, so the render would fall back to a system font. Find it under Fonts → Find more fonts.` })),
      ];
    } catch { S.missing = []; }
    render();
  }

  // ---- shell
  function renderTabs() {
    clear(tabs);
    for (const t of TABS) tabs.append(h('button', { class: S.tab === t ? 'active' : '', text: t, onClick: () => { S.tab = t; S.q = ''; search.value = ''; search.style.display = t === 'Packs' ? 'none' : ''; render(); loadTab(); } }));
  }
  function sourcesPanel() {
    const kinds = CATALOGUE_KINDS[S.tab] || [];
    const links = (S.sum?.catalogues || []).filter((c) => kinds.includes(c.kind));
    if (!links.length) return null;
    return h('div', { class: 'note' }, h('b', { text: 'Browse sources: ' }), links.map((c, i) => [i ? ' · ' : '', h('a', { href: c.url, target: '_blank', rel: 'noopener noreferrer', text: c.name })]),
      h('div', { class: 'muted', text: 'These links are for discovery. Check each asset’s own licence before importing a file you downloaded yourself. The Packs tab imports approved collections with their licences checked.' }));
  }
  function runPanel() {
    const r = S.run;
    if (!r) return null;
    const line = r.state === 'running' ? `${r.label}: ${r.message || (r.total ? `${r.done}/${r.total}` : 'working…')}${r.added ? ` · added ${r.added}` : ''}`
      : r.state === 'failed' ? `${r.label} failed: ${r.error?.message}` : `${r.label}: added ${r.added}, already there ${r.existing}${r.duplicates ? `, duplicates ${r.duplicates}` : ''}${r.rejected ? `, rejected ${r.rejected}` : ''}`;
    const bad = r.report?.rejected || [];
    return h('div', { class: `note ${r.state === 'failed' ? 'bad' : r.state === 'done' ? (r.rejected ? 'warn' : 'ok') : ''}` }, line,
      r.state !== 'running' ? h('button', { class: 'small', style: { marginLeft: '8px' }, text: 'Dismiss', onClick: () => { S.run = null; render(); } }) : null,
      bad.length ? h('details', {}, h('summary', { text: `${bad.length} not imported` }), h('ul', {}, bad.slice(0, 30).map((x) => h('li', { text: `${x.name}: ${x.reason}` })))) : null);
  }
  function render() {
    renderTabs();
    const top = host.scrollTop;
    clear(body);
    if (!S.sum) { body.append(h('p', { class: 'muted', text: 'Loading...' })); return; }
    body.append(runPanel() || '', S.tab === 'Packs' ? '' : problemList(S.missing, 'warn', 'Missing assets for the open template') || '', sourcesPanel() || '');
    ({ Motion: motionTab, Fonts: fontsTab, Music: audioTab, SFX: audioTab, Images: imagesTab, Typography: typographyTab, Packs: packsTab })[S.tab]();
    if (KIND_OF_TAB[S.tab] && S.tab !== 'Motion') body.append(importForm());
    host.scrollTop = top;
  }

  /** Follows a background import on the server until it ends, then reloads the lists. */
  async function follow(run) {
    S.run = run; render();
    for (;;) {
      await new Promise((r) => setTimeout(r, 900));
      try { S.run = await get(`/api/library/runs/${run.id}`); } catch (e) { S.run = { ...run, state: 'failed', error: { message: errMsg(e) } }; }
      render();
      if (S.run.state !== 'running') break;
    }
    if (S.run.state === 'done') { S.packs = null; S.cat = { fonts: null, icons: null, commons: null }; S.picked.fonts.clear(); S.picked.icons.clear(); S.picked.commons.clear(); await load(); }
  }
  const startImport = async (path, payload) => { try { await follow(await post(path, payload)); } catch (e) { toast(errMsg(e), 'error'); } };

  // ---- shared bits
  const licenseLines = (a) => h('div', {},
    h('p', {}, h('b', { text: 'Licence: ' }), a.license || 'not recorded', a.attribution ? ` · ${a.attribution}` : ''),
    a.allowedUse ? h('p', { class: 'muted', text: `Allowed use: ${a.allowedUse}` }) : null,
    h('div', { class: 'row' }, a.sourceUrl ? h('a', { href: /^https?:/.test(a.sourceUrl) ? a.sourceUrl : '#', target: '_blank', rel: 'noopener noreferrer', text: 'Source ↗' }) : null,
      a.attributionRequired ? h('button', { class: 'small', text: 'Copy credit line', onClick: () => copyText(`${a.name}: ${a.attribution || 'author not recorded'} · ${a.license}${a.sourceUrl ? ` · ${a.sourceUrl}` : ''}`, 'Credit line copied') }) : null));
  const tags = (a) => (a.tags || []).slice(0, 6).map((t) => pill(t, 'gray'));
  const packBadge = (a) => (a.attributionRequired ? pill('credit required', 'draft') : null);

  /** The search results of one kind: pack filter, count, cards, "Load more". */
  function pagedList(kind, card, emptyText) {
    const st = S.pages[kind];
    if (!st) { body.append(h('p', { class: 'muted', text: 'Loading...' })); return; }
    const sel = h('select', { onChange: (e) => { S.pack[kind] = e.target.value; S.pages = {}; loadTab(); } },
      h('option', { value: '', text: 'All packs' }), st.packs.map((p) => h('option', { value: p.id, selected: p.id === S.pack[kind], text: `${p.name} (${p.count})` })));
    body.append(h('div', { class: 'row' }, st.packs.length ? sel : null, h('small', { class: 'muted', text: `${st.total} ${st.total === 1 ? 'item' : 'items'}${S.q || S.pack[kind] ? ' match' : ''}` })));
    if (!st.items.length) body.append(h('p', { class: 'muted', text: emptyText }));
    for (const a of st.items) body.append(card(a));
    if (st.items.length < st.total) {
      const more = h('button', { text: `Load more (${st.total - st.items.length} left)`, onClick: async () => { more.disabled = true; try { await loadPage(kind, false); } catch (e) { toast(errMsg(e), 'error'); } render(); } });
      body.append(more);
    }
  }

  // ---- Motion
  function motionTab() {
    const r = S.sum.recipes;
    body.append(h('div', { class: 'note', text: r.note || '' }), h('a', { href: r.docs, target: '_blank', rel: 'noopener noreferrer', text: 'Anime.js documentation ↗' }));
    body.append(h('h3', { text: 'Preset animations' }), h('div', { class: 'note', text: 'Imported presets work in a template with ctx.animate(el, "preset-id"): it returns a paused animation that renderAt moves with currentTime. Offer a choice to editors with a parameter { type: "asset", assetKind: "motion" }; a CSV can then set it in a params.<key> column.' }));
    if (!(S.sum.counts?.motion)) body.append(h('p', { class: 'muted', text: S.canManage ? 'No preset animations imported yet. Open the Packs tab and import "Animate.css presets".' : 'No preset animations imported yet. Ask an administrator to import them (Packs tab).' }));
    pagedList('motion', (a) => {
      const demo = h('div', { class: 'demo' });
      const m = a.preview?.motion;
      if (m) { const box = h('div', { class: 'box' }); demo.append(box); box.animate(m.keyframes, { duration: m.options?.duration || 1000, easing: m.options?.easing || 'linear', iterations: Infinity, delay: 300, endDelay: 500, fill: 'both' }); }
      return h('div', { class: 'asset' }, h('b', { text: a.name }), tags(a), demo,
        h('div', { class: 'row' }, h('button', { class: 'small', text: 'Copy asset id', onClick: () => copyText(a.id, 'Asset id copied') }),
          h('button', { class: 'small', text: 'Copy code', onClick: () => copyText(`const anim = ctx.animate(el, '${a.id}');   // setup(ctx): paused at 0\n// renderAt(t, ctx):\nanim.currentTime = Math.max(0, (t - startAt) * 1000);`, 'Code copied') }), h('small', { class: 'mono', text: a.id })));
    }, 'No animation matches.');
    body.append(h('h3', { text: 'Hand-written recipes' }));
    for (const m of (r.motion || []).filter((x) => matches(x.name, x.description, x.tags?.join(' ')))) {
      const demo = h('div', { class: 'demo' });
      if (m.demo?.stagger) {
        'Reveal each word'.split(' ').forEach((w, i) => { const s = h('span', { class: 'w', text: w }); demo.append(s); s.animate([{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'translateY(0)' }], { duration: 500, delay: i * 140, iterations: Infinity, easing: 'ease-out', endDelay: 700 }); });
      } else if (m.demo) {
        const box = h('div', { class: 'box' });
        demo.append(box);
        box.animate(m.demo.keyframes, { ...m.demo.options, iterations: Infinity, direction: 'alternate', fill: 'both' });
      }
      body.append(h('div', { class: 'asset' }, h('b', { text: m.name }), (m.tags || []).map((t) => pill(t, 'gray')), h('p', { text: m.description }), demo,
        h('textarea', { class: 'code', readOnly: true, style: { minHeight: '120px' } }, m.snippet),
        h('button', { class: 'small', text: 'Copy code', onClick: () => copyText(m.snippet, 'Code copied') })));
    }
  }

  // ---- Fonts
  function fontCss() {
    let el = document.getElementById('libFonts');
    if (!el) { el = h('style', { id: 'libFonts' }); document.head.append(el); }
    el.textContent = (S.pages.font?.items || []).map((a) => `@font-face{font-family:"lib-${a.id}";src:url("/api/assets/${a.id}/content");font-weight:${a.weight || 400};font-style:${a.style || 'normal'};font-display:swap}`).join('\n');
  }
  function fontsTab() {
    fontCss();
    body.append(h('label', { text: 'Preview text' }), h('input', { value: S.fontSample, onInput: (e) => { S.fontSample = e.target.value; body.querySelectorAll('.fprev').forEach((n) => { n.textContent = S.fontSample; }); } }));
    pagedList('font', (a) => h('div', { class: 'asset' }, h('b', { text: `${a.family} ${a.weight}${a.style === 'italic' ? ' italic' : ''}` }), a.builtin ? pill('built in') : null, tags(a).slice(0, 3),
      h('div', { class: 'fprev', style: { fontFamily: `"lib-${a.id}"`, fontWeight: String(a.weight || 400), fontSize: '26px', margin: '8px 0' }, text: S.fontSample }),
      licenseLines(a),
      h('div', { class: 'row' }, h('button', { class: 'small', text: 'Copy CSS', onClick: () => copyText(`font-family: "${a.family}", Arial, sans-serif; font-weight: ${a.weight};`, 'CSS copied') }),
        h('a', { href: `/api/assets/${a.id}/content`, target: '_blank', text: 'Font file' }))), 'No fonts match. Import the starter fonts in the Packs tab, or find one below.');
    body.append(fontCatalogue());
  }
  function fontCatalogue() {
    const box = h('details', { open: !!S.cat.fonts }, h('summary', { text: 'Find more fonts (about 2,000 families)' }));
    const q = h('input', { placeholder: 'Search the catalogue, e.g. oswald, handwriting, display', value: S.catQ.fonts });
    const cat = h('select', {}, h('option', { value: '', text: 'Any style' }), (S.cat.fonts?.categories || []).map((c) => h('option', { value: c, selected: c === S.fontCategory, text: c })));
    const go = async (offset = 0) => {
      S.catQ.fonts = q.value; S.fontCategory = cat.value;
      try {
        const r = await get(`/api/library/catalog/fonts?q=${encodeURIComponent(q.value)}&category=${encodeURIComponent(cat.value)}&offset=${offset}&limit=30`);
        S.cat.fonts = offset ? { ...r, items: [...S.cat.fonts.items, ...r.items] } : r;
      } catch (e) { toast(errMsg(e), 'error'); }
      render();
    };
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    box.append(h('div', { class: 'row' }, q, cat, h('button', { class: 'fixed', text: 'Search', onClick: () => go() })));
    if (!S.cat.fonts) box.addEventListener('toggle', () => { if (box.open && !S.cat.fonts) go(); }, { once: true });
    const r = S.cat.fonts;
    if (r) {
      box.append(h('small', { class: 'muted', text: `${r.total} families` }));
      for (const f of r.items) {
        const picked = S.picked.fonts.has(f.id);
        box.append(h('div', { class: 'asset' }, h('div', { class: 'row' },
          S.canManage && !f.installed && f.approved ? h('input', { type: 'checkbox', class: 'fixed', checked: picked, onChange: (e) => { if (e.target.checked) S.picked.fonts.add(f.id); else S.picked.fonts.delete(f.id); } }) : null,
          h('b', { text: f.family }), pill(f.category, 'gray'), pill(f.licenseId, 'gray'), f.installed ? pill('in library') : null, !f.approved ? pill('licence not approved', 'bad') : null,
          h('a', { class: 'fixed', href: `https://fonts.google.com/specimen/${encodeURIComponent(f.family).replace(/%20/g, '+')}`, target: '_blank', rel: 'noopener noreferrer', text: 'Specimen ↗' }))));
      }
      if (r.items.length < r.total) box.append(h('button', { text: 'Show more', onClick: () => go(r.items.length) }));
      if (S.canManage) box.append(h('div', { class: 'toolbar' }, h('span', { class: 'muted', text: `${S.picked.fonts.size} chosen (regular and bold are imported)` }), h('button', { class: 'primary', text: 'Add chosen fonts', disabled: !S.picked.fonts.size, onClick: () => startImport('/api/library/catalog/fonts/import', { families: [...S.picked.fonts] }) })));
      else box.append(h('div', { class: 'note', text: 'Only an administrator can add fonts to the library. Tell them which family you need.' }));
    }
    return box;
  }

  // ---- Music / SFX
  function audioTab() {
    const kind = S.tab === 'Music' ? 'music' : 'sfx';
    if (kind === 'music') body.append(h('div', { class: 'note warn', text: 'Music in a video you publish must be licensed for that platform and for commercial use. In-app social music licences may not cover audio baked into a file or use on other platforms. If unclear, export without a track and add the music in the platform.' }));
    pagedList(kind, (a) => audioCard(a, kind), `No ${kind === 'music' ? 'music' : 'sound effects'} match. ${S.canManage ? 'Import a pack in the Packs tab, or a file below.' : 'Ask an administrator to import some.'}`);
  }
  function audioCard(a, kind) {
    const au = h('audio', { controls: true, preload: 'none', src: `/api/assets/${a.id}/content` });
    const num = (v, step = '0.1', min = '0', max) => h('input', { type: 'number', value: v, step, min, max, style: { width: '84px' } });
    const off = num(0); const vol = num(kind === 'music' ? 0.15 : 0.25, '0.05', '0', '1'); const dur = num(Math.min(10, a.preview?.duration || 10)); const fi = num(0); const fo = num(kind === 'music' ? 0.5 : 0);
    const loop = h('input', { type: 'checkbox', checked: kind === 'music' });
    let timer;
    const ev = () => ({ assetId: a.id, start: 0, offset: Number(off.value), duration: Number(dur.value), volume: Number(vol.value), loop: loop.checked, fadeIn: Number(fi.value), fadeOut: Number(fo.value) });
    const playSettings = () => {
      clearInterval(timer);
      const e = ev();
      au.loop = e.loop; au.currentTime = e.offset; au.volume = e.fadeIn > 0 ? 0 : Math.min(1, e.volume); au.play().catch(() => {});
      const t0 = performance.now();
      timer = setInterval(() => {
        const el = (performance.now() - t0) / 1000;
        if (el >= e.duration) { au.pause(); clearInterval(timer); return; }
        au.volume = Math.max(0, Math.min(1, e.volume * (e.fadeIn > 0 ? Math.min(1, el / e.fadeIn) : 1) * (e.fadeOut > 0 ? Math.min(1, (e.duration - el) / e.fadeOut) : 1)));
      }, 40);
    };
    const field = (label, el) => h('div', {}, h('label', { text: label }), el);
    return h('div', { class: 'asset' }, h('b', { text: a.name }), ' ', pill(`${(a.preview?.duration || 0).toFixed(1)}s`, 'gray'), pill(fmtBytes(a.size), 'gray'), Number.isFinite(a.gainDb) ? pill(`levelled ${a.gainDb > 0 ? '+' : ''}${a.gainDb} dB`, 'gray') : null, packBadge(a), tags(a), au, licenseLines(a),
      h('details', {}, h('summary', { text: 'Trim / offset / volume / loop / fades' }),
        h('div', { class: 'row' }, field('Start offset (s)', off), field('Window (s)', dur), field('Volume', vol)),
        h('div', { class: 'row' }, field('Fade in (s)', fi), field('Fade out (s)', fo), field('Loop', h('div', {}, loop))),
        h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { class: 'small', text: 'Preview with settings', onClick: playSettings }),
          h('button', { class: 'small', text: 'Copy getAudioEvents entry', onClick: () => copyText(JSON.stringify(ev()), 'Audio event copied') }))),
      h('div', { class: 'row' }, h('button', { class: 'small', text: 'Copy asset id', onClick: () => copyText(a.id, 'Asset id copied') }), h('small', { class: 'mono', text: a.id })));
  }

  // ---- Images / icons / illustrations
  function imagesTab() {
    pagedList('image', (a) => h('div', { class: 'asset' }, h('div', { class: 'row' }, h('img', { class: 'thumb fixed', loading: 'lazy', src: `/api/assets/${a.id}/content`, alt: a.name }), h('div', {}, h('b', { text: a.name }), a.builtin ? pill('built in') : null, packBadge(a), tags(a), licenseLines(a))),
      h('div', { class: 'row' }, h('button', { class: 'small', text: 'Copy ctx.assetUrl snippet', onClick: () => copyText(`ctx.assetUrl('${a.id}')   // also list "${a.id}" in config.requiredAssets`, 'Snippet copied') }),
        h('button', { class: 'small', text: 'Copy asset id', onClick: () => copyText(a.id, 'Asset id copied') }))), 'No images match. Pick icons or photos below, or import a collection in the Packs tab.');
    body.append(iconCatalogue(), commonsCatalogue());
  }
  function iconCatalogue() {
    const box = h('details', { open: !!S.cat.icons }, h('summary', { text: 'Find icons (Lucide, about 2,450)' }));
    const q = h('input', { placeholder: 'Search icons, e.g. arrow, heart, camera', value: S.catQ.icons });
    const go = async (offset = 0) => {
      S.catQ.icons = q.value;
      try { const r = await get(`/api/library/catalog/icons?q=${encodeURIComponent(q.value)}&offset=${offset}&limit=60`); S.cat.icons = offset ? { ...r, items: [...S.cat.icons.items, ...r.items] } : r; } catch (e) { toast(errMsg(e), 'error'); }
      render();
    };
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    box.append(h('div', { class: 'row' }, q, h('button', { class: 'fixed', text: 'Search', onClick: () => go() })));
    if (!S.cat.icons) box.addEventListener('toggle', () => { if (box.open && !S.cat.icons) go(); }, { once: true });
    const r = S.cat.icons;
    if (r) {
      const grid = h('div', { class: 'row', style: { flexWrap: 'wrap' } });
      for (const i of r.items) {
        const on = S.picked.icons.has(i.name);
        grid.append(h('label', { title: i.name, style: { width: '84px', textAlign: 'center', fontSize: '11px', cursor: i.installed || !S.canManage ? 'default' : 'pointer', outline: on ? '2px solid var(--info)' : 'none', borderRadius: '6px', padding: '4px' } },
          h('img', { class: 'thumb', src: i.previewUrl, alt: i.name, loading: 'lazy' }), h('div', { text: i.name + (i.installed ? ' ✓' : '') }),
          S.canManage && !i.installed ? h('input', { type: 'checkbox', checked: on, onChange: (e) => { if (e.target.checked) S.picked.icons.add(i.name); else S.picked.icons.delete(i.name); render(); } }) : null));
      }
      box.append(h('small', { class: 'muted', text: `${r.total} icons (✓ = already in the library)` }), grid);
      if (r.items.length < r.total) box.append(h('button', { text: 'Show more', onClick: () => go(r.items.length) }));
      if (S.canManage) box.append(h('div', { class: 'toolbar' }, h('span', { class: 'muted', text: `${S.picked.icons.size} chosen` }), h('button', { class: 'primary', text: 'Add chosen icons', disabled: !S.picked.icons.size, onClick: () => startImport('/api/library/catalog/icons/import', { names: [...S.picked.icons] }) })));
    }
    return box;
  }
  function commonsCatalogue() {
    const box = h('details', { open: !!S.cat.commons }, h('summary', { text: 'Find photos and drawings (Wikimedia Commons)' }));
    box.append(h('div', { class: 'note', text: 'Licences differ for every file. Only CC0, public domain and CC BY files can be added; the credit line the licence asks for is stored with the file and shown on its card. Share-alike files need a person to review them first.' }));
    const q = h('input', { placeholder: 'Search, e.g. red panda, city skyline', value: S.catQ.commons });
    const typ = h('select', {}, h('option', { value: 'photo', selected: S.commonsType === 'photo', text: 'Photos' }), h('option', { value: 'drawing', selected: S.commonsType === 'drawing', text: 'Drawings (SVG)' }));
    const go = async (more) => {
      S.catQ.commons = q.value; S.commonsType = typ.value;
      try {
        const r = await get(`/api/library/catalog/commons?q=${encodeURIComponent(q.value)}&type=${typ.value}&offset=${more ? S.cat.commons.next || 0 : 0}`);
        S.cat.commons = more ? { ...r, items: [...S.cat.commons.items, ...r.items] } : r;
      } catch (e) { toast(errMsg(e), 'error'); }
      render();
    };
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(false); });
    box.append(h('div', { class: 'row' }, q, typ, h('button', { class: 'fixed', text: 'Search', onClick: () => go(false) })));
    const r = S.cat.commons;
    if (r) {
      for (const i of r.items) {
        const on = S.picked.commons.has(i.title);
        box.append(h('div', { class: 'asset' }, h('div', { class: 'row' },
          h('img', { class: 'thumb fixed', loading: 'lazy', src: `/api/library/catalog/commons/thumb?u=${encodeURIComponent(i.thumbUrl)}`, alt: i.name }),
          h('div', {}, h('b', { text: i.name }), h('div', {}, pill(i.license || 'no licence', i.usable ? 'gray' : 'bad'), i.attributionRequired && i.usable ? pill('credit required', 'draft') : null, pill(`${i.width}×${i.height}`, 'gray')),
            h('p', { class: 'muted', text: i.usable ? `By ${i.artist || i.credit || 'unknown'}` : `Not available: ${i.reason}` }), h('a', { href: i.pageUrl, target: '_blank', rel: 'noopener noreferrer', text: 'File page ↗' })),
          S.canManage && i.usable ? h('input', { type: 'checkbox', class: 'fixed', checked: on, onChange: (e) => { if (e.target.checked) S.picked.commons.set(i.title, i); else S.picked.commons.delete(i.title); } }) : null)));
      }
      if (r.next != null) box.append(h('button', { text: 'Show more', onClick: () => go(true) }));
      if (S.canManage) box.append(h('div', { class: 'toolbar' }, h('span', { class: 'muted', text: `${S.picked.commons.size} chosen` }), h('button', { class: 'primary', text: 'Add chosen files', disabled: !S.picked.commons.size, onClick: () => startImport('/api/library/catalog/commons/import', { titles: [...S.picked.commons.keys()] }) })));
    }
    return box;
  }

  // ---- Typography
  function typographyTab() {
    for (const t of (S.sum.recipes.typography || []).filter((x) => matches(x.name, x.description))) {
      const isCss = /:/.test(t.css) && !t.css.startsWith('<');
      const sample = h('div', { style: { background: '#101010', color: '#fff', padding: '12px', borderRadius: '6px', margin: '6px 0' } });
      if (isCss) { sample.textContent = t.sample.replace(/<[^>]+>/g, ''); sample.style.cssText += `;${t.css}`; sample.style.fontSize = `${Math.min(36, parseInt((/font-size:\s*(\d+)/.exec(t.css) || [0, 28])[1], 10))}px`; }
      else sample.textContent = t.sample.replace(/<[^>]+>/g, '');
      body.append(h('div', { class: 'asset' }, h('b', { text: t.name }), h('p', { text: t.description }), sample, h('textarea', { class: 'code', readOnly: true, style: { minHeight: '60px' } }, t.css), h('button', { class: 'small', text: 'Copy', onClick: () => copyText(t.css, 'Copied') })));
    }
  }

  // ---- Packs
  function packsTab() {
    if (!S.packs) { body.append(h('p', { class: 'muted', text: 'Loading...' })); return; }
    body.append(h('div', { class: 'note', text: S.canManage
      ? 'A pack is an approved source (a font list, a sound collection, an animation set) imported into the library with its licence recorded and, for sound, its volume levelled. Importing again adds only what is missing.'
      : 'Only an administrator can import packs. The list shows what is already in the library.' }));
    for (const group of Object.keys(GROUP_TITLES)) {
      const list = S.packs.filter((p) => p.group === group);
      if (!list.length) continue;
      body.append(h('h3', { text: GROUP_TITLES[group] }));
      for (const p of list) body.append(packCard(p));
    }
  }
  function packCard(p) {
    const ack = h('input', { type: 'checkbox' });
    const file = h('input', { type: 'file', accept: '.zip' });
    const lic = h('select', {}, h('option', { value: '', text: 'Choose the licence…' }), ['CC0-1.0', 'PD', 'CC-BY-4.0', 'CC-BY-3.0', 'CC-BY-2.5', 'CC-BY-2.0', 'OFL-1.1', 'Apache-2.0', 'MIT', 'ISC'].map((x) => h('option', { value: x, text: x })));
    const credit = h('input', { placeholder: 'Credit line for CC BY (author or collection)' });
    const needAck = !p.license.approved && !p.license.ask;
    const go = async (btn) => {
      if (needAck && !ack.checked) return toast('Confirm the licence terms first', 'error');
      if (p.license.ask && !lic.value) return toast('Choose the licence of this collection', 'error');
      btn.disabled = true;
      try {
        if (p.needsFile) {
          if (!file.files[0]) { btn.disabled = false; return toast('Choose the ZIP file first', 'error'); }
          const fields = { acknowledge: String(ack.checked), licenseId: lic.value, attribution: credit.value };
          await follow(await upload(`/api/library/packs/${p.id}/upload`, file.files[0], fields));
        } else await follow(await post(`/api/library/packs/${p.id}/import`, { acknowledge: ack.checked }));
      } catch (e) { toast(errMsg(e), 'error'); } finally { btn.disabled = false; }
    };
    const btn = h('button', { class: 'primary', text: p.installed ? 'Import again (adds what is missing)' : 'Import', onClick: () => go(btn) });
    return h('div', { class: 'asset' }, h('b', { text: p.name }), ' ', p.installed ? pill(`${p.installed} in library`) : pill('not imported', 'gray'), p.license.approved ? pill(p.license.id, 'gray') : pill(p.license.ask ? 'you choose the licence' : 'confirm licence', 'draft'), p.checksLicence ? pill('licence checked on import', 'gray') : null,
      h('p', { text: p.description }),
      h('div', { class: 'row' }, p.pageUrl ? h('a', { href: p.pageUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Source ↗' }) : null, p.license.url ? h('a', { href: p.license.url, target: '_blank', rel: 'noopener noreferrer', text: `${p.license.name} ↗` }) : null),
      S.canManage ? h('div', {},
        p.needsFile ? [h('p', { class: 'muted', text: p.instructions }), file] : null,
        p.license.ask ? h('div', { class: 'row' }, lic, credit) : null,
        needAck ? h('label', { class: 'inline' }, ack, `I have read the terms (${p.license.name}) and they cover our use.`) : null,
        h('div', { class: 'toolbar' }, h('span'), btn)) : null);
  }

  // ---- manual import (one file at a time)
  function importForm() {
    const kindSel = h('select', {}, ['music', 'sfx', 'image', 'font'].map((k) => h('option', { value: k, selected: k === (KIND_OF_TAB[S.tab] || 'music'), text: { music: 'Music', sfx: 'Sound effect', image: 'Image / icon', font: 'Font' }[k] })));
    const f = (ph) => h('input', { placeholder: ph });
    const file = h('input', { type: 'file', accept: 'audio/*,.ogg,.flac,image/*,.woff2,.woff,.ttf,.otf' });
    const name = f('Name'); const tags = f('Tags (comma separated)'); const lic = f('Licence, e.g. CC0, CC BY 4.0, Pixabay Content Licence'); const src = f('Source URL'); const attr = f('Attribution / credit line'); const use = f('Allowed use, e.g. commercial OK, no redistribution');
    const fam = f('Font family (fonts only)'); const wt = h('input', { type: 'number', min: 100, max: 900, step: 100, value: 400, title: 'Font weight' });
    const rights = h('input', { type: 'checkbox' });
    const msg = h('div', { class: 'note', text: 'Import one file you are licensed to use. Its licence, source and allowed use are stored with it.' });
    const btn = h('button', { class: 'primary', text: 'Import asset', onClick: async () => {
      if (!file.files[0]) return toast('Choose a file first', 'error');
      if (!lic.value.trim()) return toast('Enter the licence so its allowed use is recorded', 'error');
      if (['music', 'sfx'].includes(kindSel.value) && !rights.checked) return toast('Confirm that you have the rights to use this audio', 'error');
      btn.disabled = true; btn.textContent = 'Importing...';
      try {
        const r = await upload('/api/assets', file.files[0], { kind: kindSel.value, name: name.value || file.files[0].name, tags: tags.value, license: lic.value, sourceUrl: src.value, attribution: attr.value, allowedUse: use.value, family: fam.value, weight: wt.value });
        toast(`Imported ${r.meta.name} (id ${r.meta.id})`, 'success');
        await load();
      } catch (e) { toast(errMsg(e), 'error'); } finally { btn.disabled = false; btn.textContent = 'Import asset'; }
    } });
    const urlIn = f('Direct media URL (https://...)'); const urlKind = h('select', {}, ['video', 'music', 'sfx', 'image', 'font'].map((k) => h('option', { value: k, text: k }))); const urlLic = f('Licence (required except for video)');
    const urlBtn = h('button', { text: 'Import from URL', onClick: async () => {
      urlBtn.disabled = true;
      try { const r = await post('/api/assets/import-url', { url: urlIn.value, kind: urlKind.value, license: urlLic.value }); toast(`Imported ${r.meta.name}`, 'success'); await load(); } catch (e) { toast(errMsg(e), 'error'); } finally { urlBtn.disabled = false; }
    } });
    return h('details', {}, h('summary', { text: 'Import one external file' }), msg,
      h('div', { class: 'row' }, kindSel, file), h('div', { class: 'row' }, name, tags), lic, h('div', { class: 'row' }, src, attr), use,
      h('div', { class: 'row' }, fam, wt),
      h('label', { class: 'inline' }, rights, 'I confirm I have the rights to use this audio for the intended platform and for commercial use.'),
      h('div', { class: 'toolbar' }, h('span'), btn),
      h('h3', { text: 'Or import from a direct URL' }), h('div', { class: 'note', text: 'Public http(s) links to a media file only (no social sites, no private addresses). The file is downloaded once and stored locally.' }),
      h('div', { class: 'row' }, urlIn, urlKind), urlLic, h('div', { class: 'toolbar' }, h('span'), urlBtn));
  }

  function open(tab) { if (tab) { S.tab = tab; S.q = ''; search.value = ''; } search.style.display = S.tab === 'Packs' ? 'none' : ''; host.classList.remove('hidden'); load(); }
  function close() { host.classList.add('hidden'); }
  return { open, close, setContext: (c) => { S.ctx = c; if (!host.classList.contains('hidden')) refreshMissing(); }, reload: load, get isOpen() { return !host.classList.contains('hidden'); } };
}
