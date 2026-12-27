// Phase 4a of docs/adr/startup-onboarding-roadmap.md: a performance profile of
// one journey. `$0`: a small application runs on 127.0.0.1, the browser and the
// Playwright run are real and jailed, and no model is called. The application
// puts its session values into addresses, headers, bodies and storage on purpose,
// so a clean file proves the cleaning and not a polite application.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, fork } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import type { FullResult } from '@playwright/test/reporter';
import type { BrowserContext } from 'playwright';
import YAML from 'yaml';
import { ROOT } from '../../control/lib.ts';
import { EMPTY_USAGE, FakeAdapter, type AdapterRegistry } from '../adapters/index.ts';
import { SessionValues } from '../broker/capture-auth.ts';
import { runnerCommand } from '../broker/tools.ts';
import { main, type CliDeps } from '../cli.ts';
import { EXIT_CODES, resolvePipelineExitCode } from '../exit-codes.ts';
import { loadInbox } from '../inbox.ts';
import { secretForms } from '../orchestrator/actor-env.ts';
import { runPipeline, type EngineOutcome } from '../orchestrator/engine.ts';
import { runGuestWorker } from '../orchestrator/guest-worker.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { initWorkspace } from '../orchestrator/workspace.ts';
import { analyzeTrace, DEFAULT_THRESHOLDS, findPatterns, STRICT_MODE_CAVEAT } from '../perf/analyze.ts';
import { attributeSpec } from '../perf/attribute.ts';
import { perfProfile, type PerfProfileOptions, type PerfProfileResult } from '../perf/profile.ts';
import { NetworkRecorder } from '../perf/recorder.ts';
import { readRouteRun, readSpecRun, traceRequests, WITHHELD } from '../perf/redact-trace.ts';
import { renderPerfProfileMarkdown } from '../perf/render.ts';
import PerfReporter, { type SpecRunLine } from '../perf/spec-reporter.ts';
import { inspectPerfProfiles } from '../perf/store.ts';
import {
  LINE_PREFIX_ENV,
  PerfProfileError,
  UNATTRIBUTED,
  type FindingKind,
  type PerfFinding,
  type PerfTrace,
  type RawMark,
  type RawRequest,
  type TraceRequest,
} from '../perf/types.ts';
import { loadBuiltinTokenMartProfile } from '../profile.ts';
import { buildRunReport, onboardingSummary, renderRunReportMarkdown } from '../report.ts';

// ---------------------------------------------------------------- the application

const USER = 'viewer@example.test';
const SECRET = "Lantern & 'Quay' 77";
const CREDENTIALS = { QA_TEST_CRED_VIEWER_USER: USER, QA_TEST_CRED_VIEWER_SECRET: SECRET };
const NO_CREDENTIALS = { QA_TEST_CRED_VIEWER_USER: undefined, QA_TEST_CRED_VIEWER_SECRET: undefined };
/** A path that is spelled like a check item. It must never give a call that item. */
const LOOKALIKE = '/api/notes/orders-001.1.a';

type After = { after: (fn: () => void | Promise<void>) => void };

function setEnv(t: After, entries: Record<string, string | undefined>): void {
  const previous = Object.fromEntries(Object.keys(entries).map((key) => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(entries);
  t.after(() => apply(previous));
}

type Desk = {
  url: string;
  /** `METHOD /path` of every request that arrived. */
  requests: string[];
  /** Every token, session id and key the application handed out. */
  issued: string[];
  /** After this many calls of the order list, every session is gone. */
  endSessionsAfter: number;
};

const page = (title: string, script: string, body = ''): string =>
  `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>${body}<p id="out"></p><script>
  const out = document.getElementById('out');
  const read = (url, init) => fetch(url, init).then((answer) => answer.json());
  ${script}</script></body></html>`;

const LOGIN_PAGE = page('Welcome back', `
  document.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    const [email, password] = ['email', 'password'].map((name) => document.querySelector('[name=' + name + ']').value);
    const answer = await fetch('/api/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    if (!answer.ok) { out.textContent = 'refused'; return; }
    const { data } = await answer.json();
    localStorage.setItem('desk.access', data.access);
    sessionStorage.setItem('desk.csrf', data.csrf);
    sessionStorage.setItem('desk.key', data.key);
    location.href = '/orders';
  };`, '<form><label>Work email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>');

/** The signed-in page. Its calls carry the session in every place a call has. */
const ORDERS_PAGE = page('Orders', `
  const [token, csrf, key] = [localStorage.getItem('desk.access'), sessionStorage.getItem('desk.csrf'), sessionStorage.getItem('desk.key')];
  const headers = { authorization: 'Bearer ' + token, 'x-csrf-token': csrf, 'x-api-key': key };
  (async () => {
    const list = await read('/api/orders?page=1&access_token=' + token, { headers });
    await Promise.all(list.orders.map(({ id }) => read('/api/orders/' + id, { headers })));
    await read('/api/sessions/' + token + '/state?' + csrf, { headers });
    await read('${LOOKALIKE}', { headers });
    fetch('/api/audit', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ token, password: key }) }).catch(() => {});
    out.textContent = 'shown ' + list.orders.length;
  })();
  document.getElementById('refresh').onclick = () => {
    out.textContent = '';
    setTimeout(async () => { await read('/api/orders?page=2&access_token=' + token, { headers }); out.textContent = 'refreshed'; }, 120);
  };
  document.getElementById('save').onclick = async () => {
    await read('/api/orders', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    await read('/api/orders/7', { headers });
    out.textContent = 'saved';
  };`, '<div data-testid="app-shell">Order Desk</div><button id="refresh">Refresh</button><button id="save">Save</button>');

/** One page for each pattern, and one that does nothing wasteful. */
const PATTERN_PAGES: Record<string, string> = {
  '/twice': `read('/api/profile'); read('/api/profile');`,
  '/chain': `read('/api/account').then(() => read('/api/team')).then(() => read('/api/plan'));`,
  '/poll': `const timer = setInterval(() => read('/api/status'), 300);`,
  '/heavy': `read('/api/export');`,
  '/fanout': `read('/api/orders').then(({ orders }) => orders.forEach(({ id }) => read('/api/orders/' + id)));`,
  '/calm': `Promise.all([read('/api/profile'), read('/api/orders?page=1'), read('/api/orders?page=2'), read('/api/orders?page=3')]);`,
};

/** A session value of plain words: no rule can recognize it in an address, only the storage of its window tells what it is. */
const NOTE_KEY = 'violet-harbor';
const NOTE_SCRIPT = `sessionStorage.setItem('note.token', '${NOTE_KEY}'); read('/api/notes/${NOTE_KEY}')`;

async function startDesk(t: After): Promise<Desk> {
  const desk: Desk = { url: '', requests: [], issued: [], endSessionsAfter: Number.POSITIVE_INFINITY };
  const sessions = new Set<string>();
  const issue = (): string => {
    const value = crypto.randomBytes(16).toString('hex');
    desk.issued.push(value);
    return value;
  };
  let lists = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    desk.requests.push(`${req.method} ${url.pathname}`);
    let body = '';
    for await (const chunk of req) body += chunk;
    const html = (text: string, status = 200): void => void res.writeHead(status, { 'content-type': 'text/html' }).end(text);
    const json = (status: number, value: unknown, headers: http.OutgoingHttpHeaders = {}): void => {
      setTimeout(() => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value)), 25);
    };
    if (url.pathname === '/login') return html(LOGIN_PAGE);
    if (url.pathname === '/api/token') {
      const { email, password } = JSON.parse(body) as { email: string; password: string };
      if (email !== USER || password !== SECRET) return json(401, { error: `no account ${email} with ${password}` });
      const access = issue();
      sessions.add(access);
      return json(200, { data: { access, csrf: issue(), key: issue() } }, { 'set-cookie': [`desk_sid=${access}; Path=/; HttpOnly`, `desk_seen=${issue()}; Path=/`] });
    }
    if (url.pathname === '/orders') {
      if (sessions.has(/desk_sid=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '')) return html(ORDERS_PAGE);
      return void res.writeHead(302, { location: '/login' }).end();
    }
    if (url.pathname === '/away') return void res.writeHead(302, { location: 'http://127.0.0.1:9/elsewhere' }).end();
    if (url.pathname === '/leaving') return html(page('leaving', "location.href = '/orders/7';"));
    if (url.pathname === '/price-list') return void res.writeHead(200, { 'content-type': 'text/csv', 'set-cookie': `desk_seen=${issue()}; Path=/` }).end('id;price');
    if (url.pathname === '/statement') {
      return void res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="statement.csv"' }).end(`account;${issue()}`);
    }
    if (url.pathname === '/note') return html(page('Note', NOTE_SCRIPT));
    if (url.pathname === '/note-and-close') return html(page('Note', `${NOTE_SCRIPT}.then(() => window.close())`));
    if (url.pathname === '/old-orders') return void res.writeHead(301, { location: '/calm' }).end();
    if (Object.hasOwn(PATTERN_PAGES, url.pathname)) return html(page(url.pathname.slice(1), PATTERN_PAGES[url.pathname]!));
    if (url.pathname === '/api/orders' && req.method === 'GET') {
      lists += 1;
      if (lists >= desk.endSessionsAfter) sessions.clear();
      // A new cookie with every answer: the browser forgets the one before.
      return json(200, { orders: [1, 2, 3].map((id) => ({ id })), session_note: issue() }, { 'set-cookie': `desk_rotating=${issue()}; Path=/; HttpOnly` });
    }
    if (url.pathname === '/api/export') return json(200, { rows: 'x'.repeat(600 * 1024) });
    if (url.pathname.startsWith('/api/')) return json(200, { ok: true });
    return html('<h1>Not found</h1>', 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  desk.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return desk;
}

// ---------------------------------------------------------------- the workspace

const FIXTURE = path.join(ROOT, 'v2', 'test', 'fixtures', 'onboarding-messy');
type Workspace = { root: string; ws: string; controlDir: string; tmp: string; perfDir: string };

/** The owner's helper of the project: the only code that may read the account from the environment. */
const SUPPORT = `import type { Page } from '@playwright/test';
export async function signIn(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Work email').fill(process.env.QA_ACTOR_VIEWER_USER ?? '');
  await page.getByLabel('Password').fill(process.env.QA_ACTOR_VIEWER_SECRET ?? '');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByText('shown 3').waitFor();
}
`;

function newWorkspace(t: After, url: string, change: (raw: Record<string, any>) => void = () => {}): Workspace {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-p4a-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.cpSync(FIXTURE, project, { recursive: true });
  const raw = YAML.parse(fs.readFileSync(path.join(FIXTURE, 'qa-project.yaml'), 'utf8')) as Record<string, any>;
  raw.surfaces.web.base_url = url;
  raw.surfaces.api = { base_url: `${url}/api`, enabled: true };
  raw.target.routes = ['/orders'];
  raw.actors = {
    anonymous: { role: 'anonymous' },
    viewer: { user_env: 'QA_TEST_CRED_VIEWER_USER', secret_env: 'QA_TEST_CRED_VIEWER_SECRET', role: 'viewer' },
  };
  raw.auth = {
    mode: 'form',
    login_path: '/login',
    signed_in_marker: { testid: 'app-shell' },
    form: { user: { label: 'Work email' }, secret: { field: 'password' }, submit: { role: 'button', name: 'Sign in' } },
  };
  raw.harness.support_module = 'support.ts';
  change(raw);
  fs.writeFileSync(path.join(project, 'support.ts'), SUPPORT);
  fs.writeFileSync(path.join(project, 'qa-project.yaml'), YAML.stringify(raw));
  const ws = path.join(root, 'ws');
  const { controlDir } = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws, allowRemoteTarget: true });
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  return { root, ws, controlDir, tmp, perfDir: path.join(controlDir, 'perf') };
}

function writeSpec(space: Workspace, caseId: string, body: string, imports = ''): string {
  const relative = `e2e/web/${caseId}.spec.ts`;
  fs.writeFileSync(path.join(space.ws, relative), [
    `// case: ${caseId}`, '// tickets: [SUP-1]', '// name: orders', '// tags: [regression]',
    "import { test, expect } from '@playwright/test';", imports, body, '',
  ].join('\n'));
  return relative;
}

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const traceOf = (space: Workspace, result: PerfProfileResult): PerfTrace => readJson(path.join(space.controlDir, result.files.trace));
const kinds = (findings: readonly PerfFinding[]): FindingKind[] => findings.map((item) => item.kind);

/** Every regular file below a folder that holds one of the values, in any form a file can hold it. */
function filesWith(dir: string, values: readonly string[]): string[] {
  const forms = [...new Set(values.flatMap(secretForms))];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => {
      const text = fs.readFileSync(file).toString('latin1');
      return forms.some((form) => text.includes(form));
    });
}

/** Looks at every file below a folder again and again while `work` runs, and returns those that ever held a value. */
async function leaksDuring(dir: string, values: () => readonly string[], work: () => Promise<unknown>): Promise<{ hits: string[]; looks: number; seen: number }> {
  // In a thread of its own: the application answers in this one.
  const watcher = new Worker(`
    const fs = require('node:fs'), path = require('node:path');
    const { parentPort, workerData } = require('node:worker_threads');
    let values = []; let looks = 0; const hits = new Set(); const seen = new Set();
    parentPort.on('message', (message) => {
      if (message !== 'stop') { values = message; return; }
      parentPort.postMessage({ hits: [...hits], looks, seen: seen.size }); clearInterval(timer);
    });
    const timer = setInterval(() => {
      looks += 1;
      let entries = [];
      try { entries = fs.readdirSync(workerData, { recursive: true, withFileTypes: true }); } catch {}
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        try {
          if (fs.statSync(file).size > 8e6) continue;
          const text = fs.readFileSync(file).toString('latin1');
          seen.add(file);
          if (values.some((value) => text.includes(value))) hits.add(file);
        } catch {}
      }
    }, 20);
  `, { eval: true, workerData: dir });
  const feed = setInterval(() => watcher.postMessage(values().flatMap(secretForms)), 20);
  try {
    await work();
    const result = new Promise<{ hits: string[]; looks: number; seen: number }>((resolve) => watcher.once('message', resolve));
    watcher.postMessage(values().flatMap(secretForms));
    watcher.postMessage('stop');
    return await result;
  } finally {
    clearInterval(feed);
    await watcher.terminate(); // Also when `work` failed: the thread would keep the test run open.
  }
}

async function cli(argv: string[], deps: CliDeps = {}): Promise<{ code: number; out: string; err: string }> {
  const [out, err]: string[][] = [[], []];
  const { log, error } = console;
  console.log = (...args: unknown[]) => void out.push(args.join(' '));
  console.error = (...args: unknown[]) => void err.push(args.join(' '));
  try {
    return { code: await main(argv, deps), out: out.join('\n'), err: err.join('\n') };
  } finally {
    Object.assign(console, { log, error });
  }
}

// ---------------------------------------------------------------- the attribution rule

const mark = (kind: RawMark['kind'], startedAt: number, endedAt: number, ids: string[] = [], more: Partial<RawMark> = {}): RawMark =>
  ({ kind, test: 1, item_ids: ids, inside: null, started_at: startedAt, ended_at: endedAt, ...more });
const [A, B, C] = ['orders-001.1.a', 'orders-001.2.a', 'orders-001.3.b'];
const ofCase = (id: string): boolean => id.startsWith('orders-001.');
const whose = (marks: RawMark[], at: number, isItem = ofCase): string | null => attributeSpec(marks, isItem).attributionOf(at).item_id;

test('a call belongs to the check that waits for it, from the last action before the check to its end', () => {
  const marks = [mark('action', 100, 130), mark('expect', 150, 400, [A]), mark('action', 500, 520), mark('action', 600, 610), mark('expect', 620, 700, [B])];
  const { attributionOf, stepOf, checks } = attributeSpec(marks, ofCase);
  assert.deepEqual(attributionOf(120), { attribution: 'attributed', item_id: A, attribution_basis: 'before_expect' });
  assert.deepEqual(attributionOf(300), { attribution: 'attributed', item_id: A, attribution_basis: 'expect' }, 'a late call of a debounced field');
  assert.deepEqual(attributionOf(99), { attribution: 'attributed', item_id: A, attribution_basis: 'before_expect' }, 'two clocks differ by a millisecond');
  for (const at of [90, 401, 450, 510, 590, 701]) assert.deepEqual(attributionOf(at), UNATTRIBUTED, `at ${at}`);
  assert.equal(attributionOf(605).item_id, B, 'only the last action before the check counts');
  assert.deepEqual([90, 120, 510, 605].map(stepOf), [0, 1, 2, 3]);
  assert.deepEqual(checks.map((check) => [check.item_id, check.from]), [[A, 98], [B, 598]]);
});

test('checks one after the other share no call, and a check without an action before it begins with itself', () => {
  const marks = [mark('action', 100, 110), mark('expect', 120, 200, [A]), mark('expect', 210, 300, [B])];
  assert.deepEqual([115, 200, 205, 300].map((at) => whose(marks, at)), [A, A, B, B]);
  const alone = [mark('expect', 100, 200, [A])];
  assert.deepEqual([95, 100, 200, 201].map((at) => whose(alone, at)), [null, A, A, null]);
  // An action of another test set nothing off here.
  const second = [mark('action', 100, 110), mark('expect', 300, 400, [A], { test: 2 })];
  assert.deepEqual([105, 350].map((at) => whose(second, at)), [null, A]);
});

test('a tagged step decides over a check, the innermost one first', () => {
  const marks = [
    mark('step', 100, 900, [A]),
    mark('action', 110, 120, [], { inside: 0 }),
    mark('step', 200, 400, [B], { inside: 0 }),
    mark('expect', 250, 300, [C], { inside: 2 }),
  ];
  assert.deepEqual([150, 275, 500, 901].map((at) => whose(marks, at)), [A, B, A, null]);
  assert.equal(attributeSpec(marks, ofCase).attributionOf(275).attribution_basis, 'step');
});

test('a check after a closed step does not reach back into it, and a check inside a step still reaches its action', () => {
  const marks = [mark('step', 100, 200, [A]), mark('action', 100, 130, [], { inside: 0 }), mark('expect', 250, 300, [B])];
  assert.equal(attributeSpec(marks, ofCase).checks[1]!.from, 200.001, 'not 98, two milliseconds before the action in the step');
  assert.deepEqual([99, 150, 200, 220, 275].map((at) => whose(marks, at)), [A, A, A, B, B]);
  // The step before the last one counts too, also when an open step surrounds them.
  const siblings = [
    mark('step', 100, 900, [A]), mark('step', 110, 200, [B], { inside: 0 }), mark('action', 120, 130, [], { inside: 1 }), mark('expect', 250, 300, [C], { inside: 0 }),
  ];
  assert.equal(attributeSpec(siblings, ofCase).checks[2]!.from, 200.001);

  const nestedCheck = [mark('step', 100, 400, [A]), mark('action', 110, 120, [], { inside: 0 }), mark('expect', 200, 300, [B], { inside: 0 })];
  assert.equal(attributeSpec(nestedCheck, ofCase).checks[1]!.from, 108, 'the step around the check is not over');
  // The same when the step ends in the millisecond in which its last check starts.
  const lastMoment = [mark('step', 100, 200, [A]), mark('action', 110, 120, [], { inside: 0 }), mark('expect', 200, 200, [B], { inside: 0 })];
  assert.equal(attributeSpec(lastMoment, ofCase).checks[1]!.from, 108);
});

test('a step allows for the two clocks like a check does, but not into the window before it', () => {
  assert.deepEqual([97.9, 98, 99.2, 100].map((at) => whose([mark('step', 100, 300, [A])], at)), [null, A, A, A]);
  const afterCheck = [mark('expect', 50, 99, [B]), mark('step', 100, 300, [A])];
  assert.deepEqual([98.5, 99, 99.2].map((at) => whose(afterCheck, at)), [B, B, A]);
  const afterStep = [mark('step', 50, 99, [B]), mark('step', 100, 300, [A])];
  assert.deepEqual([98.5, 99, 99.2].map((at) => whose(afterStep, at)), [B, B, A]);
  const atOnce = [mark('step', 50, 100, [B]), mark('step', 100, 300, [A])];
  assert.deepEqual([99.2, 100.5].map((at) => whose(atOnce, at)), [B, A]);
});

test('what is ambiguous belongs to nobody', () => {
  const sideBySide = [mark('action', 100, 110), mark('expect', 120, 300, [A]), mark('expect', 121, 200, [B])];
  assert.deepEqual([115, 150, 250].map((at) => whose(sideBySide, at)), [null, null, A]);
  const parallelSteps = [mark('step', 100, 300, [A]), mark('step', 150, 250, [B])];
  assert.deepEqual([120, 200, 280].map((at) => whose(parallelSteps, at)), [A, null, A]);
  assert.equal(whose([mark('expect', 100, 200, [A, B])], 150), null, 'a title that names two items names none');
  assert.equal(whose([mark('expect', 100, 200, ['invoices-001.1.a'])], 150), null, 'an item of another case');
  assert.equal(whose([mark('expect', 100, 200, [A])], 150, (id) => id === B), null, 'an item the case does not have');
});

// ---------------------------------------------------------------- the analyzer

let resourceNumber = 1_000;
function call(pathTemplate: string, start: number, duration = 20, more: Partial<TraceRequest> = {}): TraceRequest {
  resourceNumber += 1;
  return {
    seq: 0, method: 'GET', surface: 'api', host: null, path: pathTemplate, path_template: pathTemplate, query_params: [], resource: resourceNumber,
    resource_type: 'fetch', navigation: false, route: '/orders', journey_step: 1, status: 200, status_class: '2xx', start_ms: start,
    end_ms: start + duration, duration_ms: duration, in_flight: 0, request_content_type: null, response_content_type: 'application/json',
    request_body_bytes: 0, response_body_bytes: 100, transfer_bytes: 250, request_header_names: [], redirected: false, observed_only: true,
    ...UNATTRIBUTED, ...more,
  } as TraceRequest;
}
const inOrder = (calls: TraceRequest[]): TraceRequest[] => calls.map((item, index) => ({ ...item, seq: index + 1 }));
const patterns = (...calls: TraceRequest[]): PerfFinding[] => findPatterns(inOrder(calls));
/** The same call again: same method, address and body. */
const again = (first: TraceRequest, start: number, more: Partial<TraceRequest> = {}): TraceRequest =>
  ({ ...first, start_ms: start, end_ms: start + 20, ...more }) as TraceRequest;

test('duplicate_call: the same call twice within a second, and nothing that only looks like it', () => {
  const first = call('/api/profile', 0);
  const [found, ...others] = patterns(first, again(first, 40));
  assert.deepEqual([others.length, found!.kind, found!.count, found!.requests, found!.observed_only], [0, 'duplicate_call', 2, [1, 2], true]);
  assert.match(found!.message, /the same GET \/api\/profile was called 2 times within 40 ms/);
  assert.deepEqual(kinds(patterns(first, again(first, 5))), ['duplicate_call'], 'while the first is still running');
  assert.deepEqual(kinds(patterns({ ...first, method: 'POST' }, { ...again(first, 40), method: 'POST' })), ['duplicate_call'], 'a write that is sent twice');

  assert.deepEqual(patterns(first, again(first, 1_500)), [], 'after the window');
  assert.deepEqual(patterns(call('/api/orders', 0, 20, { query_params: ['page'] }), call('/api/orders', 30, 20, { query_params: ['page'] })), [], 'the next page of a list');
  assert.deepEqual(patterns(first, again(first, 40, { journey_step: 2 })), [], 'set off by another action');
  assert.deepEqual(patterns(first, again(first, 40, { route: '/invoices' })), [], 'on another route');
  for (const failed of [{ status_class: 'failed', status: null }, { status_class: '5xx', status: 503 }, { status_class: '4xx', status: 401 }, { status_class: 'aborted', status: null }] as const) {
    assert.deepEqual(patterns({ ...first, ...failed }, again(first, 40)), [], `a retry after ${failed.status_class}`);
  }
  assert.deepEqual(patterns({ ...first, status_class: 'blocked', status: null }, again(first, 40, { status_class: 'blocked', status: null })), [], 'calls nobody answered');
  assert.deepEqual(patterns({ ...first, resource_type: 'image' }, again(first, 40, { resource_type: 'image' })), [], 'no data call');
});

test('n_plus_one: a list, then one call for each of its records', () => {
  const items = [30, 31, 32].map((start) => call('/api/orders/:id', start));
  const found = patterns(call('/api/orders', 0), ...items);
  assert.deepEqual(kinds(found), ['n_plus_one']);
  assert.deepEqual([found[0]!.requests, found[0]!.path_template], [[1, 2, 3, 4], '/api/orders/:id']);
  assert.match(found[0]!.message, /GET \/api\/orders was followed by 3 calls of GET \/api\/orders\/:id/);
  // A second list that ends later does not take the name of the one above the records.
  assert.match(patterns(call('/api/orders', 0), call('/api/me', 5), ...items)[0]!.message, /^GET \/api\/orders was followed/);

  assert.deepEqual(patterns(call('/api/orders', 0), ...items.slice(0, 2)), [], 'two records are no pattern');
  assert.deepEqual(patterns(call('/api/orders', 0, 500), ...items), [], 'the records did not wait for the list');
  assert.deepEqual(patterns(...items), [], 'no list at all');
  assert.deepEqual(kinds(patterns(call('/api/orders', 0), items[0]!, again(items[0]!, 1_400), again(items[0]!, 2_900))).includes('n_plus_one'), false, 'one record three times is one record');
});

test('waterfall: calls that each waited for the one before', () => {
  const found = patterns(call('/api/account', 0), call('/api/team', 25), call('/api/plan', 50));
  assert.deepEqual(kinds(found), ['waterfall']);
  assert.match(found[0]!.message, /3 calls ran one after the other in 70 ms: GET \/api\/account, then GET \/api\/team, then GET \/api\/plan/);
  // The browser noted the end of the first answer a moment too late.
  assert.deepEqual(kinds(patterns(call('/api/account', 0, 35), call('/api/team', 33, 35), call('/api/plan', 66, 35))), ['waterfall']);

  assert.deepEqual(patterns(call('/api/account', 0), call('/api/team', 25)), [], 'two calls are no chain');
  assert.deepEqual(patterns(call('/api/account', 0), call('/api/team', 0), call('/api/plan', 1)), [], 'side by side');
  assert.deepEqual(patterns(call('/api/account', 0, 5), call('/api/team', 2, 5), call('/api/plan', 4, 5)), [], 'short calls that overlap');
  assert.deepEqual(patterns(call('/api/account', 0), call('/api/team', 400), call('/api/plan', 800)), [], 'long pauses in between');
});

test('polling: the same read at regular intervals, once and not as a duplicate too', () => {
  const first = call('/api/status', 0);
  const found = patterns(first, again(first, 500), again(first, 1_010), again(first, 1_490));
  assert.deepEqual(kinds(found), ['polling']);
  assert.match(found[0]!.message, /GET \/api\/status was called 4 times, about every 497 ms/);
  // StrictMode started the first one twice: that is a duplicate, and the polling is still seen.
  const strict = patterns(first, again(first, 4), again(first, 1_000), again(first, 2_000));
  assert.deepEqual(kinds(strict).sort(), ['duplicate_call', 'polling']);

  assert.equal(kinds(patterns(first, again(first, 500))).includes('polling'), false, 'two calls are no series');
  assert.equal(kinds(patterns(first, again(first, 250), again(first, 5_000))).includes('polling'), false, 'no rhythm');
  const post = { ...first, method: 'POST' };
  assert.equal(kinds(patterns(post, again(post, 500), again(post, 1_000))).includes('polling'), false, 'a write is no poll');
});

test('polling: a client that tries again after an error at fixed intervals does not poll', () => {
  const ok = call('/api/status', 0);
  const failing = { status_class: '5xx', status: 503 } as const;
  assert.deepEqual(patterns({ ...ok, ...failing }, again(ok, 500, failing), again(ok, 1_000)), [], '503, 503, 200');
  assert.deepEqual(patterns({ ...ok, ...failing }, ...[500, 1_000, 1_500].map((start) => again(ok, start, failing))), [], 'it never recovers');
  const lost = { status_class: 'failed', status: null } as const;
  assert.deepEqual(patterns({ ...ok, ...lost }, again(ok, 500, lost), again(ok, 1_000)), [], 'no answer at all');

  const healthy = patterns(ok, again(ok, 500), again(ok, 1_000));
  assert.deepEqual([kinds(healthy), healthy[0]!.requests], [['polling'], [1, 2, 3]], '200, 200, 200');
  // The retries before a regular rhythm are not counted with it.
  const recovered = patterns({ ...ok, ...failing }, again(ok, 300), ...[800, 1_300].map((start) => again(ok, start)));
  assert.deepEqual([kinds(recovered), recovered[0]!.requests], [['polling'], [2, 3, 4]]);
  // Each call starts while the one before is still running: nobody waited for an error.
  const slow = { ...failing, end_ms: 700 } as const;
  assert.deepEqual(kinds(patterns({ ...ok, ...slow }, again(ok, 500, { ...slow, end_ms: 1_200 }), again(ok, 1_000))), ['polling']);
});

test('large_payload: by the threshold, once for each address', () => {
  const big = call('/api/export', 0, 50, { response_body_bytes: 600 * 1024, transfer_bytes: null });
  const found = patterns(big, again(big, 3_000));
  assert.deepEqual([kinds(found), found[0]!.count], [['large_payload'], 2]);
  assert.match(found[0]!.message, /GET \/api\/export answered with 600 KiB \(limit 512 KiB\)/);
  assert.deepEqual(kinds(patterns(call('/api/export', 0, 50, { response_body_bytes: 512 * 1024 }))), ['large_payload'], 'the limit itself counts');
  assert.deepEqual(patterns(call('/api/export', 0, 50, { response_body_bytes: 512 * 1024 - 1 })), []);
  assert.deepEqual(kinds(patterns(call('/hero', 0, 50, { resource_type: 'image', transfer_bytes: 2_000_000 }))), ['large_payload'], 'an image weighs too');
  assert.deepEqual(kinds(findPatterns(inOrder([call('/api/list', 0)]), { ...DEFAULT_THRESHOLDS, large_payload_bytes: 250 })), ['large_payload']);
});

function traceWith(requests: TraceRequest[], more: Partial<PerfTrace> = {}): PerfTrace {
  return {
    version: 1, kind: 'perf-trace', observed_only: true, journey: 'routes-guest', mode: 'standalone', actor: 'guest', web_url: 'http://127.0.0.1:3200', api_url: null,
    spec: null, visits: [], captured_at: '2026-12-24T09:00:00.000Z', duration_ms: 3_000, complete: true, omitted_requests: 0, checks: [], requests: inOrder(requests),
    warnings: [], ...more,
  };
}

test('an ordinary page gives no finding, and every profile still says how to read it', () => {
  const calm = traceWith([
    call('/', 0, 30, { resource_type: 'document', navigation: true }),
    call('/app.js', 35, 10, { resource_type: 'script' }),
    call('/api/me', 60),
    call('/api/orders', 61, 20, { query_params: ['page'] }),
    call('/api/orders/:id', 1_500, 20, { journey_step: 2 }),
    call('/api/orders', 2_500, 20, { journey_step: 3, query_params: ['page'] }),
  ]);
  const profile = analyzeTrace(calm);
  assert.deepEqual(profile.findings, []);
  assert.equal(profile.observed_only, true);
  assert.deepEqual(profile.caveats[0], STRICT_MODE_CAVEAT);
  assert.match(STRICT_MODE_CAVEAT.text, /StrictMode.*production build/);
  const markdown = renderPerfProfileMarkdown(profile);
  assert.match(markdown, /\*\*Observed only\.\*\*/);
  assert.match(markdown, /None of the rules matched\./);
  assert.ok(markdown.includes(STRICT_MODE_CAVEAT.text));
  assert.deepEqual(analyzeTrace(calm), profile, 'the same trace always gives the same profile');
});

test('the inventory counts by route, check item and path template', () => {
  const tagged = { attribution: 'attributed', item_id: A, attribution_basis: 'expect' } as const;
  const profile = analyzeTrace(traceWith([
    ...Array.from({ length: 20 }, (_, index) => call('/api/orders/:id', index * 2_000, index + 1, { ...tagged, journey_step: index })),
    call('/api/orders/:id', 50_000, 500, { status: 500, status_class: '5xx' }),
    call('/logo.png', 0, 5, { resource_type: 'image', transfer_bytes: null }),
  ]));
  const [plain, item] = profile.inventory;
  assert.deepEqual([profile.inventory.length, plain!.item_id, plain!.status_classes, item!.item_id, item!.count], [2, null, { '5xx': 1 }, A, 20]);
  assert.deepEqual(item!.duration_ms, { min: 1, p95: 19, max: 20 });
  assert.deepEqual(profile.attribution, { attributed: 20, unattributed: 2, by_item: { [A]: 20 } });
  assert.deepEqual([profile.totals.requests, profile.totals.unknown_sizes, profile.totals.transfer_bytes], [22, 1, 21 * 250]);
  assert.deepEqual(profile.assets, [{ resource_type: 'image', count: 1, transfer_bytes: 0 }]);
});

// ---------------------------------------------------------------- the gate before a file

const TOKEN = 'a3f9c1d27b6e4805a3f9c1d27b6e4805';
const rawRequest = (more: Partial<RawRequest> = {}): RawRequest => ({
  method: 'GET', origin: 'http://127.0.0.1:3200', path: '/api/orders', query_params: [], resource: 1, resource_type: 'fetch', navigation: false, page_route: '/orders',
  visit: 1, outcome: 'answered', status: 200, started_at: 1_000, ended_at: 1_020, request_content_type: null, response_content_type: 'application/json',
  request_body_bytes: 0, response_body_bytes: 10, transfer_bytes: 100, request_header_names: [], redirected: false, ...more,
});
const rawVisit = { visit: 1, outcome: 'page', status: 200, shown_route: '/orders', tried_to_leave: false, started_at: 1_000, ended_at: 2_000 };
const rawRun = (request: Partial<RawRequest> = {}, more: object = {}): unknown =>
  ({ started_at: 1_000, ended_at: 2_000, visits: [rawVisit], requests: [rawRequest(request)], omitted: 0, time_limit_reached: false, ...more });
const saved = (request: Partial<RawRequest>): TraceRequest =>
  traceRequests(readRouteRun(rawRun(request), 1).requests, {
    startedAt: 1_000, webUrl: 'http://127.0.0.1:3200', apiUrl: 'http://127.0.0.1:3200/api', routeOf: (item) => item.page_route, stepOf: () => 1, attributionOf: () => UNATTRIBUTED,
  })[0]!;

test('the host cleans every text again, even when the jailed side sent a secret', () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlLXZhbHVl'].join('.');
  const dirty: Array<Partial<RawRequest>> = [
    { path: `/api/sessions/${TOKEN}/state` }, { path: `/api/state;session=${TOKEN}` }, { path: `/api/${jwt}` }, { page_route: `/reset/${TOKEN}` },
    { query_params: [TOKEN, jwt, `token=${TOKEN}`] }, { request_header_names: [`x-${TOKEN}`, TOKEN] },
    { request_content_type: `application/${TOKEN}` }, { response_content_type: `text/html; token=${TOKEN}` }, { origin: ['http:', '', `${TOKEN}.example.test`].join('/') }, { method: TOKEN },
  ];
  for (const request of dirty) {
    const text = JSON.stringify(saved(request));
    for (const value of [TOKEN, jwt]) assert.equal(text.includes(value), false, `${JSON.stringify(request)} gave ${text}`);
  }
  assert.deepEqual(saved({ query_params: ['page', TOKEN] }).query_params, [WITHHELD, 'page'], 'a name stays, a value in its place does not');
  const kept = saved({ path: '/api/orders/42', response_content_type: 'application/json; charset=utf-8', request_header_names: ['x-csrf-token'] });
  assert.deepEqual([kept.surface, kept.path, kept.path_template, kept.response_content_type, kept.request_header_names], ['api', '/api/orders/42', '/api/orders/:id', 'application/json', ['x-csrf-token']]);
  assert.deepEqual([kept.start_ms, kept.end_ms, kept.duration_ms, kept.status_class], [0, 20, 20, '2xx']);
  assert.deepEqual([saved({ path: '/app.js' }).surface, saved({ origin: 'http://127.0.0.1:9' }).surface, saved({ origin: 'http://127.0.0.1:9' }).host], ['web', 'other', '127.0.0.1:9']);
});

test('a token in a path is withheld whatever its spelling, its length or its letters', () => {
  const secrets: Record<string, string[]> = {
    // An escaped "=" or ":" hides neither the name nor the value.
    secret1: ['/api/v/token%3Dsecret1', '/api/v/token%3dsecret1/state', '/api/v/token%253Dsecret1', '/api/v/token%25253Asecret1', '/api/v/%74oken%3Asecret1', '/api/v/token%3D/secret1'],
    MyPass99: ['/api/v/pwd%3DMyPass99', '/api/v/pwd%253AMyPass99', '/api/v/x%3Fpwd%3DMyPass99', '/api/v/pwd%3DMyPass99%'],
    // Between 12 and 19 characters.
    a1b2c3d4e5f6a7b8: ['/api/reset/a1b2c3d4e5f6a7b8', '/api/reset/a1b2c3d4e5f6a7b8/confirm', '/api/reset/a1b2c3d4%65%35f6a7b8'],
    K7mQ2xR9pL4w: ['/api/reset/K7mQ2xR9pL4w'],
    'V1StG-R8_Z5jdHi6': ['/api/reset/V1StG-R8_Z5jdHi6'],
    // Without a digit.
    AbCdEfGhIjKlMnOpQrStUv: ['/api/reset/AbCdEfGhIjKlMnOpQrStUv'],
    'QwErTyUi-OpAsDfGh_JkLz': ['/api/reset/QwErTyUi-OpAsDfGh_JkLz'],
    abcdefabcdefabcdefabcdefabcdefab: ['/api/reset/abcdefabcdefabcdefabcdefabcdefab'],
    ABCDEFABCDEFABCD: ['/api/reset/ABCDEFABCDEFABCD'],
  };
  for (const [secret, paths] of Object.entries(secrets)) {
    for (const path of paths) {
      const request = saved({ path, page_route: path });
      const text = JSON.stringify(request);
      // Also not the half of it that stood before or behind an escape.
      for (const part of [secret, secret.slice(0, 6), secret.slice(-6)]) assert.equal(text.includes(part), false, `${path} gave ${text}`);
      assert.match(request.path, /\[REDACTED:|^\/api\/v\/x$/, path);
      assert.match(request.path_template, /:id|^\/api\/v\/x$/, path);
    }
  }
  assert.equal(saved({ path: '/api/reset/a1b2c3d4e5f6a7b8/confirm' }).path, '/api/reset/[REDACTED:opaque-value]/confirm', 'the rest of the path stays');
  assert.deepEqual(saved({ query_params: ['a1b2c3d4e5f6a7b8', 'address_line_1', 'page'] }).query_params, [WITHHELD, 'address_line_1', 'page'], 'a token in the place of a name');
  assert.deepEqual(saved({ request_header_names: ['x-b3-traceid', 'x-a1b2c3d4e5f6a7b8'] }).request_header_names, [WITHHELD, 'x-b3-traceid']);
});

test('a path of words and small numbers keeps its spelling', () => {
  for (const path of [
    '/api/profile', '/orders', '/authentication-settings', '/api/authenticationSettings', '/api/getCustomerOrderHistory', '/api/exportCustomerOrdersCSV', '/Report-2024-Final',
    '/internationalization', '/api/v2/order-items', LOOKALIKE, '/app.js',
  ]) assert.deepEqual([saved({ path }).path, saved({ path }).path_template], [path, path]);
  assert.deepEqual([saved({ path: '/api/orders/42' }).path, saved({ path: '/api/orders/42' }).path_template], ['/api/orders/42', '/api/orders/:id']);
  const escaped = saved({ path: '/caf%C3%A9/a%20b/c%2Fd' });
  assert.deepEqual([escaped.path, escaped.path_template], ['/caf%C3%A9/a%20b/c%2Fd', '/café/a%20b/c%2Fd'], 'an escape alone is no secret');
});

test('anything but the exact structure is refused', () => {
  const refused: Array<[unknown, RegExp]> = [
    [null, /no object/],
    [rawRun({}, { extra: 1 }), /unknown field/],
    [rawRun({ body: 'x' } as object), /requests\[0\] has an unknown field/],
    [rawRun({ status: 99 }), /no HTTP status/],
    [rawRun({ outcome: 'fine' as never }), /outcome has an unexpected value/],
    [rawRun({ started_at: Number.NaN }), /no number/],
    [rawRun({ path: 'x'.repeat(10_001) }), /no text of at most/],
    [rawRun({ page_route: 'orders' }), /no route/],
    [rawRun({ visit: 2 }), /belongs to no visit/],
    [rawRun({}, { visits: [rawVisit, { ...rawVisit, visit: 2 }] }), /visits is no list of at most 1/],
    [rawRun({}, { requests: Array.from({ length: 5_001 }, () => rawRequest()) }), /requests is no list of at most 5000/],
    [JSON.parse('{"__proto__": {"x": 1}}'), /prototype key/],
  ];
  for (const [raw, reason] of refused) {
    assert.throws(() => readRouteRun(raw, 1), (error: Error) => error instanceof PerfProfileError && reason.test(error.message), String(reason));
  }
  const spec = { started_at: 1, ended_at: 2, tests: ['passed'], projects: 1, contexts_opened: 1, contexts_recorded: 1, contexts_unreadable: 0, write_refused: false, marks: [], requests: [], omitted: 0 };
  assert.equal(readSpecRun(spec).tests.length, 1);
  assert.throws(() => readSpecRun({ ...spec, tests: ['fine'] }), /tests has an unexpected value/);
  assert.throws(() => readSpecRun({ ...spec, marks: [mark('expect', 1, 2, [A], { inside: 5 })] }), /names no step/);
  assert.throws(() => readSpecRun({ ...spec, marks: [{ ...mark('action', 1, 2), title: 'Fill "secret"' }] }), /unknown field/);
});

// ---------------------------------------------------------------- the jail side, piece by piece

const PREFIX = 'qa-perf-test ';
const framed = (line: unknown): string => `\n${PREFIX}${JSON.stringify(line)}\n`;

/** The last line of a reporter that heard these chunks from the worker. */
async function reported(...chunks: Array<string | Buffer>): Promise<SpecRunLine> {
  process.env[LINE_PREFIX_ENV] = PREFIX;
  const reporter = new PerfReporter();
  delete process.env[LINE_PREFIX_ENV];
  for (const chunk of chunks) reporter.onStdOut(chunk);
  const { write } = process.stdout;
  let printed = '';
  process.stdout.write = ((text: string, done: () => void) => { printed += text; done(); return true; }) as typeof write;
  try {
    await reporter.onEnd({} as FullResult);
  } finally {
    process.stdout.write = write;
  }
  return JSON.parse(printed.split('\n').findLast((line) => line.startsWith(PREFIX))!.slice(PREFIX.length)) as SpecRunLine;
}

test('the reporter puts the lines of the worker together, however they arrive', async () => {
  const requests = Array.from({ length: 400 }, (_, index) => rawRequest({ path: `/api/orders/${index}`, response_content_type: 'text/plain; note=ığüş' }));
  const recorded = framed({ context: 'recorded', requests, omitted: 2, session_values: ['kırmızı-fener'] });
  const all = Buffer.from(`no line break${framed({ context: 'opened' })}${recorded}the spec prints on`);
  assert.ok(all.byteLength > 80 * 1024);
  const inPieces = (size: number): Buffer[] => Array.from({ length: Math.ceil(all.byteLength / size) }, (_, index) => all.subarray(index * size, (index + 1) * size));
  const ways: Record<string, Array<string | Buffer>> = {
    'one chunk for each write': ['no line break', framed({ context: 'opened' }), recorded, 'the spec prints on'],
    'everything in one chunk': [all.toString()],
    'pipes of 64 KiB': inPieces(64 * 1024),
    'pieces that end inside a character': inPieces(7),
  };
  for (const [name, chunks] of Object.entries(ways)) {
    const { value, session_values } = await reported(...chunks);
    assert.deepEqual([value.contexts_opened, value.contexts_recorded, value.contexts_unreadable, value.omitted], [1, 1, 0, 2], name);
    assert.deepEqual(value.requests, requests, name);
    assert.deepEqual(session_values, ['kırmızı-fener'], name);
  }
  assert.equal((await reported(framed({ context: 'opened' }).trimEnd())).value.contexts_opened, 1, 'a last line without its line break');
});

test('half a line from the worker is an unreadable context, never a crash and never a profile without its session values', async () => {
  const recorded = framed({ context: 'recorded', requests: [rawRequest()], omitted: 0, session_values: ['a'] });
  for (const broken of [recorded.slice(0, -20), `${recorded.slice(0, -20)}\n`, framed({ context: 'recorded', requests: [rawRequest()], omitted: 0 }), framed({ context: 'something else' }), framed(null)]) {
    const { value } = await reported(framed({ context: 'opened' }), broken);
    assert.deepEqual([value.contexts_opened, value.contexts_recorded, value.contexts_unreadable], [1, 0, 1], JSON.stringify(broken));
  }
  // What the spec prints is no line of the worker, also when it looks like one.
  assert.equal((await reported('{"context":"recorded"}\n', `x${PREFIX}{\n`, 'qa-perf\n')).value.contexts_unreadable, 0);
});

test('the preload takes away every file option of a context and knows the password of both proxies', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-p4a-preload-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The preload takes the Playwright of the process it is loaded into; here that is a stand-in without a browser.
  fs.mkdirSync(path.join(dir, 'node_modules', 'playwright-core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'playwright-core', 'index.js'), `
    const context = { on() {}, pages: () => [], storageState: async () => ({ cookies: [], origins: [] }), close: async () => {} };
    const newContext = async (options) => { console.log('options ' + JSON.stringify(options)); return context; };
    exports.chromium = { launch: async () => ({ newContext, close: async () => {} }) };`);
  fs.writeFileSync(path.join(dir, 'worker.js'), `
    const { chromium } = require('playwright-core');
    (async () => {
      const browser = await chromium.launch();
      await browser.newContext({ locale: 'tr-TR', acceptDownloads: true, recordHar: { path: 'all.har' }, recordVideo: { dir: 'videos' } });
      await browser.close();
      process.disconnect();
    })();`);
  const proxy = (password: string): string => ['http:', '', `job:${password}@127.0.0.1:9`].join('/');
  const run = async (env: Record<string, string>): Promise<{ options: unknown; values: string[] }> => {
    const child = fork(path.join(dir, 'worker.js'), {
      silent: true, execArgv: ['--import', pathToFileURL(path.join(ROOT, 'v2', 'perf', 'spec-attach.ts')).href],
      env: { PATH: process.env.PATH, [LINE_PREFIX_ENV]: PREFIX, TEST_WORKER_INDEX: '0', WEB_URL: 'http://127.0.0.1:3200', ...env },
    });
    let [out, err] = ['', ''];
    child.stdout!.on('data', (chunk) => { out += chunk; });
    child.stderr!.on('data', (chunk) => { err += chunk; });
    const code = await new Promise((resolve) => child.once('close', resolve));
    assert.equal(code, 0, err);
    const lines = out.split('\n');
    const recorded = lines.filter((line) => line.startsWith(PREFIX)).map((line) => JSON.parse(line.slice(PREFIX.length)) as { context: string; session_values: string[] });
    assert.deepEqual(recorded.map((line) => line.context), ['opened', 'recorded']);
    return { options: JSON.parse(lines.find((line) => line.startsWith('options '))!.slice('options '.length)), values: recorded[1]!.session_values };
  };
  const both = await run({ HTTPS_PROXY: proxy('amber%2Flantern'), HTTP_PROXY: proxy('cobalt-lantern') });
  assert.deepEqual(both.options, { locale: 'tr-TR', acceptDownloads: false });
  for (const value of ['amber/lantern', 'amber%2Flantern', 'cobalt-lantern']) assert.ok(both.values.includes(value), value);
  assert.ok((await run({ HTTPS_PROXY: 'no address', HTTP_PROXY: proxy('cobalt-lantern') })).values.includes('cobalt-lantern'));
  assert.deepEqual((await run({ HTTPS_PROXY: proxy('') })).values, []);
});

test('every value of a form field that is sent several times is known', () => {
  const values = new SessionValues();
  const listeners = new Map<string, (item: unknown) => void>();
  const context = { on: (name: string, listener: (item: unknown) => void) => listeners.set(name, listener) };
  new NetworkRecorder({ values, webUrl: 'http://127.0.0.1:3200', readBodies: true }).attach(context as unknown as BrowserContext);
  const send = (body: string): void => listeners.get('request')!({
    headers: () => ({}), url: () => 'http://127.0.0.1:3200/api/session', method: () => 'POST', postData: () => body, postDataBuffer: () => Buffer.from(body),
    resourceType: () => 'fetch', isNavigationRequest: () => false, redirectedFrom: () => null, frame: () => { throw new Error('no page yet'); },
  });
  send('token=amber-lantern&token=cobalt-lantern&note=a-plain-note&token=olive-lantern');
  send('{"password":["pearl-lantern","coral-lantern"]}');
  assert.deepEqual(values.list().sort(), ['amber-lantern', 'cobalt-lantern', 'coral-lantern', 'olive-lantern', 'pearl-lantern']);
});

/** Every entry below a folder, with what changes when somebody writes there. Of the folder itself only the names count. */
function snapshot(dir: string): string[] {
  return (fs.readdirSync(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    const { mode, mtimeMs } = fs.lstatSync(file);
    const holds = entry.isSymbolicLink() ? fs.readlinkSync(file) : entry.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : '';
    return [`${file} ${mode} ${mtimeMs} ${holds}`, ...(entry.isDirectory() ? snapshot(file) : [])];
  });
}

test('a guest worker can write nowhere but in its private folder', async (t) => {
  const space = newWorkspace(t, 'http://127.0.0.1:9');
  const worker = path.join(space.root, 'worker.mjs');
  fs.writeFileSync(worker, `
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    const attempt = (dir) => {
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'note.txt'), 'x'); return 'written'; } catch (error) { return 'refused'; }
    };
    console.log(JSON.stringify({ ok: true, value: [...JSON.parse(process.env.PLACES), os.tmpdir()].map(attempt) }));`);
  const places = ['results', '.mock-state', 'e2e/web/.mock-state'].map((name) => path.join(space.ws, name));
  const before = snapshot(space.ws);
  const value = await runGuestWorker({
    what: 'probe', profile: loadBuiltinTokenMartProfile(), worker, workerEnv: { PLACES: JSON.stringify(places) }, workspaceDir: space.ws, controlDir: space.controlDir,
    webUrl: 'http://127.0.0.1:9', proxy: null, timeoutMs: 30_000, tmpRoot: space.tmp,
  });
  assert.deepEqual(value, ['refused', 'refused', 'refused', 'written']);
  assert.deepEqual([snapshot(space.ws), fs.readdirSync(space.tmp)], [before, []]);
});

test('a read-only job creates nothing in the workspace, and its private folder lies where it was asked for', async (t) => {
  const space = newWorkspace(t, 'http://127.0.0.1:9');
  const print = ['-e', 'console.log(process.env.TMPDIR)'];
  const before = snapshot(space.ws);
  const readOnly = await runnerCommand(space.ws, print, {}, { controlDir: space.controlDir, readOnlyWorkspace: true, tmpRoot: space.tmp });
  assert.deepEqual([readOnly.status, path.dirname(readOnly.stdout.trim())], [0, space.tmp], readOnly.stderr);
  assert.deepEqual([snapshot(space.ws), fs.readdirSync(space.tmp)], [before, []]);

  for (const tmpRoot of [space.ws, path.join(space.ws, 'e2e'), space.controlDir]) {
    await assert.rejects(runnerCommand(space.ws, print, {}, { controlDir: space.controlDir, readOnlyWorkspace: true, tmpRoot }), /private folder would be inside the workspace or its control folder/);
    // Without a named control folder the usual one counts.
    await assert.rejects(runnerCommand(space.ws, print, {}, { readOnlyWorkspace: true, tmpRoot }), /private folder would be inside/);
  }
  assert.deepEqual(snapshot(space.ws), before, 'a refused job leaves no link to the modules behind');

  await runnerCommand(space.ws, print, {}, { controlDir: space.controlDir });
  assert.ok(['results', 'e2e/web/.mock-state'].every((name) => fs.existsSync(path.join(space.ws, name))), 'an ordinary run has its result folders');
});

test('a saved profile with an impossible count is unreadable, and the report shows no number of it', (t) => {
  const space = newWorkspace(t, 'http://127.0.0.1:9');
  const profile = analyzeTrace(traceWith([call('/api/orders', 0)]));
  fs.mkdirSync(space.perfDir);
  const write = (name: string, totals: object): void =>
    fs.writeFileSync(path.join(space.perfDir, `${name}.profile.json`), JSON.stringify({ ...profile, totals: { ...profile.totals, ...totals } }));
  write('good', {});
  write('negative-bytes', { transfer_bytes: -1 });
  write('negative-calls', { requests: -3 });
  write('zero', { requests: 0, transfer_bytes: 0 });
  const summary = inspectPerfProfiles(space.ws)!;
  assert.deepEqual(summary.unreadable.sort(), ['negative-bytes.profile.json', 'negative-calls.profile.json']);
  assert.deepEqual(summary.journeys.map((row) => [row.requests, row.transfer_bytes]), [[1, 250], [0, 0]]);
});

// ---------------------------------------------------------------- standalone: a list of routes

test('a guest profile opens the routes, finds each pattern and gives no call a check item', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  const routes = [...Object.keys(PATTERN_PAGES), '/old-orders', '/away', '/price-list', '/orders-001.1.a', '/leaving'];
  const before = snapshot(space.ws);
  const result = await perfProfile({ workspaceDir: space.ws, routes, maxRoutes: routes.length, maxDurationMs: 40_000, tmpRoot: space.tmp });
  assert.deepEqual(snapshot(space.ws), before);
  const trace = traceOf(space, result);
  const found = Object.fromEntries(routes.map((route, index) => [route, kinds(result.profile.findings.filter((item) => item.journey_step === index + 1))]));
  assert.deepEqual(found, {
    '/twice': ['duplicate_call'], '/chain': ['waterfall'], '/poll': ['polling'], '/heavy': ['large_payload'], '/fanout': ['n_plus_one'], '/calm': [],
    '/old-orders': [], '/away': [], '/price-list': [], '/orders-001.1.a': [], '/leaving': [],
  });
  assert.deepEqual([trace.mode, trace.actor, trace.spec, trace.checks, trace.observed_only], ['standalone', 'guest', null, [], true]);
  for (const request of trace.requests) {
    assert.deepEqual([request.attribution, request.item_id, request.attribution_basis, request.observed_only], ['unattributed', null, null, true], request.path);
  }
  assert.ok(trace.requests.some((request) => request.path.includes('orders-001.1.a')), 'an address that is spelled like a check item');
  assert.deepEqual(result.profile.attribution, { attributed: 0, unattributed: trace.requests.length, by_item: {} });

  assert.deepEqual(trace.visits.slice(5).map((visit) => [visit.route, visit.outcome, visit.status, visit.shown_route]), [
    ['/calm', 'page', 200, '/calm'], ['/old-orders', 'page', 200, '/calm'], ['/away', 'left_app', 302, null], ['/price-list', 'not_html', 200, null],
    ['/orders-001.1.a', 'page', 404, '/orders-001.1.a'], ['/leaving', 'page', 200, '/leaving'],
  ]);
  assert.deepEqual(trace.visits.filter((visit) => visit.tried_to_leave).map((visit) => visit.route), ['/leaving'], 'a page that opens another page by itself is stopped');
  assert.deepEqual(trace.requests.filter((request) => request.path === '/orders/7').map((request) => [request.status_class, request.navigation, request.status]), [['blocked', true, null]]);
  assert.equal(desk.requests.includes('GET /orders/7'), false);
  const callsOf = (visit: number): unknown[] => trace.requests.filter((request) => request.journey_step === visit).map((request) => [request.path, request.status]);
  assert.deepEqual([callsOf(8), callsOf(9)], [[['/away', 302]], [['/price-list', 200]]], 'a route that shows no page still has its call');
  const redirected = trace.requests.find((request) => request.path === '/old-orders')!;
  assert.deepEqual([redirected.status, redirected.status_class, redirected.navigation], [301, '3xx', true]);
  assert.match(trace.warnings.join('\n'), /led out of the application .*: \/away/);
  const heavy = trace.requests.find((request) => request.path === '/api/export')!;
  assert.deepEqual([heavy.surface, heavy.status, heavy.response_content_type], ['api', 200, 'application/json']);
  assert.equal(heavy.response_body_bytes, JSON.stringify({ rows: 'x'.repeat(600 * 1024) }).length);
  assert.equal(trace.requests.find((request) => request.path === '/api/profile')!.response_body_bytes, '{"ok":true}'.length, 'a short answer without a declared length');
  assert.ok(heavy.duration_ms! >= 20 && heavy.transfer_bytes! > heavy.response_body_bytes!);
  assert.deepEqual([...new Set(desk.requests.map((request) => request.split(' ')[0]))], ['GET']);

  assert.deepEqual(fs.readdirSync(space.perfDir).sort(), ['routes-guest.profile.json', 'routes-guest.profile.md', 'routes-guest.trace.json']);
  assert.deepEqual(readJson(path.join(space.controlDir, result.files.profile)), result.profile);
  const markdown = fs.readFileSync(path.join(space.controlDir, result.files.markdown), 'utf8');
  assert.ok(markdown.includes(STRICT_MODE_CAVEAT.text) && markdown.includes('**Observed only.**'));
  assert.deepEqual(filesWith(space.root, desk.issued), [], 'an application hands out cookies to a guest too');
  assert.deepEqual(fs.readdirSync(space.tmp), [], 'the private folder is gone');
});

test('a signed-in profile records the page as the actor sees it and saves no secret, also not for a moment', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp });
  const secrets = (): string[] => [USER, SECRET, ...desk.issued];
  const before = snapshot(space.ws);
  let result: PerfProfileResult | undefined;
  const leaks = await leaksDuring(space.root, secrets, async () => {
    result = await perfProfile({ workspaceDir: space.ws, actor: 'viewer', maxDurationMs: 8_000 });
  });
  assert.deepEqual(snapshot(space.ws), before);
  const trace = traceOf(space, result!);
  assert.deepEqual([trace.journey, trace.actor, trace.visits.map((visit) => [visit.route, visit.outcome, visit.shown_route])], ['routes-viewer', 'viewer', [['/orders', 'page', '/orders']]]);
  const seen = trace.requests.map((request) => `${request.method} ${request.path_template}`);
  assert.deepEqual(seen, [
    'GET /orders', 'GET /api/orders', 'GET /api/orders/:id', 'GET /api/orders/:id', 'GET /api/orders/:id', 'GET /api/sessions/:id/state', `GET ${LOOKALIKE}`, 'POST /api/audit',
  ], 'neither the sign-in nor the proof of the session is part of the journey');
  const list = trace.requests[1]!;
  assert.deepEqual([list.query_params, list.request_header_names], [['access_token', 'page'], ['authorization', 'x-api-key', 'x-csrf-token']], 'names only');
  assert.deepEqual(trace.requests[5]!.query_params, [WITHHELD], 'a token in the place of a name');
  assert.ok(trace.requests.every((request) => request.attribution === 'unattributed' && request.item_id === null));

  const write = trace.requests.at(-1)!;
  assert.deepEqual([write.status_class, write.status, write.end_ms !== null], ['blocked', null, true]);
  assert.deepEqual(desk.requests.filter((request) => !request.startsWith('GET ')), ['POST /api/token'], 'the page sent a write, and only the sign-in arrived');
  assert.match(JSON.stringify(result!.profile.caveats), /1 call\(s\) were refused by the capture/);

  assert.ok(desk.issued.length > 5 && leaks.looks >= 10 && leaks.seen > 3, JSON.stringify(leaks));
  assert.deepEqual(leaks.hits, [], 'no file held a secret while the profile ran');
  assert.deepEqual(filesWith(space.root, secrets()), []);
  assert.equal(filesWith(space.root, [LOOKALIKE]).length > 0, true, 'the search itself finds what is there');
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

test('a refused sign-in or a lost session is an error, never a profile of the guest page', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, { QA_TEST_CRED_VIEWER_USER: USER, QA_TEST_CRED_VIEWER_SECRET: 'Lantern-Wrong-78' });
  const profileIt = (): Promise<PerfProfileResult> => perfProfile({ workspaceDir: space.ws, actor: 'viewer', maxDurationMs: 4_000, tmpRoot: space.tmp });
  const refusal = (reason: RegExp) => (error: Error): boolean =>
    error instanceof PerfProfileError && reason.test(error.message) && ![USER, SECRET, 'Lantern-Wrong-78', ...desk.issued].some((value) => error.message.includes(value));
  await assert.rejects(profileIt(), refusal(/signed-in capture as "viewer" failed: .*sign-in/));
  assert.equal(desk.requests.includes('GET /orders'), false);

  process.env.QA_TEST_CRED_VIEWER_SECRET = SECRET; // `setEnv` above restores it.
  // The proof loads the list once, the visit once more: then the session ends.
  desk.endSessionsAfter = 2;
  await assert.rejects(profileIt(), refusal(/signed-in capture as "viewer" failed: .*sign-in route \/login again/));
  assert.equal(fs.existsSync(space.perfDir), false, 'nothing was saved');
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

// ---------------------------------------------------------------- spec-attached

const ORDERS_SPEC = `
test('orders', async ({ page }) => {
  await signIn(page);
  await page.goto('/orders');
  await expect(page.locator('#out'), 'orders-001.1.a the orders are shown').toHaveText('shown 3');
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('#out'), 'orders-001.2.a the list is refreshed').toHaveText('refreshed');
  await test.step('orders-001.3.a an order is saved', async () => {
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#out')).toHaveText('saved');
  });
  await page.evaluate(() => fetch('/api/late'));
  console.log('a line the spec prints');
});`;
const WITH_SUPPORT = "import { signIn } from './support';";

test('a spec runs unmodified, its calls get the check items that wait for them, and no secret is saved', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp });
  const spec = writeSpec(space, 'orders-001', ORDERS_SPEC, WITH_SUPPORT);
  const before = snapshot(space.ws);
  const secrets = (): string[] => [USER, SECRET, ...desk.issued];
  let result: PerfProfileResult | undefined;
  const leaks = await leaksDuring(space.root, secrets, async () => {
    result = await perfProfile({ workspaceDir: space.ws, caseId: 'orders-001' });
  });
  const trace = traceOf(space, result!);
  assert.deepEqual([trace.journey, trace.mode, trace.spec, trace.complete, trace.warnings], [
    'spec-orders-001', 'spec-attached', { path: spec, case_id: 'orders-001', outcome: 'passed' }, true, [],
  ]);
  const owned = (id: string | null): string[] => trace.requests.filter((request) => request.item_id === id).map((request) => `${request.method} ${request.path_template}`);
  assert.deepEqual(owned('orders-001.2.a'), ['GET /api/orders'], 'a call 120 ms after the click, while the check waits');
  assert.deepEqual(owned('orders-001.3.a'), ['POST /api/orders', 'GET /api/orders/:id'], 'inside a tagged step');
  const first = owned('orders-001.1.a');
  assert.deepEqual([first.slice(0, 5), first.at(-1)], [
    ['GET /orders', 'GET /api/orders', 'GET /api/orders/:id', 'GET /api/orders/:id', 'GET /api/orders/:id'], 'POST /api/audit',
  ], 'from the navigation before the check to its end');
  const others = owned(null);
  assert.ok(others.includes('GET /login') && others.includes('POST /api/token') && others.at(-1) === 'GET /api/late', others.join(', '));
  for (const request of trace.requests) {
    assert.equal(request.attribution, request.item_id === null ? 'unattributed' : 'attributed');
    assert.equal(request.observed_only, true);
  }
  assert.equal(trace.requests.filter((request) => request.path.includes('orders-001.1.a')).every((request) => request.item_id !== 'orders-001.2.a'), true);
  assert.deepEqual(trace.checks.map((check) => [check.item_id, check.kind]), [['orders-001.1.a', 'expect'], ['orders-001.2.a', 'expect'], ['orders-001.3.a', 'step']]);
  for (const check of trace.checks) assert.ok(check.window_start_ms <= check.start_ms && check.start_ms <= check.end_ms);
  const refresh = trace.requests.find((request) => request.item_id === 'orders-001.2.a')!;
  assert.ok(refresh.start_ms > trace.checks[1]!.window_start_ms + 100 && refresh.in_flight === 0 && refresh.status === 200);
  assert.deepEqual([result!.profile.attribution.by_item['orders-001.3.a'], result!.profile.journey.actor], [2, 'as-the-spec-signs-in']);

  assert.deepEqual(snapshot(space.ws), before);
  assert.ok(desk.issued.length > 5 && leaks.looks >= 10 && leaks.seen > 3, JSON.stringify(leaks));
  assert.deepEqual(leaks.hits, [], 'no archive, trace or other file held a secret while the spec ran');
  assert.deepEqual(filesWith(space.root, secrets()), []);
  assert.doesNotMatch(JSON.stringify(trace), /Bearer|a line the spec prints|Refresh|the orders are shown/, 'no title and no output of the spec');
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

test('check items follow the saved case, and a failing spec is a profile with a warning, not an error', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, NO_CREDENTIALS);
  fs.mkdirSync(path.join(space.ws, 'work', 'cases'), { recursive: true });
  fs.writeFileSync(path.join(space.ws, 'work', 'cases', 'orders.json'), JSON.stringify({ area: 'orders', cases: [{ id: 'orders-002', steps: [{ items: [{ id: 'orders-002.1.a' }] }] }] }));
  writeSpec(space, 'orders-002', `
test.use({ actionTimeout: 1000 });
test('calm', async ({ page }) => {
  await page.goto('/calm');
  await expect(page.getByRole('heading'), 'orders-002.1.a the page is open').toHaveText('calm');
  await page.goto('/twice');
  await expect(page.getByRole('heading'), 'orders-002.9.z an item nobody planned').toHaveText('twice');
  await page.goto('/heavy');
  await expect(page.getByRole('heading'), 'orders-002.1.a').toHaveText('not this', { timeout: 300 });
});`);
  const result = await perfProfile({ workspaceDir: space.ws, spec: 'e2e/web/orders-002.spec.ts', largePayloadBytes: 1_000, tmpRoot: space.tmp });
  const trace = traceOf(space, result);
  assert.deepEqual([trace.actor, trace.spec!.outcome, trace.complete], ['guest', 'not_passed', false]);
  assert.match(trace.warnings.join('\n'), /did not pass[\s\S]*1 check item id\(s\) in the spec are no item of case orders-002/);
  assert.deepEqual(Object.keys(result.profile.attribution.by_item), ['orders-002.1.a']);
  assert.ok(trace.requests.filter((request) => request.route === '/twice').every((request) => request.item_id === null));
  assert.ok(kinds(result.profile.findings).includes('large_payload'), 'the given threshold is used');
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

test('a spec that reads the environment, or gives nothing to watch, is refused', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, { ...CREDENTIALS });
  const refuses = async (caseId: string, body: string, reason: RegExp, imports = ''): Promise<void> => {
    writeSpec(space, caseId, body, imports);
    await assert.rejects(perfProfile({ workspaceDir: space.ws, caseId, tmpRoot: space.tmp }), (error: Error) =>
      error instanceof PerfProfileError && reason.test(error.message) && !error.message.includes(SECRET), String(reason));
  };
  await refuses('orders-010', "test('x', async ({ page }) => { await page.goto('/calm?u=' + process.env.QA_ACTOR_VIEWER_SECRET); });", /spec refused before execution: line \d+ credential-env/);
  await refuses('orders-011', "test('x', async () => { fs.readFileSync('/etc/hosts'); });", /spec refused before execution/, "import fs from 'node:fs';");
  assert.deepEqual(desk.requests, [], 'neither of them ran');
  await refuses('orders-012', "test('x', async () => { expect(1, 'orders-012.1.a').toBe(1); });", /opened no Chromium page/);
  await refuses('orders-013', "test.skip('x', async ({ page }) => { await page.goto('/calm'); });", /no test of e2e\/web\/orders-013\.spec\.ts ran/);
  await refuses('orders-014', "test('x', async ({ page }) => { await page.goto('/calm') ;", /no test of e2e\/web\/orders-014\.spec\.ts ran: .*SyntaxError/);
  assert.equal(fs.existsSync(space.perfDir), false);
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

test('a spec that asks Playwright for a trace, an archive or a storage state is refused before such a file exists', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp });
  const visit = "await signIn(page); await page.goto('/orders'); await page.getByText('shown 3').waitFor();";
  const specs: Record<string, string> = {
    'orders-030': `test.use({ trace: 'on', video: 'on' });\ntest('x', async ({ page }) => { ${visit} });`,
    'orders-031': `test('x', async ({ page, context }) => { ${visit} await context.tracing.start({ snapshots: true }); await page.reload(); await context.tracing.stop(); });`,
    'orders-032': `test('x', async ({ page, context }, info) => { await context.routeFromHAR(info.outputPath('all.har'), { update: true }); ${visit} });`,
    'orders-033': `test('x', async ({ page, context }) => { ${visit} await context.storageState({ path: 'results/state.json' }); });`,
  };
  for (const [caseId, body] of Object.entries(specs)) writeSpec(space, caseId, body, WITH_SUPPORT);
  // Before the first run: neither the host nor the jail makes a folder, a file or a change in the workspace.
  const before = snapshot(space.ws);
  const leaks = await leaksDuring(space.root, () => [USER, SECRET, ...desk.issued], async () => {
    for (const caseId of Object.keys(specs)) {
      await assert.rejects(perfProfile({ workspaceDir: space.ws, caseId }), (error: Error) =>
        error instanceof PerfProfileError && /writes a file .* a profile run may not/.test(error.message), caseId);
      assert.deepEqual(snapshot(space.ws), before, caseId);
    }
  });
  assert.ok(desk.issued.length > 5, 'at least one of them was signed in when it tried');
  assert.deepEqual(leaks.hits, [], JSON.stringify(leaks));
  assert.deepEqual([fs.existsSync(space.perfDir), fs.readdirSync(space.tmp)], [false, []]);
});

test('a window that closes itself, or whose storage cannot be read, ends without a profile and without its secret', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, NO_CREDENTIALS);
  const profileOf = (caseId: string, body: string): Promise<PerfProfileResult> => {
    writeSpec(space, caseId, `test('x', async ({ page, context }) => {
  await page.goto('/calm');
  const opening = page.waitForEvent('popup');
  ${body}
});`);
    return perfProfile({ workspaceDir: space.ws, caseId, tmpRoot: space.tmp });
  };
  const open = (route: string): string => `await page.evaluate(() => { window.open('${route}'); });\n  const popup = await opening;`;
  const specs: Record<string, string> = {
    'orders-040': `${open('/note-and-close')}\n  if (!popup.isClosed()) await popup.waitForEvent('close');`,
    'orders-041': `${open('/note')}
  await popup.waitForLoadState('networkidle');
  const { newCDPSession } = context;
  context.newCDPSession = async () => { throw new Error('no session'); };
  await popup.close();
  context.newCDPSession = newCDPSession;`,
  };
  const leaks = await leaksDuring(space.root, () => [NOTE_KEY], async () => {
    for (const [caseId, body] of Object.entries(specs)) {
      desk.requests.length = 0;
      await assert.rejects(profileOf(caseId, body), (error: Error) =>
        error instanceof PerfProfileError && /the storage of a page could not be read/.test(error.message) && !error.message.includes(NOTE_KEY), caseId);
      assert.ok(desk.requests.includes(`GET /api/notes/${NOTE_KEY}`), 'the window did send its token');
      assert.equal(fs.existsSync(space.perfDir), false, 'nothing was saved');
    }
  });
  assert.deepEqual([leaks.hits, filesWith(space.root, [NOTE_KEY]), fs.readdirSync(space.tmp)], [[], [], []], JSON.stringify(leaks));

  // The same window, closed by the spec: its storage is read first, and its token is replaced.
  const result = await profileOf('orders-042', `${open('/note')}\n  await popup.waitForLoadState('networkidle');\n  await popup.close();`);
  const note = traceOf(space, result).requests.filter((request) => request.path.startsWith('/api/notes/'));
  assert.deepEqual([note.length, note[0]!.status, result.profile.journey.complete], [1, 200, true]);
  assert.deepEqual(filesWith(space.root, [NOTE_KEY]), []);
});

test('a long journey of a spec that prints without line breaks keeps every call', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, NO_CREDENTIALS);
  // Only the helper of the owner may use `process`.
  fs.appendFileSync(path.join(space.ws, 'e2e', 'web', 'support.ts'), "export const print = (text: string): void => void process.stdout.write(text);\n");
  const line = 'one-line-of-an-order-with-a-long-address/'.repeat(6);
  writeSpec(space, 'orders-050', `
test('many', async ({ page }) => {
  print('no line break');
  await page.goto('/calm');
  for (let start = 0; start < 260; start += 20) {
    print('.');
    await page.evaluate(([from, line]) => Promise.all(Array.from({ length: 20 }, (_, index) => fetch('/api/orders/' + (Number(from) + index) + '/' + line))), [start, '${line}']);
  }
  await expect(page.getByRole('heading'), 'orders-050.1.a the page is still open').toHaveText('calm');
  print('still no line break');
});
test('one more page', async ({ page }) => { print('x'); await page.goto('/twice'); await page.waitForLoadState('networkidle'); print('y'); });`, "import { print } from './support';");
  const result = await perfProfile({ workspaceDir: space.ws, caseId: 'orders-050', tmpRoot: space.tmp });
  const trace = traceOf(space, result);
  assert.deepEqual([trace.complete, trace.omitted_requests, trace.warnings], [true, 0, []]);
  const numbers = trace.requests.flatMap((request) => /^\/api\/orders\/(\d+)\/one-line/.exec(request.path)?.[1] ?? []).map(Number);
  assert.deepEqual(numbers.sort((a, b) => a - b), Array.from({ length: 260 }, (_, index) => index));
  assert.ok(numbers.length * line.length > 60 * 1024);
  assert.equal(trace.requests.filter((request) => request.path === '/api/profile').length, 3, 'one of the first test and two of the second');
});

test('a download of a spec is never written, also when the spec asks for it, and the private folder is the one that was named', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  // The temporary folder of the system does not exist here: every private folder must come from `tmpRoot`.
  setEnv(t, { ...NO_CREDENTIALS, TMPDIR: path.join(space.root, 'nowhere') });
  writeSpec(space, 'orders-060', `
test.use({ acceptDownloads: true });
test('download', async ({ page }) => {
  await page.goto('/calm');
  const started = page.waitForEvent('download');
  await page.evaluate(() => { location.href = '/statement'; });
  await (await started).failure();
  await page.waitForTimeout(300);
});`);
  const before = snapshot(space.ws);
  let result: PerfProfileResult | undefined;
  const leaks = await leaksDuring(space.root, () => desk.issued, async () => {
    result = await perfProfile({ workspaceDir: space.ws, caseId: 'orders-060', tmpRoot: space.tmp });
  });
  assert.ok(desk.issued.length > 0 && desk.requests.includes('GET /statement'));
  assert.ok(leaks.looks > 10 && leaks.seen > 3, JSON.stringify(leaks));
  assert.deepEqual(leaks.hits, [], 'the content of the download was in no file');
  assert.ok(traceOf(space, result!).requests.some((request) => request.path === '/statement'));
  assert.deepEqual([snapshot(space.ws), fs.readdirSync(space.tmp)], [before, []], 'a run that passes changes nothing either');
});

test('a remote target needs the flag and the allowlist, and its spec has no way around the proxy', async (t) => {
  const desk = await startDesk(t);
  const remote = ['https:', '', 'staging.example.test'].join('/');
  const space = newWorkspace(t, desk.url, (raw) => {
    raw.surfaces.api = { base_url: desk.url, enabled: false };
    raw.target.allow_hosts = ['127.0.0.1', 'staging.example.test'];
  });
  writeSpec(space, 'orders-020', `
test('remote', async ({ page }) => {
  await page.goto('/orders').catch(() => {});
  await page.goto('${['https:', '', 'elsewhere.example.test'].join('/')}/').catch(() => {});
});`);
  const run = (more: Partial<PerfProfileOptions>): Promise<PerfProfileResult> => perfProfile({ workspaceDir: space.ws, caseId: 'orders-020', tmpRoot: space.tmp, ...more });
  await assert.rejects(run({ webUrl: remote }), /must be a loopback host/);
  await assert.rejects(run({ webUrl: ['https:', '', 'other.example.test'].join('/'), allowRemoteTarget: true }), /not listed in target\.allow_hosts/);
  await assert.rejects(run({ webUrl: remote.replace('https', 'http'), allowRemoteTarget: true }), /non-loopback http target .* is always refused/);
  assert.equal(fs.existsSync(path.join(space.controlDir, 'egress.jsonl')), false);

  const trace = traceOf(space, await run({ webUrl: remote, allowRemoteTarget: true }));
  assert.deepEqual([...new Set(trace.requests.map((request) => `${request.surface} ${request.host} ${request.status_class}`))], ['web null failed', 'other elsewhere.example.test failed']);
  const audit = fs.readFileSync(path.join(space.controlDir, 'egress.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { job: string; host: string; allowed: boolean });
  assert.ok(audit.every((entry) => entry.job === 'perf-profile'));
  assert.deepEqual(audit.filter((entry) => entry.host === 'elsewhere.example.test').map((entry) => entry.allowed).includes(true), false);
  assert.ok(audit.some((entry) => entry.host === 'elsewhere.example.test') && audit.some((entry) => entry.host === 'staging.example.test'));
});

// ---------------------------------------------------------------- the command line

test('perf-profile exits 0 with a saved profile and 3 for everything that is refused', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  setEnv(t, { ...NO_CREDENTIALS, TMPDIR: space.tmp });
  writeSpec(space, 'orders-001', "test('x', async ({ page }) => { await page.goto('/calm'); });");
  writeSpec(space, 'orders-002', "test('x', async ({ page }) => { await page.goto('/calm'); });");
  fs.copyFileSync(path.join(space.ws, 'e2e/web/orders-002.spec.ts'), path.join(space.ws, 'e2e/web/orders-002-again.spec.ts'));
  const [linkedWs, linkedOut] = [path.join(space.root, 'linked-ws'), path.join(space.root, 'linked.md')];
  fs.symlinkSync(space.ws, linkedWs);
  fs.symlinkSync(path.join(space.root, 'target.md'), linkedOut);
  const remote = ['https:', '', 'staging.example.test'].join('/');
  const withCredentials = desk.url.replace('//', '//user:pass@');
  // A copy in the control folder could replace a record of the run, whatever way leads there.
  const linkedControl = path.join(space.root, 'linked-control');
  fs.symlinkSync(space.controlDir, linkedControl);
  const outside: Array<[string, string]> = [
    [path.join(space.ws, 'report.md'), 'workspace'], [path.join(space.ws, 'e2e', 'report.md'), 'workspace'], [path.join(linkedWs, 'report.md'), 'workspace'],
    [path.join(space.controlDir, 'report.md'), 'control folder'], [path.join(space.controlDir, '..', path.basename(space.controlDir), 'report.md'), 'control folder'],
    [path.join(linkedControl, 'report.md'), 'control folder'],
  ];
  const [otherCaseWs, otherCaseControl] = ['WS', 'WS.control'].map((name) => path.join(space.root, name)) as [string, string];
  if (fs.existsSync(otherCaseWs)) outside.push([path.join(otherCaseWs, 'report.md'), 'workspace'], [path.join(otherCaseControl, 'report.md'), 'control folder']);
  const controlBefore = snapshot(space.controlDir);
  const refused: Array<[string[], RegExp]> = [
    [['--case', 'orders-001', '--route', '/calm'], /cannot be combined/],
    [['--case', 'orders-001', '--spec', 'e2e/web/orders-001.spec.ts'], /cannot be combined/],
    [['--case', 'orders-001', '--case', 'orders-002'], /--case may only be specified once/],
    [['--case', 'orders-404'], /no spec of the workspace has the case id "orders-404"/],
    [['--case', 'orders-002'], /2 specs have the case id "orders-002"; name one with --spec/],
    [['--case', 'orders-001', '--max-routes', '3'], /--max-routes belongs to --route/],
    [['--spec', '../outside.spec.ts'], /--spec must be the workspace path/],
    [['--route', '/calm', '--actor', 'viewer'], /environment variable QA_TEST_CRED_VIEWER_USER is not set/],
    [['--case', 'orders-001', '--actor', 'viewer'], /environment variable QA_TEST_CRED_VIEWER_USER is not set/],
    [['--case', 'orders-001', '--actor', 'constructor'], /unknown actor "constructor"/],
    [['--route', '/calm', '--actor', 'nobody'], /unknown actor "nobody"/],
    [['--route', 'calm'], /must be an app-relative path/],
    [['--route', '/../etc'], /must not contain/],
    [['--route', '/logout'], /--route \/logout is refused: its address names an action/],
    [['--route', '/calm', '--route', '/twice', '--max-routes', '1'], /2 routes are more than --max-routes allows \(1\)/],
    [['--max-routes', '0'], /--max-routes must be a whole number from 1 to 50/],
    [['--max-duration-ms', '1e3'], /--max-duration-ms must be a whole number/],
    [['--max-duration-ms', '999'], /from 1000 to 300000/],
    [['--large-payload-bytes', '0'], /--large-payload-bytes must be a whole number from 1/],
    [['--web-url', remote], /must be a loopback host/],
    [['--web-url', remote, '--allow-remote-target'], /not listed in target\.allow_hosts/],
    [['--api-url', remote], /requires --allow-remote-target/],
    [['--api-url', withCredentials], /--api-url must not carry credentials/],
    [['--out', path.join(space.root, 'report.txt')], /--out must name a \.md file/],
    ...outside.map(([out, folder]): [string[], RegExp] => [
      ['--out', out], new RegExp(`--out must be outside the ${folder} \\(the profile is always saved in ${space.controlDir.replace(/[.\\]/g, '\\$&')}/perf/\\)`),
    ]),
    [['--out', linkedOut], /must not be a symlink/],
    [['--unknown'], /Unknown option/],
  ];
  for (const [flags, reason] of refused) {
    const { code, err } = await cli(['perf-profile', '--workspace', space.ws, ...flags]);
    assert.equal(code, EXIT_CODES.INFRA_OR_PAUSED, flags.join(' '));
    assert.match(err, reason, flags.join(' '));
  }
  assert.deepEqual(snapshot(space.controlDir), controlBefore, 'a refused command writes nothing');
  assert.equal((await cli(['perf-profile'])).code, 3);
  assert.match((await cli(['perf-profile', '--workspace', linkedWs])).err, /symlink|real directory/);
  assert.equal((await cli(['perf-profile', '--workspace', linkedWs])).code, 3);
  assert.equal((await cli(['perf-profile', '--workspace', path.join(space.root, 'nowhere')])).code, 3);

  // A planted folder in the control folder is refused before the browser starts.
  const elsewhere = path.join(space.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, space.perfDir);
  const planted = await cli(['perf-profile', '--workspace', space.ws, '--route', '/calm']);
  assert.deepEqual([planted.code, fs.readdirSync(elsewhere)], [3, []]);
  assert.match(planted.err, /perf in the control folder must be a real directory/);
  fs.unlinkSync(space.perfDir);
  const control = `${space.controlDir}-moved`;
  fs.renameSync(space.controlDir, control);
  fs.symlinkSync(control, space.controlDir);
  assert.equal((await cli(['perf-profile', '--workspace', space.ws, '--route', '/calm'])).code, 3);
  fs.unlinkSync(space.controlDir);
  fs.renameSync(control, space.controlDir);
  assert.deepEqual(desk.requests, [], 'nothing was opened so far');
  assert.equal(fs.existsSync(space.perfDir), false);

  const out = path.join(space.root, 'report.md');
  const done = await cli(['perf-profile', '--workspace', space.ws, '--route', '/twice', '--max-duration-ms', '3000', '--out', out]);
  assert.equal(done.code, 0, done.err);
  assert.match(done.out, /performance profile routes-guest \(standalone, as guest\)[\s\S]*duplicate_call: the same GET \/api\/profile[\s\S]*StrictMode[\s\S]*observed only/);
  assert.equal(fs.readFileSync(out, 'utf8'), fs.readFileSync(path.join(space.perfDir, 'routes-guest.profile.md'), 'utf8'));
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

test('the command passes every flag on, prints JSON, and is exit 3 when the application is not there', async (t) => {
  const space = newWorkspace(t, 'http://127.0.0.1:9');
  const asked: PerfProfileOptions[] = [];
  const result: PerfProfileResult = { version: 1, observed_only: true, files: { trace: 'a', profile: 'b', markdown: 'c' }, profile: analyzeTrace(traceWith([])) };
  const { code, out } = await cli([
    'perf-profile', '--workspace', 'w', '--route', '/a', '--route', '/b', '--web-url', 'u', '--api-url', 'v', '--actor', 'x', '--max-routes', '2',
    '--max-duration-ms', '5000', '--large-payload-bytes', '9', '--allow-remote-target', '--out', 'o.md', '--json',
  ], { perfProfile: async (opts) => (asked.push(opts), result) });
  assert.deepEqual([code, JSON.parse(out)], [0, JSON.parse(JSON.stringify(result))]);
  assert.deepEqual(asked, [{
    workspaceDir: 'w', caseId: undefined, spec: undefined, routes: ['/a', '/b'], webUrl: 'u', apiUrl: 'v', actor: 'x', maxRoutes: 2, maxDurationMs: 5_000, largePayloadBytes: 9,
    allowRemoteTarget: true, out: 'o.md',
  }]);

  // The installed command, as a process of its own.
  const command = promisify(execFile)(process.execPath, [path.join(ROOT, 'v2', 'cli.ts'), 'perf-profile', '--workspace', space.ws, '--route', '/', '--max-duration-ms', '2000']);
  await assert.rejects(command, (error: Error & { code: number; stderr: string }) => error.code === 3 && /v2 error: no route of http:\/\/127\.0\.0\.1:9 answered/.test(error.stderr));
  assert.equal(fs.existsSync(space.perfDir), false);
});

test('a bench workspace can be profiled by route only', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-p4a-bench-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  await assert.rejects(perfProfile({ workspaceDir: ws, caseId: 'orders-001' }), /need a project workspace \(init --project\)/);
});

// ---------------------------------------------------------------- the run report

const SPEC_REL = 'e2e/web/suppliers-001-save.spec.ts';
const RULE_ID = 'PRD P3-R1';

/** One green pipeline run with fake roles; its single case is verified against the PRD. */
async function greenRun(space: Workspace): Promise<EngineOutcome> {
  const { statements } = readJson<{ statements: Array<{ id: string; text: string }> }>(path.join(space.ws, 'inputs', 'statement-inventory.json'));
  const textOf = (id: string): string => statements.find((statement) => statement.id === id)!.text;
  const area = {
    schema_version: 3, area: 'suppliers',
    statement_parts: [
      { statement_id: 'PRD P3', parts: [{ part_id: 'p-1', text: textOf('PRD P3'), kind: 'testable', rule_ids: [RULE_ID] }] },
      { statement_id: 'SUP-1 P1', parts: [{ part_id: 'p-2', text: textOf('SUP-1 P1'), kind: 'informational', reason: 'Points at the flow the PRD states.' }] },
    ],
    rules: [{
      rule_id: RULE_ID, source: 'PRD P3', condition: 'a buyer saves a new supplier', expected: 'the supplier appears in the list', rule_kind: 'plain',
      design_exempt: { reason: 'One path with one stated outcome; no limit, class or state to partition.' },
    }],
    cases: [{
      id: 'suppliers-001', title: 'A saved supplier appears in the list', type: 'regression', suite: 'regression', group: 'suppliers-01', tickets: ['SUP-1'], status: 'ready',
      covers_rules: [RULE_ID], can_fail_rationale: 'A supplier that is not stored never appears in the list.',
      steps: [
        { kind: 'setup', action: 'Open the suppliers page', sources: ['PRD P3'], route: '/suppliers', items: [{ id: 'suppliers-001.1.a', kind: 'setup', text: 'the suppliers page is open', sources: ['PRD P3'] }] },
        {
          kind: 'check', action: 'Add the supplier Acme and press "Save supplier"', expected: 'Acme is in the list', sources: ['PRD P3'],
          ui_targets: [{ role: 'button', name: 'Save supplier', route: '/suppliers' }],
          items: [{ id: 'suppliers-001.2.a', kind: 'expectation', text: 'the list shows Acme', sources: ['PRD P3'], expected_kind: 'literal', expected_value: 'Acme' }],
        },
      ],
    }],
    clarifications: [],
  };
  const reply = (role: string, model: string): unknown => {
    switch (role) {
      case 'watcher':
        return { date: '2026-12-24', tickets: ['SUP-1', 'SUP-2'].map((key) => ({ key, group: 'touches-existing', summary: 's', next_step: 'n' })), chat: [], quoted_instructions: [] };
      case 'strategist':
        return {
          groups: [{ id: 'suppliers-01', area: 'suppliers', title: 'Suppliers', inputs: ['PRD P3', 'SUP-1'], test_types: ['regression', 'smoke'], why: 'main flow' }],
          excluded: [{ input: 'SUP-2', why: 'no stated behavior yet' }],
        };
      case 'analyst':
        return area;
      case 'automation-web':
        fs.writeFileSync(path.join(space.ws, SPEC_REL), [
          '// case: suppliers-001', '// tickets: [SUP-1]', '// name: a saved supplier appears in the list', '// tags: [regression]',
          "import { test, expect } from '@playwright/test';",
          "test('a saved supplier appears in the list', async ({ page }) => {",
          "  await page.goto('/suppliers');",
          "  await expect(page.getByRole('heading', { name: 'Suppliers' }), 'suppliers-001.1.a').toBeVisible();",
          "  await page.getByRole('button', { name: 'Save supplier' }).click();",
          "  await expect(page.getByRole('list'), 'suppliers-001.2.a').toContainText('Acme');",
          '});', '',
        ].join('\n'));
        return { kind: 'web', area: 'suppliers', specs: [{ case_id: 'suppliers-001', spec_path: SPEC_REL, state: 'verified', run_id: 'run-1', evidence: 'passed', checked_rules: [RULE_ID] }] };
      case 'auditor':
        return { auditor_model: model, verdict: 'agree', disagreements: [], summary: 'no findings', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 } };
      default:
        throw new Error(`unexpected role ${role}`);
    }
  };
  const fake = new FakeAdapter((req) => {
    const parsed = reply(req.role.id, req.model);
    const output = path.join(req.workspaceDir, req.outputPath);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(parsed));
    return { status: 'ok', parsed, rawOutput: '', usage: EMPTY_USAGE('fake'), toolTrace: [], denials: [], provider: 'fake', model: 'fake' };
  });
  const outcome = await runPipeline({
    workspaceDir: space.ws, adapters: { opencode: fake, fake } as AdapterRegistry, autoAcceptStrategy: true, maxReruns: 0,
    suiteExecutor: async () => [{ caseId: 'suppliers-001', ok: true }],
  });
  assert.equal(outcome.status, 'completed', outcome.message);
  return outcome;
}

test('a profile changes no count, no exit code and no inbox; the report shows it apart', async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url, (raw) => {
    raw.surfaces.api = { base_url: desk.url, enabled: false };
    raw.target.routes = ['/', '/suppliers'];
    delete raw.harness.support_module;
  });
  setEnv(t, NO_CREDENTIALS);
  const outcome = await greenRun(space);
  const now = (): unknown => ({
    counts: onboardingSummary(space.ws),
    exits: [false, true].map((hardGate) => resolvePipelineExitCode(outcome, { workspaceDir: space.ws, hardGate }).code),
    inbox: JSON.stringify(loadInbox(space.controlDir)),
  });
  const before = now();
  assert.equal(onboardingSummary(space.ws).verified_against_requirement, 1);
  assert.equal('performance' in buildRunReport(space.ws), false, 'without a profile the report is the one it was');

  // The spec of the verified case fails against this application. That is a fact of the profile only.
  const profiled = await perfProfile({ workspaceDir: space.ws, routes: ['/twice'], maxDurationMs: 3_000, tmpRoot: space.tmp });
  assert.deepEqual(kinds(profiled.profile.findings), ['duplicate_call']);
  assert.equal((await perfProfile({ workspaceDir: space.ws, caseId: 'suppliers-001', tmpRoot: space.tmp })).profile.journey.spec!.outcome, 'not_passed');
  assert.deepEqual(now(), before);
  const report = buildRunReport(space.ws);
  assert.deepEqual(report.onboarding, (before as { counts: unknown }).counts);
  assert.deepEqual(report.performance!.journeys.map((row) => [row.journey, row.mode, row.actor, row.findings]), [
    ['routes-guest', 'standalone', 'guest', { duplicate_call: 1 }], ['spec-suppliers-001', 'spec-attached', 'guest', {}],
  ]);
  const markdown = renderRunReportMarkdown(report);
  assert.match(markdown, /## Performance profiles \(observed only, not coverage\)[\s\S]*\| routes-guest \| standalone \| guest \| \d+ \| .* \| duplicate_call: 1 \|/);
  assert.match(markdown, /\| Verified against a requirement \| 1 \|/);
  assert.doesNotMatch(markdown, /\/api\/profile|\/twice/, 'numbers only');

  // A profile nobody can read is named, and still changes nothing.
  fs.writeFileSync(path.join(space.perfDir, 'broken.profile.json'), '{"kind":"perf-profile","version":1,"observed_only":false}');
  fs.symlinkSync(path.join(space.perfDir, 'routes-guest.profile.json'), path.join(space.perfDir, 'linked.profile.json'));
  const second = buildRunReport(space.ws);
  assert.deepEqual([second.performance!.unreadable, second.performance!.journeys.length], [['broken.profile.json'], 2]);
  assert.deepEqual(now(), before);
});
