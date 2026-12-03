import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryVerdict } from '../src/jobs.js';

test('recoveryVerdict: a video rendering through repeated server restarts is failed instead of looping forever', () => {
  assert.equal(recoveryVerdict({ state: 'queued' }, 2), 'requeue', 'waiting in the queue: never at fault');
  assert.equal(recoveryVerdict({ state: 'queued', recoveries: 5 }, 2), 'requeue');
  assert.equal(recoveryVerdict({ state: 'rendering' }, 2), 'requeue', 'first restart while rendering');
  assert.equal(recoveryVerdict({ state: 'rendering', recoveries: 1 }, 2), 'requeue', 'second restart');
  assert.equal(recoveryVerdict({ state: 'rendering', recoveries: 2 }, 2), 'fail', 'third restart in the middle of rendering');
  assert.equal(recoveryVerdict({ state: 'rendering' }, 0), 'fail', 'MAX_JOB_RECOVERIES=0: never rerun');
});
