// The watchable recording: off without QA_SHOW_DIR, written with it, and never
// able to change a result. One real Playwright spec on a local page checks the
// reporter: the steps with their element, and the pictures of the screen.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'show-test-')));
after(() => fs.rmSync(WORK, { recursive: true, force: true }));

const SPEC = `// case: demo-001
// tickets: [none]
// name: Press the button
// tags: [regression]
import { test, expect } from '@playwright/test';
test('demo-001', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('go').click();
  await expect(page.getByTestId('out')).toHaveText('done');
  // Give the out-of-band CDP recorder a brief moment on slow CI runners to attach and grab a frame.
  await page.waitForTimeout(250);
});
`;
const PAGE = `<button data-testid="go" onclick="document.querySelector('p').textContent='done'">Go</button><p data-testid="out">wait</p>`;

const server = async (handler: http.RequestListener): Promise<{ port: number; close: () => void }> => {
  const s = http.createServer(handler);
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return { port: (s.address() as net.AddressInfo).port, close: () => { s.close(); s.closeAllConnections(); } };
};

test('a live run records steps and pictures only when asked, with the same result', async () => {
  const specs = path.join(WORK, 'specs');
  fs.mkdirSync(specs);
  fs.writeFileSync(path.join(specs, 'demo-001.spec.ts'), SPEC);
  for (const f of ['playwright.config.ts', 'support.ts']) fs.copyFileSync(path.join(ROOT, 'e2e/web', f), path.join(specs, f));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(WORK, 'node_modules'), 'dir');
  const web = await server((_req, res) => res.setHeader('content-type', 'text/html').end(PAGE));
  const be = await server((_req, res) => res.setHeader('content-type', 'application/json').end('{}'));
  const run = (show: string) =>
    new Promise<string>((resolve) => {
      const c = spawn('node', ['runner/src/cli.ts', 'run', '--surface', 'web', '--flow', 'demo-001', '--mode', 'live'], {
        cwd: ROOT,
        env: {
          ...process.env, E2E_WEB_DIR: specs, MOCK_RESULTS_DIR: path.join(WORK, 'results'), MOCK_LOCK_FILE: path.join(WORK, 'run.lock'),
          PW_OUTPUT_DIR: path.join(WORK, 'out'), WEB_PORT: String(web.port), BE_PORT: String(be.port),
          PAYMENT_PORT: String(be.port), SELLERS_PORT: String(be.port), SHIPPING_PORT: String(be.port), QA_SHOW_DIR: show,
        },
      });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('close', () => resolve(out));
    });
  try {
    const plain = await run('');
    assert.match(plain, /PASS\s+demo-001/);
    assert.doesNotMatch(plain, /recording:/);

    const rec = path.join(WORK, 'rec');
    assert.match(await run(rec), /recording: [\s\S]*PASS\s+demo-001/);
    const [id, ...more] = fs.readdirSync(rec);
    assert.deepEqual(more, []);
    const events = fs.readFileSync(path.join(rec, id, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const types = events.map((e) => e.type);
    assert.deepEqual([types[0], types[1], ...types.slice(-2)], ['batch-begin', 'case-begin', 'case-end', 'batch-end']);
    assert.deepEqual(events[0].cases, [{ caseId: 'demo-001', name: 'Press the button', tags: ['regression'] }]);
    const steps = events.filter((e) => e.type === 'step').map((e) => [e.title, e.target]);
    assert.ok(steps.some(([title, target]) => title.startsWith('Click') && target === 'go'), JSON.stringify(steps));
    const frames = events.filter((e) => e.type === 'frame');
    assert.ok(frames.length > 0, 'at least one picture of the screen');
    for (const f of frames) assert.equal(fs.readFileSync(path.join(rec, id, 'frames', f.file)).subarray(0, 2).toString('hex'), 'ffd8', 'a JPEG');
    assert.deepEqual([events.at(-1).passed, events.at(-1).failed, events.at(-1).stopped], [1, 0, false]);

    // a folder that cannot be made: a warning, and the same result
    const file = path.join(WORK, 'a-file');
    fs.writeFileSync(file, '');
    assert.match(await run(path.join(file, 'x')), /warning: no recording[\s\S]*PASS\s+demo-001/);
  } finally {
    web.close();
    be.close();
  }
});
