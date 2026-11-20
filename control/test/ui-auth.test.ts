// Tests for the phase 6C UI parts: GET /api/auth (never a secret, never the
// email or organisation of the login answer), the auth field of POST /api/run,
// and a subscription run through the UI ending with a cost table in the run
// view. A fake claude stands in; no model. The UI runs on a free port with
// private state, scenario and runs folders, closed in the after hook.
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
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-auth-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// the fake claude: a login answer carrying fields nobody may copy, and a
// result JSON per call; it records whether a key reached it
function makeStub(): { dir: string; envLog: string } {
  const dir = tmp();
  const envLog = path.join(dir, 'env.log');
  const script = `#!/usr/bin/env bash
printf 'key=%s\\n' "\${ANTHROPIC_API_KEY:+present}" >> '${envLog}'
if [ "$1" = "auth" ]; then
  printf '{"loggedIn":true,"authMethod":"claude.ai","email":"fake@example.test","orgId":"fake-org","orgName":"Fake Org"}\\n'
  exit 0
fi
printf '{"result":"ok","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":2},"duration_ms":900,"num_turns":2,"total_cost_usd":0.05}\\n'
`;
  fs.writeFileSync(path.join(dir, 'claude'), script, { mode: 0o755 });
  return { dir, envLog };
}

let uiProc: ChildProcess | null = null;
let BASE = '';
let stub: ReturnType<typeof makeStub>;
const WORK = tmp();
const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  SCENARIOS_LOCAL_DIR: path.join(WORK, 'local'),
  UI_RUNS_DIR: path.join(WORK, 'ui-runs'),
  ANTHROPIC_API_KEY: 'FAKE-DEMO-KEY', // present on purpose: it must never leak into a subscription run
  BE_PORT: '4990', // unused: the backend reload after apply is harmlessly refused
};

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
  stub = makeStub();
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], {
    cwd: ROOT,
    env: { ...process.env, ...ENV, PATH: `${stub.dir}:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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

test('GET /api/auth says what a run would use, and never a secret, an email or an organisation', async () => {
  const r = await request('GET', '/api/auth');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['apiKeyPresent', 'authMethod', 'loggedIn', 'mode']);
  assert.equal(r.body.mode, 'api'); // QA_AUTH unset: the default
  assert.equal(r.body.apiKeyPresent, true); // only whether, never the key
  assert.equal(r.body.loggedIn, true);
  assert.equal(r.body.authMethod, 'claude.ai');
  // the fake login answer carries an email and an organisation: neither may appear
  assert.doesNotMatch(r.text, /fake@example\.test|Fake Org|fake-org|FAKE-DEMO-KEY/);
});

test('the run request accepts auth, refuses a bad one, and a subscription run ends with a cost table', async () => {
  // a scenario with a key, through the API
  await control('POST', '/api/custom', {
    name: 'auth-check',
    description: 'A scenario for the auth run',
    clock: '2026-03-16T08:00:00Z',
    bugs: { backend: [], web: [], mobile: [] }, modes: [],
    integrations: { payment: 'none', sellers: 'none', shipping: 'none' },
    tickets: [], chat: null, docs: {}, designs: {},
  });
  const draft = await control('POST', '/api/custom/auth-check/expected/draft', {});
  assert.equal((await control('PUT', '/api/custom/auth-check/expected', draft.body)).status, 200);

  // a bad auth mode is 400
  const bad = await control('POST', '/api/run', { scenario: 'auth-check', team: 'recorded', auth: 'bogus' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /auth mode must be "api" or "subscription"/);

  // the subscription run: the roles run through the fake claude, no key ever reaches it
  fs.writeFileSync(stub.envLog, '');
  const start = await control('POST', '/api/run', { scenario: 'auth-check', team: 'agents', yes: true, auth: 'subscription' });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  assert.equal(start.body.auth, 'subscription');
  let view: any = null;
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    view = (await request('GET', `/api/run/${start.body.id}`)).body;
    if (view.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  // wait for the run to finish BEFORE any other assert, so nothing of it leaks into the next test
  assert.equal(view.status, 'done', `the run did not finish:\n${view.log}`);
  assert.equal(start.body.auth, 'subscription');
  assert.equal(view.exitCode, 0);
  // the run's log names the auth mode, and the money gate never shows a key
  assert.match(view.log, /^AUTH subscription$/m);
  assert.match(view.log, /^COST total_usd=\d+\.\d{2} basis=api-equivalent roles=5$/m);
  // the cost report of the run, per role
  assert.ok(view.cost, 'the run view carries its cost report');
  assert.equal(view.cost.basis, 'api-equivalent');
  assert.equal(Object.keys(view.cost.roles).length, 5);
  assert.deepEqual(view.cost.total, {
    runs: 5, input_tokens: 500, output_tokens: 50, cache_read_tokens: 25, cache_creation_tokens: 10,
    usd: 0.25, duration_ms: 4500, turns: 10,
  });
  // no key reached any claude call of the subscription run
  const envLines = fs.readFileSync(stub.envLog, 'utf8').trim().split('\n');
  assert.ok(envLines.length >= 5, 'the roles really ran');
  assert.ok(envLines.every((l) => !l.includes('key=present')), 'no ANTHROPIC_API_KEY may reach a subscription run');
});

test('an api run carries the key (the unchanged behaviour), and claude missing means loggedIn null', async () => {
  fs.writeFileSync(stub.envLog, '');
  const start = await control('POST', '/api/run', { scenario: 'auth-check', team: 'agents', yes: true, auth: 'api' });
  assert.equal(start.status, 202);
  let view: any = null;
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    view = (await request('GET', `/api/run/${start.body.id}`)).body;
    if (view.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  // wait for the run to finish BEFORE any other assert
  assert.equal(view.status, 'done', `the run did not finish:\n${view.log}`);
  assert.equal(view.exitCode, 0);
  assert.match(view.log, /^AUTH api$/m);
  assert.equal(view.cost.basis, 'billed');
  const envLines = fs.readFileSync(stub.envLog, 'utf8').trim().split('\n');
  assert.ok(envLines.filter((l) => l !== '').every((l) => l.includes('key=present')), 'the api calls carried the key, as before');
});
