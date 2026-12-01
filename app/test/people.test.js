import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanPerson, sameOwner, ownerKey } from '../src/agents.js';

test('cleanPerson: decodes, trims, removes control characters and angle brackets, keeps accents', () => {
  assert.equal(cleanPerson('Anna'), 'Anna');
  assert.equal(cleanPerson('  Anna  '), 'Anna');
  assert.equal(cleanPerson(encodeURIComponent('Zoë Müller')), 'Zoë Müller');
  assert.equal(cleanPerson(encodeURIComponent('<b>Zed</b>\n')), 'bZed/b');
  assert.equal(cleanPerson('A\u0000B\u001fC'), 'ABC');
  assert.equal(cleanPerson('Anna    Maria'), 'Anna Maria');
});

test('cleanPerson: limits length, survives bad input', () => {
  assert.equal(cleanPerson('x'.repeat(100)).length, 40);
  assert.equal(cleanPerson(undefined), '');
  assert.equal(cleanPerson(null), '');
  assert.equal(cleanPerson('%E0%A4%A'), '%E0%A4%A', 'a broken percent sequence is kept as text, not thrown');
});

test('sameOwner: case and surrounding spaces do not matter; different people differ; empty matches only empty', () => {
  assert.ok(sameOwner('Anna', ' anna '));
  assert.ok(sameOwner('ANNA', 'Anna'));
  assert.ok(!sameOwner('Anna', 'Ben'));
  assert.ok(sameOwner('', undefined));
  assert.ok(!sameOwner('Anna', ''), 'a named computer never matches an unnamed video');
  assert.equal(ownerKey(' Ben '), 'ben');
});

import { canSee } from '../src/people.js';
test('canSee: your own items and shared ones, never someone else\'s', () => {
  assert.ok(canSee('Anna', 'Anna'));
  assert.ok(canSee('Anna', ' anna '), 'case and spaces do not matter');
  assert.ok(!canSee('Anna', 'Ben'));
  assert.ok(!canSee('Anna', ''), 'someone with no name does not see a named person\'s items');
  assert.ok(canSee('', 'Ben'), 'an item nobody owns is shared');
  assert.ok(canSee(undefined, ''), 'shared');
});
