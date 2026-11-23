// Tests for the phase 7C-2 steps in the workspace CLI: the two step briefs, the
// app check, the guard on the two steps that need the app, the engineer's
// outputs and the live records that survive a refresh. A fake claude stands in;
// "the app" is TCP listeners on free ports opened by the test. Temporary
// folders only, closed in the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-03-16';
const brief = (name: string) => `docs/qa-team/lead/tasks/${DATE}-bench-${name}.md`;
const STEPS = [
  { name: 'automation-engineer-web', role: 'automation-engineer', step: 'web' },
  { name: 'runner-live', role: 'runner', step: 'live' },
];

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-steps-')); tmpDirs.push(d); return d; };
const openServers: net.Server[] = [];
after(() => {
  for (const s of openServers) s.close();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const status = (stub: { dir: string }, E: Record<string, string>) => JSON.parse(ws(['status', '--json'], stub, E).stdout);

function makeStub() {
  const dir = tmp();
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(
    path.join(dir, 'claude'),
    `#!/usr/bin/env bash
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
link=no; [ -L node_modules ] && link=yes
printf '%s\\t%s\\t%s\\n' "\${QA_ROLE:-unknown}" "$link" "$*" >> '${log}'
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`,
    { mode: 0o755 },
  );
  return {
    dir,
    calls: () => (fs.existsSync(log) ? read(log).split('\n').filter(Boolean).map((l) => { const [role, link, ...args] = l.split('\t'); return { role, link, args: args.join('\t') }; }) : []),
  };
}
type Stub = ReturnType<typeof makeStub>;

const ws = (args: string[], stub: Stub | null, extra: Record<string, string> = {}) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, QA_WORKSPACE: extra.QA_WORKSPACE, QA_AUTH: 'subscription', ...(stub ? { PATH: `${stub.dir}:${process.env.PATH}` } : {}), ...extra },
    encoding: 'utf8',
    timeout: 300_000,
  });
const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
const tmpFile = (text: string) => { const f = path.join(tmp(), 'f.md'); fs.writeFileSync(f, text); return f; };

function newWs(stub: Stub) {
  const dir = path.join(tmp(), 'ws');
  const E = { QA_WORKSPACE: dir };
  assert.equal(ws(['init', '--scenario', 'baseline-clean'], stub, E).status, 0);
  return { dir, E };
}

// five free ports, named like the stack's variables; the selected ones listen
async function appPorts() {
  const vars: Record<string, string> = {};
  const names = { web: 'WEB_PORT', api: 'BE_PORT', payment: 'PAYMENT_PORT', sellers: 'SELLERS_PORT', shipping: 'SHIPPING_PORT' } as const;
  for (const [name, v] of Object.entries(names)) {
    const s = net.createServer((c) => c.end());
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    vars[v] = String((s.address() as net.AddressInfo).port);
    s.close();
    void name;
  }
  return vars;
}
async function listen(port: string) {
  const s = net.createServer((c) => c.end());
  await new Promise<void>((r) => s.listen(Number(port), '127.0.0.1', () => r()));
  openServers.push(s);
  return s;
}

test('init and refresh install the three step briefs; they are editable and unknown names are refused', () => {
  const stub = makeStub();
  const { dir, E } = newWs(stub);
  for (const name of ['qa-lead-strategy', ...STEPS.map((s) => s.name)]) {
    assert.equal(read(dir, brief(name)), read(ROOT, `scripts/bench/briefs/${name}.md`).replaceAll('<date>', DATE), name);
  }
  const tasks = fs.readdirSync(path.join(dir, 'docs/qa-team/lead/tasks')).filter((t) => /-bench-[a-z-]+\.md$/.test(t));
  assert.equal(tasks.length, 8, `five roles and three steps: ${tasks}`);
  const st = status(stub, E);
  assert.deepEqual(st.steps.map((x: any) => x.name), ['qa-lead-strategy', 'automation-engineer-web', 'runner-live']);
  assert.deepEqual(st.steps.map((x: any) => x.needsApp), [false, true, true]);
  for (const s of st.steps) { assert.equal(s.brief.edited, false); assert.equal(s.lastRun, null); }
  assert.ok(st.roles.every((r: any) => r.brief && !/-(web|live|strategy)\.md$/.test(r.brief.file)));

  for (const s of STEPS) {
    const tpl = read(dir, brief(s.name));
    assert.equal(ws(['brief-set', s.name, '--file', tmpFile(tpl + '\nMore.\n')], stub, E).status, 0);
    assert.equal(read(dir, brief(s.name) + '.orig'), tpl);
    assert.equal(status(stub, E).steps.find((x: any) => x.name === s.name).brief.edited, true);
    assert.equal(ws(['brief-reset', s.name], stub, E).status, 0);
    assert.equal(read(dir, brief(s.name)), tpl);
  }
  assert.equal(ws(['brief-set', 'runner-nonsense', '--file', tmpFile('x')], stub, E).status, 2);
  assert.equal(ws(['brief-set', 'runner-live', '--file', tmpFile('edited')], stub, E).status, 0);
  const r = ws(['refresh'], stub, E);
  assert.equal(r.status, 0, out(r));
  assert.match(out(r), /step briefs/);
  assert.equal(read(dir, brief('runner-live')), read(ROOT, 'scripts/bench/briefs/runner-live.md').replaceAll('<date>', DATE));
});

test('app: up only when the web page and the backend listen; the others are reported', async () => {
  const stub = makeStub();
  const { E } = newWs(stub);
  const vars = await appPorts();
  const down = JSON.parse(ws(['app', '--json'], stub, { ...E, ...vars }).stdout);
  assert.equal(down.up, false);
  assert.deepEqual(down.services.map((s: any) => s.name), ['web', 'api', 'payment', 'sellers', 'shipping']);
  assert.deepEqual(down.services.filter((s: any) => s.needed).map((s: any) => s.name), ['web', 'api']);
  assert.equal(down.services.find((s: any) => s.name === 'web').url, `http://127.0.0.1:${vars.WEB_PORT}`);
  assert.match(ws(['app'], stub, { ...E, ...vars }).stdout, /the app is not running/);

  await listen(vars.WEB_PORT);
  assert.equal(JSON.parse(ws(['app', '--json'], stub, { ...E, ...vars }).stdout).up, false, 'the backend is still missing');
  await listen(vars.BE_PORT);
  const up = JSON.parse(ws(['app', '--json'], stub, { ...E, ...vars }).stdout);
  assert.equal(up.up, true);
  assert.equal(up.services.find((s: any) => s.name === 'payment').up, false, 'a service that is down is still reported');
  assert.equal(ws(['app'], stub, { ...E, ...vars }).stdout.trim(), 'app: up');
});

test('the two app steps are refused while the app is down, run when it is up, and only the right pairs', async () => {
  const stub = makeStub();
  const { dir, E } = newWs(stub);
  const vars = await appPorts();
  for (const s of STEPS) {
    const r = ws(['run-role', s.role, '--step', s.step], stub, { ...E, ...vars });
    assert.equal(r.status, 2, out(r));
    assert.match(out(r), /the app is not running/);
    assert.match(out(r), /stack/);
  }
  assert.equal(stub.calls().length, 0, 'no call while the app is down');
  assert.ok(!fs.existsSync(path.join(dir, '.runs')) || fs.readdirSync(path.join(dir, '.runs')).length === 0, 'no record either');

  await listen(vars.WEB_PORT);
  await listen(vars.BE_PORT);
  const U = { ...E, ...vars };
  for (const [role, step] of [['automation-engineer', 'live'], ['runner', 'web'], ['analyst', 'web'], ['qa-lead', 'web'], ['runner', 'nonsense']]) {
    assert.equal(ws(['run-role', role, '--step', step], stub, U).status, 2, `${role} ${step}`);
  }
  assert.equal(stub.calls().length, 0);
  for (const s of STEPS) assert.equal(ws(['run-role', s.role, '--step', s.step], stub, U).status, 0, s.step);
  const calls = stub.calls();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].role, 'automation-engineer');
  assert.equal(calls[0].link, 'yes');
  assert.ok(calls[0].args.includes(`Work your brief: ${brief('automation-engineer-web')}.`));
  assert.equal(calls[1].role, 'runner');
  assert.equal(calls[1].link, 'yes');
  assert.ok(calls[1].args.includes(`Work your brief: ${brief('runner-live')}.`));
  assert.throws(() => fs.lstatSync(path.join(dir, 'node_modules')), 'the link is gone');
  const recs = fs.readdirSync(path.join(dir, '.runs')).filter((x) => x.endsWith('.json')).map((x) => JSON.parse(read(dir, '.runs', x)));
  assert.deepEqual(recs.map((r) => `${r.role}:${r.step}`).sort(), ['automation-engineer:web', 'runner:live']);
  assert.ok(recs.every((r) => r.status === 'done' && r.usd === 0.1));
  const st = status(stub, U);
  assert.equal(st.roles[2].lastRun, null);
  assert.equal(st.roles[3].lastRun, null);
  assert.equal(st.steps.find((x: any) => x.name === 'runner-live').lastRun.step, 'live');

  // the plain runs and the strategy step never need the app (close the listeners again)
  for (const s of openServers.splice(0)) s.close();
  for (const [role, step] of [['runner', undefined], ['automation-engineer', undefined], ['qa-lead', 'strategy']] as const) {
    const args = ['run-role', role, ...(step ? ['--step', step] : [])];
    assert.equal(ws(args, stub, { ...E, ...vars }).status, 0, args.join(' '));
  }
});

test('the engineer outputs: the specs and the automation notes, never the copied helpers', () => {
  const stub = makeStub();
  const { dir, E } = newWs(stub);
  assert.deepEqual(status(stub, E).roles[2].outputs, []);
  const put = (rel: string, text: string) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put('e2e/web/cart-001-add.spec.ts', '// spec\n');
  put('docs/qa-team/automation/2026-03-16-web.md', '| Case |\n');
  put('docs/qa-team/testid-requests.md', '| x |\n');
  const outs = (status(stub, E).roles[2].outputs as string[]).sort();
  assert.deepEqual(outs, ['docs/qa-team/automation/2026-03-16-web.md', 'docs/qa-team/testid-requests.md', 'e2e/web/cart-001-add.spec.ts']);
  assert.ok(!outs.some((o) => /playwright\.config|support\.ts|README/.test(o)));
});

test('refresh keeps results/runs.jsonl when it holds live records', () => {
  const stub = makeStub();
  const { dir, E } = newWs(stub);
  const live = JSON.stringify({ runId: 'r1', caseId: 'cart-001', surface: 'web', ok: false, mode: 'live', failureClass: 'app' }) + '\n';
  fs.writeFileSync(path.join(dir, 'results/runs.jsonl'), live);
  const r = ws(['refresh'], stub, E);
  assert.equal(r.status, 0, out(r));
  assert.equal(read(dir, 'results/runs.jsonl'), live, 'live records are kept byte for byte');
  assert.match(out(r), /live records/);
});
