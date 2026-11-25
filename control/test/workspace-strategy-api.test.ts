// Tests for the phase 7B-2 strategy HTTP side: the view, the step, the owner's
// decision, the analyst gate and the strategy brief route. The UI runs on a free
// port with a private state, team file and workspace; a fake claude stands in
// front of the real one, so no model is ever called. Everything is closed and
// removed in the after hook.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-03-16';
const STRATEGY_BRIEF = `docs/qa-team/lead/tasks/${DATE}-bench-qa-lead-strategy.md`;

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-strategy-api-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const TEAM = path.join(WORK, 'team.json');
const stub = tmp();
const group = (o: Record<string, unknown> = {}) => ({ id: 'sign-in', title: 'Sign in', inputs: ['PRD §1.1', 'API §1.1'], test_types: ['smoke', 'api'], why: 'The core path.', ...o });
const proposal = (...g: any[]) => JSON.stringify({ groups: g.length ? g : [group(), group({ id: 'cart-limit', title: 'Cart limit', inputs: ['PRD §4.2'], test_types: ['regression'] })] }, null, 2);
fs.writeFileSync(
  path.join(stub, 'claude'),
  `#!/usr/bin/env bash
D='${stub}'
if [ "$1" = "auth" ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
case "\${@: -1}" in *bench-qa-lead-strategy*) [ -f "$D/propose" ] && { mkdir -p docs/qa-team/lead; cp "$D/propose" docs/qa-team/lead/strategy.json; } ;; esac
[ -f "$D/slow" ] && sleep 30
printf '{"type":"result","result":"ok","total_cost_usd":0.05,"usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":5},"duration_ms":1000,"num_turns":2}\\n'
`,
  { mode: 0o755 },
);
const stubPropose = (text: string | null) => {
  const f = path.join(stub, 'propose');
  if (text === null) fs.rmSync(f, { force: true });
  else fs.writeFileSync(f, text);
};
const stubSlow = (on: boolean) => {
  const f = path.join(stub, 'slow');
  if (on) fs.writeFileSync(f, '1');
  else fs.rmSync(f, { force: true });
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
const control = (method: string, urlPath: string, body?: unknown) => request(method, urlPath, body, { 'x-control-ui': '1' });
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const waitRun = async (id: string): Promise<any> => {
  const end = Date.now() + 120_000;
  for (;;) {
    const r = await request('GET', `/api/workspace/run/${id}`);
    if (r.body.status && r.body.status !== 'running') return r.body;
    assert.ok(Date.now() < end, 'the role run did not finish');
    await sleep(400);
  }
};

before(async () => {
  fs.writeFileSync(TEAM, JSON.stringify({ auth: 'subscription', lockApi: true, models: {} }) + '\n');
  uiProc = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], {
    cwd: ROOT,
    env: { ...process.env, MOCK_STATE_DIR: path.join(WORK, 'state'), QA_WORKSPACE: WS_DIR, TEAM_CONFIG: TEAM, PATH: `${stub}:${process.env.PATH}`, BE_PORT: '4988' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let outText = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the UI did not start:\n${outText}`)), 30_000);
    uiProc!.stdout!.on('data', (d) => {
      outText += d;
      const m = /^UI (http:\/\/127\.0\.0\.1:\d+)\s*$/m.exec(outText);
      if (m) { clearTimeout(timer); BASE = m[1]; resolve(); }
    });
    uiProc!.on('exit', () => reject(new Error(`the UI exited early:\n${outText}`)));
  });
});

after(async () => {
  stubSlow(false);
  if (uiProc && uiProc.exitCode === null) {
    uiProc.kill('SIGTERM');
    await new Promise<void>((r) => { uiProc!.once('exit', () => r()); setTimeout(r, 3000).unref?.(); });
  }
});

test('the strategy view: no workspace, the header rule, the refusals and the decision', async () => {
  const none = await request('GET', '/api/workspace/strategy');
  assert.equal(none.status, 200, none.text);
  assert.deepEqual(none.body, { exists: false });

  assert.equal((await control('POST', '/api/workspace/init', { scenario: 'baseline-clean' })).status, 201);
  const v = await request('GET', '/api/workspace/strategy');
  assert.equal(v.status, 200, v.text);
  assert.equal(v.body.state, 'none');
  assert.equal(v.body.brief.file, STRATEGY_BRIEF);
  assert.equal(v.body.proposal.exists, false);
  assert.equal(v.body.decision, null);
  assert.equal((await request('GET', '/api/workspace')).body.strategy.state, 'none');

  // the header is required to decide; other methods are 405
  assert.equal((await request('PUT', '/api/workspace/strategy', { accept: true }, {})).status, 403);
  const early = await control('PUT', '/api/workspace/strategy', { accept: true });
  assert.equal(early.status, 400, early.text);
  assert.match(early.body.error, /not proposed/);
  assert.equal((await control('PATCH', '/api/workspace/strategy', {})).status, 405);
  assert.equal((await control('PUT', '/api/workspace/strategy', {})).status, 400);

  // a proposal: accept as proposed, then edit one type; a bad edit is refused
  stubPropose(proposal());
  const strategy = await control('POST', '/api/workspace/run', { role: 'qa-lead', step: 'strategy' });
  assert.equal(strategy.status, 202, strategy.text);
  assert.equal(strategy.body.step, 'strategy');
  assert.equal((await waitRun(strategy.body.id)).step, 'strategy');
  const proposed = await request('GET', '/api/workspace/strategy');
  assert.equal(proposed.body.state, 'proposed');
  assert.equal(proposed.body.proposal.groups.length, 2);
  assert.equal(proposed.body.lastRun.id, strategy.body.id);

  const acc = await control('PUT', '/api/workspace/strategy', { accept: true });
  assert.equal(acc.status, 200, acc.text);
  assert.equal(acc.body.state, 'accepted');
  assert.equal(acc.body.decision.stale, false);
  assert.equal(typeof acc.body.decision.decidedAt, 'string', 'the view carries the decision time for the panel');
  assert.ok(!Number.isNaN(Date.parse(acc.body.decision.decidedAt)), 'the decision time is an ISO date');

  const bad = await control('PUT', '/api/workspace/strategy', { groups: [group({ test_types: ['security'] })] });
  assert.equal(bad.status, 400, bad.text);
  assert.ok(bad.body.problems.some((p: string) => /security/.test(p)), JSON.stringify(bad.body));
  assert.equal((await request('GET', '/api/workspace/strategy')).body.state, 'accepted', 'a bad edit changes nothing');

  const edited = proposed.body.proposal.groups.map((g: any, i: number) => (i === 0 ? { ...g, test_types: ['smoke'] } : g));
  const good = await control('PUT', '/api/workspace/strategy', { groups: edited });
  assert.equal(good.status, 200, good.text);
  assert.equal(good.body.state, 'edited');
  assert.deepEqual(good.body.decision.groups[0].test_types, ['smoke']);
});

test('the step and the analyst gate: no process before the decision', async () => {
  stubPropose(proposal());
  const badStep = await control('POST', '/api/workspace/run', { role: 'analyst', step: 'strategy' });
  assert.equal(badStep.status, 400, badStep.text);
  assert.equal((await control('POST', '/api/workspace/run', { role: 'qa-lead', step: 'review' })).status, 400);

  // the run from the previous test was accepted; a new proposal makes it stale
  const p = path.join(WS_DIR, 'docs/qa-team/lead/strategy.json');
  fs.writeFileSync(p, proposal(group({ id: 'changed' })));
  const stale = await control('POST', '/api/workspace/run', { role: 'analyst' });
  assert.equal(stale.status, 400, stale.text);
  assert.match(stale.body.error, /decide the test strategy first/);

  // a fresh decision lets the analyst start
  assert.equal((await control('PUT', '/api/workspace/strategy', { accept: true })).status, 200);
  const an = await control('POST', '/api/workspace/run', { role: 'analyst' });
  assert.equal(an.status, 202, an.text);
  assert.equal((await waitRun(an.body.id)).status, 'done');

  // one run at a time: a second run while this one goes is 409
  stubSlow(true);
  const slow = await control('POST', '/api/workspace/run', { role: 'watcher' });
  assert.equal(slow.status, 202, slow.text);
  assert.equal((await control('POST', '/api/workspace/run', { role: 'watcher' })).status, 409);
  assert.equal((await control('POST', '/api/workspace/run/whatever/stop', {})).status, 404);
  assert.equal((await control('POST', `/api/workspace/run/${slow.body.id}/stop`, {})).status, 200);
  assert.equal((await waitRun(slow.body.id)).status, 'stopped');
  stubSlow(false);
});

test('an invalid proposal never crashes the view; the strategy brief route', async () => {
  const p = path.join(WS_DIR, 'docs/qa-team/lead/strategy.json');
  fs.writeFileSync(p, '{ not json');
  const v = await request('GET', '/api/workspace/strategy');
  assert.equal(v.status, 200, v.text);
  assert.equal(v.body.state, 'invalid');
  assert.deepEqual(v.body.proposal.problems, ['strategy.json is not valid JSON']);

  // the strategy brief is editable and restorable through the same route
  const put = await control('PUT', '/api/workspace/brief/qa-lead-strategy', { text: 'a different strategy brief' });
  assert.equal(put.status, 200, put.text);
  assert.equal((await request('GET', '/api/workspace/strategy')).body.brief.edited, true);
  assert.equal((await control('DELETE', '/api/workspace/brief/qa-lead-strategy')).status, 200);
  assert.equal((await control('PUT', '/api/workspace/brief/qa-lead-nonsense', { text: 'x' })).status, 404);
  // the invalid proposal clears back to none when the file goes away
  fs.rmSync(p);
  assert.equal((await request('GET', '/api/workspace/strategy')).body.state, 'none');
});
