// Tests for the phase 7E HTTP side: the round report route and the workspace
// file route. The UI runs on its own free port with a private temporary
// workspace; no model, app or run is started. Everything is removed after.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATE = '2026-11-25';

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-report-api-'));
  tmpDirs.push(d);
  return d;
};

const WORK = tmp();
const WS_DIR = path.join(WORK, 'ws');
const OUTSIDE = path.join(WORK, 'outside.txt');

const ENV = {
  MOCK_STATE_DIR: path.join(WORK, 'state'),
  QA_WORKSPACE: WS_DIR,
  TEAM_CONFIG: '',
};

let uiProc: ChildProcess | null = null;
let BASE = '';
let WS_REAL = WS_DIR;

function request(urlPath: string): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(BASE.split(':')[2]), method: 'GET', path: urlPath }, (res) => {
      let raw = '';
      res.on('data', (d) => (raw += d));
      res.on('end', () => {
        let parsed: any = null;
        try { parsed = JSON.parse(raw); } catch { parsed = null; }
        resolve({ status: res.statusCode ?? 0, body: parsed, text: raw });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

before(async () => {
  const init = spawnSync('node', ['scripts/workspace.ts', 'init', '--scenario', 'baseline-clean'], { cwd: ROOT, env: { ...process.env, ...ENV }, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  WS_REAL = fs.realpathSync(WS_DIR);
  fs.mkdirSync(path.join(WS_DIR, 'docs', 'qa-team', 'watch'), { recursive: true });
  fs.writeFileSync(path.join(WS_DIR, 'docs', 'qa-team', 'watch', `${DATE}.md`), '# Watch\n\nthe catalog changed\n');
  fs.mkdirSync(path.join(WS_DIR, '.runs'), { recursive: true });
  fs.writeFileSync(path.join(WS_DIR, '.runs', '20261125-100000-aaaa.log'), 'run-agent: denied Bash rm -rf /\n');
  fs.writeFileSync(OUTSIDE, 'not yours\n');
  fs.symlinkSync(OUTSIDE, path.join(WS_DIR, 'leak.txt'));
  fs.writeFileSync(path.join(WS_DIR, 'huge.txt'), 'x'.repeat(1_000_001));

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
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

test('the report route builds and writes the report outside the workspace', async () => {
  const r = await request('/api/workspace/report');
  assert.equal(r.status, 200, r.text);
  assert.match(String(r.body.markdown), /# Round report/);
  assert.match(String(r.body.markdown), /scenario: baseline-clean/);
  assert.match(String(r.body.markdown), /not scored yet/);
  assert.equal(r.body.report.roles.length, 5);
  assert.ok(String(r.body.path).startsWith(`${WS_REAL}.scores${path.sep}`), String(r.body.path));
  assert.ok(fs.existsSync(r.body.path));
  assert.ok(fs.existsSync(r.body.jsonPath));
  assert.ok(!fs.existsSync(path.join(WS_DIR, '.scores')), 'never inside the workspace');
});

test('the file route returns text inside the workspace and refuses escapes', async () => {
  const ok = await request(`/api/workspace/file?path=${encodeURIComponent(`docs/qa-team/watch/${DATE}.md`)}`);
  assert.equal(ok.status, 200, ok.text);
  assert.match(ok.text, /the catalog changed/);

  // a run log is inside the workspace and allowed
  const log = await request(`/api/workspace/file?path=${encodeURIComponent('.runs/20261125-100000-aaaa.log')}`);
  assert.equal(log.status, 200, log.text);
  assert.match(log.text, /run-agent: denied/);

  const absolute = await request(`/api/workspace/file?path=${encodeURIComponent('/etc/passwd')}`);
  assert.ok(absolute.status === 403 || absolute.status === 400, `absolute: ${absolute.status} ${absolute.text}`);
  assert.doesNotMatch(absolute.text, /root:/);

  for (const p of ['../outside.txt', '..%2Foutside.txt', '%2e%2e/%2e%2e/etc/passwd', 'docs/../../outside.txt']) {
    const bad = await request(`/api/workspace/file?path=${p}`);
    assert.ok(bad.status === 403 || bad.status === 400, `${p}: ${bad.status} ${bad.text}`);
    assert.doesNotMatch(bad.text, /not yours/);
  }

  const link = await request('/api/workspace/file?path=leak.txt');
  assert.equal(link.status, 403, link.text);
  assert.doesNotMatch(link.text, /not yours/);

  const huge = await request('/api/workspace/file?path=huge.txt');
  assert.equal(huge.status, 413, huge.text);

  const missing = await request('/api/workspace/file?path=docs/nope.md');
  assert.equal(missing.status, 404);

  const folder = await request('/api/workspace/file?path=docs');
  assert.equal(folder.status, 404);

  const empty = await request('/api/workspace/file');
  assert.equal(empty.status, 400);
});
