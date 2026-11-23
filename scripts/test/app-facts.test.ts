// Tests for scripts/app-facts.ts (phase 7C-1): the two files it writes, the
// stack ports, determinism, and its usage rules. No model, no server, no app.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'app-facts-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('node', ['scripts/app-facts.ts', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000 });
const outText = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

test('app-facts writes urls.json and testids.json only, with the stack ports and the real web ids', async () => {
  const dir = path.join(tmp(), 'facts');
  const r = run(['--out', dir]);
  assert.equal(r.status, 0, outText(r));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['testids.json', 'urls.json']);
  assert.deepEqual(JSON.parse(read(dir, 'urls.json')), {
    web: 'http://127.0.0.1:5173',
    api: 'http://127.0.0.1:4010',
    payment: 'http://127.0.0.1:4021',
    sellers: 'http://127.0.0.1:4022',
    shipping: 'http://127.0.0.1:4023',
  });
  const ids = JSON.parse(read(dir, 'testids.json')) as { static: string[]; dynamic: string[] };
  const lib = await import(path.join(ROOT, 'runner/src/weblint.ts'));
  const truth = lib.webTestIds() as { static: string[]; dynamic: string[] };
  assert.deepEqual(ids.static, [...truth.static].sort());
  assert.deepEqual(ids.dynamic, [...truth.dynamic].sort());
  assert.ok(ids.static.length > 20, `the web app has many ids: ${ids.static.length}`);
  assert.ok(ids.static.includes('cart-badge') || ids.static.some((x) => /cart/.test(x)));
  assert.doesNotMatch(read(dir, 'testids.json'), /import |function |=>/, 'ids only, no code');
  assert.deepEqual([...ids.static].sort(), ids.static, 'sorted');
  assert.deepEqual([...ids.dynamic].sort(), ids.dynamic, 'sorted');

  // the ports follow the environment
  const dir2 = path.join(tmp(), 'facts');
  assert.equal(run(['--out', dir2], { WEB_PORT: '6001', BE_PORT: '6002' }).status, 0);
  const u2 = JSON.parse(read(dir2, 'urls.json'));
  assert.equal(u2.web, 'http://127.0.0.1:6001');
  assert.equal(u2.api, 'http://127.0.0.1:6002');

  // deterministic across runs
  const dir3 = path.join(tmp(), 'facts');
  assert.equal(run(['--out', dir3]).status, 0);
  assert.equal(read(dir, 'urls.json'), read(dir3, 'urls.json'));
  assert.equal(read(dir, 'testids.json'), read(dir3, 'testids.json'));
});

test('app-facts refuses bad usage with exit 2 and writes nothing', () => {
  const dir = path.join(tmp(), 'facts');
  for (const args of [[], ['--out'], ['--out', dir, 'extra'], ['extra', '--out', dir]]) {
    const r = run(args);
    assert.equal(r.status, 2, `${JSON.stringify(args)}: ${outText(r)}`);
    assert.match(outText(r), /usage:/);
  }
  assert.ok(!fs.existsSync(dir), 'no folder from a refused call');
});
