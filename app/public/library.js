// Shared Library drawer: Motion, Fonts, Music, SFX, Images/icons, Typography.
// Assets are addressed by stable ids; every import records its licence. Links are for discovery only:
// a link is not clearance of any individual asset, so the user confirms rights when importing.
import { h, clear, toast, copyText, fmtBytes, pill, problemList } from './ui.js';
import { get, upload, post, errMsg } from './api.js';

const TABS = ['Motion', 'Fonts', 'Music', 'SFX', 'Images', 'Typography'];
const CATALOGUE_KINDS = { Motion: ['motion'], Fonts: ['font'], Music: ['music'], SFX: ['sound'], Images: ['icon', 'image'], Typography: ['font'] };
const KIND_OF_TAB = { Fonts: 'font', Music: 'music', SFX: 'sfx', Images: 'image' };

export function createLibrary(host) {
  const S = { tab: 'Motion', q: '', data: null, ctx: null, fontSample: 'How would you respond?', fontStyle: null };
  const body = h('div');
  const search = h('input', { placeholder: 'Search library by name, tag or licence', onInput: (e) => { S.q = e.target.value.toLowerCase(); render(); } });
  const tabs = h('div', { class: 'tabs' });
  host.append(h('div', { class: 'row' }, h('h1', { text: 'Shared library' }), h('button', { class: 'fixed', text: 'Close', onClick: () => close() })), tabs, search, body);

  async function load() {
    try { S.data = await get('/api/library'); } catch (e) { toast(errMsg(e), 'error'); }
    render();
  }
  function renderTabs() {
    clear(tabs);
    for (const t of TABS) tabs.append(h('button', { class: S.tab === t ? 'active' : '', text: t, onClick: () => { S.tab = t; render(); } }));
  }
  const matches = (...parts) => !S.q || parts.join(' ').toLowerCase().includes(S.q);

  function missingPanel() {
    if (!S.ctx || !S.data) return null;
    const have = new Set(S.data.assets.map((a) => a.id));
    const fams = new Set(S.data.assets.filter((a) => a.kind === 'font').map((a) => (a.family || '').toLowerCase()));
    const miss = [
      ...S.ctx.requiredAssets.filter((id) => !have.has(id)).map((id) => ({ message: `Asset "${id}" is required by the open template but is not in the library. Renders will be blocked until it is imported.` })),
      ...S.ctx.fonts.filter((f) => !fams.has(String(f).toLowerCase())).map((f) => ({ message: `Font "${f}" is listed by the open template but not imported, so the render would fall back to a system font.` })),
    ];
    return problemList(miss, 'warn', 'Missing assets for the open template');
  }

  function sourcesPanel() {
    const kinds = CATALOGUE_KINDS[S.tab] || [];
    const links = (S.data?.catalogues || []).filter((c) => kinds.includes(c.kind));
    if (!links.length) return null;
    return h('div', { class: 'note' }, h('b', { text: 'Browse sources: ' }), links.map((c, i) => [i ? ' · ' : '', h('a', { href: c.url, target: '_blank', rel: 'noopener noreferrer', text: c.name })]),
      h('div', { class: 'muted', text: 'These links are for discovery. Check each asset’s own licence, then download it and import it below. The library never redistributes stock assets.' }));
  }

  function render() {
    renderTabs();
    clear(body);
    if (!S.data) { body.append(h('p', { class: 'muted', text: 'Loading...' })); return; }
    body.append(missingPanel() || '', sourcesPanel() || '');
    ({ Motion: motionTab, Fonts: fontsTab, Music: audioTab, SFX: audioTab, Images: imagesTab, Typography: typographyTab })[S.tab]();
    body.append(importForm());
  }

  // ---- Motion
  function motionTab() {
    const r = S.data.recipes;
    body.append(h('div', { class: 'note', text: r.note || '' }), h('a', { href: r.docs, target: '_blank', rel: 'noopener noreferrer', text: 'Anime.js documentation ↗' }));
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
    el.textContent = S.data.assets.filter((a) => a.kind === 'font').map((a) => `@font-face{font-family:"lib-${a.id}";src:url("/api/assets/${a.id}/content");font-weight:${a.weight || 400};font-style:${a.style || 'normal'};font-display:swap}`).join('\n');
  }
  function fontsTab() {
    fontCss();
    body.append(h('label', { text: 'Preview text' }), h('input', { value: S.fontSample, onInput: (e) => { S.fontSample = e.target.value; body.querySelectorAll('.fprev').forEach((n) => { n.textContent = S.fontSample; }); } }));
    const fonts = S.data.assets.filter((a) => a.kind === 'font' && matches(a.name, a.family, a.license, a.tags?.join(' ')));
    if (!fonts.length) body.append(h('p', { class: 'muted', text: 'No fonts imported yet.' }));
    for (const a of fonts) {
      body.append(h('div', { class: 'asset' }, h('b', { text: `${a.family} ${a.weight}${a.style === 'italic' ? ' italic' : ''}` }), a.builtin ? pill('built in') : null,
        h('div', { class: 'fprev', style: { fontFamily: `"lib-${a.id}"`, fontWeight: String(a.weight || 400), fontSize: '26px', margin: '8px 0' }, text: S.fontSample }),
        licenseLines(a),
        h('div', { class: 'row' }, h('button', { class: 'small', text: 'Copy CSS', onClick: () => copyText(`font-family: "${a.family}", Arial, sans-serif; font-weight: ${a.weight};`, 'CSS copied') }),
          h('a', { href: `/api/assets/${a.id}/content`, target: '_blank', text: 'Font file' }))));
    }
  }

  const licenseLines = (a) => h('div', {},
    h('p', {}, h('b', { text: 'Licence: ' }), a.license || 'not recorded', a.attribution ? ` · ${a.attribution}` : ''),
    a.allowedUse ? h('p', { class: 'muted', text: `Allowed use: ${a.allowedUse}` }) : null,
    a.sourceUrl ? h('p', {}, h('a', { href: /^https?:/.test(a.sourceUrl) ? a.sourceUrl : '#', target: '_blank', rel: 'noopener noreferrer', text: 'Source ↗' })) : null);

  // ---- Music / SFX
  function audioTab() {
    const kind = S.tab === 'Music' ? 'music' : 'sfx';
    if (kind === 'music') body.append(h('div', { class: 'note warn', text: 'Music in a video you publish must be licensed for that platform and for commercial use. In-app social music licences may not cover audio baked into a file or use on other platforms. If unclear, export without a track and add the music in the platform.' }));
    const list = S.data.assets.filter((a) => a.kind === kind && matches(a.name, a.license, a.tags?.join(' ')));
    if (!list.length) body.append(h('p', { class: 'muted', text: `No ${kind === 'music' ? 'music' : 'sound effects'} imported yet. Download a track you are licensed to use and import it below.` }));
    for (const a of list) body.append(audioCard(a, kind));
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
    return h('div', { class: 'asset' }, h('b', { text: a.name }), ' ', pill(`${(a.preview?.duration || 0).toFixed(1)}s`, 'gray'), fmtBytesPill(a), au, licenseLines(a),
      h('details', {}, h('summary', { text: 'Trim / offset / volume / loop / fades' }),
        h('div', { class: 'row' }, field('Start offset (s)', off), field('Window (s)', dur), field('Volume', vol)),
        h('div', { class: 'row' }, field('Fade in (s)', fi), field('Fade out (s)', fo), field('Loop', h('div', {}, loop))),
        h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { class: 'small', text: 'Preview with settings', onClick: playSettings }),
          h('button', { class: 'small', text: 'Copy getAudioEvents entry', onClick: () => copyText(JSON.stringify(ev()), 'Audio event copied') }))),
      h('div', { class: 'row' }, h('button', { class: 'small', text: 'Copy asset id', onClick: () => copyText(a.id, 'Asset id copied') }), h('small', { class: 'mono', text: a.id })));
  }
  const fmtBytesPill = (a) => pill(fmtBytes(a.size), 'gray');

  // ---- Images / icons
  function imagesTab() {
    const list = S.data.assets.filter((a) => a.kind === 'image' && matches(a.name, a.license, a.tags?.join(' ')));
    if (!list.length) body.append(h('p', { class: 'muted', text: 'No images imported yet.' }));
    for (const a of list) {
      body.append(h('div', { class: 'asset' }, h('div', { class: 'row' }, h('img', { class: 'thumb fixed', src: `/api/assets/${a.id}/content`, alt: a.name }), h('div', {}, h('b', { text: a.name }), a.builtin ? pill('built in') : null, licenseLines(a))),
        h('div', { class: 'row' }, h('button', { class: 'small', text: 'Copy ctx.assetUrl snippet', onClick: () => copyText(`ctx.assetUrl('${a.id}')   // also list "${a.id}" in config.requiredAssets`, 'Snippet copied') }),
          h('button', { class: 'small', text: 'Copy asset id', onClick: () => copyText(a.id, 'Asset id copied') }))));
    }
  }

  // ---- Typography
  function typographyTab() {
    for (const t of (S.data.recipes.typography || []).filter((x) => matches(x.name, x.description))) {
      const isCss = /:/.test(t.css) && !t.css.startsWith('<');
      const sample = h('div', { style: { background: '#101010', color: '#fff', padding: '12px', borderRadius: '6px', margin: '6px 0' } });
      if (isCss) { sample.textContent = t.sample.replace(/<[^>]+>/g, ''); sample.style.cssText += `;${t.css}`; sample.style.fontSize = `${Math.min(36, parseInt((/font-size:\s*(\d+)/.exec(t.css) || [0, 28])[1], 10))}px`; }
      else sample.textContent = t.sample.replace(/<[^>]+>/g, '');
      body.append(h('div', { class: 'asset' }, h('b', { text: t.name }), h('p', { text: t.description }), sample, h('textarea', { class: 'code', readOnly: true, style: { minHeight: '60px' } }, t.css), h('button', { class: 'small', text: 'Copy', onClick: () => copyText(t.css, 'Copied') })));
    }
  }

  // ---- import
  function importForm() {
    const kindSel = h('select', {}, ['music', 'sfx', 'image', 'font'].map((k) => h('option', { value: k, selected: k === (KIND_OF_TAB[S.tab] || 'music'), text: { music: 'Music', sfx: 'Sound effect', image: 'Image / icon', font: 'Font' }[k] })));
    const f = (ph) => h('input', { placeholder: ph });
    const file = h('input', { type: 'file', accept: 'audio/*,image/*,.woff2,.woff,.ttf,.otf' });
    const name = f('Name'); const tags = f('Tags (comma separated)'); const lic = f('Licence, e.g. CC0, CC BY 4.0, Pixabay Content Licence'); const src = f('Source URL'); const attr = f('Attribution / credit line'); const use = f('Allowed use, e.g. commercial OK, no redistribution');
    const fam = f('Font family (fonts only)'); const wt = h('input', { type: 'number', min: 100, max: 900, step: 100, value: 400, title: 'Font weight' });
    const rights = h('input', { type: 'checkbox' });
    const msg = h('div', { class: 'note', text: 'Import a file you are licensed to use. Its licence, source and allowed use are stored with it.' });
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
    return h('details', { open: true }, h('summary', { text: 'Import external asset' }), msg,
      h('div', { class: 'row' }, kindSel, file), h('div', { class: 'row' }, name, tags), lic, h('div', { class: 'row' }, src, attr), use,
      h('div', { class: 'row' }, fam, wt),
      h('label', { class: 'inline' }, rights, 'I confirm I have the rights to use this audio for the intended platform and for commercial use.'),
      h('div', { class: 'toolbar' }, h('span'), btn),
      h('h3', { text: 'Or import from a direct URL' }), h('div', { class: 'note', text: 'Public http(s) links to a media file only (no social sites, no private addresses). The file is downloaded once and stored locally.' }),
      h('div', { class: 'row' }, urlIn, urlKind), urlLic, h('div', { class: 'toolbar' }, h('span'), urlBtn));
  }

  function open(tab) { if (tab) S.tab = tab; host.classList.remove('hidden'); load(); }
  function close() { host.classList.add('hidden'); }
  return { open, close, setContext: (c) => { S.ctx = c; if (!host.classList.contains('hidden')) render(); }, reload: load, get isOpen() { return !host.classList.contains('hidden'); } };
}
