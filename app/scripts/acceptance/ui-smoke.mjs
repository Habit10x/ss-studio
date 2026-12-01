// UI smoke test: drives the real Studio UI in Chromium, fails on any console error / CSP violation / failed
// request, and saves screenshots to the directory given as --shots=<dir> (default: temp).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { startServer, sleep } from './harness.mjs';

const shots = process.argv.find((a) => a.startsWith('--shots='))?.slice(8) || path.join(os.tmpdir(), 'ss-ui-shots');
fs.mkdirSync(shots, { recursive: true });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-ui-'));
const server = await startServer({ dir: root, port: 3110, compPort: 3111 });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 1100 } });
await page.addInitScript(() => { try { localStorage.setItem('ss_person', ''); } catch { /* sandboxed */ } });
const problems = [];
page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/favicon/.test(m.text())) problems.push(`[console.${m.type()}] ${m.text()}`); });
page.on('pageerror', (e) => problems.push(`[pageerror] ${e.message}`));
// Closing a video modal makes Chromium abort the media request that is still streaming: not an app error.
page.on('requestfailed', (r) => { if (r.failure()?.errorText === 'net::ERR_ABORTED' && /\/output\?inline=1$/.test(r.url())) return; problems.push(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`); });
page.on('response', (r) => { if (r.status() >= 400 && !/favicon/.test(r.url())) problems.push(`[http ${r.status()}] ${r.url()}`); });
const shot = (n) => page.screenshot({ path: path.join(shots, `${n}.png`) });

try {
  await page.goto(server.base);
  await page.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 15000 });
  const items = await page.locator('.ws:not(.hidden) #tplList .item').count();
  check('Template Studio lists the starter templates', items >= 2, `${items} templates`);
  await page.locator('.ws:not(.hidden) #tplList .item', { hasText: 'T01' }).click();
  await page.waitForSelector('.ws:not(.hidden) textarea.code', { timeout: 10000 });
  check('published template opens read-only', await page.locator('.ws:not(.hidden) textarea.code').getAttribute('readonly') !== null);
  // preview iframe comes up and the runner reports ready (placeholder hides)
  await page.waitForFunction(() => document.querySelector('.ws:not(.hidden) .preview iframe')?.getAttribute('src')?.includes('/runner.html'), null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('.ws:not(.hidden) .preview .ph')?.classList.contains('hidden'), null, { timeout: 20000 });
  await sleep(1500);
  await page.locator('.ws:not(.hidden) button', { hasText: 'Reveal' }).first().click().catch(() => {});
  await sleep(1500);
  const fr = page.frameLocator('.ws:not(.hidden) .preview iframe');
  const stageText = await fr.locator('#stage').innerText({ timeout: 10000 }).catch((e) => `ERR ${e.message}`);
  check('sandboxed preview renders the template (stage has text)', /CHALLENGE/.test(stageText), stageText.replace(/\n/g, ' | ').slice(0, 90));
  await shot('01-template-studio');

  // exact frame
  await page.locator('.ws:not(.hidden) button', { hasText: 'Exact frame' }).click();
  await page.waitForSelector('.modal img', { timeout: 30000 });
  check('"Exact frame" renders the real export frame', (await page.locator('.modal img').getAttribute('src')).startsWith('blob:'));
  await shot('02-exact-frame');
  await page.locator('.modal button', { hasText: 'Close' }).click();

  // edit as draft + autosave
  await page.locator('.ws:not(.hidden) button', { hasText: 'Edit as a new draft' }).click();
  await page.waitForFunction(() => !document.querySelector('textarea.code')?.hasAttribute('readonly'), null, { timeout: 10000 });
  await page.locator('.ws:not(.hidden) textarea.code').fill('/* ui smoke edit */\n' + (await page.locator('.ws:not(.hidden) textarea.code').inputValue()));
  await page.locator('.ws:not(.hidden) button', { hasText: 'HTML' }).click();
  await sleep(1600);
  check('draft autosaves', /Draft saved/.test(await page.locator('.ws:not(.hidden) #status').innerText()));
  await page.locator('.ws:not(.hidden) button', { hasText: 'Render sample clip' }).click();
  await page.waitForSelector('.modal video', { timeout: 120000 });
  check('"Render sample clip" renders the draft to a playable low-resolution MP4', (await page.locator('.modal video').getAttribute('src')).includes('/output?inline=1'));
  await page.locator('.modal button', { hasText: 'Close' }).click();
  await shot('03-draft-editing');

  // Video Studio
  await page.locator('#navV').click();
  await page.waitForSelector('.ws:not(.hidden) .ctl', { timeout: 15000 });
  const controls = await page.locator('.ws:not(.hidden) .ctl').count();
  check('Video Studio generates controls from the config', controls >= 8, `${controls} controls (select, color, number...)`);
  check('no animation / font picker in the production form', (await page.locator('.ws:not(.hidden) .ctl label', { hasText: /animation|font/i }).count()) === 0);
  const shrink = page.locator('.ws:not(.hidden) .ctl', { hasText: 'Video shrink' });
  await shrink.locator('input[type=number]').fill('15');
  await shrink.locator('input[type=number]').dispatchEvent('change');
  await sleep(900);
  const eff = await page.locator('.ws:not(.hidden) table').first().innerText();
  check('effective settings show the changed value and its source', /Video shrink\s+15\s+your setting/.test(eff.replace(/\t/g, ' ')), eff.split('\n').find((l) => /shrink/i.test(l)));
  await shrink.locator('button', { hasText: 'Reset' }).click();
  check('per-setting reset restores the default', (await shrink.locator('input[type=number]').inputValue()) === '20');
  await shrink.locator('input[type=number]').fill('99');
  await shrink.locator('input[type=number]').dispatchEvent('change');
  check('out-of-range value is refused with a message', /<=\s*45/.test(await shrink.innerText()));
  await shrink.locator('input[type=number]').fill('20'); await shrink.locator('input[type=number]').dispatchEvent('change');
  await shot('04-video-studio');

  // bulk tab
  await page.locator('.ws:not(.hidden) button', { hasText: 'Bulk CSV / XLSX' }).click();
  await page.waitForSelector('.ws:not(.hidden) input[type=file][accept*=csv]', { timeout: 5000 });
  const csvPath = path.join(root, 'rows.csv');
  fs.writeFileSync(csvPath, 'template_id,template_version,challenge_number,video_url,hook_html,challenge_html,music_id,params.revealTime\nT01,1,001,inputs/short.mp4,Hi,Row one,NONE,0.5\nT02,1,002,inputs/nope.mp4,,Row two,,\n');
  await page.locator('.ws:not(.hidden) input[type=file][accept*=csv]').setInputFiles(csvPath);
  const tv = Date.now();
  await page.locator('.ws:not(.hidden) button', { hasText: 'Validate rows' }).click();
  await page.waitForSelector('.ws:not(.hidden) .bulk-table tbody tr', { timeout: 60000 });
  console.log(`      (bulk validation took ${((Date.now() - tv) / 1000).toFixed(1)}s)`);
  const rows = await page.locator('.ws:not(.hidden) .bulk-table tbody tr').count();
  const bodyText = await page.locator('.ws:not(.hidden) .bulk-table tbody').innerText();
  const invalidLines = bodyText.split(/\r?\n/).filter((l) => /nope\.mp4|short\.mp4/.test(l));
  check('bulk validation: inputs/short.mp4 is found (ready), inputs/nope.mp4 is reported missing', rows === 2 && /ready/.test(bodyText) && /invalid/.test(bodyText) && /nope\.mp4" was not found in the inputs folder/.test(bodyText) && !invalidLines.some((l) => /short\.mp4.*not found/.test(l)), `${rows} rows`);
  await shot('05-bulk');

  // library
  await page.locator('#libBtn').click();
  await page.waitForSelector('#libraryHost:not(.hidden) .asset', { timeout: 10000 });
  const motion = await page.locator('#libraryHost .asset').count();
  check('library Motion tab shows curated recipes with code snippets', motion >= 5, `${motion} recipes`);
  await page.locator('#libraryHost .tabs button', { hasText: 'Fonts' }).click();
  await page.waitForSelector('#libraryHost .fprev', { timeout: 5000 });
  await page.waitForFunction(() => document.fonts.check('26px "lib-font-inter-400"'), null, { timeout: 8000 }).catch(() => {});
  check('library Fonts tab previews the imported fonts with their licence', (await page.locator('#libraryHost .fprev').count()) >= 9 && /SIL Open Font License/.test(await page.locator('#libraryHost').innerText()));
  await shot('06-library-fonts');
  await page.locator('#libraryHost .tabs button', { hasText: 'Music' }).click();
  check('library Music tab warns about platform / commercial licensing', /commercial use/.test(await page.locator('#libraryHost').innerText()));
  await page.locator('#libraryHost .tabs button', { hasText: 'Images' }).click();
  check('library Images tab lists the Lucide icons', (await page.locator('#libraryHost .thumb').count()) >= 5);
  await shot('07-library-images');
} catch (e) {
  check('UI smoke test ran to the end', false, e.message.split('\n')[0]);
  await shot('error').catch(() => {});
}
check('no console errors, CSP violations or failed requests', problems.length === 0, problems.slice(0, 6).join(' || '));
await browser.close();
await server.stop();
console.log(`\nscreenshots in ${shots}`);
const failed = results.filter((r) => !r.ok).length;
fs.mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('./results/ui-smoke.json', import.meta.url), JSON.stringify({ at: new Date().toISOString(), results: results.map((r) => ({ id: 'UI', name: r.name, status: r.ok ? 'pass' : 'fail', detail: r.detail })) }, null, 2));
console.log(`${results.length - failed}/${results.length} UI checks passed`);
if (!failed) fs.rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
