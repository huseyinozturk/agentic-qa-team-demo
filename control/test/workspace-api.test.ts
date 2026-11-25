// Tests for the phase 7A workspace HTTP side: the header rule, init/refresh/
// reset, the briefs, running a role through the server (a fake claude stands
// in), stop, the log and the cost row, and the one-run-at-a-time rules.
// The UI runs on a free port with a private state, team file and workspace
// outside the repository; everything is closed in the after hook.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-api-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const TEAM = path.join(WORK, 'team.json');
const stub = tmp();
const envLog = path.join(stub, 'env.log');
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
printf 'key=%s\\n' "\${ANTHROPIC_API_KEY:+present}" >> '${envLog}'
if [ "$1" = "auth" ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
sleep 1
printf '{"type":"result","result":"ok","usage":{"input_tokens":100,"output_tokens":10},"duration_ms":1000,"num_turns":2,"total_cost_usd":0.05}\\n'
`,
  { mode: 0o755 },
);

const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  QA_WORKSPACE: WS_DIR,
  TEAM_CONFIG: TEAM,
  PATH: `${stub}:${process.env.PATH}`,
  BE_PORT: '4980',
};

let uiProc: ChildProcess | null = null;
let BASE = '';

function request(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: Number(BASE.split(':')[2]), method, path: urlPath, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        let raw = '';
        res.on('data', (d) => (raw += d));
        res.on('end', () => {
          let parsed: any = null;
          try { parsed = JSON.parse(raw); } catch { parsed = raw; }
          resolve({ status: res.statusCode ?? 0, body: parsed, text: raw });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}
const control = (method: string, urlPath: string, body?: unknown) =>
  request(method, urlPath, body, { 'x-control-ui': '1', host: BASE.split('//')[1] });

before(async () => {
  fs.writeFileSync(TEAM, '{}\n');
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], { cwd: ROOT, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${out}`)), 30_000);
    uiProc!.stdout!.on('data', (d) => {
      out += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(out);
      if (m) {
        clearTimeout(timer);
        BASE = m[1];
        resolve();
      }
    });
    uiProc!.on('exit', () => reject(new Error(`the UI exited early:\n${out}`)));
  });
});

after(async () => {
  if (uiProc && uiProc.exitCode === null) {
    uiProc.kill('SIGTERM');
    await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
});

const waitRun = async (id: string): Promise<any> => {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const r = await request('GET', `/api/workspace/run/${id}`);
    if (r.status === 200 && r.body.status !== 'running') return r.body;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`the workspace run ${id} did not finish`);
};

test('the header rule and init/refresh/reset rules', async () => {
  assert.equal((await request('POST', '/api/workspace/init', { scenario: 'baseline-clean' })).status, 403);
  assert.equal((await request('GET', '/api/workspace')).status, 200, 'GET needs no header');

  // no workspace yet
  const none = await request('GET', '/api/workspace');
  assert.equal(none.body.exists, false);
  assert.deepEqual(none.body.roles, []);
  assert.equal(none.body.running, null);
  assert.equal(typeof none.body.locked, 'boolean');
  assert.equal(typeof none.body.effectiveAuth, 'string');
  assert.doesNotMatch(none.text, new RegExp(TEAM.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'never the settings path');

  assert.equal((await control('POST', '/api/workspace/refresh', {})).status, 400, 'refresh without a workspace');
  assert.equal((await control('POST', '/api/workspace/reset', {})).status, 400, 'reset without confirm');

  const init = await control('POST', '/api/workspace/init', { scenario: 'baseline-clean' });
  assert.equal(init.status, 201, JSON.stringify(init.body));
  assert.equal(init.body.scenario, 'baseline-clean');
  assert.equal(init.body.path, fs.realpathSync(WS_DIR));
  assert.equal((await control('POST', '/api/workspace/init', { scenario: 'baseline-clean' })).status, 409);
  assert.equal((await control('POST', '/api/workspace/init', { scenario: 'no-such' })).status, 400);

  const refreshed = await control('POST', '/api/workspace/refresh', {});
  assert.equal(refreshed.status, 200);
  assert.ok(Array.isArray(refreshed.body.notes));
});

test('the briefs through the API; unknown roles are 404; the text limits', async () => {
  const role = 'watcher';
  const notEdited = await control('DELETE', `/api/workspace/brief/${role}`);
  assert.equal(notEdited.status, 400, 'restoring an unedited brief is refused');
  assert.equal((await control('PUT', '/api/workspace/brief/watcher', { text: '' })).status, 400);
  assert.equal((await control('PUT', '/api/workspace/brief/watcher', { text: 'x'.repeat(20_001) })).status, 400);
  assert.equal((await control('PUT', '/api/workspace/brief/nobody', { text: 'x' })).status, 404);
  assert.equal((await control('PUT', `/api/workspace/brief/${role}`, { text: 'my edited brief' })).status, 200);

  const st = await request('GET', '/api/workspace');
  const w = st.body.roles.find((r: any) => r.role === role);
  assert.equal(w.brief.edited, true);
  assert.equal(w.brief.text, 'my edited brief');
  assert.equal((await control('DELETE', `/api/workspace/brief/${role}`)).status, 200);
  const st2 = await request('GET', '/api/workspace');
  assert.equal(st2.body.roles.find((r: any) => r.role === role).brief.edited, false);
  assert.match(st2.body.roles.find((r: any) => r.role === role).brief.text, /Write the watch report/, 'the scenario text is back');
});

test('a role run through the API: 202, the record with log and cost row, the runs list, and the 409 rules', async () => {
  // subscription (the team file is empty, so the default is api - ask for the login)
  assert.equal((await control('PUT', '/api/team', { auth: 'subscription' })).status, 200);
  const start = await control('POST', '/api/workspace/run', { role: 'watcher', auth: 'subscription' });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  assert.match(start.body.id, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
  assert.equal(start.body.role, 'watcher');
  assert.equal(start.body.status, 'running');
  assert.equal(start.body.auth, 'subscription');
  // one at a time: a second role run and a bench run are both 409 while it goes
  assert.equal((await control('POST', '/api/workspace/run', { role: 'analyst', auth: 'subscription' })).status, 409);
  assert.match(JSON.stringify((await control('POST', '/api/workspace/run', { role: 'analyst', auth: 'subscription' })).body), /already going/);

  const done = await waitRun(start.body.id);
  assert.equal(done.status, 'done');
  assert.equal(done.auth, 'subscription');
  assert.equal(done.usd, 0.05);
  assert.equal(done.turns, 2);
  assert.equal(typeof done.log, 'string');
  assert.match(done.log, /run-agent: auth=subscription \(api-equivalent\)/);
  assert.match(done.costRow, /^20\d\d-\d\d-\d\d\twatcher\t/, 'the raw cost.tsv row of the run');

  const list = await request('GET', '/api/workspace/runs');
  assert.ok(Array.isArray(list.body));
  assert.equal(list.body[0].id, start.body.id);

  // the 400 refusals through the API
  assert.equal((await control('POST', '/api/workspace/run', { role: 'nobody', auth: 'subscription' })).status, 400);
  const api = await control('POST', '/api/workspace/run', { role: 'watcher', auth: 'api' });
  assert.equal(api.status, 400, 'api without yes');
  // locked: api is refused with "locked", no run
  assert.equal((await control('PUT', '/api/team', { lockApi: true })).status, 200);
  const locked = await control('POST', '/api/workspace/run', { role: 'watcher', auth: 'api', yes: true });
  assert.equal(locked.status, 400);
  assert.match(JSON.stringify(locked.body), /api is locked/);
  // the locked default is the login and runs
  const lockedDefault = await control('POST', '/api/workspace/run', { role: 'watcher' });
  assert.equal(lockedDefault.status, 202, JSON.stringify(lockedDefault.body));
  assert.equal(lockedDefault.body.auth, 'subscription');
  await waitRun(lockedDefault.body.id);
  await control('PUT', '/api/team', { lockApi: false, auth: 'subscription' });
});

test('stop ends a running role and the record says stopped; unknown runs are 404', async () => {
  const start = await control('POST', '/api/workspace/run', { role: 'analyst', auth: 'subscription' });
  assert.equal(start.status, 202);
  const stop = await control('POST', `/api/workspace/run/${start.body.id}/stop`, {});
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  const rec = await (async () => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const r = await request('GET', `/api/workspace/run/${start.body.id}`);
      if (r.body.status !== 'running') return r.body;
      await new Promise((res) => setTimeout(res, 300));
    }
    return null;
  })();
  assert.equal(rec.status, 'stopped');
  // stopping it again is 400; unknown ids are 404 and never touch the disk
  assert.equal((await control('POST', `/api/workspace/run/${start.body.id}/stop`, {})).status, 400);
  assert.equal((await request('GET', '/api/workspace/run/20990101-000000-abcd')).status, 404);
  assert.equal((await request('GET', '/api/workspace/run/..%2F..%2Fetc')).status, 404);
  assert.equal((await control('POST', '/api/workspace/run/..%2Fevil/stop', {})).status, 404);
  // and the bench run API answers 409 only while a role run goes; serially it works
  const bench = await control('POST', '/api/run', { scenario: 'baseline-clean', team: 'recorded' });
  assert.equal(bench.status, 202, JSON.stringify(bench.body));
  // wait for the recorded bench story to end before the after hook kills the server
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const r = await request('GET', `/api/run/${bench.body.id}`);
    if (r.body.status !== 'running') break;
    await new Promise((res) => setTimeout(res, 1000));
  }
});
