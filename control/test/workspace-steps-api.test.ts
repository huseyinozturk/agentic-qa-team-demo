// Tests for the phase 7C-2 HTTP side: the app state, the two app steps and their
// guard, the step briefs and the steps in the workspace view. The UI runs on a
// free port; a fake claude stands in; "the app" is TCP listeners the test opens.
// Everything is closed in the after hook.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEPS = [
  { name: 'automation-engineer-web', role: 'automation-engineer', step: 'web' },
  { name: 'runner-live', role: 'runner', step: 'live' },
];

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-steps-api-')); tmpDirs.push(d); return d; };
const servers: net.Server[] = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const TEAM = path.join(WORK, 'team.json');
const stub = tmp();
const log = path.join(stub, 'calls.log');
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf '%s\\t%s\\n' "\${QA_ROLE:-unknown}" "$*" >> '${log}'
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`,
  { mode: 0o755 },
);
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

// the five stack ports; the selected services listen
const ports: Record<string, string> = {};
async function allocate() {
  const names = { web: 'WEB_PORT', api: 'BE_PORT', payment: 'PAYMENT_PORT', sellers: 'SELLERS_PORT', shipping: 'SHIPPING_PORT' } as const;
  for (const v of Object.values(names)) {
    const s = net.createServer((c) => c.end());
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    ports[v] = String((s.address() as net.AddressInfo).port);
    s.close();
  }
}
async function listen(v: string) {
  const s = net.createServer((c) => c.end());
  await new Promise<void>((r) => s.listen(Number(ports[v]), '127.0.0.1', () => r()));
  servers.push(s);
}

let uiProc: ChildProcess | null = null;
let BASE = '';

function request(method: string, p: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET') headers['x-control-ui'] = '1';
    const req = http.request(
      { host: '127.0.0.1', port: Number(BASE.split(':')[2]), method, path: p, headers },
      (res) => {
        let raw = '';
        res.on('data', (d) => (raw += d));
        res.on('end', () => { let b: any = {}; try { b = JSON.parse(raw); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body: b, text: raw }); });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitRole(id: string): Promise<any> {
  const end = Date.now() + 120_000;
  for (;;) {
    const r = await request('GET', `/api/workspace/run/${id}`);
    if (r.body.status && r.body.status !== 'running') return r.body;
    assert.ok(Date.now() < end, 'the run did not finish');
    await sleep(400);
  }
}

before(async () => {
  await allocate();
  fs.writeFileSync(TEAM, JSON.stringify({ auth: 'subscription', lockApi: true, models: {} }) + '\n');
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], {
    cwd: ROOT,
    env: {
      ...process.env,
      MOCK_STATE_DIR: path.join(WORK, 'state'),
      QA_WORKSPACE: WS_DIR,
      TEAM_CONFIG: TEAM,
      PATH: `${stub}:${process.env.PATH}`,
      ...ports,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let outtxt = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${outtxt}`)), 30_000);
    uiProc!.stdout!.on('data', (d) => {
      outtxt += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(outtxt);
      if (m) { clearTimeout(timer); BASE = m[1]; resolve(); }
    });
    uiProc!.on('exit', () => reject(new Error(`the UI exited early:\n${outtxt}`)));
  });
});

after(async () => {
  if (uiProc && uiProc.exitCode === null) {
    uiProc.kill('SIGTERM');
    await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
});

test('the app state and the steps in the workspace view', async () => {
  const a0 = await request('GET', '/api/workspace/app');
  assert.equal(a0.status, 200, a0.text);
  assert.equal(a0.body.up, false);
  assert.equal(a0.body.services.length, 5);
  assert.deepEqual(a0.body.services.filter((s: any) => s.needed).map((s: any) => s.name), ['web', 'api']);

  assert.equal((await request('POST', '/api/workspace/init', { scenario: 'baseline-clean' })).status, 201);
  const all = await request('GET', '/api/workspace');
  assert.deepEqual(all.body.steps.map((x: any) => x.name), ['qa-lead-strategy', 'automation-engineer-web', 'runner-live']);
  assert.deepEqual(all.body.steps.map((x: any) => x.needsApp), [false, true, true]);
  assert.ok(all.body.steps.every((x: any) => x.brief && x.lastRun === null));
});

test('the app steps: refused while down, wrong pairs refused, run when up; the strategy step never needs the app', async () => {
  const down = await request('POST', '/api/workspace/run', { role: 'automation-engineer', step: 'web' });
  assert.equal(down.status, 400, down.text);
  assert.match(down.body.error, /the app is not running/);
  assert.equal(calls().length, 0);
  for (const [role, step] of [['runner', 'web'], ['automation-engineer', 'live'], ['analyst', 'web'], ['runner', 'nonsense']]) {
    assert.equal((await request('POST', '/api/workspace/run', { role, step })).status, 400, `${role} ${step}`);
  }
  const strat = await request('POST', '/api/workspace/run', { role: 'qa-lead', step: 'strategy' });
  assert.equal(strat.status, 202, strat.text);
  assert.equal((await waitRole(strat.body.id)).status, 'done');

  await listen('WEB_PORT');
  await listen('BE_PORT');
  assert.equal((await request('GET', '/api/workspace/app')).body.up, true);
  for (const s of STEPS) {
    const r = await request('POST', '/api/workspace/run', { role: s.role, step: s.step });
    assert.equal(r.status, 202, r.text);
    const done = await waitRole(r.body.id);
    assert.equal(done.status, 'done');
    assert.equal(done.step, s.step);
  }
  const lines = fs.readFileSync(log, 'utf8');
  assert.match(lines, /automation-engineer/);
  assert.match(lines, /runner/);
  assert.match(lines, /bench-automation-engineer-web\.md/);
  assert.match(lines, /bench-runner-live\.md/);
});

test('the step briefs through the API; an unknown name is 404', async () => {
  for (const s of STEPS) {
    assert.equal((await request('PUT', `/api/workspace/brief/${s.name}`, { text: 'a different step brief' })).status, 200);
    const st = await request('GET', '/api/workspace');
    assert.equal(st.body.steps.find((x: any) => x.name === s.name).brief.edited, true);
    assert.equal((await request('DELETE', `/api/workspace/brief/${s.name}`)).status, 200);
  }
  assert.equal((await request('PUT', '/api/workspace/brief/runner-nonsense', { text: 'x' })).status, 404);
});
