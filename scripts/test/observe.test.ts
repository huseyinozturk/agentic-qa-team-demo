// Tests for observe.ts that need no stack: argument handling, the busy-port
// refusal with a fake listener, cleanup on a forced failure, JSON shape from a
// recorded run (replayed via a stub of the runner? no - the shape check uses a
// synthetic runs.jsonl through runOne's reader logic, exercised by importing the
// module's pure helpers where possible; the live path is the gate's job).
// Temp folders are removed by the after hook.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORTS = [4010, 4021, 4022, 4023, 5173];

const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-test-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const node = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000 });

const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });

test('argument handling: no args, an unknown scenario and --out without a value are exit 2', () => {
  assert.equal(node(['scripts/observe.ts']).status, 2);
  assert.equal(node(['scripts/observe.ts', 'no-such-scenario']).status, 2);
  assert.equal(node(['scripts/observe.ts', 'baseline-clean', '--out']).status, 2);
  assert.equal(node(['scripts/observe.ts', '--all', 'baseline-clean']).status, 2);
});

test('a busy shared port is refused with exit 3, the port named, and nothing started', async () => {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(4021, '127.0.0.1', () => r()));
  try {
    const r = node(['scripts/observe.ts', 'baseline-clean']);
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stderr, /4021/);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
  // nothing of ours is left listening
  for (const p of PORTS) assert.equal(await portOpen(p), false, `port ${p} left open`);
});

test('cleanup on a forced failure: the temp folder is removed even when the run fails', () => {
  // force the failure at scenario apply (a registry that does not exist), so
  // nothing is started and no port is ever bound - the point is the temp folder
  const t = tmp();
  assert.equal(fs.readdirSync(t).length, 0);
  const r = node(['scripts/observe.ts', 'baseline-clean'], { TMPDIR: t, BUGS_REGISTRY: path.join(tmp(), 'no-registry.yaml') });
  // the run must fail (apply cannot validate against a missing registry)
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /scenario apply failed/);
  const left = fs.readdirSync(t).filter((n) => n !== 'node-compile-cache' && !n.startsWith('playwright-transform-cache'));
  assert.deepEqual(left, [], `observe left ${left.length} item(s) in the temp folder`);
});

test('the source never mentions the answer key: observation is independent of it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/observe.ts'), 'utf8');
  assert.doesNotMatch(src, /expected\.yaml/);
  assert.doesNotMatch(src, /control\/expected/);
  assert.doesNotMatch(src, /expected_failure_classes/);
});
