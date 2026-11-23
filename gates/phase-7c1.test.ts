// Gate for phase 7C-1: the app and the runner in the workspace. OWNER-ONLY: do not edit anything under gates/.
// No model is called and no app is started: a FAKE `claude` stands in, and the runner is used in lint, list and recorded mode only.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpdir, node } from './lib.ts';

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
type Env = Record<string, string | undefined>;
const SPEC = (id: string, testId: string) => `// case: ${id}
// tickets: [TM-104]
// name: A spec written in the workspace
// tags: [regression]
import { test, expect } from '@playwright/test';

test('${id}', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('${testId}')).toBeVisible();
});
`;
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
const rel = (base: string, files: string[]) => files.map((f) => path.relative(base, f));

// ---- the fake claude: logs the role and whether node_modules is a link in the working folder at that moment ----
function makeStub() {
  const dir = tmpdir('d7c-stub-');
  const script = `#!/usr/bin/env bash
D='${dir}'
if [ "$1" = "--version" ]; then echo "2.1.330 (Claude Code)"; exit 0; fi
if [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
link=no; [ -L node_modules ] && link=yes
printf '%s\\t%s\\n' "\${QA_ROLE:-unknown}" "$link" >> "$D/calls.log"
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  return { dir, calls: () => (fs.existsSync(path.join(dir, 'calls.log')) ? read(dir, 'calls.log').split('\n').filter(Boolean).map((l) => { const [role, link] = l.split('\t'); return { role, link }; }) : []) };
}
function envFor(stub: { dir: string } | null, extra: Env = {}): Record<string, string> {
  const e: Env = { ...process.env, ANTHROPIC_API_KEY: undefined, QA_AUTH: undefined, QA_API_LOCK: undefined, TEAM_CONFIG: undefined, QA_WORKSPACE: undefined, ...extra };
  if (stub) e.PATH = `${stub.dir}:${process.env.PATH}`;
  return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Record<string, string>;
}
function ws(args: string[], stub: { dir: string } | null, extra: Env = {}) {
  const r = spawnSync('node', ['scripts/workspace.ts', ...args], { cwd: ROOT, env: envFor(stub, extra), encoding: 'utf8', timeout: 300000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
function newWs(stub: { dir: string } | null = null, scenario = 'baseline-clean') {
  const w = path.join(tmpdir('d7c-ws-'), 'workspace');
  const E: Env = { QA_WORKSPACE: w, QA_AUTH: 'subscription' };
  const r = ws(['init', '--scenario', scenario], stub, E);
  assert.equal(r.status, 0, out(r));
  return { w, E };
}
// the runner of a workspace, as a role would call it (with the link a run-role call makes while the role works)
function runner(w: string, args: string[], extra: Env = {}) {
  const link = path.join(w, 'node_modules');
  const made = !fs.existsSync(link);
  if (made) fs.symlinkSync(path.join(ROOT, 'node_modules'), link);
  try {
    const r = spawnSync('node', ['runner/src/cli.ts', ...args], { cwd: w, env: envFor(null, extra), encoding: 'utf8', timeout: 120000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  } finally { if (made) fs.unlinkSync(link); }
}

// ---- 1. app-facts ----
test('app-facts writes where the app listens and its web test ids, and nothing else', async () => {
  const dir = path.join(tmpdir('d7c-facts-'), 'f');
  const r = node(['scripts/app-facts.ts', '--out', dir]);
  assert.equal(r.status, 0, out(r));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['testids.json', 'urls.json']);
  const urls = JSON.parse(read(dir, 'urls.json'));
  assert.deepEqual(urls, { web: 'http://127.0.0.1:5173', api: 'http://127.0.0.1:4010', payment: 'http://127.0.0.1:4021', sellers: 'http://127.0.0.1:4022', shipping: 'http://127.0.0.1:4023' });
  const ids = JSON.parse(read(dir, 'testids.json'));
  const lib = await import(path.join(ROOT, 'runner/src/weblint.ts'));
  const truth = lib.webTestIds();
  assert.deepEqual(ids.static, [...truth.static].sort());
  assert.deepEqual(ids.dynamic, [...truth.dynamic].sort());
  assert.ok(ids.static.length > 20, 'the web app has many test ids');
  assert.ok(ids.static.includes('cart-badge') || ids.static.some((x: string) => /cart/.test(x)), 'a cart id');
  // the ports follow the environment of the stack
  const dir2 = path.join(tmpdir('d7c-facts-'), 'f');
  const r2 = node(['scripts/app-facts.ts', '--out', dir2], { WEB_PORT: '6001', BE_PORT: '6002' });
  assert.equal(r2.status, 0, out(r2));
  const u2 = JSON.parse(read(dir2, 'urls.json'));
  assert.equal(u2.web, 'http://127.0.0.1:6001');
  assert.equal(u2.api, 'http://127.0.0.1:6002');
  // deterministic, and no source in it
  const dir3 = path.join(tmpdir('d7c-facts-'), 'f');
  node(['scripts/app-facts.ts', '--out', dir3]);
  assert.equal(read(dir, 'testids.json'), read(dir3, 'testids.json'));
  assert.ok(!/import |function |=>/.test(read(dir, 'testids.json')), 'ids only, no code');
  // usage
  assert.equal(node(['scripts/app-facts.ts']).status, 2);
  assert.equal(node(['scripts/app-facts.ts', '--out']).status, 2);
  assert.equal(node(['scripts/app-facts.ts', '--out', dir, 'extra']).status, 2);
});

// ---- 2. the bench arena is not changed ----
test('the bench arena stays as it was: no runner, no e2e, no app facts', () => {
  const dir = path.join(tmpdir('d7c-arena-'), 'a');
  const r = node(['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', dir]);
  assert.equal(r.status, 0, out(r));
  for (const bad of ['runner', 'e2e', 'app-facts', 'node_modules', 'web', 'be', 'app']) assert.ok(!fs.existsSync(path.join(dir, bad)), `the bench arena has no ${bad}/`);
});

// ---- 3. the workspace carries the app and the runner ----
test('init puts the app facts, the runner and the web spec rules into the workspace, and no source', () => {
  const { w } = newWs();
  const urls = JSON.parse(read(w, 'app-facts/urls.json'));
  assert.equal(urls.web, 'http://127.0.0.1:5173');
  assert.ok(JSON.parse(read(w, 'app-facts/testids.json')).static.length > 20);
  const srcFiles = fs.readdirSync(path.join(ROOT, 'runner/src')).filter((f) => f.endsWith('.ts'));
  assert.ok(srcFiles.length >= 10);
  for (const f of srcFiles) assert.equal(sha(path.join(w, 'runner/src', f)), sha(path.join(ROOT, 'runner/src', f)), `runner/src/${f} is the repository's`);
  for (const f of ['e2e/e2e.config.json', 'e2e/smoke-allowlist.json', 'e2e/web/playwright.config.ts', 'e2e/web/support.ts', 'e2e/web/README.md']) assert.equal(sha(path.join(w, f)), sha(path.join(ROOT, f)), `${f} is the repository's`);
  const files = rel(w, walk(w));
  assert.ok(!files.some((f) => /^e2e\/web\/.+\.spec\.ts$/.test(f)), 'no ready-made spec: the engineer writes them');
  assert.ok(!files.some((f) => /^runner\/(test|recordings)\//.test(f)), 'no runner tests or recordings');
  for (const bad of ['web', 'be', 'app', 'mobile', 'control', 'integrations', 'mock-tools', 'scenarios', 'gates', 'bugs', 'node_modules']) assert.ok(!fs.existsSync(path.join(w, bad)), `the workspace has no ${bad}/`);
  assert.ok(!files.some((f) => /expected\.ya?ml$|registry|(^|\/)score\.ts$|record-perfect/.test(f)), 'no answer key, no scorer');
  // the first four lines of the status stay as in phase 7A
  const st = JSON.parse(ws(['status', '--json'], null, { QA_WORKSPACE: w }).stdout);
  assert.deepEqual(st.roles.map((r: any) => r.role), ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']);
});

// ---- 4. the runner works inside the workspace ----
test('the runner inside the workspace: lint and list use the app facts, a recorded run writes there', () => {
  const { w } = newWs();
  const repoRuns = path.join(ROOT, 'results/runs.jsonl');
  const repoBefore = fs.existsSync(repoRuns) ? sha(repoRuns) : '(none)';
  const empty = runner(w, ['lint', '--surface', 'web']);
  assert.equal(empty.status, 0, out(empty));
  assert.match(empty.stdout, /0 specs/);
  assert.equal(runner(w, ['list', '--surface', 'web']).stdout.trim(), '');

  const ids = JSON.parse(read(w, 'app-facts/testids.json')).static as string[];
  const good = ids.find((x) => /cart/.test(x)) ?? ids[0];
  fs.writeFileSync(path.join(w, 'e2e/web/cart-001-good.spec.ts'), SPEC('cart-001', good));
  const ok = runner(w, ['lint', '--surface', 'web']);
  assert.equal(ok.status, 0, out(ok));
  assert.match(ok.stdout, /1 specs/);
  assert.match(runner(w, ['list', '--surface', 'web']).stdout, /cart-001\s+regression\s+TM-104\s+A spec written in the workspace/);

  // an id the app does not have, and a header with a smoke tag nobody approved
  fs.writeFileSync(path.join(w, 'e2e/web/cart-002-bad.spec.ts'), SPEC('cart-002', 'no-such-testid-anywhere'));
  const bad = runner(w, ['lint', '--surface', 'web']);
  assert.equal(bad.status, 1, out(bad));
  assert.match(out(bad), /no-such-testid-anywhere/);
  fs.writeFileSync(path.join(w, 'e2e/web/cart-002-bad.spec.ts'), SPEC('cart-002', good).replace('[regression]', '[smoke]'));
  const smoke = runner(w, ['lint', '--surface', 'web']);
  assert.equal(smoke.status, 1, out(smoke));
  assert.match(out(smoke), /smoke-allowlist/);
  fs.rmSync(path.join(w, 'e2e/web/cart-002-bad.spec.ts'));

  // a recorded run: one record in the workspace's results, none in the repository
  const rec = path.join(tmpdir('d7c-rec-'), 'rec.json');
  fs.writeFileSync(rec, JSON.stringify({ startedAt: '2026-03-16T08:00:00.000Z', platform: 'web-chromium', flows: { 'cart-001': { ok: true, durationMs: 1200 } } }));
  const run = runner(w, ['run', '--surface', 'web', '--flow', 'cart-001', '--mode', 'recorded', '--recording', rec]);
  assert.equal(run.status, 0, out(run));
  assert.match(run.stdout, /PASS\s+cart-001/);
  const lines = read(w, 'results/runs.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const mine = lines.filter((l) => l.caseId === 'cart-001' && l.surface === 'web');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].ok, true);
  assert.equal(fs.existsSync(repoRuns) ? sha(repoRuns) : '(none)', repoBefore, 'the repository results are untouched');
  // an unknown case is exit 2 and writes nothing
  const n = lines.length;
  assert.equal(runner(w, ['run', '--surface', 'web', '--flow', 'zzz-999', '--mode', 'recorded', '--recording', rec]).status, 2);
  assert.equal(read(w, 'results/runs.jsonl').split('\n').filter(Boolean).length, n);
});

// ---- 5. refresh ----
test('refresh replaces the runner and the app facts and keeps the specs the engineer wrote', () => {
  const { w, E } = newWs();
  const ids = JSON.parse(read(w, 'app-facts/testids.json')).static as string[];
  const spec = path.join(w, 'e2e/web/cart-001-mine.spec.ts');
  fs.writeFileSync(spec, SPEC('cart-001', ids[0]));
  const before = read(spec);
  fs.writeFileSync(path.join(w, 'runner/src/lib.ts'), '// tampered\n');
  fs.writeFileSync(path.join(w, 'app-facts/testids.json'), '{}');
  fs.rmSync(path.join(w, 'e2e/web/support.ts'));
  fs.mkdirSync(path.join(w, 'e2e/flows'), { recursive: true });
  fs.writeFileSync(path.join(w, 'e2e/flows/x.yaml'), 'mine: true\n');
  const r = ws(['refresh'], null, E);
  assert.equal(r.status, 0, out(r));
  assert.equal(sha(path.join(w, 'runner/src/lib.ts')), sha(path.join(ROOT, 'runner/src/lib.ts')));
  assert.ok(JSON.parse(read(w, 'app-facts/testids.json')).static.length > 20);
  assert.ok(fs.existsSync(path.join(w, 'e2e/web/support.ts')));
  assert.equal(read(spec), before, 'the spec is byte for byte the same');
  assert.equal(read(w, 'e2e/flows/x.yaml'), 'mine: true\n');
  assert.match(out(r), /runner/);
});

// ---- 6. the link the engineer and the runner need, only while they work ----
test('run-role gives the engineer and the runner the dependencies only for the call', () => {
  const stub = makeStub();
  const { w, E } = newWs(stub);
  for (const role of ['automation-engineer', 'runner', 'watcher', 'qa-lead', 'analyst']) {
    const r = ws(['run-role', role], stub, E);
    assert.equal(r.status, 0, `${role}: ${out(r)}`);
    assert.throws(() => fs.lstatSync(path.join(w, 'node_modules')), `${role}: the link is gone after the call`);
  }
  const calls = stub.calls();
  const linked = Object.fromEntries(calls.map((c) => [c.role, c.link]));
  assert.equal(linked['automation-engineer'], 'yes');
  assert.equal(linked.runner, 'yes');
  assert.equal(linked.watcher, 'no');
  assert.equal(linked['qa-lead'], 'no');
  assert.equal(linked.analyst, 'no');
  // a real folder of the same name is never touched
  fs.mkdirSync(path.join(w, 'node_modules'));
  fs.writeFileSync(path.join(w, 'node_modules/keep.txt'), 'mine');
  assert.equal(ws(['run-role', 'runner'], stub, E).status, 0);
  assert.equal(read(w, 'node_modules/keep.txt'), 'mine');
});

// ---- 7. the permissions ----
test('the roles get what they need to drive the runner, and node_modules is closed to all', () => {
  const settings = (role: string) => JSON.parse(read(ROOT, 'docs/qa-team/settings', `${role}.json`)).permissions as { allow: string[]; deny: string[] };
  for (const role of ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']) {
    assert.ok(settings(role).deny.includes('Read(./node_modules/**)'), `${role} may not read node_modules`);
  }
  const e = settings('automation-engineer').allow;
  for (const r of ['Edit(e2e/web/**)', 'Write(e2e/web/**)', 'Bash(node runner/src/cli.ts lint --surface web)', 'Bash(node runner/src/cli.ts list --surface web)', 'Bash(node runner/src/cli.ts run --surface web --flow:*)']) assert.ok(e.includes(r), `engineer: ${r}`);
  const run = settings('runner').allow;
  for (const r of ['Bash(node runner/src/cli.ts lint --surface web)', 'Bash(node runner/src/cli.ts list --surface web)']) assert.ok(run.includes(r), `runner: ${r}`);
  assert.ok(run.includes('Bash(node runner/src/cli.ts run:*)'), 'the runner still runs suites');
  // nobody can write to the app facts, the runner or the config
  for (const role of ['watcher', 'analyst', 'automation-engineer', 'runner', 'qa-lead']) {
    const writes = settings(role).allow.filter((x) => x.startsWith('Write(')).map((x) => x.slice(6, -1));
    for (const p of writes) assert.ok(!/^(app-facts|runner|scripts|\.claude|inputs|node_modules)/.test(p), `${role} may not write ${p}`);
  }
  assert.ok(!settings('analyst').allow.some((x) => x.startsWith('Bash')), 'the analyst still has no shell');
  assert.ok(!settings('watcher').allow.some((x) => x.startsWith('Bash')), 'the watcher still has no shell');
});

// ---- 8. docs and own tests ----
test('docs and own tests', () => {
  const guide = read(ROOT, 'docs/mock-project-guide.md');
  for (const s of ['app-facts', 'testids.json', 'urls.json', 'node_modules', 'runner/src/cli.ts', 'lint --surface web']) assert.ok(guide.includes(s), `the guide must mention ${s}`);
  assert.ok(/Phase 7C-1/.test(read(ROOT, 'docs/mock-project-decisions.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/mock-project-reports/phase-7c1.md')), 'the report');
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/app-facts.ts')));
  const dirs = ['scripts/test', 'runner/test', 'control/test'];
  const files = dirs.flatMap((d) => (fs.existsSync(path.join(ROOT, d)) ? fs.readdirSync(path.join(ROOT, d)).filter((f) => /app-facts|workspace-app|workspace-runner/i.test(f)).map((f) => path.join(d, f)) : []));
  assert.ok(files.length >= 1, 'own test files with app-facts, workspace-app or workspace-runner in the name');
  const n = files.reduce((s, f) => s + [...read(ROOT, f).matchAll(/^\s*test\(/gm)].length, 0);
  assert.ok(n >= 6, `at least 6 own tests, found ${n}`);
});
