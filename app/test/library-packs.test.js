// The shared library at scale: font matching, the asset index, pack imports (zip, fonts, animations, Commons), levelling.
// Network access is replaced by a stub (`deps.download`), so these tests run offline; ffmpeg is needed for the audio cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PNG } from 'pngjs';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-lib-'));
process.env.STUDIO_DATA_DIR = DATA; // before the modules read their directories
const { DIRS, BIN } = await import('../src/config.js');
const lib = await import('../src/library.js');
const packs = await import('../src/packs.js');
const { fontUseMatcher } = await import('../src/font-use.js');
const { validateMotion, parseAnimateCss } = await import('../src/motion.js');
const { computeGainDb } = await import('../src/ffmpeg.js');
const { listZip, extractZipEntry } = await import('../src/unzip.js');
const { writeZip } = await import('../src/zip.js');
const { resolveAudioEvents } = await import('../src/renderer.js');
const { coerceValue, validateConfig } = await import('../shared/params.js');

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

const png = (shade = 200) => { const p = new PNG({ width: 4, height: 4 }); p.data.fill(shade); return PNG.sync.write(p); };
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
async function makeZip(name, entries) {
  const file = path.join(DATA, name);
  const out = fs.createWriteStream(file);
  await writeZip(out, entries.map(([n, data]) => ({ name: n, data: Buffer.from(data) })));
  await new Promise((r) => out.end(r));
  return file;
}
const stubDownload = (routes) => async (url, dest) => {
  const hit = Object.entries(routes).find(([k]) => url.includes(k));
  if (!hit) throw new Error(`unexpected download ${url}`);
  const v = typeof hit[1] === 'function' ? hit[1](url) : hit[1];
  fs.writeFileSync(dest, v);
  return { bytes: Buffer.byteLength(v), contentType: '', finalUrl: url };
};

// ---------------------------------------------------------------- fonts used by a template
test('font matching is by whole word, so a big library does not drag fonts in by accident', () => {
  const tpl = { css: ".a{font-family:'Anton',sans-serif} .b{font-family:Space Grotesk}", html: '<p>An international explorations team</p>', js: '' };
  const used = fontUseMatcher(tpl, { fonts: [] }, {});
  assert.ok(used('Anton') && used('Space Grotesk'));
  assert.ok(!used('Inter'), '"international" must not match Inter');
  assert.ok(!used('Lora'), '"explorations" must not match Lora');
  assert.ok(fontUseMatcher(tpl, { fonts: ['Inter'] }, {})('inter'), 'config.fonts counts');
  assert.ok(fontUseMatcher(tpl, {}, { headlineFont: 'Oswald' })('Oswald'), 'a font parameter counts');
});

// ---------------------------------------------------------------- zip reader
test('unzip lists and extracts entries and refuses a damaged archive', async () => {
  const z = await makeZip('t.zip', [['a/one.txt', 'hello'], ['__MACOSX/x', 'junk'], ['two.txt', 'world']]);
  const entries = await listZip(z);
  assert.deepEqual(entries.map((e) => e.name), ['a/one.txt', 'two.txt']);
  const dest = path.join(DATA, 'one.txt');
  await extractZipEntry(z, entries[0], dest);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'hello');
  const bad = path.join(DATA, 'bad.zip');
  fs.writeFileSync(bad, Buffer.alloc(100, 7));
  await assert.rejects(listZip(bad), { code: 'BAD_ZIP' });
});

// ---------------------------------------------------------------- motion presets
test('validateMotion accepts plain keyframes and rejects anything that is not animation data', () => {
  const good = { keyframes: [{ offset: 0, opacity: '0' }, { offset: 1, opacity: '1', transform: 'scale(1)' }], options: { duration: 800, easing: 'ease-out' } };
  assert.ok(validateMotion(JSON.stringify(good)).preset);
  const err = (o) => validateMotion(JSON.stringify(o)).error;
  assert.match(err({ ...good, keyframes: [{ opacity: 0 }] }), /2 to 40/);
  assert.match(err({ ...good, keyframes: [{ background: 'url(http://x)' }, { opacity: 1 }] }), /not an allowed/);
  assert.match(err({ ...good, keyframes: [{ backgroundColor: 'url(http://evil/x.png)' }, { opacity: 1 }] }), /not allowed/);
  assert.match(err({ ...good, keyframes: [{ opacity: '1; x:y' }, { opacity: 1 }] }), /not allowed/);
  assert.match(err({ ...good, options: { duration: 5 } }), /duration/);
  assert.match(validateMotion('nope').error, /JSON/);
});

const ANIMATE = `
:root { --animate-duration: 1s; }
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
.animate__fadeIn { -webkit-animation-name: fadeIn; animation-name: fadeIn; }
@keyframes bounceOutDown {
  20% { -webkit-transform: translate3d(0, 10px, 0) scaleY(0.985); transform: translate3d(0, 10px, 0) scaleY(0.985); }
  40%, 45% { opacity: 1; transform: translate3d(0, -20px, 0) scaleY(0.9); }
  to { opacity: 0; transform: translate3d(0, 2000px, 0) scaleY(3); }
}
.animate__bounceOutDown { animation-duration: calc(1s * 0.75); animation-duration: calc(var(--animate-duration) * 0.75); animation-name: bounceOutDown; transform-origin: center bottom; }
@keyframes lonely { from { opacity: 0 } }
.animate__lonely { animation-name: lonely; }
`;
test('parseAnimateCss turns keyframes into Web Animations presets with duration, origin and grouping', () => {
  const ps = parseAnimateCss(ANIMATE);
  assert.deepEqual(ps.map((p) => p.name), ['fadeIn', 'bounceOutDown'], 'a one-frame animation is skipped');
  const out = ps.find((p) => p.name === 'bounceOutDown');
  assert.equal(out.options.duration, 750);
  assert.equal(out.transformOrigin, 'center bottom');
  assert.deepEqual([out.direction, out.family], ['out', 'bounce']);
  assert.deepEqual(out.keyframes.map((k) => k.offset), [0.2, 0.4, 0.45, 1]);
  assert.ok(!('-webkit-transform' in out.keyframes[0]));
  assert.ok(ps.every((p) => validateMotion(JSON.stringify({ keyframes: p.keyframes, options: p.options })).preset));
});

// ---------------------------------------------------------------- levelling and mixing
test('computeGainDb levels music by loudness and effects by peak, never into clipping', () => {
  assert.equal(computeGainDb('music', { lufs: -20, peakDb: -9 }), 6);
  assert.equal(computeGainDb('music', { lufs: -20, peakDb: -3 }), 2, 'limited by the -1 dBFS headroom');
  assert.equal(computeGainDb('sfx', { lufs: null, peakDb: -10 }), 7);
  assert.equal(computeGainDb('sfx', { lufs: -30, peakDb: -50 }), 12, 'boost is capped');
  assert.equal(computeGainDb('music', { lufs: -2, peakDb: -0.2 }), -12);
  assert.equal(computeGainDb('sfx', null), 0);
});
test('the mixer applies an asset\'s gain on top of the template volume', () => {
  const { events } = resolveAudioEvents([{ assetId: 'a', volume: 0.5 }, { assetId: 'b', volume: 0.5 }], { assets: { a: { kind: 'sfx', path: 'a.wav', gainDb: 6 }, b: { kind: 'sfx', path: 'b.wav' } }, total: 10 });
  assert.ok(Math.abs(events[0].volume - 0.5 * 10 ** 0.3) < 1e-9);
  assert.equal(events[1].volume, 0.5);
});

// ---------------------------------------------------------------- parameters
test('font and motion parameters validate', () => {
  assert.ok(coerceValue({ type: 'font' }, ' DM Sans ').ok);
  assert.ok(!coerceValue({ type: 'font' }, 'x"; color:red').ok);
  const cfg = { schemaVersion: 1, name: 'T', defaults: { headFont: 'Inter', hookMotion: 'anim-fade-in' }, editableParameters: [{ key: 'headFont', label: 'Headline font', type: 'font' }, { key: 'hookMotion', label: 'Hook entrance', type: 'asset', assetKind: 'motion' }] };
  const v = validateConfig(cfg);
  assert.ok(v.ok, JSON.stringify(v.errors));
});

// ---------------------------------------------------------------- packs
test('every pack file in seed/packs is valid and names an approved or confirmable licence', async () => {
  const defs = await packs.loadPackDefs();
  assert.ok(defs.length >= 20);
  assert.equal(new Set(defs.map((d) => d.id)).size, defs.length, 'pack ids are unique');
  assert.equal(new Set(defs.filter((d) => d.idPrefix).map((d) => d.idPrefix)).size, defs.filter((d) => d.idPrefix).length, 'id prefixes are unique');
  for (const d of defs.filter((x) => x.source.type === 'url-zip')) assert.ok(d.licenseCheck, `${d.id}: a downloaded pack re-checks its licence on the source page`);
  assert.throws(() => packs.validatePackDef({ schemaVersion: 1, id: 'x1', group: 'sfx', kind: 'music', name: 'n', source: { type: 'manual-zip' }, license: { id: 'CC0-1.0' }, idPrefix: 'x1' }), /kind must be/);
});
test('Wikimedia licence names map to our ids, and share-alike is not auto-approved', () => {
  assert.equal(packs.commonsLicenseId('CC0'), 'CC0-1.0');
  assert.equal(packs.commonsLicenseId('Public domain'), 'PD');
  assert.equal(packs.commonsLicenseId('CC BY 4.0'), 'CC-BY-4.0');
  assert.equal(packs.commonsLicenseId('CC BY 2.5'), 'CC-BY-2.5');
  assert.equal(packs.commonsLicenseId('CC BY-SA 4.0'), 'CC-BY-SA-4.0');
  assert.ok(!packs.isApproved('CC-BY-SA-4.0') && !packs.isApproved('CC-BY-NC-4.0') && packs.isApproved('mit') && packs.isApproved('CC-BY-4.0'));
});
test('file naming helpers: shared prefixes, one format per sound, tags', () => {
  assert.deepEqual(packs.stripSharedPrefix(['sfx100_air_01', 'sfx100_air_02', 'sfx100_door_01']), ['air_01', 'air_02', 'door_01']);
  assert.deepEqual(packs.stripSharedPrefix(['a', 'b']), ['a', 'b']);
  const picked = packs.preferOneFormat([{ name: 'x/hit.wav' }, { name: 'x/hit.ogg' }, { name: 'x/zap.wav' }]);
  assert.deepEqual(picked.map((c) => c.name).sort(), ['x/hit.ogg', 'x/zap.wav']);
  assert.deepEqual(packs.deriveTags('Audio/Impact/metal-hit_01.ogg', { idPrefix: 'x', tags: ['cc0'] }), ['cc0', 'impact', 'metal', 'hit']);
});

test('a custom collection imports from a ZIP: licence chosen, unsafe SVG rejected, duplicates and re-runs add nothing', async () => {
  const z = await makeZip('illus.zip', [['set/Big Circle.svg', svg], ['set/script.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], ['set/photo.png', png()], ['set/copy-of-circle.svg', svg], ['set/readme.txt', 'x']]);
  await assert.rejects(packs.importPack('custom-illustrations', { from: z }), { code: 'LICENSE_REQUIRED' });
  const rep = await packs.importPack('custom-illustrations', { from: z, licenseId: 'CC0-1.0' });
  assert.equal(rep.added, 2, JSON.stringify(rep));
  assert.equal(rep.duplicates, 1, 'the same bytes under another name');
  assert.deepEqual(rep.rejected.map((r) => r.name), ['set/script.svg']);
  assert.match(rep.rejected[0].reason, /scripts?/i);
  const items = (await lib.searchAssets({ kind: 'image', pack: 'custom-illustrations' })).items;
  assert.deepEqual(items.map((a) => a.id).sort(), ['illus-big-circle', 'illus-photo']);
  assert.equal(items[0].licenseId, 'CC0-1.0');
  const again = await packs.importPack('custom-illustrations', { from: z, licenseId: 'CC0-1.0' });
  assert.equal(again.added, 0);
  assert.equal(again.existing, 2);
  const dry = await packs.importPack('custom-illustrations', { from: z, licenseId: 'CC0-1.0', dryRun: true });
  assert.equal(dry.wouldImport, 4 - 0, 'a dry run plans every matching file and writes nothing');
  await assert.rejects(packs.importPack('custom-illustrations', { from: z, licenseId: 'CC-BY-4.0' }), { code: 'ATTRIBUTION_REQUIRED' });
  await assert.rejects(packs.importPack('custom-illustrations', { from: z, licenseId: 'GPL-3.0' }), { code: 'LICENSE_REQUIRED' });
});

test('audio from a pack is measured and levelled; names lose their shared prefix', { skip: spawnSync(BIN.ffmpeg, ['-version']).status !== 0 }, async () => {
  const wav = path.join(DATA, 'tone.wav');
  spawnSync(BIN.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-af', 'volume=0.2', wav]);
  const data = fs.readFileSync(wav);
  const z = await makeZip('sfx.zip', [['zing_a_01.wav', data], ['zing_a_02.wav', Buffer.concat([data, Buffer.alloc(2)])], ['zing_b_01.wav', Buffer.concat([data, Buffer.alloc(4)])]]);
  const rep = await packs.importPack('kenney-ui-audio', { from: z, skipLicenseCheck: true });
  assert.equal(rep.added + rep.duplicates + rep.rejected.length, 3, JSON.stringify(rep));
  const a = (await lib.listAssets({ kind: 'sfx', pack: 'kenney-ui-audio' }))[0];
  assert.ok(a, JSON.stringify(rep));
  assert.match(a.id, /^sfx-kenney-ui-(a|b)-/);
  assert.ok(Number.isFinite(a.gainDb) && a.gainDb > 0, `a quiet tone is lifted (gainDb ${a.gainDb})`);
  assert.ok(a.loudness.peakDb < -10);
});

test('a licence page that no longer says CC0 stops the import', async () => {
  const deps = { download: stubDownload({ 'opengameart.org/content': '<html>License(s): CC-BY 3.0</html>' }) };
  await assert.rejects(packs.importPack('oga-sfx-100', { deps }), { code: 'LICENSE_CHANGED' });
  const down = { download: async () => { throw new Error('offline'); } };
  await assert.rejects(packs.importPack('oga-sfx-100', { deps: down }), { code: 'LICENSE_CHECK_FAILED' });
});
test('a licence that is not pre-approved needs confirmation', async () => {
  await assert.rejects(packs.importPack('animate-css'), { code: 'LICENSE_ACK_REQUIRED' });
  await assert.rejects(packs.importPack('wyzowl-sfx-kit', { skipLicenseCheck: true }), { code: 'LICENSE_ACK_REQUIRED' });
});

test('Animate.css presets import as motion assets with their licence text', async () => {
  const deps = { download: stubDownload({ 'animate.css@4.1.1/animate.css': ANIMATE, 'animate.css@4.1.1/LICENSE': 'Hippocratic License text' }) };
  const rep = await packs.importPack('animate-css', { acknowledge: true, deps });
  assert.equal(rep.added, 2);
  const a = await lib.getAsset('anim-fade-in');
  assert.equal(a.kind, 'motion');
  assert.ok(a.preview.motion.keyframes.length === 2 && a.attributionRequired && a.pack === 'animate-css');
  assert.equal(fs.readFileSync(path.join(DIRS.assets, 'anim-fade-in', 'LICENSE.txt'), 'utf8'), 'Hippocratic License text');
  assert.ok((await lib.getAsset('anim-bounce-out-down')).preview.motion.transformOrigin === 'center bottom');
  await assert.rejects(lib.createAsset(path.join(DATA, 'one.txt'), { originalName: 'x.json', kind: 'motion', license: 'x' }), { code: 'INVALID_MOTION' });
});

test('catalogue fonts import regular and bold with licence text; the search shows what is installed', async () => {
  const woff2 = fs.readFileSync(path.join(DIRS.seed, 'fonts', 'inter', 'inter-latin-400-normal.woff2'));
  const deps = { download: stubDownload({
    'api.fontsource.org/v1/fonts?subsets=latin': JSON.stringify([{ id: 'zing', family: 'Zing', category: 'display', weights: [400, 700], styles: ['normal'], license: 'OFL-1.1', type: 'google', defSubset: 'latin' }, { id: 'weird', family: 'Weird', category: 'serif', weights: [400], styles: ['normal'], license: 'Proprietary', type: 'other' }]),
    'api.fontsource.org/v1/fonts/zing': JSON.stringify({ defSubset: 'latin', variants: { 400: { normal: { latin: { url: { woff2: 'https://cdn.jsdelivr.net/z400.woff2' } } } }, 700: { normal: { latin: { url: { woff2: 'https://cdn.jsdelivr.net/z700.woff2' } } } } } }),
    '@fontsource/zing/LICENSE': 'Copyright 2020 The Zing Authors\nThis Font Software is licensed under the SIL Open Font License',
    'z400.woff2': woff2, 'z700.woff2': Buffer.concat([woff2, Buffer.alloc(3)]),
  }) };
  const rep = await packs.importFontFamilies(['zing', 'weird', 'missing'], { deps });
  assert.equal(rep.added, 2, JSON.stringify(rep));
  assert.equal(rep.rejected.length, 2);
  const f = await lib.getAsset('font-zing-700');
  assert.deepEqual([f.family, f.weight, f.licenseId], ['Zing', 700, 'OFL-1.1']);
  assert.match(f.attribution, /Copyright 2020 The Zing Authors/);
  const s = await packs.searchFontCatalog({ q: 'zing', deps });
  assert.ok(s.items[0].installed);
  assert.deepEqual((await lib.fontCatalogue()).find((c) => c.family === 'Zing').weights, [400, 700]);
  assert.equal((await packs.importFontFamilies(['zing'], { deps })).existing, 2);
});

test('Commons search flags what can be used; import trusts the server\'s own lookup and stores the credit line', async () => {
  const page = (id, title, lic, extra = {}) => ({ pageid: id, title, index: id, imageinfo: [{ url: `https://upload.wikimedia.org/${id}.png`, thumburl: `https://thumb.wikimedia.org/${id}.png`, descriptionurl: `https://commons.wikimedia.org/wiki/${title}`, width: 800, height: 600, size: 1000, mime: 'image/png', extmetadata: { LicenseShortName: { value: lic }, Artist: { value: '<a href="x">Jane Doe</a>' }, ObjectName: { value: title.slice(5, -4) }, ...extra } }] });
  const api = JSON.stringify({ query: { pages: [page(1, 'File:Cat.png', 'CC BY 4.0'), page(2, 'File:Dog.png', 'CC BY-SA 4.0'), page(3, 'File:Owl.png', 'CC0')] } });
  const deps = { download: stubDownload({ 'commons.wikimedia.org/w/api.php': api, 'upload.wikimedia.org/1.png': png(10), 'upload.wikimedia.org/3.png': png(20) }) };
  const s = await packs.searchCommons({ q: 'cat', deps });
  assert.deepEqual(s.items.map((i) => [i.licenseId, i.usable]), [['CC-BY-4.0', true], ['CC-BY-SA-4.0', false], ['CC0-1.0', true]]);
  assert.equal(s.items[0].artist, 'Jane Doe');
  const rep = await packs.importCommons(['File:Cat.png', 'File:Dog.png', 'File:Owl.png'], { deps });
  assert.equal(rep.added, 2, JSON.stringify(rep));
  assert.equal(rep.rejected.length, 1);
  const cat = await lib.getAsset('commons-1');
  assert.equal(cat.attributionRequired, true);
  assert.match(cat.attribution, /Jane Doe \/ Wikimedia Commons \(CC BY 4\.0\)/);
  assert.equal((await lib.getAsset('commons-3')).attributionRequired, false);
  assert.deepEqual(await packs.creditsFor(['commons-1', 'commons-3']), [`Cat: ${cat.attribution} · CC BY 4.0 · https://commons.wikimedia.org/wiki/File:Cat.png`]);
});

// ---------------------------------------------------------------- the index
test('search pages, filters by pack, and sees assets added by another process', async () => {
  const before = (await lib.searchAssets({ kind: 'image' })).total;
  const dir = path.join(DIRS.assets, 'late-arrival');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'content.png'), png());
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id: 'late-arrival', kind: 'image', name: 'Zzz late arrival', tags: ['late'], sha256: 'f'.repeat(64), size: 1, createdAt: new Date().toISOString() }));
  const all = await lib.searchAssets({ kind: 'image', limit: 2 });
  assert.equal(all.total, before + 1);
  assert.equal(all.items.length, 2);
  assert.equal((await lib.searchAssets({ kind: 'image', limit: 2, offset: 2 })).items[0].id !== all.items[0].id, true);
  assert.ok(all.packs.some((p) => p.id === 'custom-illustrations'));
  assert.deepEqual((await lib.searchAssets({ kind: 'image', q: 'LATE' })).items.map((a) => a.id), ['late-arrival']);
  assert.ok((await lib.libraryCounts()).motion >= 2);
});
