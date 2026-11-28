import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeRichText, sanitizeStyle, isBlankRichText, richTextToPlain } from '../shared/sanitize.js';
import { normalizeSegments, sourceTimeAt, sourceFrameIndex, audioSegments, identitySegments } from '../shared/segments.js';
import { validateConfig, resolveParams, applySourcePolicy, reconcileParams, validateInputs, coerceValue } from '../shared/params.js';

test('sanitize: keeps the allowed inline markup', () => {
  assert.equal(sanitizeRichText('Watch <b>carefully</b>'), 'Watch <b>carefully</b>');
  assert.equal(sanitizeRichText('What would <span style="color:#ffda45">you</span> say?'), 'What would <span style="color:#ffda45">you</span> say?');
  assert.equal(sanitizeRichText('a<br>b<br/>c'), 'a<br>b<br>c');
  assert.equal(sanitizeRichText('<em>x</em><strong>y</strong>'), '<em>x</em><strong>y</strong>');
});

test('sanitize: scripts, handlers, urls and unsafe styles never survive', () => {
  const attacks = [
    '<script>alert(1)</script>hi',
    '<img src=x onerror=alert(1)>',
    '<span onclick="alert(1)">x</span>',
    '<span style="position:fixed;top:0;color:red">x</span>',
    '<span style="background:url(http://evil/x.png)">x</span>',
    '<span style="color:red;background-color:expression(alert(1))">x</span>',
    '<a href="javascript:alert(1)">x</a>',
    '<iframe src="http://evil"></iframe>',
    '<svg onload=alert(1)><circle/></svg>',
    '<style>body{display:none}</style>x',
    '<span style="font-size:9999px">x</span>',
    '<<script>script>alert(1)</script>',
  ];
  for (const a of attacks) {
    const out = sanitizeRichText(a);
    assert.ok(!/<script|onerror|onclick|onload|javascript:|url\(|expression|position|iframe|<style|<svg|<img|<a /i.test(out), `unsafe output for ${a}: ${out}`);
  }
  assert.equal(sanitizeRichText('<script>alert(1)</script>hi'), 'hi', 'script content is dropped, not shown as text');
  assert.equal(sanitizeRichText('<span style="position:fixed;color:red">x</span>'), '<span style="color:red">x</span>');
});

test('sanitize: text is escaped and tags are balanced', () => {
  assert.equal(sanitizeRichText('1 < 2 & 3 > 2'), '1 &lt; 2 &amp; 3 &gt; 2');
  assert.equal(sanitizeRichText('<b>open'), '<b>open</b>');
  assert.equal(sanitizeRichText('stray</b>'), 'stray');
  assert.equal(sanitizeRichText('Tom &amp; Jerry'), 'Tom &amp; Jerry');
  assert.equal(sanitizeRichText(null), '');
  assert.equal(sanitizeStyle('color:#fff;font-weight:800;margin:0'), 'color:#fff;font-weight:800');
});

test('sanitize: blank detection', () => {
  assert.ok(isBlankRichText(''));
  assert.ok(isBlankRichText('  <br> <b> </b>'));
  assert.ok(isBlankRichText('<script>x</script>'));
  assert.ok(!isBlankRichText('<b>x</b>'));
  assert.equal(richTextToPlain('a &amp; <b>b</b>'), 'a & b');
});

test('segments: identity maps output frame i to source frame i and holds the last frame', () => {
  const seg = identitySegments(10);
  for (const i of [0, 1, 149, 299]) assert.equal(sourceFrameIndex(seg, i / 30, 300), i);
  assert.equal(sourceFrameIndex(seg, 10, 300), 299);
  assert.equal(sourceFrameIndex(seg, 12.9, 300), 299);
});

test('segments: freeze and rewind', () => {
  const { segments, errors } = normalizeSegments([
    { outStart: 0, outEnd: 2, srcStart: 0, srcEnd: 2, audio: 'play' },
    { outStart: 2, outEnd: 4, srcStart: 2, srcEnd: 2, audio: 'play' },
    { outStart: 4, outEnd: 5, srcStart: 2, srcEnd: 1, audio: 'play' },
    { outStart: 5, outEnd: 12, srcStart: 1, srcEnd: 8, audio: 'play' },
  ], { sourceDuration: 10 });
  assert.deepEqual(errors, []);
  assert.equal(segments[1].audio, 'mute', 'a freeze has speed 0, so its audio is muted');
  assert.equal(segments[2].audio, 'mute', 'a rewind has negative speed, so its audio is muted');
  assert.equal(sourceFrameIndex(segments, 3, 300), 60, 'frozen at source 2s');
  assert.equal(sourceFrameIndex(segments, 4, 300), 60, 'rewind starts at the frozen frame');
  assert.ok(sourceFrameIndex(segments, 4.5, 300) < 60 && sourceFrameIndex(segments, 4.5, 300) > 30, 'rewinding');
  assert.equal(sourceFrameIndex(segments, 5, 300), 30, 'replay resumes from source 1s');
  assert.deepEqual(audioSegments(segments).map((s) => s.outStart), [0, 5]);
  assert.ok(sourceTimeAt(segments, 20) === 8, 'holds the last source frame after the end');
});

test('segments: invalid lists are rejected', () => {
  const bad = (list) => normalizeSegments(list, { sourceDuration: 5 }).errors.length > 0;
  assert.ok(bad([{ outStart: 0, outEnd: 0, srcStart: 0, srcEnd: 1 }]));
  assert.ok(bad([{ outStart: 0, outEnd: 2, srcStart: 0, srcEnd: 9 }]));
  assert.ok(bad([{ outStart: 0, outEnd: 2, srcStart: 0, srcEnd: 2 }, { outStart: 1, outEnd: 3, srcStart: 0, srcEnd: 2 }]));
  assert.ok(bad([{ outStart: 0, outEnd: NaN, srcStart: 0, srcEnd: 2 }]));
  assert.ok(bad('nope'));
});

const CFG = {
  id: 'X', name: 'Test', schemaVersion: 1,
  defaults: { revealTime: 5, transitionDuration: 0.6, shrinkPercent: 20, hookPosition: 'top', musicId: null, direct: false },
  editableParameters: [
    { key: 'revealTime', label: 'Reveal', type: 'number', default: 5, min: 0, max: 60, step: 0.1 },
    { key: 'shrinkPercent', label: 'Shrink', type: 'number', default: 20, min: 0, max: 45 },
    { key: 'hookPosition', label: 'Hook', type: 'select', default: 'top', options: ['top', 'center', 'bottom'] },
    { key: 'highlightColor', label: 'Colour', type: 'color', default: '#ffda45' },
  ],
};

test('config: valid config is normalised and merged', () => {
  const r = validateConfig(CFG);
  assert.ok(r.ok, JSON.stringify(r.errors));
  assert.equal(r.config.defaults.highlightColor, '#ffda45', 'param default is merged into defaults');
});

test('config: rejects duplicate keys, invalid defaults, bad enums, non-finite values', () => {
  const mk = (mutate) => { const c = structuredClone(CFG); mutate(c); return validateConfig(c); };
  assert.ok(!mk((c) => c.editableParameters.push({ ...c.editableParameters[0] })).ok, 'duplicate key');
  assert.ok(!mk((c) => { c.editableParameters[0].default = 999; c.defaults.revealTime = 999; }).ok, 'default out of range');
  assert.ok(!mk((c) => { c.editableParameters[2].default = 'left'; c.defaults.hookPosition = 'left'; }).ok, 'default not in enum');
  assert.ok(!mk((c) => { c.defaults.shrinkPercent = null; }).ok, 'null for a number default');
  assert.ok(!mk((c) => { c.defaults.evil = { a: 1 }; }).ok, 'object in defaults');
  assert.ok(!mk((c) => { c.editableParameters[0].min = 10; c.editableParameters[0].max = 1; }).ok, 'min > max');
  assert.ok(!mk((c) => { c.editableParameters[0].default = 4; }).ok, 'param default disagrees with defaults');
  assert.ok(!mk((c) => { c.schemaVersion = 2; }).ok);
  assert.ok(!validateConfig('{ not json').ok);
  assert.ok(!mk((c) => { c.editableParameters[3].default = 'yellow'; c.defaults.highlightColor = 'yellow'; }).ok, 'colour must be hex');
});

test('params: precedence defaults < column < override < ui, blanks inherit, zero is valid', () => {
  const { config } = validateConfig(CFG);
  const r = resolveParams(config, [
    { name: 'column', values: { revealTime: '3', shrinkPercent: '15', hookPosition: '' } },
    { name: 'override', values: { shrinkPercent: 25, highlightColor: '#00ff00' } },
    { name: 'ui', values: { revealTime: 0 } },
  ]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.params.revealTime, 0, 'zero is valid and wins');
  assert.equal(r.sources.revealTime, 'ui');
  assert.equal(r.params.shrinkPercent, 25);
  assert.equal(r.sources.shrinkPercent, 'override');
  assert.equal(r.params.hookPosition, 'top', 'blank column inherits');
  assert.equal(r.sources.hookPosition, 'default');
});

test('params: unknown keys, bad values, non-finite and enum errors are reported', () => {
  const { config } = validateConfig(CFG);
  const r = resolveParams(config, [{ name: 'override', values: { nope: 1, shrinkPercent: 'abc', revealTime: Infinity, hookPosition: 'left', transitionDuration: 1, constructor: 1, __proto__x: 1 } }]);
  const codes = r.errors.map((e) => `${e.code}:${e.field}`).sort();
  assert.deepEqual(codes, ['INVALID_VALUE:params.hookPosition', 'INVALID_VALUE:params.revealTime', 'INVALID_VALUE:params.shrinkPercent', 'UNKNOWN_PARAM:params.__proto__x', 'UNKNOWN_PARAM:params.constructor', 'UNKNOWN_PARAM:params.nope', 'UNKNOWN_PARAM:params.transitionDuration']);
});

test('params: reserved engine params are overridable and NONE disables an asset', () => {
  const { config } = validateConfig(CFG);
  const r = resolveParams(config, [{ name: 'column', values: { musicId: 'music-1', musicVolume: '0' } }, { name: 'ui', values: { musicId: 'NONE' } }]);
  assert.deepEqual(r.errors, []);
  assert.equal(r.params.musicId, null);
  assert.equal(r.params.musicVolume, 0);
});

test('params: short video policy clamps the reveal and reports it', () => {
  const { params, adjustments } = applySourcePolicy({ revealTime: 5, transitionDuration: 0.6 }, { duration: 2 });
  assert.equal(params.revealTime, 1.4);
  assert.equal(adjustments.length, 1);
  assert.equal(applySourcePolicy({ revealTime: 0, transitionDuration: 0.6 }, { duration: 0.2 }).params.revealTime, 0);
  assert.equal(applySourcePolicy({ revealTime: 5, transitionDuration: 0.6 }, { duration: 12 }).adjustments.length, 0);
});

test('params: reconcile keeps compatible values, resets invalid, reports dropped', () => {
  const { config } = validateConfig(CFG);
  const r = reconcileParams({ revealTime: 3, shrinkPercent: 99, oldThing: 1, hookPosition: 'center' }, config);
  assert.equal(r.params.revealTime, 3);
  assert.equal(r.params.hookPosition, 'center');
  assert.deepEqual(r.reset, ['shrinkPercent']);
  assert.equal(r.params.shrinkPercent, 20);
  assert.deepEqual(r.dropped, ['oldThing']);
});

test('inputs: blank challenge is an error, leading zeros are kept, markup is cleaned', () => {
  const r = validateInputs({ number: '001', hookHtml: '', challengeHtml: '' });
  assert.equal(r.inputs.number, '001');
  assert.ok(r.errors.some((e) => e.code === 'CHALLENGE_REQUIRED'));
  const r2 = validateInputs({ number: 7, hookHtml: '<script>x</script>', challengeHtml: 'Sell <b>me</b> this pen<img src=x onerror=1>' });
  assert.equal(r2.inputs.number, '7');
  assert.equal(r2.inputs.hookHtml, '', 'a hook with nothing visible counts as blank');
  assert.ok(!r2.inputs.challengeHtml.includes('onerror'));
  assert.ok(r2.warnings.some((w) => w.code === 'HTML_SANITIZED'));
  assert.deepEqual(r2.errors, []);
});

test('coerce: checkbox and asset', () => {
  assert.equal(coerceValue({ type: 'checkbox' }, 'yes').value, true);
  assert.equal(coerceValue({ type: 'checkbox' }, 'maybe').ok, false);
  assert.equal(coerceValue({ type: 'asset' }, 'none').value, null);
  assert.equal(coerceValue({ type: 'asset' }, '../etc/passwd').ok, false);
});
