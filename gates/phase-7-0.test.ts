// Gate for phase 7.0: what the first real run taught (permissions that really work, a read-only claude check).
// OWNER-ONLY: do not edit. A FAKE `claude` (written by this gate) is first on the PATH; no model is ever called.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpdir } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const ROLES = ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead'];
const settings = (role: string, dir = ROOT) => JSON.parse(read(dir, 'docs/qa-team/settings', `${role}.json`)) as { permissions: { allow: string[] } };

// ---- 1. the permission rules: a Write(path) rule only works with its Edit(path) twin ----
test('every Write(path) rule has its Edit(path) twin (file writes are governed by Edit rules)', () => {
  for (const role of ROLES) {
    const allow = settings(role).permissions.allow;
    for (const rule of allow.filter((r) => r.startsWith('Write('))) {
      const p = rule.slice('Write('.length, -1);
      assert.ok(allow.includes(`Edit(${p})`), `${role}: ${rule} has no Edit(${p}) twin`);
    }
    for (const rule of allow.filter((r) => r.startsWith('Edit('))) {
      const p = rule.slice('Edit('.length, -1);
      assert.ok(allow.includes(`Write(${p})`), `${role}: ${rule} has no Write(${p}) twin`);
    }
  }
});

test('each role may write exactly the places its job needs, and nothing wider', () => {
  const writable = (role: string) => settings(role).permissions.allow.filter((r) => r.startsWith('Write(')).map((r) => r.slice(6, -1)).sort();
  assert.deepEqual(writable('watcher'), ['docs/qa-team/papercuts.md', 'docs/qa-team/watch/**']);
  assert.deepEqual(writable('runner'), ['docs/qa-team/papercuts.md', 'docs/qa-team/runs/**']);
  assert.deepEqual(writable('analyst'), ['docs/cases/**', 'docs/qa-team/lead/tasks/**', 'docs/qa-team/papercuts.md']);
  assert.deepEqual(writable('qa-lead'), ['docs/qa-team/lead/**', 'docs/qa-team/papercuts.md', 'e2e/test-plan.json']);
  assert.ok(writable('automation-engineer').includes('docs/qa-team/testid-requests.md'), 'the engineer may write the testid requests');
  for (const role of ROLES) {
    for (const p of writable(role)) {
      assert.ok(!/^\*|^\.\/?\*\*?$|^\/|^~|\.\.|\.claude/.test(p), `${role}: write path ${p} is too wide or unsafe`);
      assert.ok(!/^(\*\*|\*)$/.test(p), `${role}: no blanket write`);
    }
    assert.ok(!settings(role).permissions.allow.some((r) => r === 'Write' || r === 'Edit' || r === 'Bash'), `${role}: no bare tool rule`);
  }
});

test('the arena carries the settings unchanged', () => {
  const arena = tmpdir('d70-arena-');
  const r = spawnSync('node', ['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', arena], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const role of ROLES) assert.equal(read(arena, 'docs/qa-team/settings', `${role}.json`), read(ROOT, 'docs/qa-team/settings', `${role}.json`), `${role} settings differ in the arena`);
});

// ---- 2. scripts/check-claude.sh (read-only) ----
function makeStub(opts: { version: string; loggedIn: boolean; probeError?: string }) {
  const dir = tmpdir('d70-stub-');
  const script = `#!/usr/bin/env bash
D='${dir}'
if [ "$1" = "--version" ]; then echo "${opts.version} (Claude Code)"; exit 0; fi
if [ "$1" = auth ] && [ "$2" = status ]; then
  printf 'user=%s home=%s\\n' "\${USER-unset}" "\${HOME-unset}" >> "$D/env.log"
  if [ -f "$D/loggedin" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","email":"someone@example.test"}'; exit 0
  else echo '{"loggedIn":false}'; exit 1; fi
fi
key=no; [ -n "\${ANTHROPIC_API_KEY+x}" ] && key=yes
printf '%s\\t%s\\n' "$key" "$*" >> "$D/calls.log"
if [ -f "$D/probe-error" ]; then printf '{"type":"result","is_error":true,"result":"%s"}\\n' "$(cat "$D/probe-error")"; exit 0; fi
printf '{"type":"result","is_error":false,"result":"ok","total_cost_usd":0.01}\\n'
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  if (opts.loggedIn) fs.writeFileSync(path.join(dir, 'loggedin'), '1');
  if (opts.probeError) fs.writeFileSync(path.join(dir, 'probe-error'), opts.probeError);
  return { dir, calls: () => (fs.existsSync(path.join(dir, 'calls.log')) ? read(dir, 'calls.log').split('\n').filter(Boolean) : []), env: () => (fs.existsSync(path.join(dir, 'env.log')) ? read(dir, 'env.log') : '') };
}
function check(stub: { dir: string }, args: string[], extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, PATH: `${stub.dir}:${process.env.PATH}`, ANTHROPIC_API_KEY: 'sk-fake-for-gate-70', ...extra };
  delete env.TEAM_CONFIG;
  for (const [k, v] of Object.entries(extra)) env[k] = v;
  return spawnSync('bash', ['scripts/check-claude.sh', ...args], { cwd: ROOT, encoding: 'utf8', env: env as NodeJS.ProcessEnv, timeout: 60_000 });
}
const outOf = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
function teamFile(models: Record<string, string>) {
  const f = path.join(tmpdir('d70-team-'), 'team.json');
  fs.writeFileSync(f, JSON.stringify({ models }));
  return f;
}

test('check-claude: a new claude with the login passes, makes no model call, and leaks no key', () => {
  const stub = makeStub({ version: '2.1.330', loggedIn: true });
  const r = check(stub, [], { TEAM_CONFIG: teamFile({ 'qa-lead': 'claude-opus-5-5' }) });
  assert.equal(r.status, 0, outOf(r));
  const o = outOf(r);
  assert.match(o, /CLAUDE version=2\.1\.330/);
  assert.match(o, /LOGIN ok/);
  assert.match(o, /MODEL claude-opus-5-5 ok/);
  assert.match(o, /MODEL sonnet ok/);
  assert.match(o, /CHECK ok/);
  assert.equal(stub.calls().length, 0, 'no model call without --probe');
  assert.ok(!o.includes('someone@example.test') && !o.includes('sk-fake-for-gate-70'), 'no account data and no key in the output');
  assert.match(stub.env(), /user=\S+/, 'USER reaches claude in the clean environment (the macOS keychain needs it)');
  assert.ok(!stub.env().includes('user=unset'), 'USER is set');
});

test('check-claude: an old claude cannot use a full model id, and says how to fix it', () => {
  const stub = makeStub({ version: '2.1.173', loggedIn: true });
  const r = check(stub, [], { TEAM_CONFIG: teamFile({ 'qa-lead': 'claude-opus-5-5' }) });
  assert.equal(r.status, 1, outOf(r));
  assert.match(outOf(r), /MODEL claude-opus-5-5 .*2\.1\.280.*claude update/);
  assert.match(outOf(r), /MODEL sonnet ok/, 'the aliases do not need the new version');
  assert.match(outOf(r), /CHECK FAILED/);
  // without the full id in the team, the same old claude passes
  const ok = check(stub, []);
  assert.equal(ok.status, 0, outOf(ok));
});

test('check-claude: no login is reported with the command to run', () => {
  const stub = makeStub({ version: '2.1.330', loggedIn: false });
  const r = check(stub, []);
  assert.equal(r.status, 1, outOf(r));
  assert.match(outOf(r), /LOGIN missing.*claude auth login/);
  assert.match(outOf(r), /CHECK FAILED/);
});

test('check-claude --probe: one tiny call per distinct model, with no key; a revoked token is caught', () => {
  const stub = makeStub({ version: '2.1.330', loggedIn: true });
  const r = check(stub, ['--probe'], { TEAM_CONFIG: teamFile({ 'qa-lead': 'claude-opus-5-5', analyst: 'claude-opus-5-5' }) });
  assert.equal(r.status, 0, outOf(r));
  const calls = stub.calls();
  const models = calls.map((c) => (c.match(/--model (\S+)/) || [])[1]).sort();
  assert.deepEqual(models, ['claude-opus-5-5', 'sonnet'], 'one call per distinct model');
  assert.ok(calls.every((c) => c.startsWith('no\t')), 'no API key reaches a probe call');
  const bad = makeStub({ version: '2.1.330', loggedIn: true, probeError: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.' });
  const rb = check(bad, ['--probe']);
  assert.equal(rb.status, 1, outOf(rb));
  assert.match(outOf(rb), /the probe call failed: .*revoked/);
  assert.match(outOf(rb), /CHECK FAILED/);
});

test('check-claude: bad usage, and it writes nothing into the repository', () => {
  const stub = makeStub({ version: '2.1.330', loggedIn: true });
  const before = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).stdout;
  const bad = check(stub, ['--nope']);
  assert.equal(bad.status, 2);
  assert.match(outOf(bad), /usage/);
  check(stub, []);
  check(stub, ['--probe']);
  const after = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).stdout;
  assert.equal(after, before, 'the repository is unchanged by the check');
  assert.ok(read(ROOT, 'scripts/check-claude.sh').includes('Read-only') || read(ROOT, 'scripts/check-claude.sh').includes('read-only'));
});
