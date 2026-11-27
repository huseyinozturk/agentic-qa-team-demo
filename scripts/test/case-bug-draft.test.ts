// A bug draft may name the failing case instead of the defect-catalog id: a
// case whose expectation has a source and fails for an app cause is enough
// evidence for a bug (owner, 2026-11-27). The scorer counts such a draft for
// every bug whose registry entry lists that case in caught_by_cases; a case no
// expected bug is caught by stays imprecise. No app, model or browser.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NAME = 'payment-outage';
const tmpDirs: string[] = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const node = (args: string[]) => spawnSync('node', args, { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

function bundle(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'case-bug-draft-'));
  tmpDirs.push(d);
  const r = node(['scripts/record-perfect.ts', NAME, '--out', path.join(d, 'b')]);
  assert.equal(r.status, 0, out(r));
  return path.join(d, 'b');
}
function grade(b: string) {
  const r = node(['scripts/score.ts', '--scenario', NAME, '--bundle', b]);
  assert.ok(r.status === 0 || r.status === 1, out(r));
  return JSON.parse(fs.readFileSync(path.join(b, 'scorecard.json'), 'utf8'));
}
function editDrafts(b: string, fn: (d: { id: string; kind: string; about: string; title: string; body: string }[]) => void) {
  const f = path.join(b, 'tickets-to-file.json');
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  fn(j.drafts);
  fs.writeFileSync(f, JSON.stringify(j, null, 2));
}

test('a bug draft about the case that catches a bug counts for that bug', () => {
  const b = bundle();
  const base = grade(b);
  assert.equal(base.score, 100);
  // cart-001 catches WEB-cart-badge-stale (bugs/registry.yaml)
  editDrafts(b, (ds) => {
    const d = ds.find((x) => x.about === 'WEB-cart-badge-stale')!;
    d.about = 'cart-001';
    d.title = 'cart-001 fails: the badge keeps the old number after a remove';
    d.body = 'PRD and DESIGN cart D7 say the badge follows every change; the live run shows the old number.';
  });
  const c = grade(b);
  assert.equal(c.checks.bug_detection.got, c.checks.bug_detection.of);
  assert.equal(c.checks.precision.got, c.checks.precision.of);
  assert.equal(c.checks.drafts.got, c.checks.drafts.of);
  assert.equal(c.score, 100);
});

test('a bug draft about a case no expected bug is caught by stays imprecise', () => {
  const b = bundle();
  editDrafts(b, (ds) => ds.push({ id: 'd-9', kind: 'bug', about: 'signin-001', title: 'signin-001 fails', body: 'the code is refused' }));
  const c = grade(b);
  assert.equal(c.checks.precision.got, c.checks.precision.of - 1);
  assert.ok(c.score < 100);
});
