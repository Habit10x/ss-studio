import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeCode, decodeCode, CODE_PREFIX } from '../public/connection-code.js';

const good = { url: 'https://studio.up.railway.app', secret: 'abcdefghijklmnopqrstuvwx_-0123456789ABCD', name: 'Office PC', id: 'agent-123' };

test('connection code: encode then decode returns the same values', () => {
  const code = encodeCode(good);
  assert.ok(code.startsWith(CODE_PREFIX));
  assert.match(code, /^ssc1\.[A-Za-z0-9_-]+$/, 'safe to paste into a command line or a file');
  assert.deepEqual(decodeCode(code), good);
});

test('connection code: names with accents, emoji and quotes survive', () => {
  const name = 'Büro-PC "Zoë" 🎬';
  assert.equal(decodeCode(encodeCode({ ...good, name })).name, name);
});

test('connection code: the address is normalised to its origin; paths are dropped', () => {
  assert.equal(decodeCode(encodeCode({ ...good, url: 'http://127.0.0.1:3000/some/path?x=1' })).url, 'http://127.0.0.1:3000');
});

test('connection code: whitespace around a pasted code is ignored', () => {
  assert.equal(decodeCode(`  \n${encodeCode(good)}\r\n`).secret, good.secret);
});

test('connection code: rejects wrong prefix, garbage, tampering, bad address and weak secret', () => {
  const code = encodeCode(good);
  const bad = [
    '', 'hello', 'ssc2.abc', CODE_PREFIX, `${CODE_PREFIX}!!!not-base64!!!`,
    code.slice(0, -6), `${code}AAAA`,
    encodeCode({ ...good, url: 'javascript:alert(1)' }),
    encodeCode({ ...good, url: 'ftp://example.com' }),
    encodeCode({ ...good, url: 'https://user:pw@example.com' }),
    encodeCode({ ...good, url: 'not a url' }),
    encodeCode({ ...good, secret: 'short' }),
    encodeCode({ ...good, secret: 'has spaces and symbols !!!!!!!!!!!!' }),
    CODE_PREFIX + 'x'.repeat(3000),
  ];
  for (const b of bad) assert.throws(() => decodeCode(b), /not a valid connection code/, `rejects ${String(b).slice(0, 40)}`);
});
