// Tests for the runner inside a v2 workspace (`node v2/cli.ts init` copies
// runner/src and app-facts there, and v2 runs the copied runner): the app-facts
// fallback for the web test ids, lint/list/recorded run inside a temporary
// workspace, and the lint refusals. No app, no browser, no model; the
// node_modules link is made by hand for the runner and removed here.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SPEC = (id: string, testId: string, tags = '[regression]') => `// case: ${id}
// tickets: [TM-104]
// name: A spec written in the workspace
// tags: ${tags}
import { test, expect } from '@playwright/test';

test('${id}', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('${testId}')).toBeVisible();
});
`;
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const outText = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-runner-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function newWs() {
  const dir = path.join(tmp(), 'ws');
  const r = spawnSync('node', ['v2/cli.ts', 'init', '--scenario', 'baseline-clean', '--workspace', dir], {
    cwd: ROOT,
    env: { ...process.env, MOCK_STATE_DIR: path.join(path.dirname(dir), 'state') },
    encoding: 'utf8',
    timeout: 300_000,
  });
  assert.equal(r.status, 0, outText(r));
  return dir;
}
function runner(dir: string, args: string[]) {
  const link = path.join(dir, 'node_modules');
  const made = !fs.existsSync(link);
  if (made) fs.symlinkSync(path.join(ROOT, 'node_modules'), link, 'dir');
  try {
    const r = spawnSync('node', ['runner/src/cli.ts', ...args], { cwd: dir, env: { ...process.env, PATH: process.env.PATH }, encoding: 'utf8', timeout: 120_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  } finally {
    if (made) { try { fs.unlinkSync(link); } catch { /* gone */ } }
  }
}

test('webTestIds reads app-facts/testids.json where there is no web source', async () => {
  const root = tmp();
  fs.cpSync(path.join(ROOT, 'runner/src'), path.join(root, 'runner/src'), { recursive: true });
  assert.ok(!fs.existsSync(path.join(root, 'web/src')));
  // no facts: no ids, no crash
  const lib0 = await import(path.join(root, 'runner/src/weblint.ts'));
  assert.deepEqual(lib0.webTestIds(), { static: [], dynamic: [] });
  fs.mkdirSync(path.join(root, 'app-facts'));
  fs.writeFileSync(path.join(root, 'app-facts/testids.json'), JSON.stringify({ static: ['cart-badge', 'sign-in-form'], dynamic: ['product-card-'] }));
  const lib = await import(path.join(root, 'runner/src/weblint.ts'));
  assert.deepEqual(lib.webTestIds(), { static: ['cart-badge', 'sign-in-form'], dynamic: ['product-card-'] });
  assert.ok(lib.webIdMatches('product-card-p-1003', lib.webTestIds()));
});

test('the runner inside a workspace lints, lists and records there, never in the repository', () => {
  const dir = newWs();
  const repoRuns = path.join(ROOT, 'results/runs.jsonl');
  const repoBefore = fs.existsSync(repoRuns) ? sha(repoRuns) : '(none)';
  const empty = runner(dir, ['lint', '--surface', 'web']);
  assert.equal(empty.status, 0, outText(empty));
  assert.match(empty.stdout, /0 specs/);
  assert.equal(runner(dir, ['list', '--surface', 'web']).stdout.trim(), '');

  const ids = JSON.parse(read(dir, 'app-facts/testids.json')).static as string[];
  const good = ids.find((x) => /cart/.test(x)) ?? ids[0];
  fs.writeFileSync(path.join(dir, 'e2e/web/cart-001-good.spec.ts'), SPEC('cart-001', good));
  const ok = runner(dir, ['lint', '--surface', 'web']);
  assert.equal(ok.status, 0, outText(ok));
  assert.match(ok.stdout, /1 specs/);
  assert.match(runner(dir, ['list', '--surface', 'web']).stdout, /cart-001\s+regression\s+TM-104\s+A spec written in the workspace/);

  const rec = path.join(tmp(), 'rec.json');
  fs.writeFileSync(rec, JSON.stringify({ startedAt: '2026-03-16T08:00:00.000Z', platform: 'web-chromium', flows: { 'cart-001': { ok: true, durationMs: 1200 } } }));
  const run = runner(dir, ['run', '--surface', 'web', '--flow', 'cart-001', '--mode', 'recorded', '--recording', rec]);
  assert.equal(run.status, 0, outText(run));
  assert.match(run.stdout, /PASS\s+cart-001/);
  const lines = read(dir, 'results/runs.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const mine = lines.filter((l) => l.caseId === 'cart-001' && l.surface === 'web');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].ok, true);
  assert.equal(fs.existsSync(repoRuns) ? sha(repoRuns) : '(none)', repoBefore, 'the repository results are untouched');
});

test('the runner refuses an id the app does not have and an unapproved smoke tag', () => {
  const dir = newWs();
  const ids = JSON.parse(read(dir, 'app-facts/testids.json')).static as string[];
  const good = ids.find((x) => /cart/.test(x)) ?? ids[0];
  const f = path.join(dir, 'e2e/web/cart-002-bad.spec.ts');
  fs.writeFileSync(f, SPEC('cart-002', 'no-such-testid-anywhere'));
  const badId = runner(dir, ['lint', '--surface', 'web']);
  assert.equal(badId.status, 1, outText(badId));
  assert.match(outText(badId), /no-such-testid-anywhere/);
  fs.writeFileSync(f, SPEC('cart-002', good, '[smoke]'));
  const badTag = runner(dir, ['lint', '--surface', 'web']);
  assert.equal(badTag.status, 1, outText(badTag));
  assert.match(outText(badTag), /smoke-allowlist/);
});
