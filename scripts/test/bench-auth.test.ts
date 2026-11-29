// Tests for the phase 6C bench lines: the agents story prints one AUTH line,
// writes cost.json into the bundle and prints the COST line before "Demo
// complete.", in both auth modes (a fake claude stands in; no model). The
// recorded story prints neither line. Private state, bundle and arena; the
// temp folders are removed by the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// the money gate's worst case: the sum of the role caps in the roster
const ROSTER = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/qa-team/roster.json'), 'utf8')) as { roles: Record<string, { budgetUsd: number }> };
const WORST = `worst case $${Object.values(ROSTER.roles).reduce((a, r) => a + r.budgetUsd, 0).toFixed(2)}`;

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-auth-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// the fake claude: answers the login check (state from a file), reports usage
// per call, and records whether a key reached it
function makeStub(loggedIn = true): { dir: string; envLog: string } {
  const dir = tmp();
  const envLog = path.join(dir, 'env.log');
  const login = path.join(dir, 'login.json');
  fs.writeFileSync(login, JSON.stringify({ loggedIn }) + '\n');
  const script = `#!/usr/bin/env bash
printf 'auth=%s key=%s\\n' "\${QA_AUTH:-none}" "\${ANTHROPIC_API_KEY:+present}" >> '${envLog}'
if [ "$1" = "auth" ]; then cat '${login}'; exit 0; fi
printf '{"result":"ok","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":2},"duration_ms":900,"num_turns":2,"total_cost_usd":0.05}\\n'
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  return { dir, envLog };
}

const bench = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('./scripts/demo-bench.sh', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 240_000 });

test('the agents story prints AUTH and COST in both auth modes, with cost.json in the bundle', () => {
  for (const mode of ['subscription', 'api'] as const) {
    const stub = makeStub();
    const work = tmp();
    const r = bench(
      ['--scenario', 'baseline-clean', '--agents', '--yes', '--auth', mode],
      {
        MOCK_STATE_DIR: path.join(work, 'state'),
        BUNDLE_DIR: path.join(work, 'bundle'),
        PATH: `${stub.dir}:${process.env.PATH}`,
        ...(mode === 'api' ? { ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY' } : { ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY-ANYWAY' }),
      },
    );
    assert.equal(r.status, 0, `${mode}: ${(r.stdout + r.stderr).slice(-800)}`);
    const out = r.stdout + r.stderr;
    // the first line is unchanged, and exactly one AUTH line after the pre-checks
    assert.match(out.split('\n').find((l) => l.trim() !== '') ?? '', /^MODE bench scenario=baseline-clean team=agents runs=recorded$/);
    assert.equal(out.split('\n').filter((l) => /^AUTH /.test(l)).length, 1, `${mode}: one AUTH line`);
    assert.match(out, new RegExp(`^AUTH ${mode}$`, 'm'), `${mode}: the AUTH line names the mode`);
    // the COST line before "Demo complete.", which stays the last line
    const costLine = out.split('\n').find((l) => /^COST /.test(l));
    assert.ok(costLine, `${mode}: a COST line`);
    assert.match(costLine, /^COST total_usd=\d+\.\d{2} basis=(billed|api-equivalent) roles=5$/);
    assert.equal(mode === 'subscription' ? 'api-equivalent' : 'billed', /basis=(\S+)/.exec(costLine ?? '')?.[1], `${mode}: the basis follows the auth`);
    assert.equal(out.split('\n').filter((l) => l.trim() !== '').pop(), 'Demo complete.');
    // cost.json in the bundle, with the five roles and the same basis
    const cost = JSON.parse(fs.readFileSync(path.join(work, 'bundle', 'cost.json'), 'utf8'));
    assert.equal(cost.basis, mode === 'subscription' ? 'api-equivalent' : 'billed');
    assert.equal(Object.keys(cost.roles).length, 5);
    assert.equal(cost.total.runs, 5);
    assert.equal(cost.total.input_tokens, 500);
    // the arena's cost.tsv is in the bundle too, with the new columns
    const tsv = fs.readFileSync(path.join(work, 'bundle', 'cost.tsv'), 'utf8').trim().split('\n');
    assert.equal(tsv[0].split('\t').length, 13, 'the 8 original columns plus the 5 new ones');
    assert.ok(tsv.slice(1).every((l) => l.split('\t')[12] === mode), `every row carries auth=${mode}`);
    // in subscription mode no key reached any claude call; in api mode every call got one
    const envLines = fs.readFileSync(stub.envLog, 'utf8').trim().split('\n');
    assert.ok(envLines.length >= 5, 'every role call was recorded');
    if (mode === 'subscription') {
      assert.ok(envLines.every((l) => !l.includes('key=present')), 'no key in any subscription call');
      assert.ok(envLines.some((l) => l.startsWith('auth=subscription')), 'the roles ran in subscription mode');
    } else {
      assert.ok(envLines.filter((l) => l.startsWith('auth=api')).every((l) => l.includes('key=present')), 'the api calls carried the key');
    }
  }
});

test('a bad --auth is exit 2, the login is pre-checked, and the money gate names the login in subscription mode', () => {
  const stub = makeStub();
  const work = tmp();
  const bad = bench(['--scenario', 'baseline-clean', '--agents', '--yes', '--auth', 'bogus'], {
    MOCK_STATE_DIR: path.join(work, 'state'), BUNDLE_DIR: path.join(work, 'b'), PATH: `${stub.dir}:${process.env.PATH}`,
  });
  assert.equal(bad.status, 2);
  assert.match(bad.stdout + bad.stderr, /unknown --auth mode: bogus/);

  // subscription without a login: exit 2 before anything runs, naming claude auth login
  const loggedOut = makeStub(false);
  const noLogin = bench(['--scenario', 'baseline-clean', '--agents', '--yes', '--auth', 'subscription'], {
    MOCK_STATE_DIR: path.join(work, 'state'), BUNDLE_DIR: path.join(work, 'b'), PATH: `${loggedOut.dir}:${process.env.PATH}`,
  });
  assert.equal(noLogin.status, 2, noLogin.stdout + noLogin.stderr);
  assert.match(noLogin.stdout + noLogin.stderr, /not logged in - run "claude auth login" first/);
  assert.doesNotMatch(noLogin.stdout + noLogin.stderr, /^MODE /m, 'nothing runs for a refused auth');

  // the money gate without --yes, in subscription mode
  const money = bench(['--scenario', 'baseline-clean', '--agents', '--auth', 'subscription'], {
    MOCK_STATE_DIR: path.join(work, 'state'), BUNDLE_DIR: path.join(work, 'b'), PATH: `${stub.dir}:${process.env.PATH}`,
  });
  assert.equal(money.status, 2);
  const out = money.stdout + money.stderr;
  assert.ok(out.includes(WORST), out);
  assert.match(out, /API-equivalent - nothing is billed per token, the usage counts against the plan limits/);
  assert.match(out, /the login is checked \(claude auth login\), not an API key/);
  assert.match(out, /--classic/);
  // and the api-mode money gate keeps its old shape
  const moneyApi = bench(['--scenario', 'baseline-clean', '--agents'], {
    MOCK_STATE_DIR: path.join(work, 'state'), BUNDLE_DIR: path.join(work, 'b'), PATH: `${stub.dir}:${process.env.PATH}`, ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY',
  });
  assert.equal(moneyApi.status, 2);
  assert.ok((moneyApi.stdout + moneyApi.stderr).includes(`${WORST} (the sum of every role's budget cap`), moneyApi.stdout + moneyApi.stderr);
  assert.match(moneyApi.stdout + moneyApi.stderr, /--classic/);

  // the recorded story prints neither AUTH nor COST
  const recorded = bench(['--scenario', 'baseline-clean', '--quiet'], {
    MOCK_STATE_DIR: path.join(work, 'state2'), BUNDLE_DIR: path.join(work, 'bundle2'),
  });
  assert.equal(recorded.status, 0, (recorded.stdout + recorded.stderr).slice(-500));
  const recOut = recorded.stdout + recorded.stderr;
  assert.doesNotMatch(recOut, /^AUTH /m);
  assert.doesNotMatch(recOut, /^COST /m);
});
