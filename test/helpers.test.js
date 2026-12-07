require('../test-support/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseId, parseISODate, mapInvoice, compareInvoices,
  isMissingTable, isMissingColumn, isMissingUniqueConstraint, isMissingFunction
} = require('../routes/helpers');

test('parseId only accepts digits', () => {
  assert.equal(parseId('123'), 123);
  assert.equal(parseId('0'), 0);
  assert.equal(parseId('abc'), null);
  assert.equal(parseId('12.5'), null);
  assert.equal(parseId(''), null);
  assert.equal(parseId(null), null);
  assert.equal(parseId(undefined), null);
});

test('parseISODate accepts real YYYY-MM-DD dates only', () => {
  assert.equal(parseISODate('2026-12-07'), '2026-12-07');
  assert.equal(parseISODate('2024-02-29'), '2024-02-29');
  assert.equal(parseISODate('2026-02-29'), null); // not a leap year
  assert.equal(parseISODate('2026-13-01'), null);
  assert.equal(parseISODate('2026-12-32'), null);
  assert.equal(parseISODate('not-a-date'), null);
  assert.equal(parseISODate('2026/12/07'), null);
});

test('mapInvoice clamps balance_due at zero', () => {
  const base = { id: 1, amount_billed: 1200, amount_paid: 1700, pupil: { full_name: 'Ama', section: 'Primary', class_level: 'Primary 1' } };
  assert.equal(mapInvoice(base).balance_due, 0);
  assert.equal(mapInvoice({ ...base, amount_paid: 200 }).balance_due, 1000);
  assert.equal(mapInvoice({ ...base, pupil: null }).pupil_name, 'Unknown pupil');
});

test('missing-schema detection helpers', () => {
  assert.equal(isMissingTable({ code: 'PGRST205' }), true);
  assert.equal(isMissingTable({ code: '42P01' }), true);
  assert.equal(isMissingTable({ code: '23505' }), false);
  assert.equal(isMissingColumn({ code: 'PGRST204', message: 'Could not find the date_of_birth column' }, 'date_of_birth'), true);
  assert.equal(isMissingUniqueConstraint({ code: '42P10', message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification' }), true);
  assert.equal(isMissingFunction({ code: 'PGRST202', message: 'Could not find the function public.record_payment' }), true);
  assert.equal(isMissingFunction({ code: 'P0001', message: 'OVERPAYMENT:100.00' }), false);
});
