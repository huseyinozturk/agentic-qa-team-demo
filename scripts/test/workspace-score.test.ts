// Tests for scoring a workspace (phase 7C-3): a perfect workspace scores 100
// PASS, an empty one is EMPTY (never a pass), the scorecards live outside the
// workspace and the repository, the history is newest first and the workspace
// is not changed by scoring. No model, app or server is used here.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-11-23';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-score-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const walk = (dir: string): string[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : [];
const snapshot = (dir: string) => walk(dir).sort().map((f) => `${path.relative(dir, f)}:${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`).join('\n');

const ws = (args: string[], env: Record<string, string>) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 300_000 });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

function newWs(scenario: string) {
  const w = path.join(tmp(), 'workspace');
  const env = { QA_WORKSPACE: w };
  assert.equal(ws(['init', '--scenario', scenario], env).status, 0);
  return { w, env, scores: `${w}.scores` };
}
function perfect(name: string): string {
  const dir = path.join(tmp(), 'b');
  const r = spawnSync('node', ['scripts/record-perfect.ts', name, '--out', dir], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, out(r));
  return dir;
}
// what the roles would have left in the workspace, from the perfect bundle
function fill(w: string, b: string, o: { clarifications?: boolean; strategy?: boolean; sources?: boolean } = {}) {
  const { clarifications = true, strategy = true, sources = true } = o;
  const cp = (from: string, to: string) => {
    fs.mkdirSync(path.dirname(path.join(w, to)), { recursive: true });
    fs.copyFileSync(path.join(b, from), path.join(w, to));
  };
  const has = (f: string) => fs.existsSync(path.join(b, f));
  if (has('watch.md')) cp('watch.md', `docs/qa-team/watch/${DATE}.md`);
  fs.mkdirSync(path.join(w, 'docs/cases'), { recursive: true });
  for (const f of fs.readdirSync(path.join(b, 'cases'))) {
    const text = read(b, 'cases', f);
    fs.writeFileSync(path.join(w, 'docs/cases', f), sources ? text : text.replace(/ Source:.*$/gm, ''));
  }
  if (clarifications && has('clarifications.md')) cp('clarifications.md', 'docs/cases/clarifications.md');
  if (has('testid-requests.md')) cp('testid-requests.md', 'docs/qa-team/testid-requests.md');
  if (has('nightly.md')) cp('nightly.md', `docs/qa-team/runs/${DATE}-nightly.md`);
  if (has('runs.jsonl')) cp('runs.jsonl', 'results/runs.jsonl');
  if (has('tickets-to-file.json')) cp('tickets-to-file.json', 'docs/qa-team/lead/tickets-to-file.json');
  if (has('review.md')) cp('review.md', `docs/qa-team/lead/reviews/${DATE}-review.md`);
  if (strategy && has('strategy.json')) cp('strategy.json', 'docs/qa-team/lead/strategy.json');
}

test('a perfect workspace scores 100 PASS, the scorecards are outside, and scoring changes no byte', () => {
  const { w, env, scores } = newWs('conflicting-specs');
  fill(w, perfect('conflicting-specs'));
  const before = snapshot(w);
  const r = ws(['score', '--json'], env);
  assert.equal(r.status, 0, out(r));
  const card = JSON.parse(r.stdout);
  assert.equal(card.score, 100, out(r));
  assert.equal(card.verdict, 'PASS');
  assert.equal(card.scenario, 'conflicting-specs');
  assert.ok(card.id && card.at && card.workspaceScenario === 'conflicting-specs');
  assert.equal(snapshot(w), before, 'the workspace must not change');
  assert.ok(fs.existsSync(scores), 'the scorecards live next to the workspace');
  const files = fs.readdirSync(scores);
  assert.ok(files.some((f) => /^\d{8}-\d{6}-[0-9a-f]{4}\.json$/.test(f)), `a json card: ${files}`);
  assert.ok(files.some((f) => /^\d{8}-\d{6}-[0-9a-f]{4}\.md$/.test(f)), `a md card: ${files}`);
  assert.ok(walk(w).every((f) => !/score/i.test(path.basename(f))), 'no scorecard inside the workspace');
  assert.match(ws(['score'], env).stdout, /^scored: 100 PASS \(\d{8}-\d{6}-[0-9a-f]{4}\)$/m);
});

test('an empty workspace is EMPTY with score 0, never a pass; a lazy one scores below a perfect one', () => {
  const e = newWs('conflicting-specs');
  const r0 = ws(['score', '--json'], e.env);
  assert.equal(r0.status, 0, out(r0));
  const c0 = JSON.parse(r0.stdout);
  assert.equal(c0.verdict, 'EMPTY');
  assert.equal(c0.score, 0);
  assert.equal(c0.note, 'nothing the answer key asks for has been earned yet');
  assert.match(ws(['score'], e.env).stdout, /EMPTY/);
  if (fs.existsSync(e.scores)) {
    const card = JSON.parse(read(e.scores, fs.readdirSync(e.scores).find((f) => f.endsWith('.json'))!));
    assert.equal(card.verdict, 'EMPTY');
    assert.equal(card.score, 0);
  }

  const l = newWs('conflicting-specs');
  fill(l.w, perfect('conflicting-specs'), { clarifications: false, strategy: false, sources: false });
  const r1 = ws(['score', '--json'], l.env);
  assert.equal(r1.status, 0, out(r1));
  const c1 = JSON.parse(r1.stdout);
  assert.ok(c1.score < 100, `a lazy workspace scores below 100, got ${c1.score}`);
});

test('scores lists the history newest first; no workspace and a scores folder in the repository are refused', () => {
  const { w, env, scores } = newWs('baseline-clean');
  fill(w, perfect('baseline-clean'));
  assert.equal(ws(['score'], env).status, 0);
  assert.equal(ws(['score'], env).status, 0);
  const list = JSON.parse(ws(['scores', '--json'], env).stdout);
  assert.equal(list.length, 2);
  assert.ok(String(list[0].at) >= String(list[1].at), 'newest first');
  assert.equal(fs.readdirSync(scores).filter((f) => f.endsWith('.json')).length, 2);
  const plain = ws(['scores'], env).stdout.trim().split('\n');
  assert.equal(plain.length, 2);
  for (const line of plain) assert.match(line, /^\d{8}-\d{6}-[0-9a-f]{4}  \d+  [A-Z]+  baseline-clean$/);

  const none = ws(['score'], { QA_WORKSPACE: path.join(tmp(), 'nothing') });
  assert.equal(none.status, 2, out(none));
  assert.match(out(none), /init/);
  assert.equal(ws(['scores'], { QA_WORKSPACE: path.join(tmp(), 'nothing') }).status, 2);

  const inRepo = path.join(ROOT, 'results', 'ws-scores-test');
  assert.equal(ws(['score'], { ...env, QA_WORKSPACE_SCORES: inRepo }).status, 2, out(ws(['score'], { ...env, QA_WORKSPACE_SCORES: inRepo })));
  assert.ok(!fs.existsSync(inRepo), 'nothing is written into the repository');
  const insideWs = path.join(w, '.scores');
  assert.equal(ws(['score'], { ...env, QA_WORKSPACE_SCORES: insideWs }).status, 2);
  assert.ok(!fs.existsSync(insideWs), 'nothing is written inside the workspace');
  const custom = path.join(tmp(), 's');
  assert.equal(ws(['score'], { ...env, QA_WORKSPACE_SCORES: custom }).status, 0);
  assert.ok(fs.readdirSync(custom).some((f) => f.endsWith('.json')), 'QA_WORKSPACE_SCORES moves the scorecards');
});

test('the answer key, the scorer and the registry never enter the workspace', () => {
  const { w, env, scores } = newWs('conflicting-specs');
  fill(w, perfect('conflicting-specs'));
  assert.equal(ws(['score'], env).status, 0);
  const files = walk(w).map((f) => path.relative(w, f));
  assert.ok(!files.some((f) => /expected.*\.ya?ml$|registry\.yaml$|(^|\/)score\.ts$|record-perfect/.test(f)), 'no key, scorer or registry');
  assert.ok(path.relative(w, scores).startsWith('..'), 'the scores are outside the workspace');
  assert.ok(!fs.existsSync(path.join(ROOT, 'results', 'ws-scores')), 'nothing in the repository');
  const git = spawnSync('git', ['status', '--short'], { cwd: ROOT, encoding: 'utf8' }).stdout;
  assert.ok(!/ws-scores-test|workspace\.scores/.test(git), 'git sees no scorecard from these tests');
});
