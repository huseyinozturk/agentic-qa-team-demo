// Tests for the phase 6B run API: the validation rules (unknown scenario, no
// key, bad team, the missing-yes rule with the worst case), the 409 rule with
// a recorded run that finishes at score 100, run ids and traversal, the
// redacted log, and stopping a running run. No model: the recorded team runs
// the perfect-bundle bench story, which needs no stack and no ports.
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
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-run-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  SCENARIOS_LOCAL_DIR: path.join(WORK, 'local'),
  UI_RUNS_DIR: path.join(WORK, 'ui-runs'),
  BE_PORT: '4995', // unused: the backend reload after apply is harmlessly refused
};

let uiProc: ChildProcess | null = null;
let BASE = '';

function request(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: Number(BASE.split(':')[2]), method, path: urlPath, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        let raw = '';
        res.on('data', (d) => (raw += d));
        res.on('end', () => {
          let parsed: any = null;
          try { parsed = JSON.parse(raw); } catch { parsed = raw; }
          resolve({ status: res.statusCode ?? 0, body: parsed });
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

async function saveScenarioWithKey(name: string): Promise<void> {
  const r = await control('POST', '/api/custom', {
    name,
    description: 'A scenario the runs API can score',
    clock: '2026-03-16T08:00:00Z',
    bugs: { backend: [], web: [], mobile: [] },
    modes: [],
    integrations: { payment: 'none', sellers: 'none', shipping: 'none' },
    tickets: [{ key: 'TM-920', summary: 'A quiet ticket', status: 'ready for test' }],
    chat: null,
    docs: {},
    designs: {},
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const draft = await control('POST', `/api/custom/${name}/expected/draft`, {});
  assert.equal(draft.status, 200);
  const put = await control('PUT', `/api/custom/${name}/expected`, draft.body);
  assert.equal(put.status, 200, JSON.stringify(put.body));
}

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

test('run validation: unknown scenario, no key, bad team, live with the recorded team, agents without yes', async () => {
  await saveScenarioWithKey('run-ok');
  await control('POST', '/api/custom', {
    name: 'run-keyless', description: 'No key yet', clock: '2026-03-16T08:00:00Z',
    bugs: { backend: [], web: [], mobile: [] }, modes: [],
    integrations: { payment: 'none', sellers: 'none', shipping: 'none' }, tickets: [], chat: null, docs: {}, designs: {},
  });

  assert.equal((await control('POST', '/api/run', { scenario: 'no-such-one', team: 'recorded' })).status, 400);
  const keyless = await control('POST', '/api/run', { scenario: 'run-keyless', team: 'recorded' });
  assert.equal(keyless.status, 400);
  assert.match(keyless.body.error, /no answer key/);
  const badTeam = await control('POST', '/api/run', { scenario: 'run-ok', team: 'interns' });
  assert.equal(badTeam.status, 400);
  const liveRecorded = await control('POST', '/api/run', { scenario: 'run-ok', team: 'recorded', runs: 'live' });
  assert.equal(liveRecorded.status, 400);
  assert.match(liveRecorded.body.error, /only for the real agents/);
  const noYes = await control('POST', '/api/run', { scenario: 'run-ok', team: 'agents' });
  assert.equal(noYes.status, 400);
  assert.equal(typeof noYes.body.worstCase, 'string');
  assert.ok(/^\d+\.\d{2}$/.test(noYes.body.worstCase), `a two-decimal worst case, got ${noYes.body.worstCase}`);
});

test('one run at a time: a second start is 409; the first finishes done at score 100; the log is redacted', async () => {
  const first = await control('POST', '/api/run', { scenario: 'run-ok', team: 'recorded' });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  assert.equal(first.body.status, 'running');
  assert.match(first.body.id, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
  const second = await control('POST', '/api/run', { scenario: 'run-ok', team: 'recorded' });
  assert.equal(second.status, 409);

  // the first runs to completion (the recorded bench story; no ports needed)
  let view: any = null;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    view = (await request('GET', `/api/run/${first.body.id}`)).body;
    if (view.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.equal(view.status, 'done', `the run did not finish:\n${view.log}`);
  assert.equal(view.exitCode, 0);
  assert.equal(view.score, 100);
  assert.equal(view.verdict, 'PASS');
  assert.ok(view.scorecard, 'the bundle scorecard is in the view');
  assert.equal(view.scorecard.score, 100);
  assert.match(view.log, /Demo complete\./);
  assert.match(view.log, /SCORECARD run-ok score=100 verdict=PASS/);
  // the run applied its scenario
  const state = (await request('GET', '/api/state')).body;
  assert.equal(state.scenario, 'run-ok');

  // the history lists it, newest first, with its score
  const runs = await request('GET', '/api/runs');
  assert.ok(Array.isArray(runs.body));
  assert.ok(runs.body.some((r: any) => r.id === first.body.id && r.status === 'done' && r.score === 100));

  // after it finished, a new run can start (and stopping one that is not running is 400)
  assert.equal((await control('POST', `/api/run/${first.body.id}/stop`, {})).status, 400);
  const stopIt = await control('POST', '/api/run', { scenario: 'run-ok', team: 'recorded' });
  assert.equal(stopIt.status, 202);
  assert.equal((await control('POST', `/api/run/${stopIt.body.id}/stop`, {})).status, 200);
  let stopped: any = null;
  const stopDeadline = Date.now() + 30_000;
  while (Date.now() < stopDeadline) {
    stopped = (await request('GET', `/api/run/${stopIt.body.id}`)).body;
    if (stopped.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(stopped.status, 'stopped', `the run did not stop:\n${JSON.stringify(stopped)}`);
  // nothing of the stopped run's bench is left listening (the recorded story binds no port)
  for (const port of [4010, 4021, 4022, 4023, 5173]) {
    const busy = await new Promise<boolean>((resolve) => {
      const s = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, () => resolve(true));
      s.on('error', () => resolve(false));
      s.end();
    });
    assert.equal(busy, false, `port ${port} left open by the run`);
  }
});

test('run ids are strict: anything else is 404 and never touches the disk', async () => {
  for (const bad of ['not-an-id', '99999999-999999-zzzz', '..%2F..%2Fetc%2Fpasswd', '20991231-235959-ABCDE', '']) {
    const r = await request('GET', `/api/run/${bad}`);
    assert.equal(r.status, 404, `${bad} must be 404`);
  }
  // no folder was created for any of them
  const dir = ENV.UI_RUNS_DIR!;
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) assert.match(name, /^\d{8}-\d{6}-[0-9a-f]{4}$/, `a foreign folder in the runs dir: ${name}`);
  }
  assert.equal((await control('POST', '/api/run/..%2Fevil/stop', {})).status, 404);
});

test('a hand-made run folder answers with its log, redacted, and a stale running run is reported failed', async () => {
  const id = '20991231-235959-beef';
  const dir = path.join(ENV.UI_RUNS_DIR!, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'run.json'),
    JSON.stringify({ id, scenario: 'run-ok', team: 'recorded', runs: 'recorded', startedAt: '2099-12-31T23:59:59.000Z', finishedAt: null, status: 'running', score: null, verdict: null, exitCode: null }) + '\n',
  );
  fs.writeFileSync(path.join(dir, 'log.txt'), `the nightly swept the staging token=FAKE-TOKEN-DEMO-1234 out\n`);

  const view = await request('GET', `/api/run/${id}`);
  assert.equal(view.status, 200);
  assert.equal(view.body.status, 'failed', 'a run that was running when nobody runs it is failed');
  assert.match(view.body.log, /the nightly swept the staging/);
  assert.doesNotMatch(view.body.log, /FAKE-TOKEN-DEMO-1234/);
  assert.match(view.body.log, /\[REDACTED:key-value\]/);
  assert.equal(view.body.scorecard, null);
  // it is listed too, as failed
  const runs = await request('GET', '/api/runs');
  assert.ok(runs.body.some((r: any) => r.id === id && r.status === 'failed'));
});
