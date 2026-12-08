// Media acceptance suite: A05 (media matrix), A06 (audio), A08 (fonts / library / no network),
// A11 (preview vs export keyframes) and the T03 freeze / rewind mapping.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { SAMPLES, APP, assert, eq, waitJob } from './harness.mjs';
import { ffprobeJson, volumeStats, diffPng } from './lib.mjs';
import { createCompositionServer } from '../../src/composition-server.js';
import { renderStills, closeBrowser } from '../../src/renderer.js';
import { prepareRender } from '../../src/validation.js';
import { probeMedia, assertUsableVideo, countNormalizedFrames } from '../../src/ffmpeg.js';
import { loadSeedTemplate, loadSeedAssets } from '../../src/seed.js';

const INPUTS = { number: '001', hookHtml: 'Watch carefully', challengeHtml: 'Sell me this pen.' };
const tmpFile = (name) => path.join(os.tmpdir(), `ss-${process.pid}-${name}`);

export async function media({ api, server, test, state, notDone }) {
  const upVideo = async (file) => { const r = await api.upload('/api/assets', path.join(SAMPLES, file), { kind: 'video', name: file, dedupe: 'true', license: 'generated test pattern' }); assert(r.ok, `upload ${file}: ${r.error?.message}`); return r.data.meta; };
  const run = async (body) => {
    const c = await api.post('/api/jobs', body);
    assert(c.ok, `create job: ${c.error?.message}`);
    const r = await api.post(`/api/jobs/${c.data.id}/render`);
    assert(r.ok, `render: ${r.error?.message}`);
    const job = await waitJob(api, c.data.id);
    assert(job.state === 'completed', `job ${job.state}: ${job.error?.message}`);
    const dl = await api.get(`/api/jobs/${job.id}/output`, { raw: true });
    const f = tmpFile(`${job.id}.mp4`);
    fs.writeFileSync(f, dl.buffer);
    return { job, file: f, probe: ffprobeJson(f) };
  };
  const fmtOk = (probe) => { const v = probe.streams.find((s) => s.codec_type === 'video'); const a = probe.streams.find((s) => s.codec_type === 'audio'); return v.width === 1080 && v.height === 1920 && v.avg_frame_rate === '30/1' && v.codec_name === 'h264' && v.pix_fmt === 'yuv420p' && a?.codec_name === 'aac' && a.sample_rate === '48000'; };

  // ------------------------------------------------------------------ A05
  const matrix = [
    ['vertical', 'portrait.mp4', {}, (r, m) => assert(!m.validation.warnings.some((w) => w.code === 'CROP'), 'no crop warning for a 9:16 source')],
    ['landscape', 'landscape.mp4', {}, (r, m) => assert(m.validation.warnings.some((w) => w.code === 'CROP' && /cropped/.test(w.message)), `a 16:9 source is flagged as cropped: ${JSON.stringify(m.validation.warnings)}`)],
    ['VFR', 'vfr.mp4', {}, (r, m, asset) => { const expected = asset.preview.normFrames / 30 + 3; assert(Math.abs(Number(r.probe.format.duration) - expected) <= 2 / 30, `VFR duration ${r.probe.format.duration} vs ${expected.toFixed(3)} (normalised to constant 30 fps)`); }],
    ['rotated', 'rotated.mp4', {}, (r, m, asset) => { assert(asset.preview.width === 1080 && asset.preview.height === 1920 && Math.abs(asset.preview.rotation) === 90, `rotation applied: probed ${asset.preview.width}x${asset.preview.height} rot ${asset.preview.rotation}`); assert(!m.validation.warnings.some((w) => w.code === 'CROP'), 'a rotated portrait source is not flagged as cropped'); }],
    ['silent', 'silent.mp4', {}, (r) => assert(r.probe.streams.some((s) => s.codec_type === 'audio'), 'silent track present')],
    ['short clip', 'short.mp4', {}, (r, m) => assert(m.resolved.adjustments.some((a) => a.key === 'revealTime'), 'reveal clamped for a 2 s clip and reported')],
    ['long challenge text', 'short.mp4', { challenge: 'How would you respond to this really long and complicated argument about absolutely everything today?' }, (r, m) => assert([...(m.output.layoutWarnings || [])].some((x) => /runs into the video|outside the canvas/.test(x)), `layout problem flagged: ${JSON.stringify(m.output.layoutWarnings)}`)],
  ];
  for (const [label, file, extra, extraCheck] of matrix) {
    await test('A05', `renders ${label}: correct format, duration, no unintended stretch; problems flagged`, async () => {
      const asset = await upVideo(file);
      const r = await run({ templateId: 'T01', sourceAssetId: asset.id, inputs: { ...INPUTS, challengeHtml: extra.challenge || INPUTS.challengeHtml }, params: file === 'short.mp4' && !extra.challenge ? {} : { revealTime: 1 }, draft: false });
      assert(fmtOk(r.probe), 'format 1080x1920 / 30 fps / H.264 / AAC 48 kHz');
      const expectedFrames = r.job.output.frames;
      assert(Math.abs(Number(r.probe.format.duration) - expectedFrames / 30) <= 1 / 30 + 1e-3, `duration ${r.probe.format.duration} within one frame of ${(expectedFrames / 30).toFixed(3)}`);
      extraCheck(r, r.job, asset);
      fs.rmSync(r.file, { force: true });
      return `${file}: ${r.probe.streams[0].width}x${r.probe.streams[0].height}, ${expectedFrames} frames`;
    });
  }
  await test('A05', 'a template that stretches the video (object-fit: fill) is flagged at the publish check', async () => {
    const c = await api.post('/api/templates', { name: 'stretch' });
    const d = c.data.draft;
    await api.put(`/api/templates/${c.data.id}/draft`, { css: `${d.css}\n#video > * { object-fit: fill; }` });
    const chk = await api.post(`/api/templates/${c.data.id}/publish-check`);
    assert(chk.data.warnings.some((w) => /stretches the video/.test(w.message)), 'stretch warning');
    return 'flagged';
  });

  // ------------------------------------------------------------------ A06
  let musicAsset; let sfxAsset;
  await test('A06', 'upload music and SFX with licence records; trim / loop / fades / original mute / NONE / volume 0 / SFX timing; no clipping', async () => {
    musicAsset = (await api.upload('/api/assets', path.join(SAMPLES, 'music.mp3'), { kind: 'music', name: 'test music', license: 'generated sine tones, no third-party content', allowedUse: 'test only' })).data.meta;
    sfxAsset = (await api.upload('/api/assets', path.join(SAMPLES, 'sfx.wav'), { kind: 'sfx', name: 'test sfx', license: 'generated sine tone', allowedUse: 'test only' })).data.meta;
    assert(musicAsset.preview.duration > 19 && sfxAsset.preview.duration > 0.5 && musicAsset.license && musicAsset.sha256, 'probed duration + licence + hash recorded');
    const short = await upVideo('short.mp4');
    const base = { templateId: 'T01', sourceAssetId: short.id, inputs: INPUTS };
    // 1) SFX timing: original muted, no music, SFX at the reveal (1.0 s) for 0.6 s
    const a = await run({ ...base, params: { revealTime: 1, sfxId: sfxAsset.id, originalVolume: 0 }, music: 'NONE' });
    const before = volumeStats(a.file, { start: 0.1, duration: 0.8 }); const during = volumeStats(a.file, { start: 1.05, duration: 0.45 }); const after = volumeStats(a.file, { start: 1.8, duration: 1 });
    assert(before.max <= -60 && during.max > -40 && after.max <= -60, `SFX only inside 1.0..1.6 s (before ${before.max}, during ${during.max}, after ${after.max} dB)`);
    // 2) music loops (0.6 s file over a 5 s video), music volume 0, original on
    const b = await run({ ...base, params: { revealTime: 1, originalVolume: 0, musicVolume: 0.5 }, music: sfxAsset.id });
    const late = volumeStats(b.file, { start: 3.5, duration: 1 });
    assert(late.max > -45, `a 0.6 s track loops to fill the video (level at 3.5..4.5 s: ${late.max} dB)`);
    const c = await run({ ...base, params: { revealTime: 1, originalVolume: 0, musicVolume: 0 }, music: musicAsset.id });
    assert(volumeStats(c.file).max <= -60, 'music volume 0 + original muted = silence');
    // 3) original + music + NONE
    const d = await run({ ...base, params: { revealTime: 1, originalVolume: 1 }, music: 'NONE' });
    assert(volumeStats(d.file).max > -40, 'NONE keeps only the original audio');
    // 4) trim / start offset + fades through a job-only code override of getAudioEvents
    const halves = tmpFile('halves.wav');
    spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000', '-filter_complex', '[0:a]atrim=0:2[a];[1:a]atrim=0:6[b];[a][b]concat=n=2:v=0:a=1', halves]);
    const hAsset = (await api.upload('/api/assets', halves, { kind: 'music', name: 'two seconds of silence then a tone', license: 'generated' })).data.meta;
    const t01 = (await api.get('/api/templates/T01/versions/1')).data;
    const js = t01.js.replace(/p\.musicId && \{[^}]*\}/, `p.musicId && { assetId: p.musicId, start: 0, offset: 2, duration: getDuration(ctx), volume: 1, loop: false, fadeIn: 0.5, fadeOut: 0.5 }`);
    assert(js !== t01.js, 'override applied to the events line');
    const e = await run({ ...base, params: { revealTime: 1, originalVolume: 0 }, music: hAsset.id, overrides: { js } });
    const head = volumeStats(e.file, { start: 0, duration: 0.2 }); const mid = volumeStats(e.file, { start: 1, duration: 1 });
    assert(mid.max > -30 && head.max < mid.max - 6, `offset 2 s skips the silent half; 0.5 s fade-in (start ${head.max}, middle ${mid.max} dB)`);
    // 5) no clipping at full volume of everything
    const f = await run({ ...base, params: { revealTime: 1, originalVolume: 1, musicVolume: 1, sfxId: sfxAsset.id }, music: musicAsset.id });
    assert(volumeStats(f.file).max < 0, `no clipping: peak ${volumeStats(f.file).max} dB`);
    for (const x of [a, b, c, d, e, f]) fs.rmSync(x.file, { force: true });
    fs.rmSync(halves, { force: true });
    return 'SFX window, loop, vol 0, NONE, offset + fades, limiter';
  });
  notDone('A06', 'listening test for audible artefacts (human ear)', 'Needs a person: levels and timing are measured automatically, but nobody has listened to the result');

  // ------------------------------------------------------------------ A08
  await test('A08', 'font missing warning; local font import with licence record; template no longer warns once imported', async () => {
    const c = await api.post('/api/templates', { name: 'font test' });
    const d = c.data.draft;
    await api.put(`/api/templates/${c.data.id}/draft`, { css: `${d.css}\n#task{font-family:"Pacifico Test",cursive}` });
    const warnText = async () => (await api.post(`/api/templates/${c.data.id}/publish-check`)).data.warnings.map((w) => w.message).join('|');
    assert(/Font "Pacifico Test" is not in the font registry/.test(await warnText()), 'missing font is warned about');
    const fontFile = path.join(APP, 'seed', 'fonts', 'inter', 'inter-latin-400-normal.woff2');
    const noLic = await api.upload('/api/assets', fontFile, { kind: 'font', family: 'Pacifico Test', weight: 400 });
    eq(noLic.error?.code, 'LICENSE_REQUIRED', 'fonts need a licence record');
    const up = await api.upload('/api/assets', fontFile, { kind: 'font', family: 'Pacifico Test', weight: 400, license: 'SIL OFL 1.1 (test copy of Inter)', sourceUrl: 'https://fonts.google.com/specimen/Inter', attribution: 'The Inter Project Authors', allowedUse: 'commercial OK', licenseText: 'OFL text' });
    assert(up.ok && up.data.meta.sha256 && up.data.meta.license.includes('OFL') && up.data.meta.sourceUrl, 'licence, source, hash stored');
    assert(!/Pacifico Test/.test(await warnText()), 'no warning after import');
    const lib = (await api.get('/api/library')).data;
    const fonts = (await api.get('/api/library/assets?kind=font&q=Pacifico')).data.items;
    assert(fonts.some((a) => a.family === 'Pacifico Test') && lib.recipes.motion.length >= 5 && lib.recipes.motion.every((m) => m.snippet.length > 20), 'registry lists it; motion recipes carry copyable code');
    return 'warned, then clear';
  });
  await test('A08', 'no external network during render: template requests are blocked and reported; a normal render makes none', async () => {
    const c = await api.post('/api/templates', { name: 'net test' });
    const d = c.data.draft;
    await api.put(`/api/templates/${c.data.id}/draft`, { js: d.js.replace('intro.pause();', "intro.pause();\n  const probe = new Image(); probe.src = 'http://203.0.113.9/tracking.png';") });
    const chk = await api.post(`/api/templates/${c.data.id}/publish-check`);
    assert(chk.data.ok && chk.data.blockedRequests.length >= 1 && chk.data.warnings.some((w) => w.code === 'NETWORK_BLOCKED'), `blocked: ${JSON.stringify(chk.data.blockedRequests)}`);
    assert(chk.data.blockedRequests.every((b) => !/\?/.test(b)), 'blocked URLs are reported without query strings');
    // a normal render (the A10 job, or a fresh one when this suite runs on its own) must have made no blocked request
    const jobId = state.a10?.id || (await (async () => {
      const short = await upVideo('short.mp4');
      const r = await run({ templateId: 'T02', sourceAssetId: short.id, inputs: INPUTS, params: { ctaDuration: 1 } });
      fs.rmSync(r.file, { force: true });
      return r.job.id;
    })());
    const log = (await api.get(`/api/jobs/${jobId}`)).data.logs.map((l) => l.msg).join('\n');
    assert(!/blocked/.test(log), 'the normal render logged no blocked requests');
    return `${chk.data.blockedRequests.length} request blocked (${chk.data.blockedRequests[0]}), normal render clean`;
  });

  // ------------------------------------------------------------------ A11 (preview vs export keyframes)
  await test('A11', 'preview (sandboxed runner, video element) and exported frames agree at 0, reveal-1f, reveal, reveal+1f, midpoint and CTA', async () => {
    const portrait = await upVideo('portrait.mp4');
    const browser = await chromium.launch({ args: ['--force-color-profile=srgb', '--font-render-hinting=none', '--hide-scrollbars', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'] });
    try {
      const out = [];
      const body = { templateId: 'T01', version: 1, sourceAssetId: portrait.id, inputs: { number: '027', hookHtml: 'What would <span style="color:#ffda45">you</span> say?', challengeHtml: 'Sell me this pen.' }, params: { revealTime: 5 } };
      const sess = (await api.post('/api/preview', { ...body, useOriginal: true })).data;
      assert(sess.valid && sess.url, 'preview session');
      const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
      await page.goto(sess.url);
      await page.evaluate(() => window.__runner.ready);
      const times = [['opening', 0], ['reveal-1f', 149 / 30], ['reveal', 150 / 30], ['reveal+1f', 151 / 30], ['midpoint', 9], ['CTA', 13.5]];
      for (const [name, t] of times) {
        await page.evaluate(async (tt) => {
          postMessage({ type: 'seek', t: tt, playing: false }, '*');
          await new Promise((r) => setTimeout(r, 80));
          const v = document.getElementById('source-frame');
          if (v.seeking || v.readyState < 2) await new Promise((r) => { v.addEventListener('seeked', r, { once: true }); setTimeout(r, 3000); });
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, t);
        const preview = await page.screenshot({ clip: { x: 0, y: 0, width: 1080, height: 1920 } });
        const exact = (await api.post('/api/preview/frame', { ...body, t }, { raw: true })).buffer;
        const full = diffPng(preview, exact);
        out.push({ name, t, mean: full.mean });
        if (name === 'midpoint') {
          // the text area above the video is pure template rendering: it must match almost exactly
          const crop = (buf) => { const { PNG } = require_png(); const p = PNG.sync.read(buf); const o = new PNG({ width: 1080, height: 300 }); PNG.bitblt(p, o, 0, 0, 1080, 300, 0, 0); return PNG.sync.write(o); };
          const textDiff = diffPng(crop(preview), crop(exact));
          out.at(-1).text = textDiff.mean;
          assert(textDiff.mean < 1.5, `${name}: text area differs (mean ${textDiff.mean.toFixed(2)})`);
        }
        assert(full.mean < 12, `${name}: preview and export differ too much (mean abs diff ${full.mean.toFixed(2)} / 255)`);
      }
      return out.map((o) => `${o.name} ${o.mean.toFixed(1)}${o.text !== undefined ? `/txt ${o.text.toFixed(2)}` : ''}`).join(', ');
    } finally { await browser.close(); }
  });

  // ------------------------------------------------------------------ T03 (Phase 6)
  await test('P6-T03', 'T03 freeze / rewind: source frame mapping is exact (freeze holds, rewind runs backwards, replay resumes), validated by the engine', async () => {
    const comp = createCompositionServer({ port: 0 });
    await comp.listen();
    try {
      const template = await loadSeedTemplate('T03');
      const assets = await loadSeedAssets();
      const file = path.join(SAMPLES, 'short.mp4');
      const meta = assertUsableVideo(await probeMedia(file));
      const normFrames = await countNormalizedFrames(file, meta);
      const prep = await prepareRender({ template, inputs: { number: '480', hookHtml: 'Hook', challengeHtml: 'Challenge?' }, layers: [], sourceMeta: meta, knownFonts: ['Inter', 'Anton'] });
      assert(prep.ok, JSON.stringify(prep.errors));
      const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-t03-'));
      // short.mp4: 2 s -> freezeAt clamps to 1.5 s; freeze 1.5..2.5(+1 intro)..3.5; rewind 3.5..4.5 back 1 s; replay 4.5..6.0; CTA 6.0..9.0
      const times = [1.4, 2.0, 3.0, 3.5, 4.0, 4.5, 5.5, 6.5];
      const r = await renderStills({ template, config: prep.config, inputs: prep.inputs, params: prep.params, source: { path: file, meta, normFrames }, assets, comp, stills: times.map((t, i) => ({ name: `s${i}`, t })), workDir: work });
      const idx = r.stills.map((s) => s.sourceFrame);
      const expect = [42, 45, 45, 45, 30, 15, 45, 59];
      assert(JSON.stringify(idx) === JSON.stringify(expect), `source frames at ${times.join(', ')} s: expected ${expect}, got ${idx}`);
      assert(r.info.hasSourceSegments && Math.abs(r.info.duration - 9) < 1e-6, `duration ${r.info.duration}`);
      assert(r.info.segments.map((s) => s.audio).join() === 'play,mute,mute,play', 'audio plan: play / mute / mute / play');
      fs.rmSync(work, { recursive: true, force: true });
      return `frames ${idx.join(' ')}`;
    } finally { await comp.close(); await closeBrowser(); }
  });
  await test('P6-T03', 'T03 renders end to end: original audio plays only in the normal-speed segments; CTA, music and SFX work', async () => {
    const short = await upVideo('short.mp4');
    const r = await run({ templateId: 'T03', sourceAssetId: short.id, inputs: { number: '480', hookHtml: 'This iconic moment', challengeHtml: 'How would you <span style="color:#ffda45">commentate</span> this move?' }, draft: false });
    assert(fmtOk(r.probe), 'format');
    assert(Math.abs(Number(r.probe.format.duration) - 9) <= 1 / 30 + 1e-3, `duration ${r.probe.format.duration} (1.5 + 1 + 1 + 1 + 1.5 + 3 s)`);
    const win = (s, d) => volumeStats(r.file, { start: s, duration: d }).max;
    const play1 = win(0.2, 1.1); const freeze = win(1.7, 1.6); const rewind = win(3.6, 0.8); const replay = win(4.7, 1.1); const cta = win(6.2, 2.5);
    assert(play1 > -40 && replay > -40, `original audio plays in segment 1 (${play1} dB) and in the replay (${replay} dB)`);
    assert(freeze <= -60 && rewind <= -60, `muted during the freeze (${freeze} dB) and the rewind (${rewind} dB)`);
    assert(cta <= -60, `silent during the CTA (${cta} dB)`);
    assert(r.job.output.layoutWarnings.every((m) => !/runs into the video/.test(m)), `no layout problems for the default text: ${JSON.stringify(r.job.output.layoutWarnings)}`);
    fs.copyFileSync(r.file, path.join(server.root, 't03-sample.mp4'));
    fs.rmSync(r.file, { force: true });
    return `segments audible ${play1}/${replay} dB, silent ${freeze}/${rewind}/${cta} dB`;
  });
}

// pngjs is a dev dependency used only by the test tooling
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
function require_png() { return req('pngjs'); }
