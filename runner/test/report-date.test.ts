// The nightly report is named by the morning that reads it: an evening batch
// (18:00 UTC or later) belongs to the next day, a daytime batch to its own day.
// Before the fix every batch was dated start + 12 h (handoff item 22).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { reportDate } from '../src/report.ts';

test('an evening batch is dated the next day, a daytime batch its own day', () => {
  assert.equal(reportDate('2025-03-12T22:00:00Z'), '2025-03-13'); // the recorded nights keep their names
  assert.equal(reportDate('2025-03-13T22:00:00Z'), '2025-03-14');
  assert.equal(reportDate('2026-11-25T13:13:00Z'), '2026-11-25'); // the stray "tomorrow" file of item 22
  assert.equal(reportDate('2026-11-25T17:59:59Z'), '2026-11-25');
  assert.equal(reportDate('2026-11-25T18:00:00Z'), '2026-11-26');
  assert.equal(reportDate('2026-11-30T23:30:00Z'), '2026-12-01'); // across a month end
});

test('a first batch has no "new since last night" label; a second one compares', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-first-'));
  try {
    const rec = (batchId: string, startedAt: string) =>
      JSON.stringify({ runId: `${batchId}_cart-001`, batchId, startedAt, suite: 'regression', caseId: 'cart-001', flow: 'x', platform: 'web-chromium', surface: 'web', build: 'b', ok: false, durationMs: 1000, failureClass: 'app', error: 'boom', logPath: 'l', mode: 'live', env: 'local' });
    const run = () =>
      spawnSync('node', ['runner/src/cli.ts', 'report', '--nightly', '--out', path.join(dir, 'n.md')], {
        cwd: path.resolve(import.meta.dirname, '..', '..'),
        env: { ...process.env, MOCK_RESULTS_DIR: dir },
        encoding: 'utf8',
      });
    fs.writeFileSync(path.join(dir, 'runs.jsonl'), rec('20261125T100000Z_regression_web', '2026-11-25T10:00:00Z') + '\n');
    let r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    let text = fs.readFileSync(path.join(dir, 'n.md'), 'utf8');
    assert.ok(!text.includes('new since last night'), text);
    assert.match(text, /first run, no previous batch/);
    assert.match(text, /New failures: not known/);

    fs.appendFileSync(path.join(dir, 'runs.jsonl'), rec('20261126T100000Z_regression_web', '2026-11-26T10:00:00Z') + '\n');
    r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    text = fs.readFileSync(path.join(dir, 'n.md'), 'utf8');
    assert.match(text, /failed last night too/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
