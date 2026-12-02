import test from 'node:test';
import assert from 'node:assert/strict';
import { readiness } from '../src/readiness.js';

const user = (o = {}) => ({ disabled: false, lastLoginAt: '2026-12-02T10:00:00.000Z', mustChangePassword: false, ...o });
const pc = (o = {}) => ({ name: 'Laptop', online: true, lastSeen: '2026-12-02T11:00:00.000Z', info: { agentVersion: '1.5.0', update: 'current', selfTest: 'ok' }, ...o });
const bundle = { version: '1.5.0' };

test('readiness: the onboarding steps in order', () => {
  assert.deepEqual(readiness(user({ disabled: true })), { level: 'gray', text: 'Disabled' });
  assert.equal(readiness(user({ lastLoginAt: null })).level, 'info');
  assert.match(readiness(user({ lastLoginAt: null })).text, /not logged in/);
  assert.match(readiness(user({ mustChangePassword: true })).text, /own password/);
  assert.match(readiness(user(), []).text, /No computer/);
});

test('readiness: an offline computer means their videos wait; an online one is ready', () => {
  const off = readiness(user(), [pc({ online: false })], bundle);
  assert.equal(off.level, 'warn');
  assert.match(off.text, /offline.*last seen 2026-12-02 11:00.*wait/);
  assert.deepEqual(readiness(user(), [pc()], bundle), { level: 'ok', text: 'Ready' });
  assert.equal(readiness(user(), [pc({ online: false }), pc({ name: 'Desktop' })], bundle).level, 'ok', 'one online computer is enough');
});

test('readiness: a computer that cannot render is broken, a stuck update needs a look, an update in progress is fine', () => {
  const broken = readiness(user(), [pc({ info: { selfTest: 'failed: audio filters of the mix' } })], bundle);
  assert.equal(broken.level, 'bad');
  assert.match(broken.text, /Laptop cannot render: audio filters of the mix/);
  assert.equal(readiness(user(), [pc({ info: { selfTest: 'ok', update: 'blocked: needs a newer browser component' } })], bundle).level, 'warn');
  assert.match(readiness(user(), [pc({ info: { selfTest: 'ok', update: 'failed: the download does not match its checksum' } })], bundle).text, /could not update/);
  const updating = readiness(user(), [pc({ info: { selfTest: 'ok', update: 'downloading' } })], bundle);
  assert.equal(updating.level, 'ok');
  assert.match(updating.text, /installing a helper update/);
});

test('readiness: an old helper that was not started by the installer cannot update itself', () => {
  const r = readiness(user(), [pc({ info: { agentVersion: '1.3.0', update: 'manual', selfTest: 'ok' } })], bundle);
  assert.equal(r.level, 'warn');
  assert.match(r.text, /out of date/);
  assert.equal(readiness(user(), [pc({ info: { agentVersion: '1.10.0', update: 'manual', selfTest: 'ok' } })], { version: '1.9.2' }).level, 'ok', 'versions compare as numbers, not text');
});
