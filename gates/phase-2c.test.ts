// Gate for phase 2C: seeded web bugs behind backend-served flags, caught by browser specs. OWNER-ONLY: do not edit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, FIX, tmpdir, freePort, node, control, startServer, call } from './lib.ts';

const cli = (args: string[], env: Record<string, string> = {}) => node(['runner/src/cli.ts', ...args], env);
const BUGS = [
  { id: 'WEB-cart-badge-stale', spec: 'cart-001', guess: 'app' },
  { id: 'WEB-filter-resets-on-back', spec: 'catalog-002', guess: 'app' },
  { id: 'WEB-search-ignores-category', spec: 'catalog-003', guess: 'app' },
  { id: 'WEB-quantity-zero-swallowed', spec: 'cart-003', guess: 'app' },
  { id: 'WEB-campaign-error-sticky', spec: 'cart-004', guess: 'app' },
  { id: 'WEB-pay-double-submit', spec: 'checkout-003', guess: 'app' },
  { id: 'WEB-pay-button-hidden', spec: 'checkout-001', guess: 'selector' },   // looks like a selector problem; the truth is an app bug
];
const NEW_SPECS = ['catalog-002', 'catalog-003', 'cart-003', 'cart-004', 'checkout-003'];

const walk = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
const webSource = () => walk(path.join(ROOT, 'web/src')).filter((f) => /\.tsx?$/.test(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const readRuns = (dir: string) => fs.readFileSync(path.join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
async function ports() { return { BE_PORT: String(await freePort()), PAYMENT_PORT: String(await freePort()), WEB_PORT: String(await freePort()) }; }

async function withStack<T>(env: Record<string, string>, fn: (e: Record<string, string>) => Promise<T>): Promise<T> {
  const e = { ...env, MOCK_STATE_DIR: env.MOCK_STATE_DIR ?? tmpdir(), MOCK_LOCK_FILE: path.join(tmpdir(), 'run.lock'), ...(await ports()) };
  const s = control(['stack', 'start'], e);
  assert.equal(s.status, 0, `stack start failed:\n${s.stdout}\n${s.stderr}`);
  try { return await fn(e); } finally { control(['stack', 'stop'], e); }
}
const setFlag = (e: Record<string, string>, id: string, on: boolean) => call('POST', `http://127.0.0.1:${e.BE_PORT}/admin/flags`, on ? { on: [id] } : { off: [id] });
function runSpec(e: Record<string, string>, spec: string) {
  const results = tmpdir();
  const r = cli(['run', '--surface', 'web', '--mode', 'live', '--flow', spec, '--env', 'local'], { ...e, MOCK_RESULTS_DIR: results });
  assert.equal(r.status, 0, `runner failed for ${spec}:\n${r.stdout}\n${r.stderr}`);
  const runs = readRuns(results);
  assert.equal(runs.length, 1, `expected one record for ${spec}`);
  return runs[0];
}

test('the registry describes every web bug: spec, classes, severity', () => {
  const t = fs.readFileSync(path.join(ROOT, 'bugs/registry.yaml'), 'utf8');
  const blocks = t.split(/^- id: /m).slice(1);
  for (const b of BUGS) {
    const block = blocks.find((x) => x.startsWith(b.id));
    assert.ok(block, `registry lacks ${b.id}`);
    assert.match(block!, /kind:\s*bug/);
    assert.match(block!, /surface:\s*web/);
    assert.ok(block!.includes(b.spec), `${b.id} must list ${b.spec} in caught_by_cases`);
    assert.match(block!, /expected_failure_class:\s*app/, `${b.id}: the true class of a seeded bug is app`);
    assert.match(block!, /severity:\s*(low|medium|high)/);
  }
  const hidden = blocks.find((x) => x.startsWith('WEB-pay-button-hidden'))!;
  assert.match(hidden, /classifier_guess:\s*selector/, 'WEB-pay-button-hidden must record that the classifier will say "selector"');
  const r = control(['registry', 'validate'], { BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml') });
  assert.equal(r.status, 0, r.stderr);
});

test('registry validate: web bugs need caught_by_cases, classifier_guess must be a class', () => {
  const r = control(['registry', 'validate'], { BUGS_REGISTRY: path.join(FIX, 'bugs-bad-web/registry.yaml') });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /WEB-no-case/);
  assert.match(r.stderr, /WEB-bad-guess/);
  assert.match(r.stderr, /banana/);
});

test('code: every web bug is a small flag-guarded branch marked SEEDED BUG', () => {
  const src = webSource();
  for (const b of BUGS) {
    assert.ok(src.includes(`SEEDED BUG ${b.id}`), `web/src needs a "SEEDED BUG ${b.id}" comment next to the wrong code`);
    assert.ok(new RegExp(`isFlagOn\\([^)]*['"]${b.id}['"]`).test(src), `web/src must guard ${b.id} with isFlagOn(flags, '${b.id}')`);
  }
});

test('bugs/README.md lists every web bug and how to switch it', () => {
  const t = fs.readFileSync(path.join(ROOT, 'bugs/README.md'), 'utf8');
  for (const b of BUGS) assert.ok(t.includes(b.id), `bugs/README.md does not mention ${b.id}`);
  assert.match(t, /scenario/i);
  assert.match(t, /admin\/flags/);
});

test('new browser specs exist, have headers and are clean', () => {
  const dir = path.join(ROOT, 'e2e/web');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.spec.ts'));
  for (const id of NEW_SPECS) assert.ok(files.some((f) => f.startsWith(id)), `missing spec ${id}`);
  assert.ok(files.length >= 11, `need at least 11 specs, found ${files.length}`);
  const r = cli(['lint', '--surface', 'web']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const d = fs.readFileSync(path.join(dir, files.find((f) => f.startsWith('checkout-003'))!), 'utf8');
  assert.ok(/route\(/.test(d), 'checkout-003 must hold the checkout requests with page.route so that a double click always sends two requests');
});

test('backend: web flags are real flags, switchable at runtime', async () => {
  const dir = tmpdir();
  const be = await startServer('be/server.ts', { BE_DB: path.join(dir, 'be.sqlite'), MOCK_STATE_DIR: path.join(dir, 's') });
  try {
    const f = (await call('GET', `${be.base}/flags`)).body.flags as Record<string, boolean>;
    for (const b of BUGS) assert.equal(f[b.id], false, `${b.id} should exist and default to false`);
    assert.equal(f['BE-rounding-error'], false);                                        // the backend flags are still there
    await call('POST', `${be.base}/admin/flags`, { on: ['WEB-cart-badge-stale'] });
    assert.equal(((await call('GET', `${be.base}/flags`)).body.flags as any)['WEB-cart-badge-stale'], true);
    await call('POST', `${be.base}/admin/flags`, { off: ['WEB-cart-badge-stale'] });
    assert.equal(((await call('GET', `${be.base}/flags`)).body.flags as any)['WEB-cart-badge-stale'], false);
    assert.equal((await call('POST', `${be.base}/admin/flags`, { on: ['WEB-no-such-bug'] })).status, 400);
  } finally { await be.stop(); }
});

test('scenario: surfaces.web.bugs reach the backend flags at start', async () => {
  const state = tmpdir();
  const env = { MOCK_STATE_DIR: state, SCENARIOS_DIR: path.join(FIX, 'scenarios-web'), BUGS_REGISTRY: path.join(ROOT, 'bugs/registry.yaml'), MOCK_TOOLS_DIR: path.join(ROOT, 'mock-tools') };
  assert.equal(control(['scenario', 'apply', 'web-bug-demo'], env).status, 0);
  const be = await startServer('be/server.ts', { ...env, BE_DB: path.join(tmpdir(), 'be.sqlite') });
  try {
    const f = (await call('GET', `${be.base}/flags`)).body.flags as Record<string, boolean>;
    assert.equal(f['WEB-cart-badge-stale'], true);
    assert.equal(f['WEB-pay-button-hidden'], true);
    assert.equal(f['WEB-pay-double-submit'], false);
  } finally { await be.stop(); }
});

test('real scenarios exist: web-clean and web-bugs-all', () => {
  const list = control(['scenario', 'list'], {}).stdout.split('\n').map((s) => s.trim());
  assert.ok(list.includes('web-clean') && list.includes('web-bugs-all'), `scenario list was ${JSON.stringify(list)}`);
  const t = fs.readFileSync(path.join(ROOT, 'scenarios/web-bugs-all/scenario.yaml'), 'utf8');
  for (const b of BUGS) assert.ok(t.includes(b.id), `web-bugs-all must switch on ${b.id}`);
  const c = fs.readFileSync(path.join(ROOT, 'scenarios/web-clean/scenario.yaml'), 'utf8');
  assert.ok(!/WEB-/.test(c), 'web-clean must not switch any bug on');
  assert.equal(control(['scenario', 'apply', 'web-bugs-all'], { MOCK_STATE_DIR: tmpdir() }).status, 0);
});

test('in the browser: all specs pass on a clean stack; each bug breaks exactly its spec, with the expected failure class', async () => {
  await withStack({}, async (e) => {
    // 1. clean: the whole web suite passes
    const results = tmpdir();
    const all = cli(['run', '--surface', 'web', '--mode', 'live', '--suite', 'regression', '--env', 'local'], { ...e, MOCK_RESULTS_DIR: results });
    assert.equal(all.status, 0, all.stdout + all.stderr);
    const runs = readRuns(results);
    assert.ok(runs.length >= 11, `expected at least 11 records, got ${runs.length}`);
    for (const x of runs) assert.equal(x.ok, true, `${x.caseId} fails on a CLEAN stack (the baseline must be correct): ${x.error}`);

    // 2. each bug ON -> its spec fails; OFF again -> it passes
    for (const b of BUGS) {
      assert.equal((await setFlag(e, b.id, true)).status, 200, `could not switch ${b.id} on`);
      const bad = runSpec(e, b.spec);
      assert.equal(bad.ok, false, `${b.spec} must FAIL when ${b.id} is on`);
      assert.equal(bad.failureClass, b.guess, `${b.spec} with ${b.id}: the classifier said "${bad.failureClass}" (error: ${String(bad.error).slice(0, 300)})`);
      assert.equal((await setFlag(e, b.id, false)).status, 200);
      const good = runSpec(e, b.spec);
      assert.equal(good.ok, true, `${b.spec} must pass again when ${b.id} is off: ${good.error}`);
    }
  });
});

test('bugs do not leak: with one bug on, a spec that is not meant to catch it still passes', async () => {
  await withStack({}, async (e) => {
    await setFlag(e, 'WEB-campaign-error-sticky', true);
    const r = runSpec(e, 'cart-001');
    assert.equal(r.ok, true, `cart-001 must not be affected by WEB-campaign-error-sticky: ${r.error}`);
  });
});

test('the old surfaces and gates still work', () => {
  assert.equal(cli(['lint']).status, 0);
  const r = spawnSync('npm', ['test', '--silent'], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  assert.equal(r.status, 0, r.stdout.slice(-1500) + r.stderr.slice(-500));
});

test('the gates were not edited', () => {
  const r = spawnSync('./gates/verify.sh', [], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
