// Tests for the app and the runner in the workspace (phase 7C-1): what init
// installs, what refresh replaces and keeps, and the node_modules link that
// only the automation engineer and the runner get while they work. A fake
// claude stands in for every run; the workspaces are temporary and outside the
// repository. No app and no model is started.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const E2E_FILES = ['e2e/e2e.config.json', 'e2e/smoke-allowlist.json', 'e2e/web/playwright.config.ts', 'e2e/web/support.ts', 'e2e/web/README.md'];

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-app-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const ws = (args: string[], dir: string, extra: Record<string, string> = {}) =>
  spawnSync('node', ['scripts/workspace.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, QA_WORKSPACE: dir, QA_AUTH: 'subscription', ...extra },
    encoding: 'utf8',
    timeout: 300_000,
  });
const outText = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

function newWs() {
  const dir = path.join(tmp(), 'ws');
  const r = ws(['init', '--scenario', 'baseline-clean'], dir);
  assert.equal(r.status, 0, outText(r));
  return dir;
}

// a fake claude that records, for each call, whether node_modules was a link
function fakeClaude() {
  const dir = tmp();
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(
    path.join(dir, 'claude'),
    `#!/usr/bin/env bash
LOG='${log}'
if [ "$1" = auth ]; then printf '{"loggedIn":true,"authMethod":"claude.ai"}\\n'; exit 0; fi
link=no; [ -L node_modules ] && link=yes
printf '%s\\t%s\\n' "\${QA_ROLE:-unknown}" "$link" >> "$LOG"
printf '{"type":"result","result":"ok","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":1,"cache_creation_input_tokens":1},"duration_ms":1000,"num_turns":1}\\n'
`,
    { mode: 0o755 },
  );
  return {
    dir,
    calls: () => (fs.existsSync(log) ? read(log).split('\n').filter(Boolean).map((l) => { const [role, link] = l.split('\t'); return { role, link }; }) : []),
  };
}

test('init installs the app facts, the runner and the e2e rules; never the app source or a node_modules', () => {
  const dir = newWs();
  assert.deepEqual(fs.readdirSync(path.join(dir, 'app-facts')).sort(), ['testids.json', 'urls.json']);
  const urls = JSON.parse(read(dir, 'app-facts/urls.json'));
  assert.equal(urls.web, 'http://127.0.0.1:5173');
  assert.ok(JSON.parse(read(dir, 'app-facts/testids.json')).static.length > 20);

  const src = fs.readdirSync(path.join(ROOT, 'runner/src')).filter((f) => f.endsWith('.ts'));
  assert.ok(src.length >= 10);
  for (const f of src) assert.equal(sha(path.join(dir, 'runner/src', f)), sha(path.join(ROOT, 'runner/src', f)), `runner/src/${f}`);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'runner')).sort(), ['src'], 'no runner tests or recordings');
  for (const f of E2E_FILES) assert.equal(sha(path.join(dir, f)), sha(path.join(ROOT, f)), `${f} is the repository's`);
  for (const bad of ['web', 'be', 'app', 'mobile', 'control', 'integrations', 'mock-tools', 'scenarios', 'gates', 'bugs', 'node_modules']) {
    assert.ok(!fs.existsSync(path.join(dir, bad)), `the workspace has no ${bad}/`);
  }
  const specs = (function walk(d: string): string[] {
    return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  })(path.join(dir, 'e2e'));
  assert.ok(!specs.some((f) => f.endsWith('.spec.ts')), 'no ready-made spec');

  // the bench arena is not changed by any of this
  const arena = path.join(tmp(), 'a');
  const b = spawnSync('node', ['scripts/arena.ts', 'build', '--scenario', 'baseline-clean', '--out', arena], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(b.status, 0, outText(b));
  for (const bad of ['runner', 'e2e', 'app-facts', 'node_modules']) assert.ok(!fs.existsSync(path.join(arena, bad)), `the arena has no ${bad}/`);
});

test('refresh replaces the runner and the app facts and keeps the specs the engineer wrote', () => {
  const dir = newWs();
  const spec = path.join(dir, 'e2e/web/cart-001-mine.spec.ts');
  fs.writeFileSync(spec, '// case: cart-001\n// a spec the engineer wrote\n');
  const specBefore = read(spec);
  fs.mkdirSync(path.join(dir, 'e2e/flows'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'e2e/flows/x.yaml'), 'mine: true\n');
  // tamper with what refresh must restore
  fs.writeFileSync(path.join(dir, 'runner/src/lib.ts'), '// tampered\n');
  fs.writeFileSync(path.join(dir, 'app-facts/testids.json'), '{}');
  fs.rmSync(path.join(dir, 'e2e/web/support.ts'));
  const r = ws(['refresh'], dir);
  assert.equal(r.status, 0, outText(r));
  assert.match(outText(r), /runner/);
  assert.equal(sha(path.join(dir, 'runner/src/lib.ts')), sha(path.join(ROOT, 'runner/src/lib.ts')));
  assert.ok(JSON.parse(read(dir, 'app-facts/testids.json')).static.length > 20);
  assert.equal(sha(path.join(dir, 'e2e/web/support.ts')), sha(path.join(ROOT, 'e2e/web/support.ts')));
  assert.equal(read(spec), specBefore, 'the spec is byte for byte the same');
  assert.equal(read(dir, 'e2e/flows/x.yaml'), 'mine: true\n');
});

test('run-role links node_modules only for the engineer and the runner, only while they work', () => {
  const stub = fakeClaude();
  const dir = newWs();
  for (const role of ['automation-engineer', 'runner', 'watcher', 'qa-lead', 'analyst']) {
    const r = ws(['run-role', role], dir, { PATH: `${stub.dir}:${process.env.PATH}` });
    assert.equal(r.status, 0, `${role}: ${outText(r)}`);
    assert.throws(() => fs.lstatSync(path.join(dir, 'node_modules')), `${role}: the link is gone after the call`);
  }
  const calls = stub.calls();
  const linkOf = Object.fromEntries(calls.map((c) => [c.role, c.link]));
  assert.equal(linkOf['automation-engineer'], 'yes');
  assert.equal(linkOf.runner, 'yes');
  for (const role of ['watcher', 'qa-lead', 'analyst']) assert.equal(linkOf[role], 'no', `${role} never gets it`);

  // a real folder of that name is never touched
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'node_modules/keep.txt'), 'mine');
  assert.equal(ws(['run-role', 'runner'], dir, { PATH: `${stub.dir}:${process.env.PATH}` }).status, 0);
  assert.equal(read(dir, 'node_modules/keep.txt'), 'mine');
});
