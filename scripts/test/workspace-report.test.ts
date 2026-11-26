// Tests for the round report (phase 7E): partial data (a role not run, no
// scorecard, no review, missing files) and full data (all five roles, cases,
// specs, the newest runner batch, classes, drafts, a review and a scorecard).
// The report is written next to the scorecards, never inside the workspace or
// the repository, and no model, app or server is used.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-11-25';

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-report-'));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const ws = (args: string[], env: Record<string, string>) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const walk = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))
    : [];
const snapshot = (dir: string) =>
  walk(dir)
    .sort()
    .map((f) => `${path.relative(dir, f)}:${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`)
    .join('\n');

function freshWorkspace() {
  const w = path.join(tmp(), 'workspace');
  const env = { QA_WORKSPACE: w, TEAM_CONFIG: '' };
  const init = ws(['init', '--scenario', 'baseline-clean'], env);
  assert.equal(init.status, 0, out(init));
  const real = fs.realpathSync(w);
  // the fixture runs are stamped 2026-11-25T10:xx; the round starts at the refresh before them
  const markerFile = path.join(real, '.workspace.json');
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  fs.writeFileSync(markerFile, JSON.stringify({ ...marker, refreshedAt: '2026-11-25T09:00:00.000Z' }, null, 2) + '\n');
  return { w: real, env, scores: `${real}.scores` };
}

const write = (base: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
  fs.writeFileSync(path.join(base, rel), text);
};

function runRecord(dir: string, rec: Record<string, unknown>) {
  write(dir, `.runs/${rec.id}.json`, JSON.stringify(rec, null, 2) + '\n');
}

function reportPath(stdout: string): string {
  const lines = stdout.trim().split('\n');
  const last = lines[lines.length - 1];
  assert.match(last, /^report: \//, `the last line is the report path, got: ${last}`);
  return last.replace(/^report: /, '');
}

test('partial data: missing scorecard, review and files are reported, never crash; no role record says not run', () => {
  const { w, env, scores } = freshWorkspace();
  runRecord(w, {
    id: '20261125-100000-aaaa',
    role: 'watcher',
    status: 'done',
    startedAt: '2026-11-25T10:00:00.000Z',
    finishedAt: '2026-11-25T10:00:10.000Z',
    auth: 'subscription',
    model: 'sonnet',
    usd: 0.12,
    turns: 4,
    durationMs: 10_000,
    exitCode: 0,
    denials: 1,
  });
  write(w, `.runs/20261125-100000-aaaa.log`, 'run-agent: start\nrun-agent: denied Bash node scripts/lead-check.ts\n');
  // an unparsable classes.json is reported as missing, not thrown
  write(w, 'docs/qa-team/runs/classes.json', '{not json');

  const before = snapshot(w);
  const r = ws(['report'], env);
  assert.equal(r.status, 0, out(r));
  const file = reportPath(r.stdout);
  assert.ok(file.startsWith(scores + path.sep), `the report lives next to the scorecards: ${file}`);
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(file.replace(/\.md$/, '.json')));
  assert.equal(snapshot(w), before, 'the workspace is not changed by the report');
  assert.ok(!fs.existsSync(path.join(w, '.scores')), 'nothing inside the workspace');

  const md = fs.readFileSync(file, 'utf8');
  assert.match(md, /^# Round report$/m);
  assert.match(md, /scenario: baseline-clean/);
  assert.match(md, new RegExp(`workspace: ${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(md, /not scored yet/);
  assert.match(md, /### watcher/);
  assert.match(md, /- model: sonnet/);
  assert.match(md, /- auth: subscription/);
  assert.match(md, /- denials: 1/);
  assert.match(md, /run-agent: denied Bash node scripts\/lead-check\.ts/);
  assert.match(md, /### analyst/);
  assert.match(md, /not run/);
  assert.match(md, /Lead verdict: no review yet/);
  assert.match(md, /clarifications: missing/);
  assert.match(md, /classes\.json is missing or unreadable|missing \(docs\/qa-team\/runs\/classes\.json\)/);
  assert.match(md, /results\/runs\.jsonl/);

  const json = JSON.parse(fs.readFileSync(file.replace(/\.md$/, '.json'), 'utf8'));
  assert.equal(json.scenario, 'baseline-clean');
  assert.equal(json.workspace, w);
  assert.equal(json.score, null);
  assert.equal(json.roles.length, 5);
  assert.deepEqual(json.roles.map((x: any) => x.role), ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']);
  const watcher = json.roles.find((x: any) => x.role === 'watcher');
  assert.equal(watcher.run.id, '20261125-100000-aaaa');
  assert.deepEqual(watcher.denials, ['run-agent: denied Bash node scripts/lead-check.ts']);
  assert.equal(json.roles.find((x: any) => x.role === 'analyst').run, null);
  assert.equal(json.totals.durationMs, 10_000);
  assert.equal(json.totals.usd, 0.12);
  assert.equal(json.totals.wallMs, 10_000);
  assert.ok(json.missing.includes('results/runs.jsonl'));

  // --json prints the JSON form and still ends with the report path
  const again = ws(['report', '--json'], env);
  assert.equal(again.status, 0, out(again));
  const againPath = reportPath(again.stdout);
  const jsonText = again.stdout.slice(0, again.stdout.lastIndexOf('report: '));
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.scenario, 'baseline-clean');
  assert.equal(parsed.roles.length, 5);
  assert.ok(fs.existsSync(againPath));
});

test('full data: scorecard checks, totals, every role summary, verdicts, runner batch and drafts', () => {
  const { w, env, scores } = freshWorkspace();
  write(
    w,
    'docs/cases/auth.md',
    [
      '# Cases: auth',
      '',
      '## auth-001: Sign in',
      'type: e2e | suite: smoke | tickets: TM-1 | status: ready',
      '',
      '## auth-002: An invalid code is refused',
      'type: e2e | suite: regression | tickets: TM-1 | status: blocked',
      '',
      '## auth-003: Sign out',
      'type: e2e | suite: regression | tickets: TM-2 | status: ready',
      '',
    ].join('\n'),
  );
  write(
    w,
    'docs/cases/clarifications.md',
    ['# Clarifications', '', '## C1: conflicting copy', 'status: open', '', '## C2: a missing gap', 'status: open', ''].join('\n'),
  );
  write(w, 'e2e/web/auth-001.spec.ts', '// case: auth-001\n');
  write(w, 'e2e/web/auth-003.spec.ts', '// case: auth-003\n');
  write(w, 'docs/qa-team/testid-requests.md', '# testID requests\n');
  write(w, 'docs/qa-team/runs/classes.json', JSON.stringify({ 'auth-002': 'app' }, null, 2) + '\n');
  write(
    w,
    'results/runs.jsonl',
    [
      { runId: 'batch1_auth-001_web', caseId: 'auth-001', ok: true },
      { runId: 'batch1_auth-002_web', caseId: 'auth-002', ok: false },
      { runId: 'batch2_auth-001_web', caseId: 'auth-001', ok: true },
      { runId: 'batch2_auth-002_web', caseId: 'auth-002', ok: false },
      { runId: 'batch2_auth-003_web', caseId: 'auth-003', ok: true },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  write(
    w,
    'docs/qa-team/lead/tickets-to-file.json',
    JSON.stringify({ drafts: [{ id: 'd-1', kind: 'bug', about: 'APP-1', title: 'A bug about APP-1', body: 'x' }] }, null, 2) + '\n',
  );
  write(
    w,
    `docs/qa-team/lead/reviews/${DATE}-review.md`,
    [
      '# Review',
      '',
      '## Summary',
      '',
      '| Handoff | Verdict |',
      '| --- | --- |',
      '| Watcher report | accepted |',
      '| Analyst cases | accepted |',
      '| Analyst clarifications | rejected |',
      '| Automation engineer | accepted |',
      '| Runner | rejected |',
      '',
    ].join('\n'),
  );

  const roles: [string, string, number, number][] = [
    ['watcher', '10:00', 60_000, 0.1],
    ['analyst', '10:01', 120_000, 0.2],
    ['automation-engineer', '10:03', 120_000, 0.3],
    ['runner', '10:05', 120_000, 0.4],
    ['qa-lead', '10:07', 180_000, 0.5],
  ];
  roles.forEach(([role, at, durationMs, usd], i) => {
    const startMin = Number(at.slice(3));
    const start = `2026-11-25T10:${String(startMin).padStart(2, '0')}:00.000Z`;
    const finish = new Date(Date.parse(start) + durationMs).toISOString();
    runRecord(w, {
      id: `20261125-10${String(startMin).padStart(2, '0')}00-${String(i).padStart(4, 'a')}`,
      role,
      status: 'done',
      startedAt: start,
      finishedAt: finish,
      auth: 'api',
      model: `model-${role}`,
      usd,
      turns: i + 2,
      durationMs,
      exitCode: 0,
    });
  });

  fs.mkdirSync(scores, { recursive: true });
  fs.writeFileSync(
    path.join(scores, '20261125-120000-abcd.json'),
    JSON.stringify(
      {
        id: '20261125-120000-abcd',
        at: '2026-11-25T12:00:00.000Z',
        score: 100,
        verdict: 'PASS',
        checks: {
          cases: { applicable: true, got: 3, of: 3 },
          skipped: { applicable: false, got: 0, of: 1 },
        },
      },
      null,
      2,
    ) + '\n',
  );

  const r = ws(['report'], env);
  assert.equal(r.status, 0, out(r));
  const file = reportPath(r.stdout);
  const md = fs.readFileSync(file, 'utf8');
  assert.match(md, /Score: 100 \/ 100 - PASS \(20261125-120000-abcd\)/);
  assert.match(md, /\| cases \| 3 \| 3 \|/);
  assert.doesNotMatch(md, /\| skipped \|/, 'only applied checks are listed');
  assert.match(md, /- time: 10\.0 min/);
  assert.match(md, /- usd: \$1\.50/);
  assert.match(md, /- wall time: 10\.0 min/);
  assert.match(md, /auth\.md: 3 cases \(2 ready, 1 blocked\)/);
  assert.match(md, /clarifications: 2 block\(s\)/);
  assert.match(md, /specs: e2e\/web\/auth-001\.spec\.ts, e2e\/web\/auth-003\.spec\.ts/);
  assert.match(md, /testid-requests\.md: yes/);
  assert.match(md, /- batch: batch2/);
  assert.match(md, /- result: 2 passed, 1 failed \(of 3\)/);
  assert.match(md, /"auth-002": "app"/);
  assert.match(md, /\| d-1 \| bug \| APP-1 \| A bug about APP-1 \|/);
  assert.match(md, /### watcher[\s\S]*Lead verdict: accepted/);
  assert.match(md, /### analyst[\s\S]*accepted \(Analyst cases\); rejected \(Analyst clarifications\)/);
  assert.match(md, /### automation-engineer[\s\S]*Lead verdict: accepted/);
  assert.match(md, /### runner[\s\S]*Lead verdict: rejected/);
  assert.doesNotMatch(md, /### qa-lead[\s\S]*Lead verdict:/, 'the lead has no handoff of its own');

  const json = JSON.parse(fs.readFileSync(file.replace(/\.md$/, '.json'), 'utf8'));
  assert.deepEqual(json.score.checks, [{ name: 'cases', got: 3, of: 3 }]);
  assert.equal(json.totals.durationMs, 600_000);
  assert.equal(json.totals.usd, 1.5);
  assert.equal(json.totals.wallMs, 600_000);
  assert.equal(json.totals.from, '2026-11-25T10:00:00.000Z');
  assert.equal(json.totals.to, '2026-11-25T10:10:00.000Z');
  assert.equal(json.review.file, `docs/qa-team/lead/reviews/${DATE}-review.md`);
  const runner = json.roles.find((x: any) => x.role === 'runner');
  assert.equal(runner.summary.batch, 'batch2');
  assert.equal(runner.summary.passed, 2);
  assert.equal(runner.summary.failed, 1);
  assert.deepEqual(runner.summary.failedCases, ['auth-002']);
  assert.deepEqual(runner.summary.classes, { 'auth-002': 'app' });
  assert.equal(json.roles.find((x: any) => x.role === 'automation-engineer').summary.specs.length, 2);
  assert.equal(json.roles.find((x: any) => x.role === 'analyst').summary.clarifications, 2);
  assert.deepEqual(json.roles.find((x: any) => x.role === 'qa-lead').summary.drafts, [
    { id: 'd-1', kind: 'bug', about: 'APP-1', title: 'A bug about APP-1' },
  ]);
  assert.equal(json.roles.find((x: any) => x.role === 'watcher').verdict, 'accepted');
});

test('refusals: no workspace, a scores folder inside the workspace or the repository, and nothing written', () => {
  const none = ws(['report'], { QA_WORKSPACE: path.join(tmp(), 'nothing'), TEAM_CONFIG: '' });
  assert.equal(none.status, 2, out(none));
  assert.match(out(none), /init/);

  const { w, env } = freshWorkspace();
  const insideWs = path.join(w, '.scores');
  const a = ws(['report'], { ...env, QA_WORKSPACE_SCORES: insideWs });
  assert.equal(a.status, 2, out(a));
  assert.match(out(a), /inside the workspace/);
  assert.ok(!fs.existsSync(insideWs));

  const inRepo = path.join(ROOT, 'results', 'ws-report-test');
  const b = ws(['report'], { ...env, QA_WORKSPACE_SCORES: inRepo });
  assert.equal(b.status, 2, out(b));
  assert.match(out(b), /inside the repository/);
  assert.ok(!fs.existsSync(inRepo));
  assert.ok(!fs.existsSync(path.join(w, '.scores')));
});

test('the tool calls of the round: counts per tool and the ordered Skill calls from tools.log', () => {
  const { w, env } = freshWorkspace();
  write(
    w,
    'docs/qa-team/tools.log',
    [
      '2026-11-25\twatcher\tt-1\t1\tRead\tdocs/qa-team/watch/2026-03-16.md',
      '2026-11-25\twatcher\tt-1\t2\tSkill\ttest-environment',
      '2026-11-25\twatcher\tt-1\t3\tSkill\tclassify-failures',
      '2026-11-25\tanalyst\tt-2\t1\tRead\tdocs/cases/auth.md',
      '2026-11-25\tanalyst\tt-2\t2\tBash\tnode -e 1',
      'not a tool line',
    ].join('\n') + '\n',
  );

  const r = ws(['report'], env);
  assert.equal(r.status, 0, out(r));
  const file = reportPath(r.stdout);
  const md = fs.readFileSync(file, 'utf8');
  assert.match(md, /^## Tool calls$/m);
  assert.match(md, /### watcher[\s\S]*- Skill: 2[\s\S]*- Read: 1/);
  assert.match(md, /### watcher[\s\S]*Skill calls \(in order\): test-environment, classify-failures/);
  assert.match(md, /### analyst[\s\S]*- Read: 1[\s\S]*- Bash: 1/);
  assert.doesNotMatch(md, /not a tool line/, 'an unreadable line is skipped');
  const json = JSON.parse(fs.readFileSync(file.replace(/\.md$/, '.json'), 'utf8'));
  assert.deepEqual(json.tools, {
    watcher: { counts: { Read: 1, Skill: 2 }, skills: ['test-environment', 'classify-failures'] },
    analyst: { counts: { Read: 1, Bash: 1 }, skills: [] },
  });
});

test('the lead heading layout is read without a Summary table, and the table wins when both exist', () => {
  const { w, env } = freshWorkspace();
  const review = path.join(w, 'docs', 'qa-team', 'lead', 'reviews', `${DATE}-review.md`);
  const headings = [
    '# Review',
    '',
    '## Watcher: docs/qa-team/watch/2026-03-16.md: accepted',
    '',
    '## Analyst: docs/cases/ and docs/cases/clarifications.md: rejected',
    '',
    '## Automation engineer: e2e/web: accepted',
    '',
    '## Runner: results: rejected',
    '',
  ];
  write(w, `docs/qa-team/lead/reviews/${DATE}-review.md`, headings.join('\n'));

  const r = ws(['report'], env);
  assert.equal(r.status, 0, out(r));
  const file = reportPath(r.stdout);
  const md = fs.readFileSync(file, 'utf8');
  assert.match(md, /### watcher[\s\S]*Lead verdict: accepted/);
  assert.match(md, /### analyst[\s\S]*Lead verdict: rejected/);
  assert.match(md, /### automation-engineer[\s\S]*Lead verdict: accepted/);
  assert.match(md, /### runner[\s\S]*Lead verdict: rejected/);
  const json = JSON.parse(fs.readFileSync(file.replace(/\.md$/, '.json'), 'utf8'));
  assert.deepEqual(json.review.verdicts, {
    watcher: 'accepted',
    analyst: 'rejected',
    'automation-engineer': 'accepted',
    runner: 'rejected',
  });

  // the headings a real lead wrote (2026-11-27 rounds): the verdict in bold or
  // in a code span, and two automation-engineer handoffs
  write(
    w,
    `docs/qa-team/lead/reviews/${DATE}-review.md`,
    [
      '# Review, task 2026-03-16-bench-qa-lead',
      '',
      '## lead-check output',
      '',
      '## Watcher: 2026-03-16-bench-watcher, **rejected**',
      '',
      '## Analyst: docs/cases/ and clarifications.md, **accepted**',
      '',
      '## Automation engineer (testid table): `status: rejected`',
      '',
      '## Automation engineer (web): 2026-03-16-bench-automation-engineer-web, **accepted**',
      '',
      '## Runner (`docs/qa-team/runs/2026-03-16-nightly.md`, `classes.json`): accepted',
      '',
      '## Defect conclusions (feed the drafts)',
      '',
    ].join('\n'),
  );
  const real = ws(['report'], env);
  assert.equal(real.status, 0, out(real));
  const realJson = JSON.parse(fs.readFileSync(reportPath(real.stdout).replace(/\.md$/, '.json'), 'utf8'));
  assert.deepEqual(realJson.review.verdicts, {
    watcher: 'rejected',
    analyst: 'accepted',
    'automation-engineer': 'rejected; accepted',
    runner: 'accepted',
  });

  // both layouts: the Summary table must decide, even where a heading disagrees
  write(
    w,
    `docs/qa-team/lead/reviews/${DATE}-review.md`,
    [
      '# Review',
      '',
      '## Summary',
      '',
      '| Handoff | Verdict |',
      '| --- | --- |',
      '| Watcher report | accepted |',
      '| Analyst cases | rejected |',
      '| Automation engineer | accepted |',
      '| Runner | accepted |',
      '',
      '## Watcher: docs/qa-team/watch/2026-03-16.md: rejected',
      '## Runner: results: rejected',
      '',
    ].join('\n'),
  );
  const both = ws(['report'], env);
  assert.equal(both.status, 0, out(both));
  const bothFile = reportPath(both.stdout);
  const bothMd = fs.readFileSync(bothFile, 'utf8');
  assert.match(bothMd, /### watcher[\s\S]*Lead verdict: accepted/);
  assert.match(bothMd, /### runner[\s\S]*Lead verdict: accepted/);
  const bothJson = JSON.parse(fs.readFileSync(bothFile.replace(/\.md$/, '.json'), 'utf8'));
  assert.equal(bothJson.review.verdicts.watcher, 'accepted');
  assert.equal(bothJson.review.verdicts.runner, 'accepted');
  assert.ok(fs.existsSync(review));
});

test('a workspace without tools.log says no trace in the tool-call section', () => {
  const { w, env } = freshWorkspace();
  const r = ws(['report'], env);
  assert.equal(r.status, 0, out(r));
  const md = fs.readFileSync(reportPath(r.stdout), 'utf8');
  assert.match(md, /^## Tool calls$/m);
  assert.match(md, /## Tool calls\s+From `docs\/qa-team\/tools\.log`\.\s+no trace/);
});

test('the round: runs before the last refresh are left out, step runs count, a role with two runs lists both', () => {
  const { w, env } = freshWorkspace(); // the refresh is at 09:00
  const rec = (id: string, role: string, startedAt: string, durationMs: number, usd: number, step?: string) =>
    runRecord(w, {
      id, role, status: 'done', startedAt, finishedAt: new Date(Date.parse(startedAt) + durationMs).toISOString(),
      auth: 'subscription', model: 'm', usd, turns: 3, durationMs, exitCode: 0, ...(step ? { step } : {}),
    });
  rec('20261125-080000-aaaa', 'watcher', '2026-11-25T08:00:00.000Z', 60_000, 0.05); // an earlier round
  rec('20261125-091000-bbbb', 'qa-lead', '2026-11-25T09:10:00.000Z', 60_000, 0.3, 'strategy');
  rec('20261125-092000-cccc', 'automation-engineer', '2026-11-25T09:20:00.000Z', 60_000, 0.2, 'web');
  rec('20261125-093000-dddd', 'runner', '2026-11-25T09:30:00.000Z', 60_000, 0.1, 'live');
  rec('20261125-094000-eeee', 'qa-lead', '2026-11-25T09:40:00.000Z', 60_000, 0.4);

  const r = ws(['report'], env);
  assert.equal(r.status, 0, out(r));
  const file = reportPath(r.stdout);
  const md = fs.readFileSync(file, 'utf8');
  const json = JSON.parse(fs.readFileSync(file.replace(/\.md$/, '.json'), 'utf8'));
  assert.equal(json.round.since, '2026-11-25T09:00:00.000Z');
  assert.match(md, /round: the runs since the last refresh \(2026-11-25T09:00:00\.000Z\)/);
  const role = (n: string) => json.roles.find((x: any) => x.role === n);
  assert.equal(role('watcher').run, null);
  assert.equal(role('watcher').earlier.id, '20261125-080000-aaaa');
  assert.match(md, /### watcher\s+not run this round \(last run 2026-11-25T08:00:00\.000Z\)/);
  assert.equal(role('automation-engineer').run.id, '20261125-092000-cccc');
  assert.match(md, /### automation-engineer\s+- step: web/);
  assert.equal(role('runner').run.id, '20261125-093000-dddd');
  assert.deepEqual(role('qa-lead').runs.map((x: any) => x.id), ['20261125-091000-bbbb', '20261125-094000-eeee']);
  assert.match(md, /#### step strategy \(2026-11-25T09:10:00\.000Z\)[\s\S]*#### run \(2026-11-25T09:40:00\.000Z\)/);
  assert.equal(json.totals.durationMs, 240_000);
  assert.equal(Math.round(json.totals.usd * 100), 100);
  assert.equal(json.totals.wallMs, 31 * 60_000);
});

test('the round reports are not scorecards: listScores and the scores command leave them out', () => {
  const { w, env, scores } = freshWorkspace();
  fs.mkdirSync(scores, { recursive: true });
  fs.writeFileSync(path.join(scores, '20261125-120000-abcd.json'), JSON.stringify({ id: '20261125-120000-abcd', at: '2026-11-25T12:00:00.000Z', score: 81, verdict: 'PASS', checks: {} }) + '\n');
  const r = ws(['report'], env);
  assert.equal(r.status, 0, out(r));
  const list = ws(['scores', '--json'], env);
  assert.equal(list.status, 0, out(list));
  const cards = JSON.parse(list.stdout);
  assert.deepEqual(cards.map((c: any) => c.id), ['20261125-120000-abcd']);
  assert.ok(fs.readdirSync(scores).some((n) => n.startsWith('report-')), 'the report file is there');
  void w;
});
