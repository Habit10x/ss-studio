import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { publishFile, unpublish, serveLink, publishedCount } from '../src/rendi-files.js';

test('secret links serve the file until they are removed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rendi-'));
  const file = path.join(dir, 'layer one.png');
  fs.writeFileSync(file, 'hello-bytes');
  const app = express();
  app.get('/rendi-in/:token/:name', serveLink);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { token, url } = publishFile(file, { base });
    assert.match(url, /\/rendi-in\/[0-9a-f]{48}\/layer%20one\.png$/);
    const ok = await fetch(url);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'hello-bytes');
    const ranged = await fetch(url, { headers: { range: 'bytes=0-4' } });
    assert.equal(ranged.status, 206);
    assert.equal(await ranged.text(), 'hello');
    assert.equal((await fetch(`${base}/rendi-in/${'0'.repeat(48)}/x.png`)).status, 404);
    unpublish(token);
    assert.equal((await fetch(url)).status, 404);
    assert.equal(publishedCount(), 0);
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
