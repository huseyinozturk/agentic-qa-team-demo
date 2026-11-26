// Tests for the phase 6C auth modes of scripts/run-agent.sh. No model: a
// fake `claude` stands in (it answers `auth status` and `-p` calls, records
// its environment and its arguments, and never makes a network request). The
// cost rows go to a private COST_TSV, never the owner's log. Temp folders are
// removed by the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// the fake claude: answers `auth status` (login state from a file) and `-p`
// (prints a result JSON with usage, cache tokens, duration and turns, and
// records its environment and arguments to the calls log)
function makeFakeClaude(loggedIn: boolean): { dir: string; calls: string; loginFile: string } {
  const dir = tmp();
  const calls = path.join(dir, 'calls.log');
  const loginFile = path.join(dir, 'login.json');
  fs.writeFileSync(loginFile, JSON.stringify({ loggedIn }) + '\n');
  const script = `#!/usr/bin/env bash
LOG='${calls}'; LOGIN='${loginFile}'
printf 'argv: %s\\n' "$*" >> "$LOG"
printf 'key-in-env: %s\\n' "\${ANTHROPIC_API_KEY:+present}" >> "$LOG"
if [ "$1" = "auth" ]; then
  # a login answer that also carries fields nobody may copy, log or show
  node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify({loggedIn:j.loggedIn,authMethod:"claude.ai",email:"fake@example.test",orgId:"fake-org",orgName:"Fake Org",subscriptionType:"fake"}))' "$LOGIN"
  exit 0
fi
printf '{"result":"ok","usage":{"input_tokens":1000,"output_tokens":100,"cache_read_input_tokens":50,"cache_creation_input_tokens":25},"duration_ms":1234,"num_turns":3,"total_cost_usd":0.1}\\n'
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  return { dir, calls, loginFile };
}

const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('bash', [path.join(ROOT, 'scripts', 'run-agent.sh'), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  });

const callLines = (calls: string) => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);

test('auth selection in every combination, each with its own exit and message', () => {
  const fake = makeFakeClaude(true);
  const PATH_SUB = `${fake.dir}:${process.env.PATH}`;
  const COST_TSV = path.join(tmp(), 'cost.tsv');

  // a bad QA_AUTH is exit 2
  const bad = run(['watcher', 't-1', 'p'], { PATH: PATH_SUB, COST_TSV, QA_AUTH: 'bogus' });
  assert.equal(bad.status, 2);
  assert.match(bad.stdout + bad.stderr, /QA_AUTH must be api or subscription, not "bogus"/);
  assert.deepEqual(callLines(fake.calls), [], 'nothing may run for a bad auth mode');

  // missing claude: the existing message, exit 2 (bash stays findable, claude does not)
  const bashOnly = tmp();
  fs.symlinkSync('/bin/bash', path.join(bashOnly, 'bash'));
  const noClaude = run(['watcher', 't-1', 'p'], { PATH: bashOnly, COST_TSV, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(noClaude.status, 2);
  assert.match(noClaude.stdout + noClaude.stderr, /the claude CLI is not installed/);

  // api mode without a key: the existing message, exit 2 (never a silent switch to the login)
  const noKey = run(['watcher', 't-1', 'p'], { PATH: PATH_SUB, COST_TSV, ANTHROPIC_API_KEY: '' });
  assert.equal(noKey.status, 2);
  assert.match(noKey.stdout + noKey.stderr, /ANTHROPIC_API_KEY is not set in the environment/);

  // api mode with a key: the billed line, one call, the key reaches the child
  const api = run(['watcher', 't-1', 'p'], { PATH: PATH_SUB, COST_TSV, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(api.status, 0, api.stderr);
  assert.match(api.stdout, /^run-agent: auth=api \(billed\)$/m);
  const apiLines = callLines(fake.calls);
  assert.equal(apiLines.filter((l) => l.startsWith('argv:')).length, 1, 'no auth status call in api mode');

  // subscription mode, not logged in: exit 2 naming claude auth login
  const fakeOut = makeFakeClaude(false);
  const noLogin = run(['watcher', 't-1', 'p'], { PATH: `${fakeOut.dir}:${process.env.PATH}`, COST_TSV, QA_AUTH: 'subscription' });
  assert.equal(noLogin.status, 2);
  assert.match(noLogin.stdout + noLogin.stderr, /claude auth login/);

  // subscription mode, logged in: the api-equivalent line, and no key in the child
  fs.writeFileSync(path.join(fake.dir, 'calls.log'), '');
  const sub = run(['watcher', 't-2', 'p'], { PATH: PATH_SUB, COST_TSV, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY', QA_AUTH: 'subscription' });
  assert.equal(sub.status, 0, sub.stderr);
  assert.match(sub.stdout, /^run-agent: auth=subscription \(api-equivalent\)$/m);
  const subLines = callLines(fake.calls);
  assert.ok(subLines.some((l) => l.startsWith('argv: auth status')), 'the login is checked');
  assert.ok(!subLines.includes('key-in-env: present'), 'no ANTHROPIC_API_KEY may reach a subscription run');
  assert.ok(subLines.some((l) => /^key-in-env:\s*$/.test(l)), 'the agent environment has no key at all in subscription mode');
});

test('the five isolation flags are on every call, in both modes', () => {
  const fake = makeFakeClaude(true);
  const PATH_SUB = `${fake.dir}:${process.env.PATH}`;
  const COST_TSV = path.join(tmp(), 'cost.tsv');
  for (const [name, env] of [
    ['api', { PATH: PATH_SUB, COST_TSV, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' }],
    ['subscription', { PATH: PATH_SUB, COST_TSV }],
  ] as const) {
    fs.writeFileSync(fake.calls, '');
    const r = run(['watcher', `t-${name}`, 'p'], { ...env, ...(name === 'subscription' ? { QA_AUTH: 'subscription' } : {}) });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const argv = callLines(fake.calls).filter((l) => l.startsWith('argv: -p')).join(' ');
    for (const flag of ['--settings docs/qa-team/settings/watcher.json', '--setting-sources project,local', '--strict-mcp-config', '--no-session-persistence', '--max-budget-usd 1', '--output-format json', '--agent watcher']) {
      assert.ok(argv.includes(flag), `${name}: the call must carry ${flag} (argv: ${argv})`);
    }
    // the team's skills must load: this flag turns every skill off without a word
    assert.ok(!argv.includes('--disable-slash-commands'), `${name}: skills must not be disabled (argv: ${argv})`);
  }
});

test('cost.tsv gets the five new columns from the JSON result, and an old file is migrated without losing a row', () => {
  const fake = makeFakeClaude(true);
  const PATH_SUB = `${fake.dir}:${process.env.PATH}`;
  const COST_TSV = path.join(tmp(), 'cost.tsv');
  // an old 8-column file with two old rows
  const OLD_HEAD = 'date\trole\tmodel\tmode\tinput_tokens\toutput_tokens\tusd\ttask';
  fs.writeFileSync(COST_TSV, `${OLD_HEAD}\n2026-03-01\twatcher\tsonnet\trecorded\t10\t1\t0.0100\told-1\n2026-03-02\tanalyst\topus\trecorded\t20\t2\t0.0200\told-2\n`);

  const r = run(['analyst', 't-new', 'p'], { PATH: PATH_SUB, COST_TSV, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(r.status, 0, r.stderr);

  const lines = fs.readFileSync(COST_TSV, 'utf8').trim().split('\n');
  assert.equal(lines.length, 4, 'the two old rows survive, plus the new one');
  const head = lines[0].split('\t');
  assert.deepEqual(head, [
    'date', 'role', 'model', 'mode', 'input_tokens', 'output_tokens', 'usd', 'task',
    'cache_read_tokens', 'cache_creation_tokens', 'duration_ms', 'turns', 'auth',
  ], 'the 8 original columns in their order, then the 5 new ones');
  const old1 = lines[1].split('\t');
  assert.equal(old1.length, 13, 'an old row is padded to the new width');
  assert.equal(old1[1], 'watcher');
  assert.equal(old1[6], '0.0100', 'the old values are kept');
  assert.deepEqual(old1.slice(8), ['', '', '', '', ''], 'the padded cells are empty');
  const fresh = lines[3].split('\t');
  assert.equal(fresh[0].length, 10); // a date
  assert.equal(fresh[1], 'analyst');
  assert.equal(fresh[4], '1000');
  assert.equal(fresh[5], '100');
  assert.equal(fresh[6], '0.1000');
  assert.equal(fresh[8], '50', 'cache_read_tokens from usage.cache_read_input_tokens');
  assert.equal(fresh[9], '25', 'cache_creation_tokens from usage.cache_creation_input_tokens');
  assert.equal(fresh[10], '1234', 'duration_ms');
  assert.equal(fresh[11], '3', 'turns from num_turns');
  assert.equal(fresh[12], 'api');
  // a missing field in the JSON is 0
  const stub = makeFakeClaude(true);
  fs.writeFileSync(path.join(stub.dir, 'claude'), '#!/usr/bin/env bash\n[ "$1" = auth ] && { printf \'{"loggedIn":true}\\n\'; exit 0; }\nprintf \'{"result":"ok","usage":{"input_tokens":1,"output_tokens":1},"total_cost_usd":0.01}\\n\'\n', { mode: 0o755 });
  const sparse = path.join(tmp(), 'cost.tsv');
  const r2 = run(['runner', 't-sparse', 'p'], { PATH: `${stub.dir}:${process.env.PATH}`, COST_TSV: sparse, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(r2.status, 0, r2.stderr);
  const row2 = fs.readFileSync(sparse, 'utf8').trim().split('\n')[1].split('\t');
  assert.deepEqual(row2.slice(8, 12), ['0', '0', '0', '0'], 'missing fields are 0');
});

test('a failed claude keeps its own error in the run log, with secrets redacted', () => {
  const dir = tmp();
  const calls = path.join(dir, 'calls.log');
  // no apostrophes or shell metacharacters: this text goes into a bash script
  const script = `#!/usr/bin/env bash
printf 'argv: %s\\n' "$*" >> '${calls}'
printf '%s\\n' '{"result":"Usage limit reached; api_key=sk-abcdefghijklmnop","usage":{"input_tokens":0}}'
exit 1
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  const COST_TSV = path.join(tmp(), 'cost.tsv');

  const r = run(['watcher', 't-fail', 'p'], { PATH: `${dir}:${process.env.PATH}`, COST_TSV, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' });
  assert.equal(r.status, 1, 'the run still exits 1');
  assert.match(r.stdout, /^run-agent: claude exited non-zero \(exit 1\)$/m, 'the exit code is named');
  assert.match(r.stdout, /Usage limit reached/, "claude's result field reaches the log");
  assert.match(r.stdout, /\[REDACTED:key-value\]/, 'a secret-looking value is redacted');
  assert.ok(!r.stdout.includes('sk-abcdefghijklmnop'), 'the secret itself is never printed');
  assert.ok(!fs.existsSync(COST_TSV), 'a failed run writes no cost row');
});
