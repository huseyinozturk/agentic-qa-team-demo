// Tests for the phase 7A one-role-run lock: a run's record can say done (or
// stopped) a moment before its process exits. The next refresh must not answer
// 409 in that window; a live run must still be refused at once. The UI runs on
// a free port with a temporary workspace; a fake claude stands in and can be
// told to keep running after the record already says done. Nothing real starts.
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
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-race-api-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const TEAM = path.join(WORK, 'team.json');
const stub = tmp();
const log = path.join(stub, 'calls.log');
const linger = path.join(stub, 'linger');
const hold = path.join(stub, 'hold');
// "linger": the record says done, then the process keeps going for a while, so
// the server's exit event is late - the race this file pins. "hold": the agent
// stays up until it is stopped, so a stop can be exercised mid-run.
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
printf '%s\\n' "$*" >> '${log}'
if [ -f '${linger}' ]; then
  node -e '
const fs = require("fs");
const path = require("path");
const dir = path.join(process.cwd(), ".runs");
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
  const p = path.join(dir, f);
  const r = JSON.parse(fs.readFileSync(p, "utf8"));
  if (r.status === "running") {
    r.status = "done";
    r.finishedAt = new Date().toISOString();
    r.exitCode = 0;
    fs.writeFileSync(p, JSON.stringify(r, null, 2) + "\\n");
    break;
  }
}
'
  sleep 2
fi
if [ -f '${hold}' ]; then sleep 30; fi
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`,
  { mode: 0o755 },
);
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

let uiProc: ChildProcess | null = null;
let BASE = '';

function request(method: string, urlPath: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET') headers['x-control-ui'] = '1';
    const req = http.request({ host: '127.0.0.1', port: Number(BASE.split(':')[2]), method, path: urlPath, headers }, (res) => {
      let raw = '';
      res.on('data', (d) => (raw += d));
      res.on('end', () => {
        let parsed: any = {};
        try { parsed = JSON.parse(raw); } catch { /* not json */ }
        resolve({ status: res.statusCode ?? 0, body: parsed, text: raw });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}

// wait on state, never on a fixed sleep: poll until the callback returns a value
async function waitFor<T>(fn: () => Promise<T | null | undefined>, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    assert.ok(Date.now() < end, what);
    await new Promise((r) => setTimeout(r, 25));
  }
}

before(async () => {
  fs.writeFileSync(TEAM, JSON.stringify({ auth: 'subscription', lockApi: true, models: {} }) + '\n');
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], {
    cwd: ROOT,
    env: { ...process.env, MOCK_STATE_DIR: path.join(WORK, 'state'), QA_WORKSPACE: WS_DIR, TEAM_CONFIG: TEAM, PATH: `${stub}:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${out}`)), 30_000);
    uiProc!.stdout!.on('data', (d) => {
      out += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(out);
      if (m) { clearTimeout(timer); BASE = m[1]; resolve(); }
    });
    uiProc!.on('exit', () => reject(new Error(`the UI exited early:\n${out}`)));
  });
  const init = await request('POST', '/api/workspace/init', { scenario: 'baseline-clean' });
  assert.equal(init.status, 201, init.text);
});

after(async () => {
  fs.rmSync(linger, { force: true });
  fs.rmSync(hold, { force: true });
  if (uiProc && uiProc.exitCode === null) {
    uiProc.kill('SIGTERM');
    await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
});

test('refresh is 200 once a role run record says done, even before its process exits', async () => {
  fs.writeFileSync(linger, '');
  try {
    const start = await request('POST', '/api/workspace/run', { role: 'watcher', auth: 'subscription' });
    assert.equal(start.status, 202, start.text);
    // the fake agent marks the record done first and only then keeps running
    const done = await waitFor(async () => {
      const r = await request('GET', `/api/workspace/run/${start.body.id}`);
      return r.body.status === 'done' ? r.body : null;
    }, 'the role run record never said done');
    assert.equal(done.status, 'done');
    const st = await request('GET', '/api/workspace');
    assert.equal(st.body.running, null, 'the API reports no running run from the record');
    // the role-run process is still alive here (the fake agent sleeps on), so
    // the old lock answered 409 while the record already said the run was over
    const rf = await request('POST', '/api/workspace/refresh', {});
    assert.equal(rf.status, 200, rf.text);
  } finally {
    fs.rmSync(linger, { force: true });
  }
});

test('stop answers 200 only once the slot is free: an immediate refresh is 200', async () => {
  fs.writeFileSync(hold, '');
  try {
    const beforeRun = calls().length;
    const start = await request('POST', '/api/workspace/run', { role: 'analyst', auth: 'subscription' });
    assert.equal(start.status, 202, start.text);
    // wait until the fake agent itself is running, not on a fixed sleep
    await waitFor(async () => (calls().length > beforeRun ? true : null), 'the fake agent never started');
    // a live run is still refused at once
    const busy = await request('POST', '/api/workspace/refresh', {});
    assert.equal(busy.status, 409, busy.text);
    assert.match(busy.body.error, /already going/);
    const stop = await request('POST', `/api/workspace/run/${start.body.id}/stop`, {});
    assert.equal(stop.status, 200, stop.text);
    // 200 from stop means the slot is free, so this must not race into a 409
    const rf = await request('POST', '/api/workspace/refresh', {});
    assert.equal(rf.status, 200, 'a stopped run must not leave the slot busy');
  } finally {
    fs.rmSync(hold, { force: true });
  }
});
