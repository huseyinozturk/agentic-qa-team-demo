// Tests for the phase 7C-3 HTTP side: the score route (the control header, no
// workspace, the card, the 409 while a role run goes) and the history route.
// The UI runs on a free port with a temporary workspace; a fake claude stands in
// for the one role run used to make the route busy. Nothing real is started.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-11-23';

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-score-api-')); tmpDirs.push(d); return d; };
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

function fill(w: string, b: string) {
  const cp = (from: string, to: string) => {
    fs.mkdirSync(path.dirname(path.join(w, to)), { recursive: true });
    fs.copyFileSync(path.join(b, from), path.join(w, to));
  };
  const has = (f: string) => fs.existsSync(path.join(b, f));
  if (has('watch.md')) cp('watch.md', `docs/qa-team/watch/${DATE}.md`);
  fs.mkdirSync(path.join(w, 'docs/cases'), { recursive: true });
  for (const f of fs.readdirSync(path.join(b, 'cases'))) cp(path.join('cases', f), path.join('docs/cases', f));
  if (has('clarifications.md')) cp('clarifications.md', 'docs/cases/clarifications.md');
  if (has('testid-requests.md')) cp('testid-requests.md', 'docs/qa-team/testid-requests.md');
  if (has('nightly.md')) cp('nightly.md', `docs/qa-team/runs/${DATE}-nightly.md`);
  if (has('runs.jsonl')) cp('runs.jsonl', 'results/runs.jsonl');
  if (has('tickets-to-file.json')) cp('tickets-to-file.json', 'docs/qa-team/lead/tickets-to-file.json');
  if (has('review.md')) cp('review.md', `docs/qa-team/lead/reviews/${DATE}-review.md`);
  if (has('strategy.json')) cp('strategy.json', 'docs/qa-team/lead/strategy.json');
}

let uiProc: ChildProcess | null = null;
let BASE = '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

after(async () => {
  if (uiProc && uiProc.exitCode === null) {
    uiProc.kill('SIGTERM');
    await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

test('the score route needs the header and a workspace; the history is [] with none', async () => {
  const none = path.join(WORK, 'nothing');
  const ui = await startUi(none);
  try {
    assert.equal((await req('POST', '/api/workspace/score', {}, false)).status, 403);
    const r = await req('POST', '/api/workspace/score', {});
    assert.equal(r.status, 400, r.text);
    assert.match(r.body.error, /init/);
    assert.equal((await req('GET', '/api/workspace/score')).status, 405);
    const h = await req('GET', '/api/workspace/scores');
    assert.equal(h.status, 200);
    assert.deepEqual(h.body, []);
  } finally {
    await ui.stop();
  }
});

test('a scored workspace: the card, the history, and 409 while a role run goes', async () => {
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], { cwd: ROOT, env: { ...process.env, QA_WORKSPACE: WS_DIR }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const b = path.join(tmp(), 'b');
  const p = spawnSync('node', ['scripts/record-perfect.ts', 'baseline-clean', '--out', b], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  fill(WS_DIR, b);

  const ui = await startUi(WS_DIR);
  try {
    const r = await req('POST', '/api/workspace/score', {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.score, 100);
    assert.equal(r.body.verdict, 'PASS');
    assert.ok(r.body.checks && typeof r.body.checks === 'object');
    const h = await req('GET', '/api/workspace/scores');
    assert.equal(h.body.length, 1);
    assert.equal(h.body[0].score, 100);

    const run = await req('POST', '/api/workspace/run', { role: 'watcher', auth: 'subscription' });
    assert.equal(run.status, 202, run.text);
    const busy = await req('POST', '/api/workspace/score', {});
    assert.equal(busy.status, 409, busy.text);
    for (let i = 0; i < 60; i++) {
      const s = await req('GET', `/api/workspace/run/${run.body.id}`);
      if (s.body.status && s.body.status !== 'running') break;
      await sleep(300);
    }
    assert.equal((await req('POST', '/api/workspace/score', {})).status, 200, 'scoring works again after the run');
    assert.equal((await req('GET', '/api/workspace/scores')).body.length, 2);
  } finally {
    await ui.stop();
  }
});
