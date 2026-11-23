// Tests for the phase 7D-1 HTTP routes: the change list, apply and revert, the
// control header, the 400 refusals and the 409 while a role run goes. The UI
// runs on a free port with a temporary workspace; a fake claude stands in for
// the one run used to make the routes busy. Nothing real is started.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHANGE = 'change-rename-chat';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'change-api-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const stub = tmp();
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
sleep 3
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`,
  { mode: 0o755 },
);
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let uiProc: ChildProcess | null = null;
let BASE = '';

async function startUi(wsDir: string) {
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], {
    cwd: ROOT,
    env: { ...process.env, MOCK_STATE_DIR: path.join(WORK, 'state'), QA_WORKSPACE: wsDir, PATH: `${stub}:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let outtext = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${outtext}`)), 30_000);
    uiProc!.stdout!.on('data', (d) => {
      outtext += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(outtext);
      if (m) { clearTimeout(timer); BASE = m[1]; resolve(); }
    });
    uiProc!.on('exit', () => reject(new Error(`the UI exited early:\n${outtext}`)));
  });
  return {
    stop: async () => {
      if (uiProc && uiProc.exitCode === null) {
        uiProc.kill('SIGTERM');
        await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
      }
    },
  };
}
function req(method: string, p: string, body?: unknown, header = true): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method !== 'GET' && header) headers['x-control-ui'] = '1';
    const r = http.request({ host: '127.0.0.1', port: Number(BASE.split(':')[2]), method, path: p, headers }, (res) => {
      let t = ''; res.on('data', (d) => (t += d));
      res.on('end', () => { let b: any = {}; try { b = JSON.parse(t); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body: b, text: t }); });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(JSON.stringify(body));
    r.end();
  });
}

after(async () => {
  if (uiProc && uiProc.exitCode === null) {
    uiProc.kill('SIGTERM');
    await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

test('without a workspace: the header is needed and the writes are 400; the list still answers', async () => {
  const ui = await startUi(path.join(WORK, 'nothing'));
  try {
    assert.equal((await req('POST', '/api/workspace/change', { scenario: CHANGE }, false)).status, 403);
    assert.equal((await req('POST', '/api/workspace/change', { scenario: CHANGE })).status, 400);
    assert.equal((await req('DELETE', '/api/workspace/change')).status, 400);
    const l = await req('GET', '/api/workspace/changes');
    assert.equal(l.status, 200);
    assert.ok(l.body.changes.map((c: any) => c.name).includes(CHANGE));
    assert.equal(l.body.applied, null);
  } finally {
    await ui.stop();
  }
});

test('apply, the already-applied refusal, the 409 while a role runs, and revert', async () => {
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], { cwd: ROOT, env: { ...process.env, QA_WORKSPACE: WS_DIR, MOCK_STATE_DIR: path.join(WORK, 'state') }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const ui = await startUi(WS_DIR);
  try {
    const l = await req('GET', '/api/workspace/changes');
    assert.ok(l.body.changes.map((c: any) => c.name).includes(CHANGE));
    assert.equal((await req('POST', '/api/workspace/change', { scenario: 'baseline-clean' })).status, 400, 'not a change scenario');
    assert.equal((await req('POST', '/api/workspace/change', {})).status, 400, 'no scenario');
    assert.equal((await req('DELETE', '/api/workspace/change')).status, 400, 'nothing to revert');

    const ap = await req('POST', '/api/workspace/change', { scenario: CHANGE });
    assert.equal(ap.status, 200, ap.text);
    assert.equal(ap.body.change.name, CHANGE);
    assert.equal((await req('GET', '/api/workspace/changes')).body.applied.name, CHANGE);
    assert.ok(read(WS_DIR, 'inputs/chat/general.json').includes('add-to-basket-button'));
    assert.equal((await req('POST', '/api/workspace/change', { scenario: CHANGE })).status, 400, 'already applied');

    const run = await req('POST', '/api/workspace/run', { role: 'watcher', auth: 'subscription' });
    assert.equal(run.status, 202, run.text);
    assert.equal((await req('DELETE', '/api/workspace/change')).status, 409, 'not while a role runs');
    for (let i = 0; i < 60; i++) {
      const s = await req('GET', `/api/workspace/run/${run.body.id}`);
      if (s.body.status && s.body.status !== 'running') break;
      await sleep(300);
    }
    const rv = await req('DELETE', '/api/workspace/change');
    assert.equal(rv.status, 200, rv.text);
    assert.equal(rv.body.change, null);
    assert.ok(!read(WS_DIR, 'inputs/chat/general.json').includes('add-to-basket-button'));
  } finally {
    await ui.stop();
  }
});
