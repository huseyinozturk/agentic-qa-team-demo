// Tests for web/src/format.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCents, cartBadgeCount, pageCount } from '../src/format.ts';

test('formatCents: two decimals, integer maths only', () => {
  assert.equal(formatCents(0), 'USD 0.00');
  assert.equal(formatCents(5), 'USD 0.05');
  assert.equal(formatCents(83), 'USD 0.83');
  assert.equal(formatCents(1083), 'USD 10.83');
  assert.equal(formatCents(4990), 'USD 49.90');
  assert.equal(formatCents(100000), 'USD 1000.00');
  assert.equal(formatCents(-1083), '-USD 10.83');
});

test('cartBadgeCount: the sum of the line quantities', () => {
  assert.equal(cartBadgeCount({ lines: [] }), 0);
  assert.equal(cartBadgeCount({ lines: [{ qty: 1 }] }), 1);
  assert.equal(cartBadgeCount({ lines: [{ qty: 2 }, { qty: 3 }] }), 5);
});

test('pageCount: ceil with a minimum of one page', () => {
  assert.equal(pageCount(0, 10), 1);
  assert.equal(pageCount(10, 10), 1);
  assert.equal(pageCount(30, 10), 3);
  assert.equal(pageCount(31, 10), 4);
});
