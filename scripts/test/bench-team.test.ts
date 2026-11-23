// Tests for the phase 6D bench chain: the arena carries the effective models
// (and is byte-identical without TEAM_CONFIG), run-agent.sh passes --model in
// both modes and honours the lock, and demo-bench.sh follows the settings
// (login by default, the lock, QA_API_LOCK, no TEAM_CONFIG = unchanged).
// A fake claude stands in; no model. Temp folders removed in the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-team-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });

// the fake claude: answers the login check, records its arguments and env,
// reports a usage JSON per call
function makeStub(): { dir: string; envLog: string; argLog: string } {
  const dir = tmp();
  const envLog = path.join(dir, 'env.log');
  const argLog = path.join(dir, 'argv.log');
  const script = `#!/usr/bin/env bash
printf 'auth=%s lock=%s key=%s\\n' "\${QA_AUTH:-none}" "\${QA_API_LOCK:-0}" "\${ANTHROPIC_API_KEY:+present}" >> '${envLog}'
printf '%s\\n' "$*" >> '${argLog}'
if [ "$1" = "auth" ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf '{"result":"ok","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":2},"duration_ms":900,"num_turns":2,"total_cost_usd":0.05}\\n'
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  return { dir, envLog, argLog };
}

test('the arena carries the effective models, and the two copies agree; without TEAM_CONFIG it is byte-identical', () => {
  const work = tmp();
  const plain = path.join(work, 'a1');
  const effective = path.join(work, 'a2');
  assert.equal(node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', plain]).status, 0);

  const teamFile = path.join(work, 'team.json');
  fs.writeFileSync(teamFile, JSON.stringify({ models: { 'qa-lead': 'haiku', watcher: 'claude-haiku-5-5' } }) + '\n');
  assert.equal(node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', effective], { TEAM_CONFIG: teamFile }).status, 0);

  const a1 = JSON.parse(fs.readFileSync(path.join(plain, 'docs', 'qa-team', 'roster.json'), 'utf8'));
  const a2 = JSON.parse(fs.readFileSync(path.join(effective, 'docs', 'qa-team', 'roster.json'), 'utf8'));
  assert.equal(a1.roles['qa-lead'].model, 'opus'); // the roster default
  assert.equal(a2.roles['qa-lead'].model, 'haiku'); // the settings override
  assert.equal(a2.roles.watcher.model, 'claude-haiku-5-5');
  assert.equal(a2.roles.analyst.model, 'opus', 'a role without an override keeps the default');
  // the two copies agree: the roster and the model: line of the agent file
  assert.match(fs.readFileSync(path.join(effective, '.claude', 'agents', 'qa-lead.md'), 'utf8'), /^model: haiku$/m);
  assert.match(fs.readFileSync(path.join(effective, '.claude', 'agents', 'watcher.md'), 'utf8'), /^model: claude-haiku-5-5$/m);
  assert.match(fs.readFileSync(path.join(plain, '.claude', 'agents', 'qa-lead.md'), 'utf8'), /^model: opus$/m);

  // a broken settings file refuses the build
  fs.writeFileSync(teamFile, '{"lockApi":true,"auth":"api"}');
  const broken = node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', path.join(work, 'a3')], { TEAM_CONFIG: teamFile });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /lockApi true together with auth "api"/);
});

test('run-agent.sh passes --model from its folder in both modes, and QA_API_LOCK refuses api before anything', () => {
  const stub = makeStub();
  const work = tmp();
  const teamFile = path.join(work, 'team.json');
  fs.writeFileSync(teamFile, JSON.stringify({ models: { watcher: 'claude-sonnet-5-5' } }) + '\n');
  const arena = path.join(work, 'arena');
  assert.equal(node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', arena], { TEAM_CONFIG: teamFile }).status, 0);

  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('./scripts/run-agent.sh', args, { cwd: arena, env: { ...process.env, PATH: `${stub.dir}:${process.env.PATH}`, COST_TSV: path.join(work, 'cost.tsv'), ...env }, encoding: 'utf8', timeout: 30_000 });

  // api mode: the effective model of the arena is passed, the key carried
  const api = run(['watcher', 't-1', 'p'], { ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(api.status, 0, api.stdout + api.stderr);
  assert.match(api.stdout, /^run-agent: auth=api \(billed\)$/m);
  assert.match(fs.readFileSync(stub.argLog, 'utf8'), /--model claude-sonnet-5-5/);

  // subscription mode: same model, no key
  fs.writeFileSync(stub.argLog, '');
  const sub = run(['watcher', 't-2', 'p'], { QA_AUTH: 'subscription' });
  assert.equal(sub.status, 0, sub.stdout + sub.stderr);
  assert.match(fs.readFileSync(stub.argLog, 'utf8'), /--model claude-sonnet-5-5/);

  // the lock: api is refused before claude or a key is even looked for
  fs.writeFileSync(stub.argLog, '');
  const locked = run(['watcher', 't-3', 'p'], { QA_API_LOCK: '1', ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(locked.status, 2);
  assert.match(locked.stdout + locked.stderr, /api is locked/);
  assert.equal(fs.readFileSync(stub.argLog, 'utf8').trim(), '', 'no claude call may happen for a locked api run');

  // and the cost rows record the model that was really passed
  const rows = fs.readFileSync(path.join(work, 'cost.tsv'), 'utf8').trim().split('\n').slice(1);
  assert.ok(rows.every((r) => r.split('\t')[2] === 'claude-sonnet-5-5'));
});

test('demo-bench follows the settings: the login by default, the lock refuses api, QA_API_LOCK reaches the roles, and without TEAM_CONFIG nothing changes', () => {
  const stub = makeStub();
  const work = tmp();
  const teamFile = path.join(work, 'team.json');
  const bench = (args: string[], env: Record<string, string> = {}) =>
    spawnSync('./scripts/demo-bench.sh', args, { cwd: ROOT, env: { ...process.env, PATH: `${stub.dir}:${process.env.PATH}`, MOCK_STATE_DIR: path.join(work, 'state'), BUNDLE_DIR: path.join(work, 'b'), ...env }, encoding: 'utf8', timeout: 240_000 });

  // locked, no explicit auth: the default resolves to the login, the lock is
  // exported for the roles (run-agent.sh refuses api on it), and no key is
  // carried anywhere (the claude child env is deliberately clean: QA_AUTH and
  // QA_API_LOCK are consumed by run-agent.sh, not passed on - so what the stub
  // sees for the login check is the parent env, key-less on purpose)
  fs.writeFileSync(teamFile, '{"lockApi":true}');
  fs.writeFileSync(stub.envLog, '');
  const lockedDefault = bench(['--scenario', 'baseline-clean', '--agents', '--yes'], { TEAM_CONFIG: teamFile, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(lockedDefault.status, 0, (lockedDefault.stdout + lockedDefault.stderr).slice(-600));
  assert.match(lockedDefault.stdout, /^AUTH subscription$/m);
  const envLines = fs.readFileSync(stub.envLog, 'utf8').trim().split('\n');
  assert.ok(envLines.some((l) => l.startsWith('auth=subscription') && l.includes('lock=1')), 'a locked run exports QA_API_LOCK=1 to run-agent.sh');
  assert.ok(envLines.every((l) => !l.includes('key=present')), 'no key reaches any call of a locked run');

  // locked, api chosen by flag or env: exit 2 before the money gate
  for (const extra of [{}, { QA_AUTH: 'api' }] as Record<string, string>[]) {
    const refused = bench(['--scenario', 'baseline-clean', '--agents', '--yes', '--auth', 'api'], { TEAM_CONFIG: teamFile, ...extra });
    assert.equal(refused.status, 2, JSON.stringify(refused));
    assert.match(refused.stdout + refused.stderr, /api is locked/);
    assert.doesNotMatch(refused.stdout, /^MODE /m, 'refused before anything runs');
    assert.doesNotMatch(refused.stdout, /worst case/, 'refused before the money gate');
  }

  // unlocked settings with auth subscription: the default follows them
  fs.writeFileSync(teamFile, '{"auth":"subscription"}');
  const follows = bench(['--scenario', 'baseline-clean', '--agents', '--yes', '--quiet'], { TEAM_CONFIG: teamFile });
  assert.equal(follows.status, 0, (follows.stdout + follows.stderr).slice(-600));
  assert.match(follows.stdout, /^AUTH subscription$/m);

  // a broken settings file is refused
  fs.writeFileSync(teamFile, '{"broken');
  const broken = bench(['--scenario', 'baseline-clean', '--agents', '--yes'], { TEAM_CONFIG: teamFile });
  assert.equal(broken.status, 2);
  assert.match(broken.stdout + broken.stderr, /cannot be read/);

  // without TEAM_CONFIG: exactly as in 6C (the api default, no lock, the key
  // carried to every call - the clean claude child env keeps the key and
  // nothing else, so the stub sees key=present and no QA_AUTH)
  fs.writeFileSync(stub.envLog, '');
  const unchanged = bench(['--scenario', 'baseline-clean', '--agents', '--yes', '--quiet'], { ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(unchanged.status, 0, (unchanged.stdout + unchanged.stderr).slice(-600));
  assert.match(unchanged.stdout, /^AUTH api$/m);
  const apiLines = fs.readFileSync(stub.envLog, 'utf8').trim().split('\n');
  assert.equal(apiLines.filter((l) => l.includes('key=present')).length, 5, 'every role call carried the key');
  assert.ok(apiLines.every((l) => !l.includes('lock=1')), 'no lock without team settings');
});
