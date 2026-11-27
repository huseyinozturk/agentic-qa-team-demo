// The nightly report is named by the morning that reads it: an evening batch
// (18:00 UTC or later) belongs to the next day, a daytime batch to its own day.
// Before the fix every batch was dated start + 12 h (handoff item 22).
import test from 'node:test';
import assert from 'node:assert/strict';
import { reportDate } from '../src/report.ts';

test('an evening batch is dated the next day, a daytime batch its own day', () => {
  assert.equal(reportDate('2025-03-12T22:00:00Z'), '2025-03-13'); // the recorded nights keep their names
  assert.equal(reportDate('2025-03-13T22:00:00Z'), '2025-03-14');
  assert.equal(reportDate('2026-11-25T13:13:00Z'), '2026-11-25'); // the stray "tomorrow" file of item 22
  assert.equal(reportDate('2026-11-25T17:59:59Z'), '2026-11-25');
  assert.equal(reportDate('2026-11-25T18:00:00Z'), '2026-11-26');
  assert.equal(reportDate('2026-11-30T23:30:00Z'), '2026-12-01'); // across a month end
});
