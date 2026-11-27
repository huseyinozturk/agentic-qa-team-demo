// Tests for scripts/workspace.ts (phase 7A): where the workspace lives, the
// marker, init/refresh/reset rules, what refresh keeps byte for byte, the
// status shape and the briefs. No run, no model. Every test points QA_WORKSPACE
// at a private temp folder outside the repository; temp folders are removed by
// the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const ws = (args: string[], qaWorkspace: string, env: Record<string, string> = {}) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, QA_WORKSPACE: qaWorkspace, TEAM_CONFIG: '', ...env },
    encoding: 'utf8',
    timeout: 120_000,
  });

const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('the location rule: inside the repository is refused; a foreign folder is never touched; unknown scenarios too', () => {
  const inside = path.join(ROOT, 'tmp-ws-test');
  const r = ws(['init', '--scenario', 'baseline-clean'], inside);
  assert.equal(r.status, 2);
  assert.match(r.stdout + r.stderr, /outside the repository/);
  assert.ok(!fs.existsSync(inside));

  const base = tmp();
  const foreign = path.join(base, 'foreign');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'precious.txt'), 'keep');
  const r2 = ws(['init', '--scenario', 'baseline-clean'], foreign);
  assert.equal(r2.status, 2);
  assert.match(r2.stdout + r2.stderr, /already exists/);
  assert.equal(fs.readFileSync(path.join(foreign, 'precious.txt'), 'utf8'), 'keep');

  const r3 = ws(['init', '--scenario', 'no-such'], path.join(base, 'ws'));
  assert.equal(r3.status, 2);
  assert.match(r3.stdout + r3.stderr, /unknown scenario/);
  assert.ok(!fs.existsSync(path.join(base, 'ws')));

  // resetting / refreshing a folder without the marker: refused, nothing touched
  assert.equal(ws(['reset', '--yes'], foreign).status, 2);
  assert.ok(fs.existsSync(path.join(foreign, 'precious.txt')));
  assert.equal(ws(['refresh'], foreign).status, 2);
  assert.ok(fs.existsSync(path.join(foreign, 'precious.txt')));
});

test('init creates the arena layout plus the marker; a second init says already exists; status has the documented shape', () => {
  const base = tmp();
  const dir = path.join(base, 'ws');
  const r = ws(['init', '--scenario', 'baseline-clean'], dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);

  for (const p of ['.workspace.json', '.claude', 'inputs', 'docs/qa-team/roster.json', 'docs/qa-team/settings', 'scripts', 'results']) {
    assert.ok(fs.existsSync(path.join(dir, p)), `the workspace needs ${p}`);
  }
  // the Lead's review script, its redactor and the runner source it imports
  for (const p of ['scripts/lead-check.ts', 'scripts/redact.ts', 'runner/src/lib.ts', 'runner/src/lint.ts', 'runner/src/report.ts']) {
    assert.ok(fs.existsSync(path.join(dir, p)), `the workspace needs ${p}`);
  }
  const check = spawnSync('node', ['scripts/lead-check.ts'], { cwd: dir, env: { ...process.env, TEAM_CONFIG: '' }, encoding: 'utf8', timeout: 120_000 });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.doesNotMatch(check.stdout + check.stderr, /MODULE_NOT_FOUND|Cannot find module/);
  // a fresh workspace: no brief was handed off, so nothing is accepted
  assert.match(check.stdout, /OPEN/);
  assert.doesNotMatch(check.stdout, /ACCEPT/);
  const marker = readJson(path.join(dir, '.workspace.json'));
  assert.equal(marker.project, 'tokenmart');
  assert.equal(marker.scenario, 'baseline-clean');
  assert.ok(marker.createdAt && marker.refreshedAt);
  assert.equal(new Set(fs.readdirSync(path.join(dir, 'docs/qa-team/lead/tasks')).filter((n) => /-bench-/.test(n))).size, 8, 'the five role briefs and the three step briefs');

  const again = ws(['init', '--scenario', 'baseline-clean'], dir);
  assert.equal(again.status, 2);
  assert.match(again.stdout + again.stderr, /already exists/);

  // the status view
  const st = ws(['status', '--json'], dir);
  assert.equal(st.status, 0);
  const j = JSON.parse(st.stdout);
  assert.equal(j.exists, true);
  assert.equal(j.path, fs.realpathSync(dir));
  assert.equal(j.scenario, 'baseline-clean');
  assert.equal(j.running, null);
  assert.deepEqual(j.roles.map((x: any) => x.role), ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']);
  for (const role of j.roles) {
    assert.ok(role.model, `${role.role} has a model`);
    assert.ok(role.brief && typeof role.brief.text === 'string' && role.brief.file.endsWith(`-bench-${role.role}.md`));
    assert.equal(role.brief.edited, false);
    assert.deepEqual(role.outputs, []);
    assert.equal(role.lastRun, null);
  }

  // no workspace: exists false, exit 0
  const none = ws(['status', '--json'], path.join(base, 'nothing'));
  assert.equal(none.status, 0);
  assert.deepEqual(JSON.parse(none.stdout), { exists: false, path: fs.realpathSync(base) + '/nothing', roles: [], running: null, strategy: { exists: false }, steps: [], change: null });
});

test('the Lead\'s check reads the workspace\'s own inputs: a source only they have is accepted, a missing one is rejected', () => {
  const base = tmp();
  const dir = path.join(base, 'ws');
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], dir).status, 0);
  const check = () =>
    spawnSync('node', ['scripts/lead-check.ts'], { cwd: dir, env: { ...process.env, TEAM_CONFIG: '' }, encoding: 'utf8', timeout: 120_000 });

  // a fresh workspace: every brief is still to-do, so each is OPEN (never
  // ACCEPT), names the outputs it found and the ones it did not, and exits 0
  const fresh = check();
  assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
  assert.doesNotMatch(fresh.stdout + fresh.stderr, /MODULE_NOT_FOUND|Cannot find module/);
  assert.doesNotMatch(fresh.stdout, /ACCEPT/, fresh.stdout);
  assert.match(fresh.stdout, /OPEN\s+2026-03-16-bench-watcher\s+\(watcher\)\n\s+- status is to-do: not handed off, nothing re-derived\n\s+- named output not found: docs\/qa-team\/watch\/2026-03-16\.md/, fresh.stdout);
  // a placeholder output counts when a matching file exists
  fs.mkdirSync(path.join(dir, 'docs/qa-team/watch'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/qa-team/watch/2026-03-16.md'), '# watch\n');
  fs.mkdirSync(path.join(dir, 'docs/cases'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/cases/cart.md'), '# Cases: cart\n');
  const found = check();
  assert.match(found.stdout, /OPEN\s+2026-03-16-bench-watcher[^\n]*\n[^\n]*\n\s+- named output found: docs\/qa-team\/watch\/2026-03-16\.md/, found.stdout);
  assert.match(found.stdout, /OPEN\s+2026-03-16-bench-analyst[\s\S]*?named output found: docs\/cases\/<area>\.md/, found.stdout);
  fs.rmSync(path.join(dir, 'docs/cases/cart.md'));

  // a section only this workspace's inputs have (the repository's fixtures do not)
  fs.appendFileSync(path.join(dir, 'inputs/docs/prd.md'), '\n### §88 A workspace-only statement\n\n§88.88 This statement exists only in this workspace.\n');
  const caseFile = path.join(dir, 'docs/cases/catalog.md');
  const taskFile = path.join(dir, 'docs/qa-team/lead/tasks/2026-03-16-handoff-analyst.md');
  const caseText = (source: string) =>
    [
      '# Cases: catalog',
      '',
      '## lead-777: Browse the catalog',
      'type: regression | suite: regression | tickets: TM-101 | status: ready',
      '',
      `1. Open the catalog. Source: ${source}`,
      '',
    ].join('\n');
  fs.writeFileSync(caseFile, caseText('PRD §88.88'));
  fs.writeFileSync(
    taskFile,
    [
      '---',
      'id: 2026-03-16-handoff-analyst',
      'from: qa-lead',
      'to: analyst',
      'status: done',
      'cases: [lead-777]',
      'tickets: [TM-101]',
      '---',
      '## Result',
      '',
      '- `docs/cases/catalog.md`',
      '',
      '## Evidence',
      '',
      '- read `inputs/docs/prd.md`',
      '',
    ].join('\n'),
  );

  const ok = check();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /ACCEPT\s+2026-03-16-handoff-analyst/, ok.stdout);

  // a section the workspace's inputs do not have is rejected: the check reads the workspace, not the repository
  fs.writeFileSync(caseFile, caseText('PRD §99.9'));
  const bad = check();
  assert.equal(bad.status, 0, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /REJECT\s+2026-03-16-handoff-analyst/, bad.stdout);
  assert.match(bad.stdout, /lead-777: source "PRD §99\.9" does not exist/, bad.stdout);
});

test('refresh replaces the inputs and keeps every role output byte for byte; an edited brief is reset and the .orig removed', () => {
  const base = tmp();
  const dir = path.join(base, 'ws');
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], dir).status, 0);

  // role outputs of all five roles, a cost log and a foreign file under results/
  const out: Record<string, string> = {
    'docs/cases/cart.md': 'case text',
    'docs/qa-team/watch/2026-03-16.md': 'watch text',
    'docs/qa-team/runs/2026-03-16-nightly.md': 'nightly text',
    'docs/qa-team/lead/reviews/2026-03-16-review.md': 'review text',
    'docs/qa-team/lead/tickets-to-file.json': '{ "drafts": [] }',
    'docs/qa-team/testid-requests.md': 'tid text',
    'e2e/flows/cart/cart-001.yaml': 'flow text',
    'docs/qa-team/cost.tsv': 'date\trole\n', // the head only; the point is that it is kept
    'results/keep.txt': 'keep me',
    'docs/qa-team/lead/tasks/2026-03-01-owner-note.md': 'an owner note in the tasks folder',
  };
  for (const [p, text] of Object.entries(out)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), text);
  }
  // a sentinel in the inputs side: refresh must replace it
  fs.writeFileSync(path.join(dir, 'inputs', 'sentinel.txt'), 'old input');
  // edit one brief and note the original
  const brief = path.join(dir, 'docs', 'qa-team', 'lead', 'tasks', '2026-03-16-bench-watcher.md');
  assert.equal(ws(['brief-set', 'watcher', '--file', path.join(base, 'missing')], dir).status, 2, 'a missing file is refused');
  const briefFile = path.join(base, 'b.md');
  fs.writeFileSync(briefFile, 'edited brief');
  assert.equal(ws(['brief-set', 'watcher', '--file', briefFile], dir).status, 0);
  assert.equal(fs.readFileSync(brief, 'utf8'), 'edited brief');
  assert.ok(fs.existsSync(`${brief}.orig`));

  const r = ws(['refresh'], dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /resets the brief/);
  // the scripts folder is replaced from the fresh arena: the Lead's check is back
  for (const p of ['scripts/lead-check.ts', 'scripts/redact.ts', 'runner/src/lib.ts', 'runner/src/lint.ts', 'runner/src/report.ts']) {
    assert.ok(fs.existsSync(path.join(dir, p)), `${p} after refresh`);
  }
  const check = spawnSync('node', ['scripts/lead-check.ts'], { cwd: dir, env: { ...process.env, TEAM_CONFIG: '' }, encoding: 'utf8', timeout: 120_000 });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.doesNotMatch(check.stdout + check.stderr, /MODULE_NOT_FOUND|Cannot find module/);
  // outputs and other state: byte for byte
  for (const [p, text] of Object.entries(out)) {
    assert.equal(fs.readFileSync(path.join(dir, p), 'utf8'), text, `${p} must be kept byte for byte`);
  }
  // the input side is replaced, the marker moved on, the brief reset (and no stale .orig)
  assert.ok(!fs.existsSync(path.join(dir, 'inputs', 'sentinel.txt')), 'inputs/ is replaced as a whole');
  assert.notEqual(fs.readFileSync(brief, 'utf8'), 'edited brief');
  assert.ok(!fs.existsSync(`${brief}.orig`), 'the reset removed the stale original');
  const st = JSON.parse(ws(['status', '--json'], dir).stdout);
  assert.ok(st.refreshedAt >= st.createdAt);
  const w = st.roles.find((x: any) => x.role === 'watcher');
  assert.equal(w.brief.edited, false);
  assert.ok(w.outputs.includes('docs/qa-team/watch/2026-03-16.md'));
  assert.ok(w.lastRun === null);
  // another scenario on refresh
  const other = ws(['refresh', '--scenario', 'payment-outage'], dir);
  assert.equal(other.status, 0, other.stdout + other.stderr);
  assert.equal(readJson(path.join(dir, '.workspace.json')).scenario, 'payment-outage');
});

test('the briefs: edit, keep the original once, restore; and the reset rules', () => {
  const base = tmp();
  const dir = path.join(base, 'ws');
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], dir).status, 0);
  const brief = path.join(dir, 'docs', 'qa-team', 'lead', 'tasks', '2026-03-16-bench-analyst.md');
  const first = fs.readFileSync(brief, 'utf8');

  const f1 = path.join(base, 'f1.md');
  fs.writeFileSync(f1, 'first edit');
  assert.equal(ws(['brief-set', 'analyst', '--file', f1], dir).status, 0);
  const f2 = path.join(base, 'f2.md');
  fs.writeFileSync(f2, 'second edit');
  assert.equal(ws(['brief-set', 'analyst', '--file', f2], dir).status, 0);
  assert.equal(fs.readFileSync(`${brief}.orig`, 'utf8'), first, 'the original is kept once, from the first edit');
  assert.equal(fs.readFileSync(brief, 'utf8'), 'second edit');

  const tooBig = path.join(base, 'big.md');
  fs.writeFileSync(tooBig, 'x'.repeat(20_001));
  assert.equal(ws(['brief-set', 'analyst', '--file', tooBig], dir).status, 2);

  assert.equal(ws(['brief-reset', 'analyst'], dir).status, 0);
  assert.equal(fs.readFileSync(brief, 'utf8'), first);
  assert.ok(!fs.existsSync(`${brief}.orig`));
  assert.equal(ws(['brief-reset', 'analyst'], dir).status, 2, 'restoring an unedited brief is refused');
  assert.equal(ws(['brief-set', 'nobody', '--file', f1], dir).status, 2);

  // reset: --yes required
  assert.equal(ws(['reset'], dir).status, 2);
  assert.ok(fs.existsSync(dir), 'without --yes nothing is deleted');
  assert.equal(ws(['reset', '--yes'], dir).status, 0);
  assert.ok(!fs.existsSync(dir));
});
