// Auth / hosting suite: the optional login, session cookies, brute-force limit, hosted (public hostname)
// configuration, and the safeguards that refuse an unsafe configuration at startup.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { APP, startServer, assert, eq, sleep } from './harness.mjs';

const PASSWORD = 'correct horse 42';

function raw({ port, method = 'GET', path: p = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const json = (r) => { try { return JSON.parse(r.text); } catch { return null; } };
const cookieOf = (r) => (r.headers['set-cookie'] || []).find((c) => c.startsWith('ss_session=')) || '';
const cookieValue = (c) => c.split(';')[0];

export async function auth({ test, notDone }) {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-auth1-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-auth2-'));
  const s1 = await startServer({ dir: dir1, port: 3130, compPort: 3131, env: { STUDIO_PASSWORD: PASSWORD } });
  const login = (pw, extra = {}, port = 3130) => raw({ port, method: 'POST', path: '/api/auth/login', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify({ password: pw }) });
  let session = '';
  try {
    await test('AUTH', 'with a password set, the UI, every API route and the shared code require a session; only the login page, /healthz and auth endpoints are open', async () => {
      const r = await raw({ port: 3130, path: '/' });
      assert(r.status === 302 && r.headers.location === '/login', `GET / -> ${r.status} ${r.headers.location}`);
      eq((await raw({ port: 3130, path: '/login' })).status, 200, 'login page');
      eq((await raw({ port: 3130, path: '/healthz' })).text, 'ok', 'health probe says only "ok"');
      for (const p of ['/api/templates', '/api/health', '/api/assets', '/api/library', '/api/jobs', '/api/storage', '/api/batches', '/api/assets/x/content']) {
        const a = await raw({ port: 3130, path: p });
        assert(a.status === 401 && json(a)?.error?.code === 'UNAUTHENTICATED', `${p} -> ${a.status}`);
      }
      for (const p of ['/app.js', '/shared/params.js', '/video-studio.js']) assert((await raw({ port: 3130, path: p })).status === 302, `${p} is not served without a session`);
      for (const [m, p] of [['POST', '/api/templates'], ['POST', '/api/jobs'], ['POST', '/api/assets'], ['PUT', '/api/templates/T01/draft'], ['POST', '/api/storage/cleanup']]) {
        const a = await raw({ port: 3130, method: m, path: p, headers: { 'content-type': 'application/json' }, body: '{}' });
        eq(a.status, 401, `${m} ${p}`);
      }
      const st = json(await raw({ port: 3130, path: '/api/auth/status' })).data;
      assert(st.enabled === true && st.authenticated === false, 'status endpoint');
      return 'gate holds for pages, assets and mutations';
    });

    await test('AUTH', 'login: a wrong password is refused (and slowed) with no cookie; the right one sets an HttpOnly SameSite=Strict cookie', async () => {
      const t0 = Date.now();
      const bad = await login('nope nope nope');
      const took = Date.now() - t0;
      assert(bad.status === 401 && json(bad).error.code === 'BAD_PASSWORD' && !cookieOf(bad), 'wrong password');
      assert(took >= 400, `failures are slowed down (${took} ms)`);
      eq((await login('')).status, 401, 'empty password');
      eq((await raw({ port: 3130, method: 'POST', path: '/api/auth/login', headers: { 'content-type': 'text/plain' }, body: PASSWORD })).status, 415, 'login must be JSON');
      const ok = await login(PASSWORD);
      eq(ok.status, 200, 'right password');
      const c = cookieOf(ok);
      assert(/HttpOnly/i.test(c) && /SameSite=Strict/i.test(c) && /Path=\//.test(c) && /Max-Age=\d+/.test(c), `cookie attributes: ${c}`);
      assert(!/Secure/i.test(c), 'no Secure flag over plain http on localhost');
      assert(!c.includes(PASSWORD), 'the cookie does not contain the password');
      session = cookieValue(c);
      return c.replace(/ss_session=[^;]+/, 'ss_session=…');
    });

    await test('AUTH', 'a valid session unlocks everything; forged, tampered, expired and wrong-key cookies do not', async () => {
      const withCookie = (c, p = '/api/templates') => raw({ port: 3130, path: p, headers: { cookie: c } });
      eq((await withCookie(session)).status, 200, 'valid session: api');
      eq((await withCookie(session, '/')).status, 200, 'valid session: ui');
      eq((await withCookie(session, '/api/health')).status, 200, 'valid session: health');
      const v = session.split('=')[1];
      const flipped = v.slice(0, -2) + (v.slice(-2) === 'AA' ? 'BB' : 'AA');
      eq((await withCookie(`ss_session=${flipped}`)).status, 401, 'tampered signature');
      const [exp, nonce, sig] = v.split('.');
      eq((await withCookie(`ss_session=${Number(exp) + 999999999}.${nonce}.${sig}`)).status, 401, 'extended expiry with the old signature');
      eq((await withCookie('ss_session=garbage')).status, 401, 'garbage'); eq((await withCookie('ss_session=')).status, 401, 'empty');
      // re-derive the key exactly as the server does to forge a correctly signed cookie
      const secret = fs.readFileSync(path.join(s1.dataDir, '.session-secret'), 'utf8').trim();
      const key = crypto.createHmac('sha256', secret).update(crypto.createHash('sha256').update(PASSWORD).digest()).digest();
      const forge = (e, k = key) => { const p = `${e}.zzz`; return `ss_session=${p}.${crypto.createHmac('sha256', k).update(p).digest('base64url')}`; };
      eq((await withCookie(forge(Date.now() + 60000))).status, 200, 'sanity: the key derivation matches the server');
      eq((await withCookie(forge(Date.now() - 1000))).status, 401, 'correctly signed but expired');
      eq((await withCookie(forge(Date.now() + 60000, crypto.randomBytes(32)))).status, 401, 'signed with another key');
      const mode = fs.statSync(path.join(s1.dataDir, '.session-secret')).mode & 0o777;
      assert(process.platform === 'win32' || mode === 0o600, `secret file permissions ${mode.toString(8)}`);
      return 'tamper / expiry / key checks';
    });

    await test('AUTH', 'login and logout cannot be driven cross-site; logout clears the cookie', async () => {
      eq((await login(PASSWORD, { origin: 'http://evil.example' })).status, 403, 'foreign Origin');
      eq((await login(PASSWORD, { 'sec-fetch-site': 'cross-site' })).status, 403, 'cross-site fetch metadata');
      eq((await raw({ port: 3130, path: '/api/templates', headers: { cookie: session, host: 'evil.example' } })).status, 403, 'a valid cookie does not help on a foreign Host');
      const out = await raw({ port: 3130, method: 'POST', path: '/api/auth/logout', headers: { 'content-type': 'application/json', cookie: session }, body: '{}' });
      assert(out.status === 200 && /Max-Age=0/.test(cookieOf(out)), 'cookie cleared');
      return 'origin checks apply to login / logout';
    });

    await test('AUTH', 'in a real browser: redirected to the login page, wrong password rejected, login works, the cross-origin preview renders without cookies, logout returns to login', async () => {
      const browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
      await page.addInitScript(() => { try { localStorage.setItem('ss_person', ''); } catch { /* sandboxed */ } });
      const problems = [];
      page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text()); });
      page.on('pageerror', (e) => problems.push(e.message));
      try {
        await page.goto('http://127.0.0.1:3130/');
        await page.waitForURL('**/login');
        await page.locator('#pw').fill('wrong password');
        await page.locator('#go').click();
        await page.waitForFunction(() => document.getElementById('msg').textContent.length > 0);
        assert(/not correct/.test(await page.locator('#msg').innerText()), 'error shown');
        await page.locator('#pw').fill(PASSWORD);
        await page.locator('#go').click();
        await page.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 30000 });
        await page.locator('.ws:not(.hidden) #tplList .item', { hasText: 'T01' }).click();
        await page.waitForFunction(() => document.querySelector('.ws:not(.hidden) .preview .ph')?.classList.contains('hidden'), null, { timeout: 30000 });
        let text = '';
        for (let i = 0; i < 40 && !/CHALLENGE/.test(text); i++) { text = await page.frameLocator('.ws:not(.hidden) .preview iframe').locator('#stage').innerText({ timeout: 15000 }).catch(() => ''); if (!/CHALLENGE/.test(text)) await sleep(300); }
        assert(/CHALLENGE/.test(text) && !/Try this challenge/.test(text), `preview rendered inside the cross-origin sandbox at time 0 (no CTA flash): ${text.slice(0, 60)}`);
        assert(await page.locator('#logoutBtn').isVisible(), 'logout button shown');
        await page.locator('#logoutBtn').click();
        await page.waitForURL('**/login');
        await page.goto('http://127.0.0.1:3130/');
        await page.waitForURL('**/login');
        assert(problems.filter((p) => !/401/.test(p)).length === 0, `console problems: ${problems.slice(0, 3).join(' | ')}`);
      } finally { await browser.close(); }
      return 'login page -> app -> preview -> logout';
    });

    // ---------------------------------------------------------------- hosted configuration
    await test('AUTH', 'hosted configuration: public hostnames, Secure cookie, preview iframe on the public render origin, proxy-aware lockout per client address', async () => {
      const s2 = await startServer({ dir: dir2, port: 3140, compPort: 3141, env: {
        STUDIO_PASSWORD: PASSWORD, PUBLIC_URL: 'https://studio.example.com', COMPOSITION_PUBLIC_URL: 'https://render.example.com', TRUST_PROXY: '1',
      } });
      try {
        const studio = { host: 'studio.example.com', origin: 'https://studio.example.com' };
        const L = (pw, xff) => raw({ port: 3140, method: 'POST', path: '/api/auth/login', headers: { 'content-type': 'application/json', ...studio, 'x-forwarded-for': xff }, body: JSON.stringify({ password: pw }) });
        eq((await raw({ port: 3140, path: '/healthz', headers: { host: 'studio.example.com' } })).status, 200, 'public host accepted');
        eq((await raw({ port: 3140, path: '/api/auth/status', headers: { host: 'attacker.example' } })).status, 403, 'unknown host refused');
        eq((await raw({ port: 3140, path: '/healthz', headers: { host: 'attacker.example' } })).status, 200, 'the bare liveness probe answers any Host (platform probes) and reveals nothing');
        const ok = await L(PASSWORD, '203.0.113.5');
        eq(ok.status, 200, 'login through the public name');
        assert(/; Secure/i.test(cookieOf(ok)) && /HttpOnly/i.test(cookieOf(ok)) && /SameSite=Strict/i.test(cookieOf(ok)), `Secure cookie over https: ${cookieOf(ok)}`);
        const ck = cookieValue(cookieOf(ok));
        // preview session must point the USER's browser at the public render hostname, not at 127.0.0.1
        const sample = JSON.parse((await raw({ port: 3140, path: '/api/assets?kind=video', headers: { ...studio, cookie: ck } })).text).data.find((a) => a.id === 'sample-default');
        const body = JSON.stringify({ templateId: 'T01', version: 1, sourceAssetId: sample.id, inputs: { number: '1', hookHtml: '', challengeHtml: 'x' } });
        const pv = JSON.parse((await raw({ port: 3140, method: 'POST', path: '/api/preview', headers: { 'content-type': 'application/json', ...studio, cookie: ck }, body })).text).data;
        assert(pv.valid && pv.url.startsWith('https://render.example.com/runner.html?s='), `preview url: ${pv.url}`);
        const csp = (await raw({ port: 3140, path: '/', headers: { ...studio, cookie: ck } })).headers['content-security-policy'];
        assert(/frame-src[^;]*https:\/\/render\.example\.com/.test(csp), 'the UI may frame the public render origin');
        // the composition server answers the public render hostname and nothing else
        eq((await raw({ port: 3141, path: '/runner.html', headers: { host: 'render.example.com' } })).status, 200, 'render hostname accepted');
        eq((await raw({ port: 3141, path: '/runner.html', headers: { host: 'studio.example.com' } })).status, 403, 'the studio hostname is not a render hostname');
        eq((await raw({ port: 3141, path: '/runner.html', headers: { host: 'evil.example' } })).status, 403, 'unknown host');
        // lockout is per client address as reported by the proxy
        for (let i = 0; i < 6; i++) eq((await L('bad password', '198.51.100.9')).status, 401, `failure ${i + 1}`);
        const locked = await L(PASSWORD, '198.51.100.9');
        assert(locked.status === 429 && Number(locked.headers['retry-after']) > 0, `the 7th attempt is locked out (${locked.status})`);
        eq((await L(PASSWORD, '198.51.100.77')).status, 200, 'another client address is not affected');
        // and the renderer still works while hosted: the headless browser uses the local address
        const j = JSON.parse((await raw({ port: 3140, method: 'POST', path: '/api/jobs', headers: { 'content-type': 'application/json', ...studio, cookie: ck }, body: JSON.stringify({ templateId: 'T02', sourceAssetId: sample.id, inputs: { number: '1', hookHtml: '', challengeHtml: 'Hosted render' }, params: { ctaDuration: 1 }, quality: 'preview' }) })).text).data;
        await raw({ port: 3140, method: 'POST', path: `/api/jobs/${j.id}/render`, headers: { 'content-type': 'application/json', ...studio, cookie: ck }, body: '{}' });
        let state = '';
        for (let i = 0; i < 240 && !['completed', 'failed', 'cancelled'].includes(state); i++) { await sleep(500); state = JSON.parse((await raw({ port: 3140, path: `/api/jobs/${j.id}`, headers: { ...studio, cookie: ck } })).text).data.state; }
        eq(state, 'completed', 'a render completes with public hostnames configured');
        return 'public hostnames, Secure cookie, per-IP lockout, render still works';
      } finally { await s2.stop(); }
    });

    await test('AUTH', 'single-port hosting (Railway style): one port serves the app and the sandbox by hostname; platform health probe works; browser login, preview and a real render all work', async () => {
      const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-auth4-'));
      const s3 = await startServer({ dir: dir3, port: 3160, compPort: 3161, env: {
        SINGLE_PORT: '1', STUDIO_PASSWORD: PASSWORD, PUBLIC_URL: 'http://studio.localhost:3160', COMPOSITION_PUBLIC_URL: 'http://render.localhost:3160',
      } });
      try {
        const P = 3160;
        eq((await raw({ port: P, path: '/healthz', headers: { host: 'healthcheck.railway.app' } })).status, 200, 'the platform health probe is answered whatever Host it sends');
        eq((await raw({ port: P, path: '/api/health', headers: { host: 'attacker.example' } })).status, 403, 'unknown host refused');
        const asRender = await raw({ port: P, path: '/runner.html', headers: { host: 'render.localhost:3160' } });
        assert(asRender.status === 200 && /default-src 'none'/.test(asRender.headers['content-security-policy']), 'the render hostname reaches the sandbox host with its strict CSP');
        const apiOnRender = await raw({ port: P, path: '/api/templates', headers: { host: 'render.localhost:3160' } });
        assert(apiOnRender.status === 404 && !/"ok"/.test(apiOnRender.text), 'the app API is NOT reachable through the render hostname');
        eq((await raw({ port: P, path: '/api/templates', headers: { host: 'studio.localhost:3160' } })).status, 401, 'the studio hostname reaches the app, which wants a login');
        eq((await raw({ port: P, path: '/runner.html', headers: { host: 'studio.localhost:3160' } })).status, 302, 'the studio hostname does not serve the sandbox page');
        const browser = await chromium.launch();
        const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
      await page.addInitScript(() => { try { localStorage.setItem('ss_person', ''); } catch { /* sandboxed */ } });
        const problems = [];
        page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/401/.test(m.text())) problems.push(m.text()); });
        page.on('pageerror', (e) => problems.push(e.message));
        try {
          await page.goto('http://studio.localhost:3160/');
          await page.waitForURL('**/login');
          await page.locator('#pw').fill(PASSWORD);
          await page.locator('#go').click();
          await page.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 30000 });
          await page.locator('.ws:not(.hidden) #tplList .item', { hasText: 'T01' }).click();
          await page.waitForFunction(() => document.querySelector('.ws:not(.hidden) .preview iframe')?.getAttribute('src')?.startsWith('http://render.localhost:3160/runner.html'), null, { timeout: 30000 });
          let text = '';
          for (let i = 0; i < 40 && !/CHALLENGE/.test(text); i++) { text = await page.frameLocator('.ws:not(.hidden) .preview iframe').locator('#stage').innerText({ timeout: 15000 }).catch(() => ''); if (!/CHALLENGE/.test(text)) await sleep(300); }
          assert(/CHALLENGE/.test(text), 'the preview iframe loads from the separate render hostname and renders the template');
          await page.locator('.ws:not(.hidden) button', { hasText: 'Edit as a new draft' }).click();
          await page.waitForFunction(() => !document.querySelector('.ws:not(.hidden) textarea.code')?.hasAttribute('readonly'), null, { timeout: 10000 });
          await page.locator('.ws:not(.hidden) button', { hasText: 'Render sample clip' }).click();
          await page.waitForSelector('.modal video', { timeout: 150000 });
        } finally { await browser.close(); }
        assert(problems.length === 0, `console problems: ${problems.slice(0, 3).join(' | ')}`);
        const log = fs.readFileSync(s3.log, 'utf8');
        assert(!/blocked/.test(log), 'no blocked requests in the server log');
        return 'one port, two hostnames: login, preview iframe, and a headless render through render.internal';
      } finally { await s3.stop(); try { fs.rmSync(dir3, { recursive: true, force: true }); } catch { /* temp */ } }
    });

    await test('AUTH', 'single-origin hosting (no domain): sandbox served from the same address by path; template code inside the sandboxed preview cannot reach cookies, the parent page or the API; render works', async () => {
      const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-auth5-'));
      const s4 = await startServer({ dir: dir4, port: 3170, compPort: 3171, env: { SINGLE_ORIGIN: '1', STUDIO_PASSWORD: PASSWORD, PUBLIC_URL: 'http://127.0.0.1:3170' } });
      try {
        const P = 3170;
        const runner = await raw({ port: P, path: '/runner.html' });
        assert(runner.status === 200 && /default-src 'none'/.test(runner.headers['content-security-policy']), 'the sandbox page is served, with its strict CSP, without a login');
        const missing = await raw({ port: P, path: '/s/00000000-0000-0000-0000-000000000000/payload.json' });
        assert(missing.status === 404 && /unknown session/.test(missing.text), 'session paths are answered by the sandbox host, not redirected to login');
        eq((await raw({ port: P, path: '/shared/sanitize.js' })).status, 200, 'the two files the sandbox imports are open');
        eq((await raw({ port: P, path: '/shared/params.js' })).status, 302, 'other shared code stays behind the login');
        eq((await raw({ port: P, path: '/api/templates' })).status, 401, 'the API is not part of the open set');
        eq((await raw({ port: P, path: '/app.js' })).status, 302, 'UI code needs a login');
        eq((await raw({ port: P, path: '/runner.html', headers: { host: 'attacker.example' } })).status, 403, 'unknown Host refused on sandbox paths too');
        const browser = await chromium.launch();
        const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
      await page.addInitScript(() => { try { localStorage.setItem('ss_person', ''); } catch { /* sandboxed */ } });
        const problems = [];
        page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/401|Blocked script execution|sandboxed|CORS policy|ERR_FAILED/i.test(m.text())) problems.push(m.text()); });
        page.on('pageerror', (e) => problems.push(e.message));
        let probe;
        try {
          await page.goto('http://127.0.0.1:3170/');
          await page.waitForURL('**/login');
          await page.locator('#pw').fill(PASSWORD);
          await page.locator('#go').click();
          await page.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 30000 });
          await page.locator('.ws:not(.hidden) #tplList .item', { hasText: 'T01' }).click();
          await page.waitForFunction(() => document.querySelector('.ws:not(.hidden) .preview iframe')?.getAttribute('src')?.startsWith('http://127.0.0.1:3170/runner.html'), null, { timeout: 30000 });
          assert((await page.locator('.ws:not(.hidden) .preview iframe').getAttribute('sandbox')) === 'allow-scripts', 'the iframe is sandboxed without same-origin access');
          let text = '';
          for (let i = 0; i < 40 && !/CHALLENGE/.test(text); i++) { text = await page.frameLocator('.ws:not(.hidden) .preview iframe').locator('#stage').innerText({ timeout: 15000 }).catch(() => ''); if (!/CHALLENGE/.test(text)) await sleep(300); }
          assert(/CHALLENGE/.test(text), 'the preview renders from the same address');
          // what template code could try from inside the sandbox
          const frame = page.frames().find((f) => f.url().includes('/runner.html'));
          probe = await frame.evaluate(async () => {
            const out = {};
            try { out.cookie = document.cookie === '' ? 'empty' : 'READABLE:' + document.cookie; } catch (e) { out.cookie = 'blocked:' + e.name; }
            try { out.storage = typeof localStorage.length === 'number' ? 'READABLE' : 'none'; } catch (e) { out.storage = 'blocked:' + e.name; }
            try { out.parent = 'READABLE:' + window.parent.document.title; } catch (e) { out.parent = 'blocked:' + e.name; }
            try { const r = await fetch('/api/templates', { credentials: 'include' }); out.api = String(r.status); } catch (e) { out.api = 'blocked:' + e.name; }
            try { const r = await fetch('/api/auth/logout', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}' }); out.logout = String(r.status); } catch (e) { out.logout = 'blocked:' + e.name; }
            try { out.top = window.top.location.href ? 'READABLE' : 'none'; } catch (e) { out.top = 'blocked:' + e.name; }
            return out;
          });
          assert(!/READABLE/.test(probe.cookie + probe.storage + probe.parent + probe.top), 'sandbox leaks: ' + JSON.stringify(probe));
          assert(probe.api !== '200', 'the API must not answer the sandbox with data (got ' + probe.api + ')');
          assert(probe.logout !== '200', 'the sandbox must not be able to log the user out (got ' + probe.logout + ')');
          await page.locator('.ws:not(.hidden) button', { hasText: 'Edit as a new draft' }).click();
          await page.waitForFunction(() => !document.querySelector('.ws:not(.hidden) textarea.code')?.hasAttribute('readonly'), null, { timeout: 10000 });
          await page.locator('.ws:not(.hidden) button', { hasText: 'Render sample clip' }).click();
          await page.waitForSelector('.modal video', { timeout: 150000 });
        } finally { await browser.close(); }
        assert(problems.length === 0, 'console problems: ' + problems.slice(0, 3).join(' | '));
        return 'sandbox probes: ' + JSON.stringify(probe);
      } finally { await s4.stop(); try { fs.rmSync(dir4, { recursive: true, force: true }); } catch { /* temp */ } }
    });

    await test('AUTH', 'brute force: six wrong passwords lock the address out, even for the correct password', async () => {
      for (let i = 0; i < 6; i++) eq((await login('guess ' + i)).status, 401, `attempt ${i + 1}`);
      const r = await login(PASSWORD);
      assert(r.status === 429 && json(r).error.code === 'TOO_MANY_ATTEMPTS' && Number(r.headers['retry-after']) > 0 && !cookieOf(r), `locked: ${r.status}`);
      return `locked for ${r.headers['retry-after']} s`;
    });
  } finally { await s1.stop(); }

  await test('AUTH', 'unsafe configurations refuse to start: listening beyond this machine without a password, missing / identical public origins, single-port without public URLs, short password', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-auth3-'));
    const run = (env) => spawnSync(process.execPath, [path.join(APP, 'src', 'server.js')], { cwd: APP, encoding: 'utf8', timeout: 20000, env: { ...process.env, PORT: '3150', COMPOSITION_PORT: '3151', STUDIO_DATA_DIR: path.join(tmp, 'd'), STUDIO_OUTPUT_DIR: path.join(tmp, 'o'), STUDIO_PASSWORD: '', BIND_HOST: '', PUBLIC_URL: '', COMPOSITION_PUBLIC_URL: '', ...env } });
    const cases = [
      ['BIND_HOST=0.0.0.0, no password', { BIND_HOST: '0.0.0.0' }, /Refusing to listen/],
      ['PUBLIC_URL without COMPOSITION_PUBLIC_URL', { PUBLIC_URL: 'https://studio.example.com', STUDIO_PASSWORD: PASSWORD }, /COMPOSITION_PUBLIC_URL/],
      ['identical public origins', { PUBLIC_URL: 'https://x.example.com', COMPOSITION_PUBLIC_URL: 'https://x.example.com', STUDIO_PASSWORD: PASSWORD }, /different origins/],
      ['password shorter than 8 characters', { STUDIO_PASSWORD: 'short' }, /at least 8 characters/],
      ['malformed PUBLIC_URL', { PUBLIC_URL: 'not a url', STUDIO_PASSWORD: PASSWORD }, /Invalid URL/],
      ['SINGLE_PORT without the two public URLs', { SINGLE_PORT: '1', STUDIO_PASSWORD: PASSWORD }, /SINGLE_PORT=1 needs/],
      ['SINGLE_ORIGIN without PUBLIC_URL', { SINGLE_ORIGIN: '1', STUDIO_PASSWORD: PASSWORD }, /SINGLE_ORIGIN=1 needs PUBLIC_URL/],
      ['SINGLE_ORIGIN together with SINGLE_PORT', { SINGLE_ORIGIN: '1', SINGLE_PORT: '1', STUDIO_PASSWORD: PASSWORD, PUBLIC_URL: 'https://x.example.com' }, /Choose one/],
      ['SINGLE_ORIGIN with a separate render URL', { SINGLE_ORIGIN: '1', STUDIO_PASSWORD: PASSWORD, PUBLIC_URL: 'https://x.example.com', COMPOSITION_PUBLIC_URL: 'https://y.example.com' }, /do not set COMPOSITION_PUBLIC_URL/],
    ];
    for (const [label, env, rx] of cases) {
      const r = run(env);
      assert(r.status !== 0 && rx.test(`${r.stderr}${r.stdout}`), `${label}: exit ${r.status}, ${(r.stderr + r.stdout).slice(0, 160)}`);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    return `${cases.length} unsafe configurations refused`;
  });

  for (const d of [dir1, dir2]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } }
  notDone('AUTH', 'TLS / HTTPS termination and the reverse proxy', 'Provided by Caddy in docker-compose.yml; not exercised here (no public domain). The app side (Secure cookie, public hostnames, X-Forwarded-For) is tested above');
}
