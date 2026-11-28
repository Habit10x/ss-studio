// SSRF controls for remote import: address classification, URL rules, redirect re-validation, DNS pinning,
// size caps and timeouts. A local HTTP server stands in for "the internet" through the testing seam.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPublicAddress, parseRemoteUrl, resolvePublic, safeDownload } from '../src/netsafe.js';

test('addresses: only public unicast addresses pass', () => {
  const priv = ['127.0.0.1', '127.1.2.3', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '255.255.255.255', '224.0.0.1', '240.0.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:192.168.1.1', '64:ff9b::7f00:1', '2002:7f00:1::1', 'not-an-ip', ''];
  for (const ip of priv) assert.equal(isPublicAddress(ip), false, `${ip} must be refused`);
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublicAddress(ip), true, `${ip} must be allowed`);
});

test('urls: scheme, credentials, ports and literal addresses', async () => {
  const bad = ['file:///etc/passwd', 'ftp://example.com/x', 'gopher://example.com/', 'javascript:alert(1)', 'data:text/html,hi', 'http://user:pw@example.com/x', 'http://example.com:8080/x', 'https://example.com:22/', 'not a url', ''];
  for (const u of bad) assert.throws(() => parseRemoteUrl(u), /URL|Only|credentials|port|http/i, u);
  assert.doesNotThrow(() => parseRemoteUrl('https://example.com/video.mp4'));
  // the URL parser normalises tricky spellings of loopback to a literal that is then refused
  for (const u of ['http://2130706433/x', 'http://0x7f.0.0.1/x', 'http://017700000001/x', 'http://127.1/x', 'http://[::1]/x', 'http://[::ffff:127.0.0.1]/x', 'http://0.0.0.0/x', 'http://169.254.169.254/latest/meta-data/']) {
    const url = parseRemoteUrl(u);
    await assert.rejects(resolvePublic(url.hostname), /not a public|private|reserved/, u);
  }
  for (const h of ['localhost', 'LOCALHOST', 'foo.localhost', 'printer.local', 'db.internal', 'router.lan']) await assert.rejects(resolvePublic(h), /not a public|resolve/, h);
});

test('dns: every returned address must be public (a mixed answer is refused)', async () => {
  await assert.rejects(resolvePublic('mixed.test', { lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] }), /private or reserved/);
  const ok = await resolvePublic('fine.test', { lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(ok.address, '93.184.216.34');
  await assert.rejects(resolvePublic('nx.test', { lookup: async () => { throw new Error('ENOTFOUND'); } }), /resolve/);
});

function serve(handler) {
  return new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve({ s, port: s.address().port })); });
}
const dest = () => path.join(os.tmpdir(), `ss-nsafe-${process.pid}-${Math.random().toString(16).slice(2)}`);

test('download: a normal public file is fetched, hashed and size-checked; the connection is pinned to the validated address', async () => {
  const body = Buffer.from('0123456789'.repeat(1000));
  const { s, port } = await serve((req, res) => { res.setHeader('content-type', 'video/mp4'); res.end(body); });
  const lookups = [];
  // "media.test" does not exist in real DNS: a successful download proves the pinned address was used, not the system resolver
  const seam = { allowAnyPort: true, isPublic: (ip) => ip === '127.0.0.1', lookup: async (h) => { lookups.push(h); return [{ address: '127.0.0.1', family: 4 }]; } };
  const f = dest();
  const r = await safeDownload(`http://media.test:${port}/clip.mp4?token=SECRET`, f, { maxBytes: 1 << 20, _test: seam });
  assert.equal(r.bytes, body.length);
  assert.equal(fs.readFileSync(f).length, body.length);
  assert.ok(!r.finalUrl.includes('SECRET'), 'the logged URL has no query string');
  assert.deepEqual(lookups, ['media.test']);
  fs.rmSync(f, { force: true });
  s.close();
});

test('download: a redirect to a private address is re-validated and refused; redirect loops are capped', async () => {
  const { s, port } = await serve((req, res) => {
    if (req.url === '/loop') { res.statusCode = 302; res.setHeader('location', '/loop'); return res.end(); }
    res.statusCode = 302; res.setHeader('location', `http://internal.test:${port}/secret`); res.end();
  });
  const map = { 'public.test': '127.0.0.1', 'internal.test': '10.0.0.7' };
  const seam = { allowAnyPort: true, isPublic: (ip) => ip === '127.0.0.1', lookup: async (h) => [{ address: map[h], family: 4 }] };
  const f = dest();
  await assert.rejects(safeDownload(`http://public.test:${port}/start`, f, { _test: seam }), /private or reserved/);
  await assert.rejects(safeDownload(`http://public.test:${port}/loop`, f, { maxRedirects: 3, _test: seam }), /Too many redirects/);
  assert.ok(!fs.existsSync(f), 'nothing was written');
  s.close();
});

test('download: size cap (header and streamed), non-200, empty body and stalled servers are refused cleanly', async () => {
  const seam = { allowAnyPort: true, isPublic: (ip) => ip === '127.0.0.1', lookup: async () => [{ address: '127.0.0.1', family: 4 }] };
  const { s, port } = await serve((req, res) => {
    if (req.url === '/big') { res.setHeader('content-length', 50_000_000); return res.end('x'); }
    if (req.url === '/stream') { res.write(Buffer.alloc(300_000)); res.write(Buffer.alloc(300_000)); return res.end(Buffer.alloc(300_000)); }
    if (req.url === '/404') { res.statusCode = 404; return res.end('no'); }
    if (req.url === '/empty') return res.end();
    /* /stall: never answer */
  });
  const f = dest();
  const go = (p, o = {}) => safeDownload(`http://a.test:${port}${p}`, f, { maxBytes: 500_000, timeoutMs: 600, _test: seam, ...o });
  await assert.rejects(go('/big'), /limit|MB/);
  await assert.rejects(go('/stream'), /limit|exceeded/);
  await assert.rejects(go('/404'), /404/);
  await assert.rejects(go('/empty'), /empty/);
  await assert.rejects(go('/stall'), /timeout|Could not download/);
  assert.ok(!fs.existsSync(f), 'partial downloads are removed');
  s.closeAllConnections?.(); s.close();
});
