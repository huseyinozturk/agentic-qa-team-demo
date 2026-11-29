// The Watch page: the recordings API (listing, live tail, frames, refusals) and
// the page itself (replay, speed, a failed test, an API test without a screen,
// a live recording that grows). Recordings are written by the runner's own
// writer into a temporary folder; no stack, no model, no real test run.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-test-'));
const REC = path.join(WORK, 'recordings');
// a 1x1 picture is enough: the page only has to load it
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const CASES = [
  { caseId: 'cart-001', name: 'Add a product', tags: ['regression'] },
  { caseId: 'order-002', name: 'API: read an order', tags: ['regression'] },
];
const T0 = Date.parse('2026-01-05T10:00:00Z');

let ui: ChildProcess;
let browser: Browser;
let base = '';

function record(id: string, events: Record<string, unknown>[]): void {
  fs.mkdirSync(path.join(REC, id, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(REC, id, 'frames', 'cart-001-0001.jpg'), PIXEL);
  fs.writeFileSync(path.join(REC, id, 'events.jsonl'), events.map((e) => JSON.stringify(e) + '\n').join(''));
}
const begin = (pid: number) => ({ t: T0, type: 'batch-begin', label: 'regression', platform: 'web-chromium', pid, source: 'team', cases: CASES });
const FIRST = [
  { t: T0 + 10, type: 'case-begin', caseId: 'cart-001' },
  { t: T0 + 5010, type: 'step', caseId: 'cart-001', kind: 'pw:api', title: 'Click', target: 'add-to-cart', code: '' },
  { t: T0 + 5020, type: 'frame', caseId: 'cart-001', file: 'cart-001-0001.jpg' },
];
const REST = [
  { t: T0 + 5100, type: 'case-end', caseId: 'cart-001', ok: true, durationMs: 5090, error: null },
  { t: T0 + 5110, type: 'case-begin', caseId: 'order-002' },
  { t: T0 + 5200, type: 'step', caseId: 'order-002', kind: 'test.step', title: 'API GET /orders/o-1', target: null, code: '' },
  { t: T0 + 5210, type: 'step', caseId: 'order-002', kind: 'test.step', title: 'Answer 200 <b>order</b>', target: null, code: '' },
  { t: T0 + 5300, type: 'case-end', caseId: 'order-002', ok: false, durationMs: 190, error: 'expected 404, got 200' },
  { t: T0 + 5310, type: 'batch-end', passed: 1, failed: 1, stopped: false },
];
const DONE = '20260105-100000-aaaa';
const CUT = '20260104-100000-bbbb';
const LIVE = '20260106-100000-cccc';

const post = (route: string, body: unknown, headers: Record<string, string> = { 'X-Control-UI': '1' }) =>
  fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const json = async (route: string) => (await (await fetch(base + route)).json()) as any;

before(async () => {
  record(DONE, [begin(1), ...FIRST, ...REST]);
  record(CUT, [begin(2 ** 30), ...FIRST]); // no end, and no such process
  ui = spawn('node', ['control/cli.ts', 'ui', '--port', '0'], {
    cwd: ROOT,
    env: { ...process.env, QA_SHOW_DIR: REC, QA_WORKSPACE: path.join(WORK, 'ws'), MOCK_STATE_DIR: path.join(WORK, 'state'), TEAM_CONFIG: path.join(WORK, 'team.json') },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  base = await new Promise<string>((resolve, reject) => {
    let out = '';
    ui.once('exit', () => reject(new Error('the UI did not start')));
    ui.stdout!.on('data', (d) => {
      out += d;
      const m = /UI (http:\S+)/.exec(out);
      if (m) resolve(m[1]);
    });
  });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => { ui.once('exit', () => resolve()); ui.kill(); });
  fs.rmSync(WORK, { recursive: true, force: true });
});

test('the list says what ended and what was cut off, the newest first', async () => {
  const { recordings, demo, specs } = await json('/api/show');
  assert.deepEqual(recordings.map((r: any) => [r.id, r.state, r.total, r.passed, r.failed]), [
    [DONE, 'done', 2, 1, 1],
    [CUT, 'interrupted', 2, 0, 0],
  ]);
  assert.equal(demo.running, false);
  assert.equal(specs.workspace, 0);
  assert.ok(specs.repository > 0);
});

test('events are read from a position, a half-written line is left for later', async () => {
  const all = await json(`/api/show/${DONE}/events?from=0`);
  assert.equal(all.events.length, 10);
  const tail = await json(`/api/show/${DONE}/events?from=8`);
  assert.deepEqual([tail.events.length, tail.next, tail.state], [2, 10, 'done']);
  const id = '20260103-100000-dddd';
  record(id, [begin(1)]);
  fs.appendFileSync(path.join(REC, id, 'events.jsonl'), '{"t":1,"type":"ca');
  assert.equal((await json(`/api/show/${id}/events?from=0`)).events.length, 1);
  fs.rmSync(path.join(REC, id), { recursive: true });
});

test('only frames of a recording are served', async () => {
  const ok = await fetch(`${base}/api/show/${DONE}/frame/cart-001-0001.jpg`);
  assert.deepEqual([ok.status, ok.headers.get('content-type')], [200, 'image/jpeg']);
  for (const bad of [`${DONE}/frame/missing.jpg`, `${DONE}/frame/..%2Fevents.jsonl`, `${DONE}/frame/events.jsonl`, '20990101-000000-ffff/events', '../events']) {
    assert.equal((await fetch(`${base}/api/show/${bad}`)).status, 404, bad);
  }
});

test('a demo run is refused without the header, for a bad source and without the app', async () => {
  assert.equal((await post('/api/show/run', { source: 'repository' }, {})).status, 403);
  assert.equal((await post('/api/show/run', { source: '/tmp' })).status, 400);
  const down = await post('/api/show/run', { source: 'repository' });
  assert.equal(down.status, 409);
  assert.match(((await down.json()) as any).error, /start the stack/);
  assert.equal((await post('/api/show/stop', {})).status, 400);
});

test('the page replays a recording, shows a failed API test and follows a live one', async () => {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/`);
  await page.getByTestId('ui-nav-watch').click();
  const text = (id: string) => page.getByTestId(id).textContent();
  const until = (id: string, want: string) => page.getByTestId(id).filter({ hasText: want }).waitFor({ timeout: 10_000 });

  // replay: the newest recording is open; its 5 s wait is skipped at 8x
  await until('watch-state', 'replay');
  await page.getByTestId('watch-speed').selectOption('8');
  await page.getByTestId('watch-play').click();
  await until('watch-totals', '1 passed, 1 failed, 0 left');
  await until('watch-play', 'Play');
  assert.equal(await text('watch-case'), 'order-002');
  assert.equal(await text('watch-verdict'), 'Failed: expected 404, got 200');
  assert.match((await text('watch-api')) ?? '', /API GET \/orders\/o-1.*Answer 200 <b>order<\/b>/, 'shown as text, never as HTML');
  assert.equal(await page.getByTestId('watch-screen').isVisible(), false);

  // a jump: the first case again, before any result
  await page.locator('button[data-case="cart-001"]').click();
  await until('watch-totals', '0 passed, 0 failed, 2 left');

  // live: a recording that starts now opens by itself and grows
  record(LIVE, [begin(process.pid), ...FIRST]);
  await until('watch-state', 'live');
  await until('watch-now', 'Click · add-to-cart');
  assert.equal(await text('watch-play'), 'Pause');
  await page.waitForFunction(() => (document.querySelector('[data-testid=watch-screen]') as HTMLImageElement).src.endsWith('/frame/cart-001-0001.jpg'));
  fs.appendFileSync(path.join(REC, LIVE, 'events.jsonl'), REST.map((e) => JSON.stringify(e) + '\n').join(''));
  await until('watch-totals', '1 passed, 1 failed, 0 left');
  await until('watch-state', 'replay');
  assert.deepEqual(errors, []);
  await page.close();
});
