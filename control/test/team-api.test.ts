// Tests for the phase 6D Team API: GET/PUT/DELETE /api/team, every refusal,
// the run auth default following the settings, and the lock refusal through
// POST /api/run. The UI runs on a free port with private state and settings
// (TEAM_CONFIG); a fake claude stands in (no model). Closed in the after hook.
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
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'team-api-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const TEAM_CONFIG = path.join(WORK, 'team.json');
// a fake claude stands in front of the real one (if any) on this machine, so
// NO run of this test can ever reach a real model call
const stubDir = tmp();
fs.writeFileSync(
  path.join(stubDir, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = "auth" ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf '{"result":"ok","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":2},"duration_ms":900,"num_turns":2,"total_cost_usd":0.05}\\n'
`,
  { mode: 0o755 },
);
const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  SCENARIOS_LOCAL_DIR: path.join(WORK, 'local'),
  UI_RUNS_DIR: path.join(WORK, 'ui-runs'),
  TEAM_CONFIG,
  PATH: `${stubDir}:${process.env.PATH}`,
  BE_PORT: '4989', // unused: the backend reload after apply is harmlessly refused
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
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], { cwd: ROOT, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${out}`)), 15_000);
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

test('GET shows the defaults, PUT saves and refuses correctly, DELETE resets idempotently', async () => {
  // the defaults
  const def = await request('GET', '/api/team');
  assert.equal(def.status, 200);
  assert.equal(def.body.exists, false);
  assert.equal(def.body.effectiveAuth, 'api');
  assert.doesNotMatch(def.text, new RegExp(TEAM_CONFIG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the settings file path is never served');

  // a valid save
  const put = await control('PUT', '/api/team', { models: { 'qa-lead': 'haiku' }, auth: 'subscription' });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.exists, true);
  assert.equal(put.body.auth, 'subscription');
  assert.equal(put.body.roles['qa-lead'].model, 'haiku');
  assert.equal(put.body.roles['qa-lead'].default, 'opus');
  const stored = JSON.parse(fs.readFileSync(TEAM_CONFIG, 'utf8'));
  assert.deepEqual(stored, { auth: 'subscription', models: { 'qa-lead': 'haiku' } });

  // the refusals: nothing is written, nothing changes
  const before = fs.readFileSync(TEAM_CONFIG, 'utf8');
  for (const [name, body] of [
    ['unknown role', { models: { nobody: 'haiku' } }],
    ['bad model', { models: { 'qa-lead': 'bogus' } }],
    ['non-string model', { models: { 'qa-lead': 5 } }],
    ['bad auth', { auth: 'bogus' } ],
    ['non-boolean lockApi', { lockApi: 'yes' }],
    ['unknown key', { nope: 1 }],
    ['lock with api in one patch', { lockApi: true, auth: 'api' }],
  ] as [string, Record<string, unknown>][]) {
    const r = await control('PUT', '/api/team', body);
    assert.equal(r.status, 400, `${name} must be refused`);
    assert.ok(Array.isArray(r.body.problems), `${name} names its problems`);
    assert.equal(fs.readFileSync(TEAM_CONFIG, 'utf8'), before, `${name} must not change the file`);
  }

  // switching the lock on stores the login; asking for api while locked is refused
  const lock = await control('PUT', '/api/team', { lockApi: true });
  assert.equal(lock.status, 200);
  assert.equal(lock.body.lockApi, true);
  assert.equal(lock.body.auth, 'subscription');
  assert.equal(lock.body.effectiveAuth, 'subscription');
  const refuse = await control('PUT', '/api/team', { auth: 'api' });
  assert.equal(refuse.status, 400);
  assert.match(refuse.body.error + (refuse.body.problems ?? []).join(' '), /locked/);

  // DELETE resets idempotently
  assert.equal((await control('DELETE', '/api/team')).body.exists, false);
  assert.ok(!fs.existsSync(TEAM_CONFIG));
  const again = await control('DELETE', '/api/team');
  assert.equal(again.status, 200);
  assert.equal(again.body.exists, false);
});

test('a real-agents run follows the settings: the login by default, and api is refused while locked', async () => {
  // a scenario with a key, through the API
  await control('POST', '/api/custom', {
    name: 'team-check',
    description: 'A scenario for the team settings run',
    clock: '2026-03-16T08:00:00Z',
    bugs: { backend: [], web: [], mobile: [] }, modes: [],
    integrations: { payment: 'none', sellers: 'none', shipping: 'none' },
    tickets: [], chat: null, docs: {}, designs: {},
  });
  const draft = await control('POST', '/api/custom/team-check/expected/draft', {});
  assert.equal((await control('PUT', '/api/custom/team-check/expected', draft.body)).status, 200);

  // no settings: a request without auth is api (the 6C default)
  const noSettings = await control('POST', '/api/run', { scenario: 'team-check', team: 'agents', yes: true });
  assert.equal(noSettings.status, 202);
  assert.equal(noSettings.body.auth, 'api');
  await waitRunDone(noSettings.body.id);

  // settings' auth subscription: the request's default follows them
  assert.equal((await control('PUT', '/api/team', { auth: 'subscription' })).status, 200);
  const follows = await control('POST', '/api/run', { scenario: 'team-check', team: 'agents', yes: true });
  assert.equal(follows.status, 202, JSON.stringify(follows.body));
  assert.equal(follows.body.auth, 'subscription');
  await waitRunDone(follows.body.id);

  // locked: a request that resolves to api is refused before anything is created
  assert.equal((await control('PUT', '/api/team', { lockApi: true })).status, 200);
  const lockedDefault = await control('POST', '/api/run', { scenario: 'team-check', team: 'agents', yes: true });
  assert.equal(lockedDefault.status, 202); // the locked default IS the login
  assert.equal(lockedDefault.body.auth, 'subscription');
  await waitRunDone(lockedDefault.body.id);
  const lockedApi = await control('POST', '/api/run', { scenario: 'team-check', team: 'agents', yes: true, auth: 'api' });
  assert.equal(lockedApi.status, 400);
  assert.match(JSON.stringify(lockedApi.body), /locked/);

  // a recorded-team run is not affected by the lock
  const rec = await control('POST', '/api/run', { scenario: 'team-check', team: 'recorded', auth: 'api' });
  assert.equal(rec.status, 202, 'the lock does not touch the recorded team');
  await waitRunDone(rec.body.id);

  // a broken settings file is never silently acted on
  fs.writeFileSync(TEAM_CONFIG, '{"lockApi":true,"auth":"api"}');
  const broken = await control('POST', '/api/run', { scenario: 'team-check', team: 'agents', yes: true });
  assert.equal(broken.status, 400);
  assert.ok((broken.body.problems ?? []).some((p: string) => p.includes('lockApi true together with auth')), JSON.stringify(broken.body));
});

// a run must finish (or fail) before the next starts: the 409 rule
async function waitRunDone(id: string): Promise<void> {
  const deadline = Date.now() + 180_000;
  let status = 'running';
  while (Date.now() < deadline) {
    const r = await request('GET', `/api/run/${id}`);
    status = r.body.status;
    if (status !== 'running') break;
    await new Promise((res) => setTimeout(res, 1000));
  }
  assert.notEqual(status, 'running', `the run ${id} did not finish`);
  void status;
}
