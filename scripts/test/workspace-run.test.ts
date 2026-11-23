// Tests for `workspace.ts run-role` (phase 7A): the refusals, the auth rules,
// the lock, the model written into the workspace before the call, and the run
// records (json + log, cost from the workspace's cost.tsv). A fake claude
// stands in front of the real one - no model. Every test uses a private
// QA_WORKSPACE outside the repository; temp folders are removed in the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-run-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// the fake claude: login answer, argv/env log, and a usage JSON per call
function makeStub(): { dir: string; envLog: string; argLog: string } {
  const dir = tmp();
  const envLog = path.join(dir, 'env.log');
  const argLog = path.join(dir, 'argv.log');
  const script = `#!/usr/bin/env bash
printf 'auth=%s lock=%s key=%s\\n' "\${QA_AUTH:-none}" "\${QA_API_LOCK:-0}" "\${ANTHROPIC_API_KEY:+present}" >> '${envLog}'
printf '%s\\n' "$*" >> '${argLog}'
if [ "$1" = "auth" ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf 'work done\\n' >&2
printf '{"result":"ok","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":2},"duration_ms":1200,"num_turns":3,"total_cost_usd":0.05}\\n'
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  return { dir, envLog, argLog };
}

const setupWorkspace = (base: string): string => {
  const dir = path.join(base, 'ws');
  const r = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], {
    cwd: ROOT,
    env: { ...process.env, QA_WORKSPACE: dir, TEAM_CONFIG: '' },
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return dir;
};

const run = (args: string[], dir: string, env: Record<string, string> = {}) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, QA_WORKSPACE: dir, TEAM_CONFIG: '', ...env },
    encoding: 'utf8',
    timeout: 120_000,
  });

test('the refusals: no workspace, unknown role, no brief, api without --yes (naming the budget), a bad run id', () => {
  const base = tmp();
  const none = run(['run-role', 'watcher', '--auth', 'subscription'], path.join(base, 'missing'));
  assert.equal(none.status, 2);
  assert.match(none.stdout + none.stderr, /no workspace/);

  const dir = setupWorkspace(base);
  assert.equal(run(['run-role', 'nobody', '--auth', 'subscription'], dir).status, 2);
  assert.match(run(['run-role', 'nobody', '--auth', 'subscription'], dir).stdout + run(['run-role', 'nobody'], dir).stderr, /unknown role/);

  const noYes = run(['run-role', 'watcher', '--auth', 'api'], dir);
  assert.equal(noYes.status, 2);
  assert.match(noYes.stdout + noYes.stderr, /\$1/, 'the message names the role budget cap');

  const badId = run(['run-role', 'watcher', '--auth', 'subscription', '--run-id', 'nope'], dir);
  assert.equal(badId.status, 2);
  assert.match(badId.stdout + badId.stderr, /invalid run id/);

  // no brief: delete it
  fs.rmSync(path.join(dir, 'docs', 'qa-team', 'lead', 'tasks', '2026-03-16-bench-runner.md'));
  const noBrief = run(['run-role', 'runner', '--auth', 'subscription'], dir);
  assert.equal(noBrief.status, 2);
  assert.match(noBrief.stdout + noBrief.stderr, /no brief/);
});

test('a subscription run with the fake claude: done, the record and the log, the cost from those row, no key anywhere', () => {
  const stub = makeStub();
  const base = tmp();
  const dir = setupWorkspace(base);
  const r = run(['run-role', 'watcher', '--auth', 'subscription', '--run-id', '20260101-101010-abcd'], dir, { PATH: `${stub.dir}:${process.env.PATH}` });
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const recPath = path.join(dir, '.runs', '20260101-101010-abcd.json');
  assert.ok(fs.existsSync(recPath));
  const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
  assert.equal(rec.role, 'watcher');
  assert.equal(rec.status, 'done');
  assert.equal(rec.auth, 'subscription');
  assert.equal(rec.model, 'sonnet');
  assert.equal(rec.usd, 0.05);
  assert.equal(rec.turns, 3);
  assert.equal(rec.durationMs, 1200);
  assert.equal(rec.exitCode, 0);
  assert.ok(rec.startedAt && rec.finishedAt);
  const log = fs.readFileSync(path.join(dir, '.runs', '20260101-101010-abcd.log'), 'utf8');
  assert.match(log, /auth=subscription \(api-equivalent\)/);
  assert.match(log, /cost logged:/);
  // the prompt is the bench prompt, the brief is named
  assert.match(fs.readFileSync(stub.argLog, 'utf8'), /Work your brief: docs\/qa-team\/lead\/tasks\/2026-03-16-bench-watcher\.md/);
  // no key reached any call of the subscription run
  assert.ok(!fs.readFileSync(stub.envLog, 'utf8').includes('key=present'));

  // the status now reports the last run
  const st = JSON.parse(run(['status', '--json'], dir).stdout);
  const w = st.roles.find((x: any) => x.role === 'watcher');
  assert.equal(w.lastRun.id, '20260101-101010-abcd');
  assert.equal(w.lastRun.usd, 0.05);
});

test('an api run needs --yes, carries the key and is billed; a failed role is exit 1 and recorded failed', () => {
  const stub = makeStub();
  const base = tmp();
  const dir = setupWorkspace(base);
  const ok = run(['run-role', 'analyst', '--auth', 'api', '--yes'], dir, { PATH: `${stub.dir}:${process.env.PATH}`, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  // the billed line is in the run's own log; the key reached the api call
  const runs = fs.readdirSync(path.join(dir, '.runs')).filter((n) => n.endsWith('.log'));
  assert.ok(fs.readFileSync(path.join(dir, '.runs', runs[0]), 'utf8').includes('run-agent: auth=api (billed)'));
  assert.ok(fs.readFileSync(stub.envLog, 'utf8').includes('key=present'), 'the api call carried the key');

  // a failing claude: exit 1, the record says failed (api mode: no login check to fail first)
  const failing = tmp();
  fs.writeFileSync(path.join(failing, 'claude'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
  const bad = run(['run-role', 'runner', '--auth', 'api', '--yes'], dir, { PATH: `${failing}:${process.env.PATH}`, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(bad.status, 1);
  const recs = fs.readdirSync(path.join(dir, '.runs')).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(dir, '.runs', n), 'utf8')));
  const failed = recs.find((r) => r.role === 'runner');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.usd, null, 'a failed run with no cost row has no numbers');
});

test('the lock refuses api before anything; with TEAM_CONFIG the current model is written into both copies before the call', () => {
  const stub = makeStub();
  const base = tmp();
  const dir = setupWorkspace(base);
  const team = path.join(base, 'team.json');

  // a model change in the Team settings: applied to the next run without a refresh
  fs.writeFileSync(team, JSON.stringify({ models: { watcher: 'claude-haiku-5-5' } }) + '\n');
  fs.writeFileSync(stub.argLog, '');
  const r = run(['run-role', 'watcher', '--auth', 'subscription'], dir, { TEAM_CONFIG: team, PATH: `${stub.dir}:${process.env.PATH}` });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const roster = JSON.parse(fs.readFileSync(path.join(dir, 'docs', 'qa-team', 'roster.json'), 'utf8'));
  assert.equal(roster.roles.watcher.model, 'claude-haiku-5-5');
  assert.match(fs.readFileSync(path.join(dir, '.claude', 'agents', 'watcher.md'), 'utf8'), /^model: claude-haiku-5-5$/m);
  assert.match(fs.readFileSync(stub.argLog, 'utf8'), /--model claude-haiku-5-5/);

  // the lock: api refused with "api is locked", no claude call at all
  fs.writeFileSync(team, JSON.stringify({ lockApi: true }) + '\n');
  fs.writeFileSync(stub.argLog, '');
  const locked = run(['run-role', 'watcher', '--auth', 'api', '--yes'], dir, { TEAM_CONFIG: team, PATH: `${stub.dir}:${process.env.PATH}`, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(locked.status, 2);
  assert.match(locked.stdout + locked.stderr, /api is locked/);
  assert.equal(fs.readFileSync(stub.argLog, 'utf8').trim(), '', 'no call may happen for a locked api run');

  // the locked default is the login: the run proceeds and its log says so
  const sub = run(['run-role', 'watcher'], dir, { TEAM_CONFIG: team, PATH: `${stub.dir}:${process.env.PATH}` });
  assert.equal(sub.status, 0, sub.stdout + sub.stderr);
  const subRec = JSON.parse(fs.readFileSync(path.join(dir, '.runs', `${sub.stdout.match(/run ([0-9a-f-]+)/)?.[1]}.json`), 'utf8'));
  assert.equal(subRec.auth, 'subscription');
  assert.ok(fs.readFileSync(path.join(dir, '.runs', `${subRec.id}.log`), 'utf8').includes('run-agent: auth=subscription (api-equivalent)'));
  // and no key reached any call of the locked run
  assert.ok(!fs.readFileSync(stub.envLog, 'utf8').includes('key=present'));
});
