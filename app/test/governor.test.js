import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, admit, shareFor, pressure, reserveMb, holdbackMb, parseOnBattery, videoCostMb, COST } from '../agent/governor.mjs';
import { pick } from '../agent/tune.mjs';

const laptop = { threads: 4, totalMb: 8000, freeMb: 4000 };
const big = { threads: 16, totalMb: 32000, freeMb: 24000 };
const tiny = { threads: 2, totalMb: 2048, freeMb: 900 };

test('plan: balanced uses about half the machine, as many videos at once as threads', () => {
  const p = plan({ performance: 'balanced' }, laptop);
  assert.equal(p.threadBudget, 2);
  assert.equal(p.pages, 2, 'most pages a lone video may use');
  assert.equal(p.slots, 2, 'one video per thread of the budget');
  const b = plan({ performance: 'balanced' }, big);
  assert.equal(b.pages, 4);
  assert.equal(b.slots, 8);
  assert.equal(plan({ performance: 'maximum' }, laptop).slots, 4);
});

test('shareFor: a lone video gets the whole budget, a full machine gets one page each', () => {
  const p = plan({ performance: 'maximum' }, laptop); // 4 threads, 4 slots, 4 pages
  assert.deepEqual(shareFor(p, 0), { pages: 4, encoderThreads: 4 });
  assert.deepEqual(shareFor(p, 1), { pages: 2, encoderThreads: 2 });
  assert.deepEqual(shareFor(p, 3), { pages: 1, encoderThreads: 1 });
  assert.equal(admit({ p, running: [], snap: laptop, settings: {} }).pages, 4);
  assert.equal(admit({ p, running: [{ pages: 2 }, { pages: 1 }], snap: laptop, settings: {} }).pages, 1);
});

test('plan: levels scale and maximum uses everything', () => {
  assert.equal(plan({ performance: 'gentle' }, laptop).threadBudget, 1);
  assert.equal(plan({ performance: 'maximum' }, big).threadBudget, 16);
  assert.equal(plan({ performance: 'nonsense' }, laptop).level, 'balanced');
});

test('plan: never below 1 video x 1 page, and shrinks to fit memory', () => {
  const p = plan({ performance: 'maximum' }, tiny);
  assert.equal(p.slots, 1);
  assert.equal(p.pages, 1);
  const m = plan({ performance: 'maximum', slots: 8, pages: 4 }, { threads: 32, totalMb: 8000, freeMb: 6000 });
  assert.ok(m.slots * videoCostMb(m.pages) <= m.memBudget || (m.slots === 1 && m.pages === 1), 'fits the memory budget');
});

test('plan: explicit pages and slots override the automatic choice', () => {
  const p = plan({ performance: 'maximum', pages: 3, slots: 1 }, big);
  assert.equal(p.pages, 3);
  assert.equal(p.slots, 1);
});

test('admit: refuses when slots are busy, on battery, low disk or low memory; accepts otherwise', () => {
  const p = plan({ performance: 'balanced' }, laptop);
  const ok = { p, running: [], snap: laptop, diskGb: 50, onBattery: false, settings: { onlyWhenPluggedIn: true } };
  assert.equal(admit(ok).ok, true);
  assert.match(admit({ ...ok, running: [{ pages: 1 }, { pages: 1 }] }).reason, /slots/);
  assert.match(admit({ ...ok, onBattery: true }).reason, /battery/);
  assert.equal(admit({ ...ok, onBattery: true, settings: { onlyWhenPluggedIn: false } }).ok, true);
  assert.match(admit({ ...ok, diskGb: 1.5 }).reason, /disk/);
  assert.match(admit({ ...ok, snap: { ...laptop, freeMb: 900 } }).reason, /memory/, 'too little even for one video on one page');
  assert.match(admit({ ...ok, snap: { ...laptop, freeMb: 900 } }).reason, /900 MB free, about \d+ MB needed/, 'the reason says how much is free and how much is needed');
  // a computer with nothing running takes one video with a little less room than the careful estimate; with a video already running it does not
  assert.equal(admit({ ...ok, snap: { ...laptop, freeMb: 1300 } }).ok, true, 'idle and 1.3 GB free: starts one video');
  assert.match(admit({ ...ok, running: [{ pages: 1 }], snap: { ...laptop, freeMb: 1300 } }).reason, /memory/, 'with a video running the careful estimate applies');
});

test('admit: counts what running videos are expected to use, not only what is free right now', () => {
  const p = plan({ performance: 'maximum', slots: 4, pages: 2 }, big);
  const need = videoCostMb(2);
  const snap = { ...big, freeMb: 30000 }; // looks free because the running videos have not allocated yet
  const running = Array.from({ length: 3 }, () => ({ pages: 2 }));
  const room = big.totalMb - reserveMb(big) - 3 * need;
  const v = admit({ p, running, snap, settings: {} });
  assert.equal(v.ok, room >= videoCostMb(1), 'refused only when even one page does not fit');
  if (v.ok) assert.equal(v.pages, room >= need ? 2 : 1, 'uses fewer pages when the full set does not fit');
});

test('admit: with tight memory a video still starts, drawn on fewer pages', () => {
  const p = plan({ performance: 'balanced' }, laptop); // 2 pages
  const tight = { ...laptop, freeMb: holdbackMb(laptop) + videoCostMb(1) + 50 }; // room for one page only
  const v = admit({ p, running: [], snap: tight, settings: {} });
  assert.equal(v.ok, true);
  assert.equal(v.pages, 1);
});

test('pressure: ok, low, critical by free memory', () => {
  const snap = (freeMb) => ({ threads: 4, totalMb: 8000, freeMb });
  assert.equal(pressure(snap(3000)), 'ok');
  assert.equal(pressure(snap(350)), 'low');
  assert.equal(pressure(snap(200)), 'critical');
});

test('parseOnBattery: Windows, macOS and Linux outputs', () => {
  assert.equal(parseOnBattery('win32', '1\r\n'), true);
  assert.equal(parseOnBattery('win32', '2'), false);
  assert.equal(parseOnBattery('win32', ''), false, 'no battery = desktop');
  assert.equal(parseOnBattery('darwin', "Now drawing from 'Battery Power'"), true);
  assert.equal(parseOnBattery('darwin', "Now drawing from 'AC Power'"), false);
  assert.equal(parseOnBattery('linux', 'Discharging\n'), true);
  assert.equal(parseOnBattery('linux', 'Charging\n'), false);
});

test('tune.pick: fewest pages within 5% of the fastest; GPU only when clearly faster and visually the same', () => {
  const rows = [{ pages: 1, fps: 11 }, { pages: 2, fps: 15.3 }, { pages: 3, fps: 15.1 }];
  assert.equal(pick(rows).pages, 2);
  assert.equal(pick(rows).encoder, 'cpu');
  assert.equal(pick(rows, { gpuRow: { fps: 12.7 }, gpuSsim: 0.998 }).encoder, 'cpu', 'slower GPU is not used');
  assert.equal(pick(rows, { gpuRow: { fps: 20 }, gpuSsim: 0.95 }).encoder, 'cpu', 'poor quality GPU is not used');
  assert.equal(pick(rows, { gpuRow: { fps: 20 }, gpuSsim: 0.998 }).encoder, 'gpu');
  assert.equal(pick([{ pages: 1, fps: 10 }, { pages: 2, fps: 10.2 }]).pages, 1, 'extra pages that do not help are not used');
});

test('cost model is positive and grows with pages', () => {
  assert.ok(COST.videoMb > 0 && COST.pageMb > 0);
  assert.ok(videoCostMb(3) > videoCostMb(1));
});

test('snapshot: never reports more than the machine (or container) really has', async () => {
  const os = await import('node:os');
  const { snapshot } = await import('../agent/governor.mjs');
  const s = snapshot();
  assert.ok(s.threads >= 1 && s.threads <= os.cpus().length);
  assert.ok(s.totalMb > 0 && s.totalMb <= Math.round(os.totalmem() / 1048576));
  assert.ok(s.freeMb >= 0 && s.freeMb <= s.totalMb);
});

// macOS reports idle memory as "inactive" pages (cache); counting only "free" makes a healthy Mac look full, so the helper would never take a video
test('vm_stat: available memory counts free, inactive, speculative and purgeable pages, with the page size of the machine', async () => {
  const { parseVmStat } = await import('../agent/governor.mjs');
  const apple = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               12345.\nPages active:                            300000.\nPages inactive:                          200000.\nPages speculative:                         5000.\nPages throttled:                              0.\nPages wired down:                         90000.\nPages purgeable:                          10000.\n';
  assert.equal(Math.round(parseVmStat(apple) / 1048576), Math.round(((12345 + 200000 + 5000 + 10000) * 16384) / 1048576), 'Apple Silicon (16 KB pages)');
  const intel = 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free:                              100000.\nPages inactive:                          400000.\nPages speculative:                            10.\nPages purgeable:                              0.\n';
  assert.equal(parseVmStat(intel), (100000 + 400000 + 10) * 4096, 'Intel Mac (4 KB pages)');
  assert.equal(parseVmStat('not vm_stat output'), null, 'anything else falls back to os.freemem()');
  assert.equal(parseVmStat(''), null);
});

test('headroomThreads: a render on a machine that also serves a website leaves one thread free', async () => {
  const { headroomThreads } = await import('../agent/governor.mjs');
  assert.equal(headroomThreads(1), 0, 'one thread: no limit to set');
  assert.equal(headroomThreads(2), 1);
  assert.equal(headroomThreads(8), 7);
});
