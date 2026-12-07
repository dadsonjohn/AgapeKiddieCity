require('../test-support/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeClassLevel, sectionForClass, sectionRank, classRank } = require('../constants');

test('normalizeClassLevel keeps valid levels and falls back to the first', () => {
  assert.equal(normalizeClassLevel('Primary', 'Primary 3'), 'Primary 3');
  assert.equal(normalizeClassLevel('Primary', 'Primary 9'), 'Primary 1');
  assert.equal(normalizeClassLevel('Kindergarten', 'Kindergarten 2'), 'Kindergarten 2');
  assert.equal(normalizeClassLevel('Kindergarten', 'Nope'), 'Kindergarten 1');
  assert.equal(normalizeClassLevel('Nowhere', 'x'), null);
});

test('sectionForClass and ordering are consistent', () => {
  assert.equal(sectionForClass('Primary 2'), 'Primary');
  assert.equal(sectionForClass('Kindergarten 1'), 'Kindergarten');
  assert.equal(sectionForClass('Nursery 1'), 'Nursery');
  assert.equal(sectionForClass('Crèche'), 'Crèche');
  assert.ok(sectionRank('Crèche') < sectionRank('Nursery'));
  assert.ok(sectionRank('Nursery') < sectionRank('Kindergarten'));
  assert.ok(sectionRank('Kindergarten') < sectionRank('Primary'));
  assert.ok(classRank('Crèche') < classRank('Primary 6'));
});
