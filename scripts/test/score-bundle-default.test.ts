// Tests for the phase 4D scorer change: in --scenario mode the bundle defaults
// to the BUNDLE_DIR environment variable, else results/bundle (repo-root relative).
// The explicit mode still requires --bundle; a missing folder is exit 2.
// Temp folders are removed by the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'score-test-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120000 });

test('--scenario mode: the bundle defaults to BUNDLE_DIR, else results/bundle', () => {
  // a perfect bundle generated into a temp folder, scored with only BUNDLE_DIR set
  const bundle = path.join(tmp(), 'b');
  const gen = node(['scripts/record-perfect.ts', 'baseline-clean', '--out', bundle]);
  assert.equal(gen.status, 0, gen.stdout + gen.stderr);

  const out = tmp();
  const r = node(['scripts/score.ts', '--scenario', 'baseline-clean', '--out', out], { BUNDLE_DIR: bundle });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const card = JSON.parse(fs.readFileSync(path.join(out, 'scorecard.json'), 'utf8'));
  assert.equal(card.score, 100);
  assert.equal(card.verdict, 'PASS');
});

test('--scenario mode: a missing default bundle folder gives exit 2 with the reason', () => {
  const nowhere = path.join(tmp(), 'does-not-exist');
  const r = node(['scripts/score.ts', '--scenario', 'baseline-clean'], { BUNDLE_DIR: nowhere });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /bundle/i);

  // and with no BUNDLE_DIR at all, the default results/bundle must exist
  const r2 = node(['scripts/score.ts', '--scenario', 'baseline-clean'], { BUNDLE_DIR: '' });
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /bundle/i);
});

test('the explicit mode still requires --bundle (no default there)', () => {
  const r = node(['scripts/score.ts', '--expected', 'scenarios/baseline-clean/expected.yaml', '--sources', 'mock-tools', '--tracker-file', 'mock-tools/tracker/project.yaml', '--tracker-sha256', '0'.repeat(64)]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /missing argument|--bundle/);
});
