// Phase 4b of docs/adr/startup-onboarding-roadmap.md: from a saved trace to a
// checked k6 script. `$0`: no model is called. The refusals, the plan and the
// comparison run everywhere. The replays use the real k6 against an application
// on 127.0.0.1 that checks every value it gets, so a script that sends a wrong
// one is answered with an error. They are skipped where k6 is not installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { Worker } from 'node:worker_threads';
import YAML from 'yaml';
import { ROOT } from '../../control/lib.ts';
import { main, type CliDeps } from '../cli.ts';
import { EXIT_CODES } from '../exit-codes.ts';
import { loadInbox } from '../inbox.ts';
import { resolveActorEnv, secretForms } from '../orchestrator/actor-env.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { readCorrelations, type RuleContext } from '../perf/correlations.ts';
import { compareReplay, type Replay } from '../perf/fidelity.ts';
import { findK6, replayOnce, type ReplayResult } from '../perf/k6-runner.ts';
import { perfProfile } from '../perf/profile.ts';
import { traceRequests } from '../perf/redact-trace.ts';
import { groupWaves } from '../perf/replay-plan.ts';
import { inspectPerfProfiles } from '../perf/store.ts';
import { perfSynth, type PerfSynthOptions, type PerfSynthResult } from '../perf/synth.ts';
import {
  API_ORIGIN_ENV,
  PerfSynthError,
  UNATTRIBUTED,
  WEB_ORIGIN_ENV,
  type ExpectedWave,
  type FidelityDifference,
  type FidelityDimension,
  type PerfScriptMeta,
  type PerfTrace,
  type RawRequest,
  type ReplayFact,
  type TraceRequest,
} from '../perf/types.ts';
import { loadEffectiveProfile } from '../profile.ts';
import { onboardingSummary } from '../report.ts';

type After = { after: (fn: () => void | Promise<void>) => void };

const K6 = ((): string | null => {
  try {
    return findK6();
  } catch {
    return null;
  }
})();
const REAL_K6 = { skip: K6 === null ? 'k6 is not installed' : false };

// ---------------------------------------------------------------- the application

const USER = 'member@example.test';
const SECRET = "Harbor & 'Slate' 41";
const CREDENTIALS = { QA_TEST_CRED_MEMBER_USER: USER, QA_TEST_CRED_MEMBER_SECRET: SECRET };
/** The environment of the command: nothing of this computer, so that a test sees what is used. */
const ENV: NodeJS.ProcessEnv = { ...CREDENTIALS, PATH: process.env.PATH };

type Arrived = { method: string; path: string; query: Record<string, string>; from: number; to: number };
type Desk = {
  url: string;
  requests: Arrived[];
  /** Every token, cookie and key it handed out. */
  issued: string[];
  /** Answer this path with this status instead. */
  broken: Map<string, number>;
};

const issueKey = (desk: Desk): string => {
  const value = crypto.randomBytes(16).toString('hex');
  desk.issued.push(value);
  return value;
};

/** Reads the token that the capture stored, and makes the same calls as `checkout()` below without the writes. */
const DESK_PAGE = (build: string): string => `<!doctype html><html><head><title>Desk</title><meta name="build" content="${build}"></head>
  <body><div data-testid="app-shell">Order Desk</div><button id="buy">Buy</button><p id="out"></p><script>
  const out = document.getElementById('out');
  const build = document.querySelector('meta[name=build]').content;
  const headers = { authorization: 'Bearer ' + localStorage.getItem('desk.access') };
  const read = (url, init) => fetch(url, init).then((answer) => answer.json());
  (async () => {
    const [list, me] = await Promise.all([read('/api/orders?page=1&build=' + build, { headers }), read('/api/profile', { headers })]);
    const cart = await read('/api/carts/' + list.cart, { headers: { ...headers, 'x-csrf-token': me.csrf } });
    out.textContent = 'cart ' + cart.items;
    document.getElementById('buy').onclick = async () => {
      const init = { method: 'POST', headers: { ...headers, 'x-csrf-token': me.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ item: list.items[0].id, quantity: 2 }) };
      const { id } = await read('/api/orders', init);
      await read('/api/orders/' + id, { headers });
      out.textContent = 'bought';
    };
  })();</script></body></html>`;

const LOGIN_PAGE = `<!doctype html><html><head><title>Sign in</title></head><body><h1>Welcome back</h1>
  <form><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form><script>
  document.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    const [email, password] = ['email', 'password'].map((name) => document.querySelector('[name=' + name + ']').value);
    const answer = await fetch('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    localStorage.setItem('desk.access', (await answer.json()).data.access);
    location.href = '/desk';
  };</script></body></html>`;

async function startDesk(t: After): Promise<Desk> {
  const desk: Desk = { url: '', requests: [], issued: [], broken: new Map() };
  const [sessions, carts, visits, tokens, builds] = Array.from({ length: 5 }, () => new Set<string>());
  const issueInto = (known: Set<string>): string => {
    const value = issueKey(desk);
    known.add(value);
    return value;
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const arrived: Arrived = { method: req.method!, path: url.pathname, query: Object.fromEntries(url.searchParams), from: performance.now(), to: 0 };
    desk.requests.push(arrived);
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (status: number, type: string, text: string, headers: http.OutgoingHttpHeaders = {}): void => {
      setTimeout(() => {
        arrived.to = performance.now();
        res.writeHead(desk.broken.get(url.pathname) ?? status, { 'content-type': type, ...headers }).end(text);
      }, 60);
    };
    const json = (status: number, value: unknown, headers: http.OutgoingHttpHeaders = {}): void => send(status, 'application/json', JSON.stringify(value), headers);
    const cookie = (name: string): string => new RegExp(`(?:^|; )${name}=([0-9a-f]+)`).exec(req.headers.cookie ?? '')?.[1] ?? '';
    const isJson = req.headers['content-type'] === 'application/json';

    if (url.pathname === '/login') return send(200, 'text/html', LOGIN_PAGE);
    if (url.pathname === '/desk') {
      if (!sessions.has(cookie('desk_sid'))) return void res.writeHead(302, { location: '/login' }).end();
      return send(200, 'text/html', DESK_PAGE(issueInto(builds)), { 'set-cookie': `desk_visit=${issueInto(visits)}; Path=/` });
    }
    if (url.pathname === '/api/session') {
      const given = isJson ? (JSON.parse(body) as { email: string; password: string }) : { email: '', password: '' };
      if (req.method !== 'POST' || given.email !== USER || given.password !== SECRET || req.headers.origin !== desk.url) return json(401, { error: `no account ${given.email} with ${given.password}` });
      const access = issueInto(sessions);
      return json(200, { data: { access } }, { 'set-cookie': `desk_sid=${access}; Path=/; HttpOnly` });
    }
    if (url.pathname === '/plain') return send(200, 'text/html', '<!doctype html><title>Plain</title><h1>Plain</h1>');
    if (!url.pathname.startsWith('/api/')) return send(404, 'text/html', '<h1>Not found</h1>');
    // From here on every value must be the right one.
    if (!sessions.has(/^Bearer ([0-9a-f]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '')) return json(401, { error: 'no session' });
    const hasToken = tokens.has(String(req.headers['x-csrf-token'] ?? ''));
    if (url.pathname === '/api/profile') {
      const csrf = issueInto(tokens);
      return json(200, { csrf }, { 'X-Csrf-Token': csrf });
    }
    if (url.pathname === '/api/orders' && req.method === 'GET') {
      if (url.searchParams.get('page') !== '1' || !builds.has(url.searchParams.get('build') ?? '')) return json(400, { error: 'no such page' });
      return json(200, { items: [{ id: 7 }, { id: 8 }], cart: issueInto(carts) });
    }
    if (url.pathname === '/api/orders') {
      const order = isJson ? (JSON.parse(body) as { item: unknown; quantity: unknown }) : { item: null, quantity: null };
      if (!hasToken) return json(403, { error: 'no csrf token' });
      return order.item === 7 && order.quantity === 2 ? json(201, { id: 9001 }, { location: '/api/orders/9001' }) : json(422, { error: 'item must be a number' });
    }
    if (url.pathname.startsWith('/api/carts/')) return hasToken && carts.has(url.pathname.slice('/api/carts/'.length)) ? json(200, { items: 1 }) : json(404, { error: 'no such cart' });
    if (url.pathname === '/api/orders/9001') return json(200, { id: 9001 });
    if (url.pathname === '/api/visits') return visits.has(url.searchParams.get('visit') ?? '') ? json(200, { ok: true }) : json(400, { error: 'no such visit' });
    return json(404, { error: 'nothing here' });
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
type Workspace = { root: string; ws: string; controlDir: string; tmp: string; perfDir: string; scripts: string };

const SUPPORT = `import type { Page } from '@playwright/test';
export async function signIn(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(process.env.QA_ACTOR_MEMBER_USER ?? '');
  await page.getByLabel('Password').fill(process.env.QA_ACTOR_MEMBER_SECRET ?? '');
  await page.getByRole('button', { name: 'Sign in' }).click();
}
`;

/** An address nobody listens on: enough for everything that is refused or only compiled. */
const NOWHERE = 'http://127.0.0.1:9';

function newWorkspace(t: After, url = NOWHERE, change: (raw: Record<string, any>) => void = () => {}): Workspace {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-p4b-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.cpSync(FIXTURE, project, { recursive: true });
  const raw = YAML.parse(fs.readFileSync(path.join(FIXTURE, 'qa-project.yaml'), 'utf8')) as Record<string, any>;
  raw.surfaces.web.base_url = url;
  raw.surfaces.api = { base_url: `${url}/api`, enabled: true };
  raw.target.routes = ['/desk'];
  raw.actors = { member: { user_env: 'QA_TEST_CRED_MEMBER_USER', secret_env: 'QA_TEST_CRED_MEMBER_SECRET', role: 'member' }, visitor: { role: 'visitor' } };
  raw.auth = {
    mode: 'api-json',
    login_path: '/login',
    signed_in_marker: { testid: 'app-shell' },
    request: { surface: 'api', path: '/session', user_field: 'email', secret_field: 'password' },
    token: { response_field: 'data.access', store: 'local-storage', key: 'desk.access' },
  };
  raw.harness.support_module = 'support.ts';
  change(raw);
  fs.writeFileSync(path.join(project, 'support.ts'), SUPPORT);
  fs.writeFileSync(path.join(project, 'qa-project.yaml'), YAML.stringify(raw));
  const ws = path.join(root, 'ws');
  const { controlDir } = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws, allowRemoteTarget: true });
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  const perfDir = path.join(controlDir, 'perf');
  return { root, ws, controlDir, tmp, perfDir, scripts: path.join(perfDir, 'scripts') };
}

// ---------------------------------------------------------------- traces and rules

type Call = Partial<TraceRequest> & { at?: [number, number] };

/** A trace as perf-profile saves it. Each call gets its number, its times and the count of the calls that were running. */
function traceWith(calls: Call[], more: Partial<PerfTrace> = {}): PerfTrace {
  const url = more.web_url ?? NOWHERE;
  const placed = calls.map(({ at = [0, 0], ...call }, index) => ({ call, at: at[1] > 0 ? at : ([index * 100, index * 100 + 50] as [number, number]) }));
  return {
    version: 1, kind: 'perf-trace', observed_only: true, journey: 'routes-member', mode: 'standalone', actor: 'member', web_url: url, api_url: `${url}/api`,
    spec: null, visits: [], captured_at: '2026-12-24T10:00:00.000Z', duration_ms: 5_000, complete: true, omitted_requests: 0, checks: [], warnings: [],
    requests: placed.map(({ call, at: [start, end] }, index) => ({
      seq: index + 1, method: 'GET', surface: 'api', host: null, path: '/api/profile', path_template: call.path ?? '/api/profile', query_params: [],
      resource: index + 1, resource_type: 'fetch', navigation: false, route: '/desk', journey_step: 1, status: 200, status_class: '2xx',
      start_ms: start, end_ms: end, duration_ms: end - start, in_flight: placed.slice(0, index).filter((other) => other.at[1] > start).length,
      request_content_type: null, response_content_type: 'application/json', request_body_bytes: 0, response_body_bytes: 100, transfer_bytes: 300,
      request_header_names: [], redirected: false, observed_only: true, ...UNATTRIBUTED, ...call,
    }) as TraceRequest),
    ...more,
  };
}

const guest = (calls: Call[], more: Partial<PerfTrace> = {}): PerfTrace => traceWith(calls, { journey: 'routes-guest', actor: 'guest', ...more });

const DOCUMENT: Call = { surface: 'web', path: '/desk', resource_type: 'document', navigation: true, response_content_type: 'text/html' };
const HIDDEN = '[REDACTED:opaque-value]';

/** One visit with everything a trace leaves open: a hidden path, query values, headers of the application and a body. */
const checkout = (url: string): PerfTrace => traceWith([
  { ...DOCUMENT, at: [0, 60] },
  { surface: 'web', path: '/assets/desk.js', resource_type: 'script', at: [62, 70] },
  { path: '/api/orders', query_params: ['build', 'page'], request_header_names: ['authorization'], at: [100, 170] },
  { path: '/api/profile', request_header_names: ['authorization'], at: [101, 165] },
  { path: '/api/visits', query_params: ['visit'], request_header_names: ['authorization'], at: [102, 168] },
  { path: `/api/carts/${HIDDEN}`, path_template: '/api/carts/:id', request_header_names: ['authorization', 'x-csrf-token'], at: [200, 260] },
  {
    method: 'POST', path: '/api/orders', request_header_names: ['authorization', 'content-type', 'x-csrf-token'], request_content_type: 'application/json',
    request_body_bytes: 23, status: 201, at: [300, 360],
  },
  { path: '/api/orders/9001', path_template: '/api/orders/:id', request_header_names: ['authorization'], at: [400, 460] },
  { path: '/api/legacy', request_header_names: ['authorization'], status: 404, status_class: '4xx', at: [500, 560] },
  { method: 'POST', path: '/api/audit', status: null, status_class: 'blocked', request_body_bytes: 9, at: [600, 601] },
  { surface: 'other', host: 'metrics.example.test', path: '/collect', at: [610, 640] },
], { web_url: url });

type Rules = { extractions?: unknown[]; bindings?: unknown[]; auth?: unknown; journey?: unknown };
const rulesFile = (rules: Rules): Record<string, unknown> => ({ version: 1, kind: 'perf-correlations', ...rules });

const EXTRACTIONS = [
  { var: 'build', from_path_template: '/desk', method: 'GET', source: 'regex', pattern: '<meta name="build" content="([^"]+)">' },
  { var: 'visit', from_seq: 1, source: 'cookie', name: 'desk_visit' },
  { var: 'cart', from_seq: 3, source: 'json', path: 'cart' },
  { var: 'item', from_seq: 3, source: 'json', path: 'items[0].id' },
  { var: 'csrf', from_path_template: '/api/profile', method: 'GET', source: 'header', name: 'x-csrf-token' },
  { var: 'order', from_seq: 7, source: 'header', name: 'Location', pattern: '/orders/(\\d+)$' },
];
const BINDINGS = [
  { to_surface: 'api', in: 'header', name: 'authorization', template: 'Bearer {{auth_token}}' },
  { to_surface: 'api', in: 'header', name: 'x-csrf-token', var: 'csrf' },
  { to_seq: 3, in: 'query', name: 'page', value: 1 },
  { to_seq: 3, in: 'query', name: 'build', var: 'build' },
  { to_seq: 5, in: 'query', name: 'visit', var: 'visit' },
  { to_path_template: '/api/carts/:id', method: 'GET', in: 'path', segment: 3, var: 'cart' },
  { to_seq: 7, in: 'body', json: { item: '{{item}}', quantity: 2 } },
  { to_seq: 8, in: 'path', segment: 3, var: 'order' },
];
const RULES: Rules = { extractions: EXTRACTIONS, bindings: BINDINGS };

function save(space: Workspace, trace: PerfTrace | string, rules?: Rules): void {
  fs.mkdirSync(space.perfDir, { recursive: true });
  const journey = typeof trace === 'string' ? 'routes-member' : trace.journey;
  fs.writeFileSync(path.join(space.perfDir, `${journey}.trace.json`), typeof trace === 'string' ? trace : `${JSON.stringify(trace, null, 2)}\n`);
  if (rules !== undefined) fs.writeFileSync(path.join(space.perfDir, 'perf-correlations.json'), JSON.stringify(rulesFile(rules)));
}

const synth = (space: Workspace, more: Partial<PerfSynthOptions> = {}): Promise<PerfSynthResult> =>
  perfSynth({ workspaceDir: space.ws, journey: 'routes-member', env: ENV, tmpRoot: space.tmp, ...more });
const scriptOf = (space: Workspace, result: PerfSynthResult): string => fs.readFileSync(path.join(space.controlDir, result.files.script), 'utf8');
const savedMeta = (space: Workspace, result: PerfSynthResult): PerfScriptMeta => JSON.parse(fs.readFileSync(path.join(space.controlDir, result.files.meta), 'utf8')) as PerfScriptMeta;
const sha256 = (bytes: string | Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

async function refusal(work: Promise<unknown>): Promise<PerfSynthError> {
  const error = await work.then(() => null, (caught: unknown) => caught);
  assert.ok(error instanceof PerfSynthError, `expected a refusal, got ${error}`);
  return error;
}

/** Every regular file below a folder that holds one of the values, in any form a file can hold it. */
function filesWith(dir: string, values: readonly string[]): string[] {
  const forms = [...new Set(values.flatMap(secretForms))];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => forms.some((form) => fs.readFileSync(file).toString('latin1').includes(form)));
}

/** Reads every file below a folder again and again while `work` runs, and returns those that ever held a value. */
async function leaksDuring(dir: string, values: () => readonly string[], work: () => Promise<unknown>): Promise<{ hits: string[]; seen: string[] }> {
  const watcher = new Worker(`
    const fs = require('node:fs'), path = require('node:path');
    const { parentPort, workerData } = require('node:worker_threads');
    let values = []; const hits = new Set(); const seen = new Set();
    parentPort.on('message', (message) => {
      if (message !== 'stop') { values = message; return; }
      parentPort.postMessage({ hits: [...hits], seen: [...seen] }); clearInterval(timer);
    });
    const timer = setInterval(() => {
      let entries = [];
      try { entries = fs.readdirSync(workerData, { recursive: true, withFileTypes: true }); } catch {}
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        try {
          const text = fs.readFileSync(file).toString('latin1');
          seen.add(entry.name);
          if (values.some((value) => text.includes(value))) hits.add(file);
        } catch {}
      }
    }, 10);
  `, { eval: true, workerData: dir });
  const feed = setInterval(() => watcher.postMessage(values().flatMap(secretForms)), 10);
  try {
    await work();
    const result = new Promise<{ hits: string[]; seen: string[] }>((resolve) => watcher.once('message', resolve));
    watcher.postMessage(values().flatMap(secretForms));
    watcher.postMessage('stop');
    return await result;
  } finally {
    clearInterval(feed);
    await watcher.terminate();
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

// ---------------------------------------------------------------- a value without a rule

test('every value a trace leaves open stops the compiler until a rule supplies it', async (t) => {
  const space = newWorkspace(t);
  const cases: Array<[string, PerfTrace, string[]]> = [
    ['a hidden path', guest([{ path: `/api/carts/${HIDDEN}/items`, path_template: '/api/carts/:id/items' }]), ['segment 3 of its path was hidden and has no binding']],
    ['a part of a segment', guest([{ path: `/api/carts/c-${HIDDEN}`, path_template: '/api/carts/:id' }]), ['segment 3 of its path was hidden and has no binding']],
    ['a withheld path', guest([{ path: '/[withheld]', path_template: '/[withheld]' }]), ['its path is not known to the end, so no rule can complete it']],
    ['a withheld path with another template', guest([{ path: '/[withheld]', path_template: '/:id' }]), ['its path is not known to the end, so no rule can complete it']],
    ['a path that was cut', guest([{ path: `/${'a/'.repeat(148)}...`, path_template: '/a' }]), ['its path is not known to the end, so no rule can complete it']],
    ['a query value', guest([{ query_params: ['page', 'sort'] }]), ['query parameter "page" has no binding', 'query parameter "sort" has no binding']],
    ['a withheld name', guest([{ query_params: ['[withheld]'] }]), ['the name of a query parameter was withheld, so no rule can name it']],
    ['headers', guest([{ request_header_names: ['authorization', 'x-api-key', 'x-csrf-token', '[withheld]'] }]), [
      'header "authorization" has no binding', 'header "x-api-key" has no binding', 'header "x-csrf-token" has no binding', 'the name of a header was withheld, so no rule can name it',
    ]],
    ['a body', guest([{ method: 'POST', request_body_bytes: 31, request_content_type: 'application/json', request_header_names: ['content-type'] }]), ['its body (31 bytes, application/json) has no binding']],
    ['a body of one byte in a GET', guest([{ request_body_bytes: 1 }]), ['its body (1 bytes) has no binding']],
    ['a file', guest([{ method: 'POST', request_body_bytes: 900, request_content_type: 'multipart/form-data' }]), ['its body has several parts (multipart), which is not supported']],
    ['an unknown method', guest([{ method: 'OTHER' }]), ['its method is not known']],
  ];
  for (const [name, trace, problems] of cases) {
    save(space, trace);
    const error = await refusal(synth(space, { journey: 'routes-guest' }));
    assert.deepEqual(error.unresolved.map(({ problem }) => problem), problems, name);
    assert.ok(error.unresolved.every(({ seq, call }) => seq === 1 && call === `${trace.requests[0]!.method} ${trace.requests[0]!.path_template}`), name);
  }
  // Nothing was written, and `--verify` does not get as far as looking for k6.
  save(space, checkout(NOWHERE));
  assert.equal((await refusal(synth(space, { verify: true, env: { ...ENV, QA_K6_BIN: '/nowhere/k6' } }))).unresolved.length, 14);
  assert.equal(fs.existsSync(space.scripts), false);

  // Harmless headers need no rule, and a file without a value to fill compiles.
  save(space, guest([{ request_header_names: ['content-type'] }, { path: '/api/orders/42', path_template: '/api/orders/:id' }]));
  const { meta } = await synth(space, { journey: 'routes-guest' });
  assert.deepEqual(meta.required_env_vars, ['QA_PERF_API_ORIGIN', 'QA_PERF_WEB_ORIGIN']);
});

test('a path that was withheld whole stops the compiler only where the call would be sent', async (t) => {
  const space = newWorkspace(t);
  // The path that the recorder keeps of an address over 2,000 characters, as Phase 4a saves it.
  const raw: RawRequest = {
    method: 'GET', origin: 'https:', path: '/[withheld]', query_params: [], resource: 1, resource_type: 'fetch', navigation: false, page_route: '/desk', visit: 1, outcome: 'answered', status: 200,
    started_at: 0, ended_at: 1, request_content_type: null, response_content_type: null, request_body_bytes: 0, response_body_bytes: null, transfer_bytes: null, request_header_names: [], redirected: false,
  };
  const [saved] = traceRequests([raw], { startedAt: 0, webUrl: NOWHERE, apiUrl: null, routeOf: () => null, stepOf: () => 1, attributionOf: () => UNATTRIBUTED });
  const withheld: Call = { path: saved!.path, path_template: saved!.path_template };
  assert.deepEqual(withheld, { path: '/[withheld]', path_template: '/[withheld]' });

  // No rule completes it, neither by its number nor by its template.
  for (const path_template of ['/[withheld]', '/:id']) {
    for (const to of [{ to_seq: 1 }, { to_path_template: path_template, method: 'GET' }]) {
      save(space, guest([{ ...withheld, path_template }]), { bindings: [{ ...to, in: 'path', segment: 1, value: 'desk' }] });
      const error = await refusal(synth(space, { journey: 'routes-guest' }));
      assert.deepEqual(error.unresolved.map(({ problem }) => problem), ['its path is not known to the end, so no rule can complete it'], JSON.stringify([path_template, to]));
    }
  }
  assert.equal(fs.existsSync(space.scripts), false);

  // A call that is left out anyway does not make the whole trace unreadable.
  save(space, guest([DOCUMENT, { ...withheld, surface: 'other', host: 'metrics.example.test' }, { ...withheld, surface: 'web', resource_type: 'image' }]), {});
  const { meta } = await synth(space, { journey: 'routes-guest' });
  assert.deepEqual(meta.excluded_calls, { other_host: 1, static_asset: 1 });
  assert.deepEqual(meta.expected_waves.flatMap((wave) => wave.calls).map((call) => call.path_template), ['/desk']);
});

test('each missing rule is named on the command line with exit 3, and one rule less is enough', async (t) => {
  const space = newWorkspace(t);
  setEnv(t, CREDENTIALS);
  const command = ['perf-synth', '--workspace', space.ws, '--journey', 'routes-member'];
  // The last rule is for a path that was recorded in full, so the script does not need it.
  for (const left of BINDINGS.slice(0, -1).keys()) {
    save(space, checkout(NOWHERE), { extractions: EXTRACTIONS, bindings: BINDINGS.filter((_, index) => index !== left) });
    const { code, out, err } = await cli(command);
    assert.deepEqual([code, out], [EXIT_CODES.INFRA_OR_PAUSED, ''], JSON.stringify(BINDINGS[left]));
    assert.match(err, /v2 error: \d+ value\(s\) of the journey have no usable rule, so no script was written\n- call \d, (?:GET|POST) \/api\//, JSON.stringify(BINDINGS[left]));
    assert.equal(fs.existsSync(space.scripts), false);
  }
  save(space, checkout(NOWHERE), { extractions: EXTRACTIONS, bindings: BINDINGS.slice(0, -1) });
  const optional = await cli(command);
  assert.equal(optional.code, EXIT_CODES.GREEN, optional.err);
  assert.match(optional.out, /warning: variables that nothing uses: order/);
});

test('a variable must come from an earlier wave', async (t) => {
  const space = newWorkspace(t);
  const parallel = guest([
    { path: '/api/a', at: [0, 50] }, { path: '/api/b', at: [10, 60] }, { path: '/api/c', query_params: ['q'], at: [20, 70] }, { path: '/api/d', at: [100, 120] },
  ]);
  const problemWith = async (extraction: object | null): Promise<string[]> => {
    save(space, parallel, { extractions: extraction === null ? [] : [{ var: 'x', source: 'json', path: 'id', ...extraction }], bindings: [{ to_seq: 3, in: 'query', name: 'q', var: 'x' }] });
    return (await refusal(synth(space, { journey: 'routes-guest' }))).unresolved.map(({ seq, problem }) => `${seq}: ${problem}`);
  };
  assert.deepEqual(await problemWith(null), ['3: no extraction sets variable "x"']);
  assert.deepEqual(await problemWith({ from_seq: 1 }), ['3: variable "x" comes from call 1, which is sent at the same time']);
  assert.deepEqual(await problemWith({ from_seq: 3 }), ['3: variable "x" comes from call 3, which is sent at the same time']);
  assert.deepEqual(await problemWith({ from_seq: 4 }), ['3: variable "x" comes from call 4, which is sent later']);
  assert.equal(fs.existsSync(space.scripts), false);
});

// ---------------------------------------------------------------- the rules file

/** Shapes of secrets, put together here so that this file holds none. */
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJl'].join('.');
const HEX = 'a3f9c1d27b6e4805'.repeat(2);

test('a rule that holds a secret instead of a rule is refused, and the message does not repeat it', async (t) => {
  const space = newWorkspace(t);
  const query = (more: object): object => ({ bindings: [{ to_seq: 1, in: 'query', name: 'q', ...more }] });
  const header = (name: string, more: object): object => ({ bindings: [{ to_seq: 1, in: 'header', name, ...more }] });
  const body = (more: object): object => ({ bindings: [{ to_seq: 1, in: 'body', ...more }] });
  const extraction = (more: object): object => ({ extractions: [{ var: 'x', from_seq: 1, ...more }] });
  const cases: Array<[Rules, string]> = [
    [query({ value: JWT }), JWT], [query({ value: HEX }), HEX], [query({ value: '5e0c1d2a-1111-2222-3333-444455556666' }), '5e0c1d2a'],
    [query({ value: 'Bearer quiet-meadow' }), 'quiet-meadow'], [query({ value: `Basic ${Buffer.from('member:meadow').toString('base64')}` }), 'bWVt'],
    [query({ value: 'password=meadow' }), 'meadow'], [query({ value: '/next?access_token=meadow&page=2' }), 'meadow'],
    [query({ value: 'desk_sid=meadow; Path=/; HttpOnly' }), 'meadow'], [query({ value: 'Set-Cookie: a=meadow' }), 'meadow'],
    [query({ value: SECRET }), SECRET], [query({ value: `for ${USER}` }), USER], [query({ value: encodeURIComponent(USER) }), 'member%40'],
    [query({ template: `${HEX.slice(0, 11)}{{x}}${HEX.slice(11)}` }), HEX.slice(11)],
    [header('authorization', { value: 'meadow' }), 'meadow'], [header('authorization', { template: 'Bearer meadow-{{x}}' }), 'meadow'],
    [header('x-api-key', { value: 'meadow' }), 'meadow'], [header('x-csrf-token', { value: 77_231 }), '77231'], [header('x-session', { template: 'meadow{{x}}' }), 'meadow'],
    [body({ json: { email: '{{x}}', password: 'meadow' } }), 'meadow'], [body({ json: { login: { secret: { value: 'meadow' } } } }), 'meadow'], [body({ json: { pin: 7_231 } }), '7231'],
    [body({ json: { tokens: ['meadow'] } }), 'meadow'], [body({ json: { [HEX]: 1 } }), HEX], [body({ form: { password: 'meadow' } }), 'meadow'],
    [body({ text: 'user={{x}}&password=meadow' }), 'meadow'], [body({ text: '{"password":"meadow"}' }), 'meadow'],
    [extraction({ source: 'json', path: `data.${HEX}` }), HEX], [extraction({ source: 'regex', pattern: `token=(${HEX})` }), HEX],
    [extraction({ source: 'cookie', name: 'desk_sid', value: 'meadow' }), 'meadow'], [extraction({ source: 'value', value: 'meadow' }), 'meadow'],
    [extraction({ source: 'header', name: 'set-cookie' }), 'meadow'], [{ [HEX]: 'meadow' } as Rules, HEX],
    [{ auth: { surface: 'api', path: '/session', user_field: 'email', secret_field: 'password', password: 'meadow' } }, 'meadow'],
    [{ auth: { surface: 'api', path: `/session/${HEX}`, user_field: 'email', secret_field: 'password' } }, HEX], [{ auth: 'meadow' }, 'meadow'],
  ];
  for (const [rules, secret] of cases) {
    save(space, guest([{ query_params: ['q'], request_body_bytes: 9 }]), rules);
    const error = await refusal(synth(space, { journey: 'routes-guest' }));
    assert.match(error.message, /^perf-correlations\.json is refused: /, JSON.stringify(rules));
    assert.ok(!error.message.includes(secret), error.message);
  }
  assert.equal(fs.existsSync(space.scripts), false);
});

const RULE_CONTEXT: RuleContext = { journey: 'routes-guest', envNames: new Map([['QA_TEST_CRED_MEMBER_USER', 'QA_ACTOR_MEMBER_USER']]), credentials: [USER, SECRET] };

/** The message with which these rules are refused, or null when they are accepted. */
function ruleProblem(rules: Rules): string | null {
  try {
    readCorrelations(rulesFile(rules), RULE_CONTEXT);
    return null;
  } catch (error) {
    assert.ok(error instanceof PerfSynthError, `expected a refusal, got ${error}`);
    return error.message;
  }
}

/** A pattern can stand in two places, and both follow the same rules. */
const patternProblems = (pattern: string): Array<string | null> => [{ source: 'regex' }, { source: 'header', name: 'location' }]
  .map((source) => ruleProblem({ extractions: [{ var: 'x', from_seq: 1, ...source, pattern }] }));

test('a pattern that holds a credential, a cookie or a token in pieces is refused, and the message does not repeat it', () => {
  const pieces = (splitter: string): string => HEX.match(/.{8}/g)!.join(splitter);
  const [credential, cookie, token, named] = [/holds a credential of a test account/, /holds what looks like a cookie/, /holds what looks like a token/, /holds a name with a secret value/];
  const cases: Array<[string, RegExp, string]> = [
    // A credential as it is, with the escapes of a pattern, in pieces, URL-encoded, and around or inside the group.
    [`${USER} (\\d+)`, credential, USER], ['member@example\\.test (\\d+)', credential, 'member'], ['member[@]example[.]test (\\d+)', credential, 'member'], ['m\\x65mber\\u0040example.test (\\d+)', credential, 'mber'],
    [`${encodeURIComponent(USER)}=(\\d+)`, credential, 'member'], ['member@(example\\.test)', credential, 'member'], [`(${SECRET})`, credential, 'Slate'], ["Harbor\\s&\\s'Slate'\\s41 (\\d+)", credential, 'Slate'],
    ['Set-Cookie: desk_sid=(\\w+)', cookie, 'desk_sid'], ['Set\\x2dCookie: desk_sid=(\\w+)', cookie, 'desk_sid'], ['desk_sid=(\\w+);\\s*Path=/', cookie, 'desk_sid'], ['desk_sid=(\\w+); HttpOnly', cookie, 'desk_sid'],
    [`${HEX} (\\d+)`, token, HEX], [`[e]${JWT.slice(1)} (\\d+)`, token, JWT.slice(1)], [`${JWT.split('').map((part) => `[${part}]`).join('')}(\\d+)`, token, '[J][h]'],
    ...['(?:)', '{1}', '{1,1}?', '\\B', '(?=)'].map((splitter): [string, RegExp, string] => [`${pieces(splitter)} (\\d+)`, token, HEX.slice(0, 8)]),
    ['a3f9c1d(?:2)7b6e480[5]a3f9c1d\\x32\\x37b6e4\\u00380[55]\\141 (\\d+)', token, 'a3f9c1d'], ['a3f9c1d27b6(e4805a3f9c1)d27b6e4805', token, 'a3f9c1d'], [`(?:x[${HEX.slice(0, 16)}]+)(\\d+)`, token, HEX.slice(0, 16)],
    ['password\\s*=\\s*meadow.*?id=(\\d+)', token, 'meadow'], ['pass(?:)wor[d]\\x3a meadow (\\d+)', token, 'meadow'], ['{"password":"meadow","id":(\\d+)', named, 'meadow'], ['id=(\\d+), "secret": "meadow"', named, 'meadow'], ['csr(?:)f[_]value: meadow (\\d+)', named, 'meadow'],
    ['("password":"meadow")', named, 'meadow'], ['"password":"meadow([a-z]+)"', named, 'meadow'], ['"password":"([a-z]?)meadow"', named, 'meadow'],
  ];
  for (const [pattern, expected, secret] of cases) {
    for (const problem of patternProblems(pattern)) {
      assert.match(problem ?? 'accepted', expected, pattern);
      assert.match(problem!, /^perf-correlations\.json is refused: extractions\[0\]\.pattern /);
      assert.ok(!problem!.includes(secret), problem!);
    }
  }
});

test('a pattern that is broken, could run without an end or hides a character is refused', () => {
  const cases: Array<[string, RegExp]> = [
    ['(a*)|\\', /is no regular expression/], ['(a', /is no regular expression/], ['(a)(b)', /exactly one capture group/], ['a+', /exactly one capture group/],
    ['(?<=a)(?:a|aa)+([0-9]+)', /can backtrack catastrophically/], ['([a-z]+)+', /can backtrack catastrophically/], ['(?:a*){2,}(b)', /can backtrack catastrophically/],
    // In JavaScript "[^]" and "[]" end there. Read in another way, they would hide what follows.
    ['[^](?:a+)+(b)[c]', /holds an empty class/], ['(b)|[](?:a+)+[c]', /holds an empty class/],
    ['a\ud800(b)', /invisible character/], ['a​(b)', /invisible character/], ['a\n(b)', /invisible character/],
  ];
  for (const [pattern, expected] of cases) for (const problem of patternProblems(pattern)) assert.match(problem ?? 'accepted', expected, JSON.stringify(pattern));
});

test('a pattern may name a secret whose value it reads', () => {
  const patterns = [
    '<input name="csrf_token" value="([^"]{16,64})">', '<meta name="csrf-token" content="([^"]+)">', '"csrfToken"\\s*:\\s*"([^"]+)"', '\\\\"token\\\\":\\\\"([^"\\\\]+)', "window\\.csrfToken = '([^']+)'",
    'csrf_token=([0-9a-f]+)&', '[?&]token=(\\w+)', '"token":"(eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]+)"', '"authorization":"Bearer ([^"]+)"', 'token=(\\w+)</script>', '"sessionId":"[^"]*","cart":"([^"]+)"',
    '[Cc]srf[_-]?[Tt]oken["\']?\\s*[:=]\\s*["\']([^"\']+)["\']', '<meta name="build" content="([^"]+)">', '/orders/(\\d+)$', 'order_(\\d+)_line_2', 'https?://[^/]+/carts/(?<cart>[0-9a-f]{32})',
    'checkout.*step2.*total (\\d+)', '([A-Za-z0-9_=~-]+)\\.js', '(?:asc|desc)-([a-z]+)', '\\[id\\]=(\\d+)',
  ];
  for (const pattern of patterns) assert.deepEqual(patternProblems(pattern), [null, null], pattern);
});

test('a line break or a tab is allowed in a body only, and a path gets no empty or dot segment', () => {
  const places: Array<[string, object]> = [['header', { to_seq: 1, in: 'header', name: 'x-note' }], ['query', { to_seq: 1, in: 'query', name: 'q' }], ['path', { to_seq: 1, in: 'path', segment: 1 }]];
  for (const [name, place] of places) {
    for (const text of ['ok\nX-Injected: evil', 'ok\tevil', 'ok\r\nX-Injected: evil', '\nevil']) {
      for (const given of [{ value: text }, { template: `${text}{{x}}` }, { template: `{{x}}${text}` }]) {
        const problem = ruleProblem({ bindings: [{ ...place, ...given }] });
        assert.match(problem ?? 'accepted', /^perf-correlations\.json is refused: bindings\[0\]\.(?:value|template) holds a control or an invisible character$/, `${name} ${JSON.stringify(given)}`);
      }
    }
  }
  const document = 'query Orders($first: Int!) {\n\torders(first: $first) { id }\n}';
  for (const body of [{ json: { query: document, lines: ['a\n{{x}}'] } }, { form: { query: document } }, { text: document }, { text: `${document}\n{{x}}` }]) {
    assert.equal(ruleProblem({ bindings: [{ to_seq: 1, in: 'body', ...body }] }), null, JSON.stringify(body));
  }
  // Only these two: a body holds no other control character, and the name of a field none at all.
  for (const body of [{ json: { a: 'b\r\nc' } }, { text: 'a\0b' }, { form: { a: '\u001b[1m' } }, { json: { 'a\nb': 1 } }, { form: { 'a\tb': 'c' } }]) {
    assert.match(ruleProblem({ bindings: [{ to_seq: 1, in: 'body', ...body }] }) ?? 'accepted', /control or an invisible character|no plain name/, JSON.stringify(body));
  }

  const segment = (more: object): Rules => ({ bindings: [{ to_seq: 1, in: 'path', segment: 1, ...more }] });
  for (const value of ['', '.', '..']) assert.match(ruleProblem(segment({ value })) ?? 'accepted', /bindings\[0\]\.value is an empty or a dot segment/, JSON.stringify(value));
  for (const more of [{ value: '...' }, { value: 'v1.2' }, { value: 0 }, { template: '.{{x}}' }, { var: 'x' }]) assert.equal(ruleProblem(segment(more)), null, JSON.stringify(more));
  assert.equal(ruleProblem({ bindings: [{ to_seq: 1, in: 'query', name: 'q', value: '' }] }), null, 'a query value may be empty');
});

test('no rule reaches the prototype of an answer or of the variables', () => {
  for (const name of ['constructor', 'prototype', '__proto__']) {
    const cases: Array<[Rules, RegExp]> = [
      [{ extractions: [{ var: name, from_seq: 1, source: 'json', path: 'id' }] }, /extractions\[0\]\.var must be a variable name/],
      [{ bindings: [{ to_seq: 1, in: 'query', name: 'q', var: name }] }, /bindings\[0\]\.var must be a variable name/],
      [{ bindings: [{ to_seq: 1, in: 'query', name: 'q', template: `a{{${name}}}` }] }, /bindings\[0\]\.template (?:must be a variable name|holds "\{\{" without a name)/],
      [{ bindings: [{ to_seq: 1, in: 'body', json: { a: `{{${name}}}` } }] }, /bindings\[0\]\.json\.a (?:must be a variable name|holds "\{\{" without a name)/],
      ...[name, `${name}.name`, `items[0].${name}`, `a.${name}.b`].map((path): [Rules, RegExp] => [{ extractions: [{ var: 'x', from_seq: 1, source: 'json', path }] }, /extractions\[0\]\.path must not go through a prototype/]),
      [{ auth: { surface: 'api', path: '/session', user_field: 'email', secret_field: 'password', token_field: `data.${name}` } }, /auth\.token_field must not go through a prototype/],
      [{ auth: { surface: 'api', path: '/session', user_field: name, secret_field: 'password' } }, /auth\.user_field must be the name of a JSON field/],
    ];
    for (const [rules, expected] of cases) assert.match(ruleProblem(rules) ?? 'accepted', expected, JSON.stringify(rules));
  }
  assert.equal(ruleProblem({ extractions: [{ var: 'constructors', from_seq: 1, source: 'json', path: 'prototypes[0].constructor_id' }] }), null);
});

test('a camelCase name can say that its value is a secret, and a word that only contains one does not', () => {
  const constantFor = (name: string): Rules[] => [
    { bindings: [{ to_seq: 1, in: 'query', name, value: 7_231 }] }, { bindings: [{ to_seq: 1, in: 'header', name, value: 'meadow' }] }, { bindings: [{ to_seq: 1, in: 'header', name, template: 'meadow{{x}}' }] },
    { bindings: [{ to_seq: 1, in: 'body', json: { login: { [name]: 7_231 } } }] }, { bindings: [{ to_seq: 1, in: 'body', json: { [name]: { value: 'meadow' } } }] }, { bindings: [{ to_seq: 1, in: 'body', form: { [name]: 'meadow' } }] },
  ];
  for (const name of ['pinCode', 'otpCode', 'userOtp', 'deskSid', 'userPIN', 'PINCode', 'loginOtp2', 'pin', 'desk_sid', 'x-otp']) {
    for (const rules of constantFor(name)) {
      const problem = ruleProblem(rules);
      assert.match(problem ?? 'accepted', /is a constant for a name that says it is secret/, JSON.stringify(rules));
      assert.ok(!/meadow|7_?231/.test(problem!), problem!);
    }
    assert.equal(ruleProblem({ bindings: [{ to_seq: 1, in: 'body', json: { [name]: '{{x}}' } }] }), null, name);
  }
  for (const name of ['inside', 'shopping', 'author', 'residentId', 'spinCount', 'opinion', 'optionPinned']) for (const rules of constantFor(name)) assert.equal(ruleProblem(rules), null, JSON.stringify(rules));
});

test('ordinary constants and references are no secrets', () => {
  const context = RULE_CONTEXT;
  const query = (more: object): object => ({ to_seq: 1, in: 'query', name: 'q', ...more });
  const header = (name: string, more: object): object => ({ to_surface: 'web', in: 'header', name, ...more });
  const body = (more: object): object => ({ to_path_template: '/api/orders/:id', method: 'PUT', in: 'body', ...more });
  const bindings = [
    query({ value: 1 }), query({ value: true }), query({ value: '' }), query({ value: 'newest first' }), query({ value: '2026-12-24T00:00:00.000Z' }), query({ value: 'open-orders-of-this-week' }),
    header('X-Requested-With', { value: 'XMLHttpRequest' }), header('accept', { value: 'application/vnd.desk.v2+json' }), header('authorization', { template: 'Bearer {{x}}' }), header('x-api-key', { env: 'QA_PERF_VALUE_KEY' }),
    body({ json: { author: 'Kim', address: { city: 'Izmir' }, amount: 12.5, tags: ['a', '{{x}}'], note: null, password: '{{env.QA_PERF_VALUE_PASSWORD}}', remember_token: false } }),
    body({ json: { query: 'query Orders($first: Int!, $token: String!) {\n  orders(first: $first, token: $token) { id session { id } }\n}', variables: { first: 10, token: '{{x}}' } } }),
    body({ form: { user: '{{env.QA_TEST_CRED_MEMBER_USER}}', password: '{{ env.QA_ACTOR_MEMBER_USER }}'.replace('QA_ACTOR', 'QA_TEST_CRED'), keep: 1 } }),
    body({ text: 'user={{x}}&password={{env.QA_PERF_VALUE_PASSWORD}}' }),
  ];
  const extractions = [
    { var: 'x', from_seq: 1, source: 'regex', pattern: '<input name="csrf_token" value="([^"]{16,64})">' }, { var: 'y', from_auth: true, source: 'json', path: '[0].data.items[12].id' },
    { var: 'z', from_path_template: '/login', method: 'POST', source: 'cookie', name: 'desk_sid' },
  ];
  const read = readCorrelations(rulesFile({ extractions, bindings }), context);
  assert.deepEqual([read.bindings.length, read.extractions.length], [bindings.length, extractions.length]);
  const form = read.bindings[12]!;
  assert.ok(form.in === 'body' && form.body.kind === 'form');
  assert.deepEqual(form.body.fields[0], ['user', [{ env: 'QA_ACTOR_MEMBER_USER' }]], 'the script reads the neutral name');
  assert.equal(read.bindings[6]!.in === 'header' && read.bindings[6]!.name, 'x-requested-with');
});

test('a rules file that is linked, planted, too large or not exactly the format is refused', async (t) => {
  const space = newWorkspace(t);
  const trace = guest([{ query_params: ['q'] }, { path: '/api/orders/42', path_template: '/api/orders/:id' }]);
  save(space, trace);
  const bind = (more: object): Rules => ({ bindings: [{ to_seq: 1, in: 'query', name: 'q', value: 1, ...more }] });
  const good = JSON.stringify(rulesFile(bind({})));
  const outside = path.join(space.root, 'rules.json');
  const run = (content: string | null, file = outside): Promise<PerfSynthResult> => {
    if (content !== null) fs.writeFileSync(file, content);
    return synth(space, { journey: 'routes-guest', correlations: file });
  };
  const structure: Array<[string, RegExp]> = [
    ['{', /not valid JSON/], ['[]', /the file must be an object/], [good.replace('"version":1', '"version":2'), /version must be 1/],
    [good.replace('perf-correlations', 'perf-trace'), /kind must be/], [good.replace('{"version"', '{"__proto__":{"a":1},"version"'), /prototype key/],
    [good.replace('"value":1', '"value":1,"constructor":{}'), /prototype key/], [good.replace('"value":1', '"value":1,"note":"x"'), /bindings\[0\] has an unknown field/],
    [`{"tokens":[],${good.slice(1)}`, /the file has an unknown field/], [`${good}${' '.repeat(256 * 1024)}`, /exceeds 262144 bytes/],
    [JSON.stringify(rulesFile({ ...bind({}), journey: 'routes-member' })), /written for another journey/],
    [JSON.stringify(rulesFile({ bindings: Array.from({ length: 1_001 }, () => ({})) })), /at most 1000 rules/],
    [JSON.stringify(rulesFile(bind({ var: 'x' }))), /exactly one of var, env, value and template/], [JSON.stringify(rulesFile(bind({ value: undefined }))), /exactly one of/],
    [JSON.stringify(rulesFile(bind({ value: undefined, template: 'plain' }))), /holds no \{\{name\}\}/], [JSON.stringify(rulesFile(bind({ value: undefined, template: '{{ A }}' }))), /without a name of a variable/],
    [JSON.stringify(rulesFile(bind({ value: undefined, env: 'HOME' }))), /must name a credential variable/], [JSON.stringify(rulesFile(bind({ value: undefined, env: 'K6_VUS' }))), /must name a credential variable/],
    [JSON.stringify(rulesFile(bind({ value: undefined, template: '{{env.PATH}}' }))), /must name a credential variable/], [JSON.stringify(rulesFile(bind({ value: undefined, env: 'QA_TEST_CRED_OTHER_USER' }))), /must name a credential variable/],
    [JSON.stringify(rulesFile(bind({ to_seq: 0 }))), /whole number from 1/], [JSON.stringify(rulesFile(bind({ to_surface: 'api' }))), /exactly one of to_seq/],
    [JSON.stringify(rulesFile(bind({ method: 'GET' }))), /needs method with to_path_template, and only there/], [JSON.stringify(rulesFile(bind({ in: 'cookie' }))), /must be path, query, header or body/],
    [JSON.stringify(rulesFile(bind({ value: 'a‮b' }))), /control or an invisible character/],
    [JSON.stringify(rulesFile({ bindings: [{ to_path_template: `/api/${HEX}`, method: 'GET', in: 'query', name: 'q', value: 1 }] })), /must be a path_template of the trace/],
    [JSON.stringify(rulesFile({ extractions: [{ var: 'x', from_seq: 1, source: 'regex', pattern: 'a(b)(c)' }] })), /exactly one capture group/],
    [JSON.stringify(rulesFile({ extractions: [{ var: 'x', from_seq: 1, source: 'json', path: 'id' }, { var: 'x', from_seq: 2, source: 'json', path: 'id' }] })), /set by an earlier extraction/],
  ];
  for (const [content, expected] of structure) await assert.rejects(run(content), (error: Error) => error instanceof PerfSynthError && expected.test(error.message), `${expected} ${content.slice(0, 200)}`);

  // Rules that fit no call, or two rules for one place: their author believes in something that does not happen.
  const misplaced: Array<[Rules, RegExp]> = [
    [{ bindings: [...bind({}).bindings!, { to_seq: 1, in: 'query', name: 'page', value: 1 }] }, /bindings\[1\] of perf-correlations\.json match\(es\) no open place/],
    [{ bindings: [...bind({}).bindings!, { to_seq: 9, in: 'body', text: 'x' }] }, /bindings\[1\] .* no open place/],
    [{ bindings: [...bind({}).bindings!, { to_seq: 2, in: 'path', segment: 2, value: 'x' }] }, /bindings\[1\] .* no open place/],
    [{ bindings: [...bind({}).bindings!, { to_seq: 1, in: 'query', name: 'q', value: 2 }] }, /bindings\[0\] and bindings\[1\] .* fill the same place of call 1/],
    [{ ...bind({}), extractions: [{ var: 'x', from_seq: 9, source: 'json', path: 'id' }] }, /extractions\[0\] .* reads a call that the script does not send/],
    [{ ...bind({}), extractions: [{ var: 'x', from_auth: true, source: 'json', path: 'id' }] }, /reads the sign-in, but the script has none/],
    [{ ...bind({}), auth: 'profile' }, /recorded as a guest, so nobody signs in/],
  ];
  for (const [rules, expected] of misplaced) await assert.rejects(run(JSON.stringify(rulesFile(rules))), expected);

  // Where the file lies.
  fs.writeFileSync(outside, good);
  const link = path.join(space.root, 'linked.json');
  fs.symlinkSync(outside, link);
  await assert.rejects(run(null, link), /is a symlink \(refused\)/);
  await assert.rejects(run(null, path.join(space.root, 'missing.json')), /does not exist/);
  await assert.rejects(run(null, space.root), /not a regular file/);
  await assert.rejects(run(good, path.join(space.ws, 'work', 'rules.json')), /inside the workspace, where an agent could have written it/);
  const planted = path.join(space.perfDir, 'perf-correlations.json');
  fs.symlinkSync(outside, planted);
  await assert.rejects(synth(space, { journey: 'routes-guest' }), /a symlink in the path is refused/);
  assert.equal(fs.existsSync(space.scripts), false);

  // The same rules, given as a file or found in the control folder.
  const given = await run(good);
  fs.unlinkSync(planted);
  fs.writeFileSync(planted, good);
  const found = await synth(space, { journey: 'routes-guest' });
  assert.deepEqual(found.meta, given.meta);
  assert.equal(found.meta.correlations_sha256, sha256(good));
});

test('the rule that names a call wins over its path, and the path over the surface', async (t) => {
  const space = newWorkspace(t);
  const query = { in: 'query', name: 'q' };
  save(space, guest([{ query_params: ['q'] }, { query_params: ['q'] }, { path: '/api/team', query_params: ['q'] }]), {
    bindings: [{ to_surface: 'api', ...query, value: 'surface' }, { to_seq: 2, ...query, value: 'call' }, { to_path_template: '/api/profile', method: 'GET', ...query, value: 'path' }],
  });
  const script = scriptOf(space, await synth(space, { journey: 'routes-guest' }));
  assert.deepEqual([...script.matchAll(/query: \[\["q", "(\w+)"\]\]/g)].map((match) => match[1]), ['path', 'call', 'surface']);
});

test('a rule that a more exact one always replaces is refused, also when it names a variable nobody sets', async (t) => {
  const space = newWorkspace(t);
  const run = (): Promise<PerfSynthResult> => synth(space, { journey: 'routes-guest' });
  const query = { in: 'query', name: 'q' };
  const [call, path, surface] = [{ to_seq: 1, ...query }, { to_path_template: '/api/profile', method: 'GET', ...query }, { to_surface: 'api', ...query }];
  const cases: Array<[unknown[], number]> = [
    [[{ ...call, value: 1 }, { ...surface, var: 'nowhere' }], 1], [[{ ...surface, var: 'nowhere' }, { ...path, value: 1 }], 0], [[{ ...path, template: 'a-{{nowhere}}' }, { ...call, value: 1 }], 0],
  ];
  for (const [bindings, idle] of cases) {
    save(space, guest([{ query_params: ['q'] }]), { bindings });
    const error = await refusal(run());
    assert.match(error.message, new RegExp(`^bindings\\[${idle}\\] of perf-correlations\\.json match\\(es\\) no open place of a replayed call, or a more exact rule fills it`), JSON.stringify(bindings));
  }
  assert.equal(fs.existsSync(space.scripts), false);
  // It is needed as soon as it fills one other call, and then its variable counts.
  save(space, guest([{ query_params: ['q'] }, { path: '/api/team', query_params: ['q'] }]), { bindings: cases[0]![0] });
  assert.deepEqual((await refusal(run())).unresolved.map(({ seq, problem }) => [seq, problem]), [[2, 'no extraction sets variable "nowhere"']]);
});

test('an extraction that fits several calls is refused until it names one by its number', async (t) => {
  const space = newWorkspace(t);
  const run = (): Promise<PerfSynthResult> => synth(space, { journey: 'routes-guest' });
  const extraction = { var: 'x', source: 'json', path: 'id' };
  const byPath = { ...extraction, from_path_template: '/api/orders/:id', method: 'GET' };
  const bindings = [{ to_path_template: '/api/team', method: 'GET', in: 'query', name: 'q', var: 'x' }];
  const [first, second, last]: Call[] = [{ path: '/api/orders/41', path_template: '/api/orders/:id' }, { path: '/api/orders/42', path_template: '/api/orders/:id' }, { path: '/api/team', query_params: ['q'] }];
  save(space, guest([first!, second!, last!]), { extractions: [byPath], bindings });
  assert.match((await refusal(run())).message, /^extractions\[0\] of perf-correlations\.json fits 2 calls that the script sends \(1, 2\); name the one to read with from_seq$/);
  assert.equal(fs.existsSync(space.scripts), false);

  save(space, guest([first!, second!, last!]), { extractions: [{ ...extraction, from_seq: 2 }], bindings });
  const named = scriptOf(space, await run());
  assert.match(named, /seq: 2, .* read: \[\{"var":"x"/);
  assert.doesNotMatch(named, /seq: 1, .* read:/);
  // Another method, or a call that is not sent, makes nothing ambiguous.
  save(space, guest([first!, { ...second!, method: 'DELETE' }, { ...second!, status: null, status_class: 'aborted' }, last!]), { extractions: [byPath], bindings });
  assert.match(scriptOf(space, await run()), /seq: 1, .* read: \[\{"var":"x"/);
});

// ---------------------------------------------------------------- the script

test('the same trace, rules and options give the same bytes, without a host or a time in them', async (t) => {
  const [space, other] = [newWorkspace(t), newWorkspace(t)];
  for (const each of [space, other]) save(each, checkout(NOWHERE), RULES);
  const first = await synth(space, { now: '2026-01-01T00:00:00.000Z' });
  const script = scriptOf(space, first);
  const again = await synth(space, { env: { ...ENV, QA_TEST_CRED_MEMBER_SECRET: 'another one' } });
  assert.deepEqual([scriptOf(space, again), again.meta], [script, first.meta]);
  const elsewhere = await synth(other, { webUrl: 'http://127.0.0.1:4100', apiUrl: 'http://127.0.0.1:4200/api' });
  assert.equal(scriptOf(other, elsewhere), script, 'another address is no other script');
  assert.deepEqual(elsewhere.meta.target_hosts, ['127.0.0.1:4100', '127.0.0.1:4200']);
  assert.equal(first.meta.script_sha256, sha256(script));
  assert.equal(first.meta.trace_sha256, sha256(fs.readFileSync(path.join(space.perfDir, 'routes-member.trace.json'))));
  assert.doesNotMatch(script, /127\.0\.0\.1|20\d\d-|example\.test/);
  assert.ok(![USER, SECRET].some((value) => script.includes(value)));
  assert.deepEqual(first.meta.required_env_vars, ['QA_ACTOR_MEMBER_SECRET', 'QA_ACTOR_MEMBER_USER', 'QA_PERF_API_ORIGIN', 'QA_PERF_WEB_ORIGIN']);

  const slower = await synth(space, { batchPerHost: 2 });
  assert.notEqual(slower.meta.script_sha256, first.meta.script_sha256);
  assert.match(scriptOf(space, slower), /batch: 2,\n  batchPerHost: 2,/);
});

test('the script reads only own fields of an answer and keeps its variables without a prototype', async (t) => {
  const space = newWorkspace(t);
  save(space, checkout(NOWHERE), RULES);
  const script = scriptOf(space, await synth(space));
  assert.match(script, /variables = Object\.create\(null\);/);
  assert.doesNotMatch(script, /variables = \{\}/);
  const [, reader] = /^ {2}json: (.*),$/m.exec(script) ?? assert.fail('the script has no reader for JSON');
  assert.match(reader!, /typeof node === 'object' && node !== null && Object\.prototype\.hasOwnProperty\.call\(node, step\)/);
  // The reader itself, on an answer as the application gives it.
  const read = (body: string, path: Array<string | number>): unknown => vm.runInNewContext(`(${reader})({ json: () => JSON.parse(body) }, { path })`, { body, path });
  const body = '{"items":[{"id":7},null],"name":"desk","none":null,"__proto__":{"own":1}}';
  assert.deepEqual([read(body, ['items', 0, 'id']), read(body, ['name']), read('[3]', [0])], [7, 'desk', 3]);
  for (const path of [['constructor', 'name'], ['items', 'constructor', 'name'], ['toString'], ['own'], ['items', 0, 'valueOf', 'name'], ['name', 'length'], ['name', 'constructor', 'name'], ['none', 'id'], ['items', 1, 'id'], ['items', 9, 'id']]) {
    assert.equal(read(body, path), undefined, path.join('.'));
  }
  assert.equal(read('null', ['id']), undefined);
});

test('a header name is one name in every spelling', async (t) => {
  const space = newWorkspace(t);
  const body = { to_seq: 1, in: 'body', json: { a: 1 } };
  const post: Call = { method: 'POST', request_body_bytes: 7, request_content_type: 'application/json', request_header_names: ['Accept', 'Content-Type', 'X-Request-Id', 'content-type', 'x-request-id'] };
  const headersWith = async (bindings: unknown[]): Promise<string | undefined> => {
    save(space, guest([post]), { bindings });
    return /headers: (\[\[.*?\]\]), body/.exec(scriptOf(space, await synth(space, { journey: 'routes-guest' })))?.[1];
  };
  // The two that the script sets itself need no rule in any spelling, and none is sent twice.
  assert.equal(await headersWith([body, { to_seq: 1, in: 'header', name: 'X-Request-ID', value: 'one' }]), '[["x-request-id", "one"], ["content-type", "application/json"]]');
  assert.equal(
    await headersWith([body, { to_seq: 1, in: 'header', name: 'x-request-id', value: 'one' }, { to_seq: 1, in: 'header', name: 'Content-Type', value: 'application/vnd.desk+json' }]),
    '[["content-type", "application/vnd.desk+json"], ["x-request-id", "one"]]',
  );
  save(space, guest([post]), { bindings: [body] });
  assert.deepEqual((await refusal(synth(space, { journey: 'routes-guest' }))).unresolved.map(({ problem }) => problem), ['header "x-request-id" has no binding']);
});

test('calls that overlapped become one http.batch with a limit, the others stay in order', async (t) => {
  const space = newWorkspace(t);
  save(space, checkout(NOWHERE), RULES);
  const { meta } = await synth(space);
  const script = scriptOf(space, { files: { script: 'perf/scripts/routes-member.k6.js' } } as PerfSynthResult);
  assert.equal(script.match(/http\.batch\(\[/g)?.length, 1);
  assert.equal(script.match(/http\.request\(\.\.\.ask/g)?.length, 6);
  assert.match(script, /batch: 6,\n  batchPerHost: 6,/);
  assert.deepEqual(meta.expected_waves.map(({ wave, parallel, calls }) => [wave, parallel, calls.map((call) => call.seq)]), [
    [0, false, [0]], [1, false, [1]], [2, true, [3, 4, 5]], [3, false, [6]], [4, false, [7]], [5, false, [8]], [6, false, [9]],
  ]);
  assert.deepEqual(meta.excluded_calls, { static_asset: 1, blocked: 1, other_host: 1 });
  assert.deepEqual(meta.warnings, ['1 call(s) that the capture had refused are not in the script, so it sends less than a real visit']);
  for (const batchPerHost of [0, 21, 1.5]) await assert.rejects(synth(space, { batchPerHost }), /--batch-per-host must be a whole number from 1 to 20/);

  const waves = (...calls: Call[]): number[][] => groupWaves(traceWith(calls).requests).map((wave) => wave.map((call) => call.seq));
  assert.deepEqual(waves({ at: [0, 50] }, { at: [10, 60] }, { at: [20, 70] }), [[1, 2, 3]]);
  assert.deepEqual(waves({ at: [0, 50] }, { at: [50, 90] }, { at: [91, 99] }), [[1], [2], [3]]);
  assert.deepEqual(waves({ at: [0, 100] }, { at: [10, 20] }, { at: [30, 90] }), [[1, 2], [3]], 'the third waited for the second');
  assert.deepEqual(waves({ at: [0, 50] }, { at: [10, 60], journey_step: 2 }), [[1], [2]], 'set off by another action');
  assert.deepEqual(waves({ at: [0, 50] }, { at: [10, 60], in_flight: 0 }), [[1], [2]]);
  assert.deepEqual(waves({ at: [0, 50], status: 302, status_class: '3xx' }, { at: [49, 60], redirected: true }), [[1], [2]], 'the next hop needs the first answer');
});

test('what is left out and what is expected follow fixed rules', async (t) => {
  const space = newWorkspace(t);
  save(space, guest([
    { ...DOCUMENT, at: [0, 10] },
    { path: '/api/a', status: null, status_class: 'aborted' }, { path: '/api/b', status: null, status_class: 'pending', end_ms: null, duration_ms: null }, { path: '/api/c', status: null, status_class: 'blocked' },
    ...['script', 'stylesheet', 'image', 'font', 'media', 'manifest'].map((type): Call => ({ surface: 'web', path: '/static/x', resource_type: type })),
    { path: '/api/events', resource_type: 'eventsource' }, { path: '/api/socket', resource_type: 'websocket' },
    { surface: 'other', host: 'metrics.example.test', path: '/collect', query_params: ['id'], request_body_bytes: 50 },
    { path: '/api/cached', status: 304, status_class: '3xx' }, { path: '/api/moved', status: 302, status_class: '3xx' }, { path: '/api/down', status: null, status_class: 'failed' }, { path: '/api/broken', status: 503, status_class: '5xx' },
  ]));
  const { meta } = await synth(space, { journey: 'routes-guest' });
  assert.deepEqual(meta.excluded_calls, { aborted: 1, pending: 1, blocked: 1, static_asset: 6, stream: 2, other_host: 1 });
  assert.deepEqual(meta.expected_waves.flatMap((wave) => wave.calls).map((call) => `${call.path_template} ${call.status_class}`), ['/desk 2xx', '/api/cached 2xx', '/api/moved 3xx', '/api/down failed', '/api/broken 5xx']);
  assert.match(meta.warnings.join('\n'), /1 call\(s\) were answered with 304 from the cache of the browser/);
  save(space, guest([{ status: null, status_class: 'blocked' }]));
  await assert.rejects(synth(space, { journey: 'routes-guest' }), /the trace has no call to replay/);
});

test('a check item is kept for an attributed call of a spec and never given to another one', async (t) => {
  const space = newWorkspace(t);
  const attributed = { attribution: 'attributed', item_id: 'orders-001.1.a', attribution_basis: 'step' } as const;
  const more: Partial<PerfTrace> = { journey: 'spec-orders-001', mode: 'spec-attached', actor: 'as-the-spec-signs-in', spec: { path: 'e2e/web/orders-001.spec.ts', case_id: 'orders-001', outcome: 'passed' } };
  save(space, traceWith([DOCUMENT, { path: '/api/a', ...attributed }], more));
  const result = await synth(space, { journey: 'spec-orders-001' });
  assert.deepEqual(result.meta.expected_waves.map((wave) => wave.calls[0]!.item_id), [undefined, 'orders-001.1.a'], 'a spec signs in itself, so there is no wave 0');
  assert.equal(scriptOf(space, result).match(/ item: /g)?.length, 1);
  save(space, guest([DOCUMENT, { path: '/api/a', ...attributed }]));
  await assert.rejects(synth(space, { journey: 'routes-guest' }), /requests\[1\]\.item_id names a check item, which a list of routes does not have/);
});

test('the sign-in comes from the profile, from the rules, or stops the compiler', async (t) => {
  const space = newWorkspace(t, NOWHERE, (raw) => {
    raw.auth.token = { response_field: 'data.access', store: 'cookie', key: 'desk_token' };
    raw.actors.lead = { user_env: 'QA_TEST_CRED_LEAD_USER', secret_env: 'QA_TEST_CRED_LEAD_SECRET', role: 'lead' };
  });
  save(space, traceWith([DOCUMENT]));
  const own = await synth(space);
  assert.match(scriptOf(space, own), /body: JSON\.stringify\(\{ "email": env\("QA_ACTOR_MEMBER_USER"\), "password": env\("QA_ACTOR_MEMBER_SECRET"\) \}\)/);
  assert.match(scriptOf(space, own), /http\.cookieJar\(\)\.set\(origins\.web, "desk_token", text\("auth_token"\), \{ path: "\/" \}\);/);
  assert.deepEqual(own.meta.expected_waves[0], { wave: 0, parallel: false, calls: [{ seq: 0, method: 'POST', surface: 'api', path_template: '/api/session', status_class: '2xx' }] });
  assert.deepEqual((await synth(space, { actor: 'lead' })).meta.required_env_vars.slice(0, 2), ['QA_ACTOR_LEAD_SECRET', 'QA_ACTOR_LEAD_USER']);
  for (const actor of ['visitor', 'nobody', 'constructor']) await assert.rejects(synth(space, { actor }), /has no actor "\w+" with user_env and secret_env/);

  // A sign-in screen is no request, so the rules have to describe it.
  const form = newWorkspace(t, NOWHERE, (raw) => {
    raw.auth = { mode: 'form', login_path: '/login', signed_in_marker: { testid: 'app-shell' }, form: { user: { label: 'Email' }, secret: { field: 'password' }, submit: { role: 'button', name: 'Sign in' } } };
  });
  save(form, traceWith([{ ...DOCUMENT }, { request_header_names: ['authorization'] }]));
  const error = await refusal(synth(form));
  assert.deepEqual(error.unresolved.map(({ seq, call }) => [seq, call]), [[null, 'sign-in'], [2, 'GET /api/profile']]);
  save(form, traceWith([{ ...DOCUMENT }, { request_header_names: ['authorization'] }]), {
    auth: { surface: 'web', path: '/session', user_field: 'login', secret_field: 'word', token_field: 'token' }, bindings: [BINDINGS[0]],
  });
  assert.deepEqual((await synth(form)).meta.expected_waves[0]!.calls[0]!.path_template, '/session');

  // Of a guest or of a spec nobody asks for an account.
  save(space, guest([DOCUMENT]));
  await assert.rejects(synth(space, { journey: 'routes-guest', actor: 'member' }), /recorded as a guest/);
  save(space, traceWith([DOCUMENT], { journey: 'spec-orders-001', mode: 'spec-attached', spec: { path: 'e2e/web/orders-001.spec.ts', case_id: 'orders-001', outcome: 'passed' } }));
  await assert.rejects(synth(space, { journey: 'spec-orders-001', actor: 'member' }), /--actor needs "auth"/);
});

// ---------------------------------------------------------------- the trace

test('a trace that perf-profile did not write is refused', async (t) => {
  const space = newWorkspace(t);
  const good = guest([DOCUMENT, { path: '/api/orders/42', path_template: '/api/orders/:id' }]);
  const run = (): Promise<PerfSynthResult> => synth(space, { journey: 'routes-guest' });
  const file = path.join(space.perfDir, 'routes-guest.trace.json');
  await assert.rejects(run(), /the control folder has no perf\/routes-guest\.trace\.json; watch the journey with perf-profile first/);
  const change = (apply: (trace: any) => void): string => {
    const copy = structuredClone(good);
    apply(copy);
    return JSON.stringify(copy);
  };
  const cases: Array<[string, RegExp]> = [
    ['{', /not valid JSON/], ['[]', /is no object/], [change((trace) => { trace.kind = 'perf-profile'; }), /kind, version or observed_only/], [change((trace) => { trace.version = 2; }), /kind, version/],
    [change((trace) => { trace.observed_only = false; }), /observed_only/], [change((trace) => { trace.journey = 'routes-member'; }), /belongs to another journey/],
    [change((trace) => { trace.note = 1; }), /unknown field/], [change((trace) => { delete trace.checks; }), /has no checks/],
    [change(() => {}).replace('{"version"', '{"__proto__":{"x":1},"version"'), /prototype key/], [change((trace) => { trace.requests[1].constructor = {}; }), /prototype key/],
    [change((trace) => { trace.requests[1].seq = 1; }), /out of order/], [change((trace) => { trace.requests[1].path = '/api/users/42'; }), /path and requests\[1\]\.path_template do not agree/],
    [change((trace) => { trace.requests[1].path = '/api/orders?x=1'; }), /holds a text that a trace does not hold/], [change((trace) => { trace.requests[1].path = `/api/orders/${HEX}`; }), /holds a text that a trace does not hold/],
    [change((trace) => { trace.requests[1].query_params = [HEX]; }), /holds a text that a trace does not hold/], [change((trace) => { trace.requests[1].method = 'GET\r\nX: y'; }), /method has an unexpected value/],
    [change((trace) => { trace.requests[1].status = 500; }), /status and requests\[1\]\.status_class do not agree/], [change((trace) => { trace.requests[1].start_ms = -1; }), /is no number/],
    [change((trace) => { trace.requests[1].request_body = 'x'; }), /unknown field/], [change((trace) => { trace.web_url = `${NOWHERE}/?x=1`; }), /web_url is no address/],
    [change((trace) => { trace.web_url = NOWHERE.replace('//', '//user:pass@'); }), /web_url is no address/], [change((trace) => { trace.api_url = null; }), /API calls, but no api_url/],
    [change((trace) => { trace.requests[0].start_ms = 700; trace.requests[0].end_ms = 800; }), /not in the order of their start times/],
  ];
  for (const [content, expected] of cases) {
    save(space, good);
    fs.writeFileSync(file, content);
    const error = await refusal(run());
    assert.match(error.message, expected);
    assert.ok(!error.message.includes(HEX));
  }
  save(space, { ...good, complete: false });
  await assert.rejects(run(), /the trace is incomplete/);
  fs.writeFileSync(file, `${JSON.stringify(good)}${' '.repeat(32 * 1024 * 1024)}`);
  await assert.rejects(run(), /exceeds 33554432 byte limit/);
  const elsewhere = path.join(space.root, 'trace.json');
  fs.writeFileSync(elsewhere, JSON.stringify(good));
  fs.rmSync(file);
  fs.symlinkSync(elsewhere, file);
  await assert.rejects(run(), /a symlink in the path is refused/);
  for (const journey of ['../state', 'routes/guest', 'Routes', '', '.', 'a'.repeat(201)]) await assert.rejects(synth(space, { journey }), /--journey must be the name of a saved journey/);

  // A planted folder or file for the result.
  fs.rmSync(file);
  save(space, good);
  fs.symlinkSync(space.root, space.scripts);
  await assert.rejects(run(), /perf\/scripts in the control folder must be a real directory/);
  fs.unlinkSync(space.scripts);
  fs.mkdirSync(space.scripts);
  fs.symlinkSync(elsewhere, path.join(space.scripts, 'routes-guest.k6.js'));
  await assert.rejects(run(), PerfSynthError);
  assert.equal(fs.readFileSync(elsewhere, 'utf8'), JSON.stringify(good), 'nothing was written through the link');
});

test('a remote target needs the flag and the allowlist, and an address must fit the recorded paths', async (t) => {
  const remote = ['https:', '', 'staging.example.test'].join('/');
  const space = newWorkspace(t, NOWHERE, (raw) => { raw.target.allow_hosts = ['127.0.0.1', 'staging.example.test']; });
  save(space, guest([DOCUMENT]));
  const run = (more: Partial<PerfSynthOptions>): Promise<PerfSynthResult> => synth(space, { journey: 'routes-guest', ...more });
  await assert.rejects(run({ webUrl: remote }), /remote https target staging\.example\.test requires --allow-remote-target/);
  await assert.rejects(run({ apiUrl: `${remote}/api` }), /requires --allow-remote-target/);
  await assert.rejects(run({ webUrl: ['https:', '', 'other.example.test'].join('/'), allowRemoteTarget: true }), /not listed in target\.allow_hosts/);
  await assert.rejects(run({ webUrl: remote.replace('https', 'http'), allowRemoteTarget: true }), /non-loopback http target .* is always refused/);
  save(space, guest([DOCUMENT], { web_url: remote }));
  await assert.rejects(run({}), /requires --allow-remote-target/, 'the address of the trace counts too');
  assert.equal(fs.existsSync(space.scripts), false);
  assert.deepEqual((await run({ allowRemoteTarget: true })).meta.target_hosts, ['staging.example.test']);

  save(space, guest([DOCUMENT]));
  await assert.rejects(run({ webUrl: `${NOWHERE}/app` }), /--web-url must have the same base path/);
  await assert.rejects(run({ apiUrl: NOWHERE }), /--api-url must have the same base path/);
  await assert.rejects(run({ webUrl: `${NOWHERE}/?a=1` }), /must not carry a query/);
  save(space, guest([DOCUMENT], { api_url: null }));
  await assert.rejects(run({ apiUrl: `${NOWHERE}/api` }), /recorded without an API surface/);
});

// ---------------------------------------------------------------- the comparison

test('the comparison names every way in which a replay can differ', () => {
  const calls = (list: Array<[string, string, ReplayFact['status_class']]>): ExpectedWave['calls'] => list.map(([method, template, status], index) => ({ seq: index, method, surface: 'api', path_template: template, status_class: status }));
  const waves: ExpectedWave[] = [
    { wave: 1, parallel: false, calls: calls([['GET', '/a', '2xx']]) },
    { wave: 2, parallel: true, calls: calls([['GET', '/b/:id', '2xx'], ['GET', '/b/:id', '2xx'], ['POST', '/c', '4xx']]) },
    { wave: 3, parallel: false, calls: calls([['GET', '/d', '2xx']]) },
  ];
  const facts = (): ReplayFact[] => waves.flatMap(({ wave, calls: list }) => list.map(({ method, surface, path_template, status_class }) => ({ wave, method, surface, path_template, status_class })));
  const compare = (change: (list: ReplayFact[]) => ReplayFact[] | void = () => {}, more: Partial<Replay> = {}): string[] => {
    const list = facts();
    const observed = change(list) || list;
    return compareReplay(waves, { facts: observed, iterations: 1, http_reqs: observed.length, problem: null, ...more })
      .map(({ dimension, wave, expected, observed: seen }) => `${dimension} ${wave}: ${expected} | ${seen}`);
  };
  assert.deepEqual(compare(), []);
  assert.deepEqual(compare((list) => [list[0]!, list[3]!, list[2]!, list[1]!, list[4]!]), [], 'inside a parallel wave the order is free');
  assert.deepEqual(compare((list) => { list[0]!.method = 'PUT'; }), ['method 1: GET api /a 2xx | PUT api /a 2xx']);
  assert.deepEqual(compare((list) => { list[1]!.path_template = '/b'; }), ['path_template 2: GET api /b/:id 2xx | GET api /b 2xx']);
  assert.deepEqual(compare((list) => { list[4]!.surface = 'web'; }), ['path_template 3: GET api /d 2xx | GET web /d 2xx']);
  assert.deepEqual(compare((list) => { list[3]!.status_class = '2xx'; }), ['status_class 2: POST api /c 4xx | POST api /c 2xx']);
  assert.deepEqual(compare((list) => { list[4]!.status_class = 'failed'; }), ['status_class 3: GET api /d 2xx | GET api /d failed']);
  assert.deepEqual(compare((list) => list.slice(0, -1)), ['count null: 5 call(s) | 4 call(s)', 'count 3: 1 call(s) | 0 call(s)', 'count 3: GET api /d 2xx | not sent']);
  assert.deepEqual(compare((list) => [...list.slice(0, 2), ...list.slice(1)]), ['count null: 5 call(s) | 6 call(s)', 'count 2: 3 call(s) | 4 call(s)', 'count 2: no such call | GET api /b/:id 2xx']);
  assert.deepEqual(compare((list) => { [list[0]!.wave, list[4]!.wave] = [3, 1]; return [list[4]!, ...list.slice(1, 4), list[0]!]; }), [
    'order 1: GET api /a 2xx in wave 1 | in wave 3', 'order 3: GET api /d 2xx in wave 3 | in wave 1',
  ]);
  assert.deepEqual(compare((list) => { list[4]!.wave = 2; }).slice(0, 3), ['count 2: 3 call(s) | 4 call(s)', 'count 3: 1 call(s) | 0 call(s)', 'order 3: GET api /d 2xx in wave 3 | in wave 2'], 'the total is right, a wave is not');
  assert.match(compare((list) => [list[4]!, ...list.slice(0, 4)])[0]!, /^order 1: waves one after the other/);
  assert.deepEqual(compare(undefined, { problem: 'variable "x" was not in the answer of call 1' }), ['replay null: the journey runs to its end | variable "x" was not in the answer of call 1']);
  assert.deepEqual(compare(undefined, { iterations: 5 }), ['replay null: 1 iteration | 5 iteration(s)']);
  assert.deepEqual(compare(undefined, { http_reqs: 25 }), ['count null: 5 call(s) noted by the script | 25 call(s) counted by k6']);
  assert.deepEqual(compare(() => [], { iterations: 0 }).slice(0, 2), ['replay null: 1 iteration | 0 iteration(s)', 'count null: 5 call(s) | 0 call(s)']);
});

// ---------------------------------------------------------------- the command line

/**
 * A program that takes the place of k6 and reports what it is told to. It runs in
 * the same jail. `journey` and `totals` are words of the shell in place of the two lines.
 */
function fakeK6(space: Workspace, facts: ReplayFact[], more: { exit?: number; iterations?: number; silent?: boolean; journey?: string; totals?: string } = {}): string {
  const file = path.join(space.root, 'fake-k6');
  const line = (value: unknown): string => `'${JSON.stringify(value)}'`;
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ "$1" = version ]; then echo "k6 v0.0.0-fake"; exit 0; fi',
    'for arg; do case "$arg" in QA_PERF_LINE_PREFIX=*) prefix="${arg#QA_PERF_LINE_PREFIX=}";; esac; done',
    'echo "${prefix}started" >&2',
    'echo "GET /api/carts/quiet-meadow failed" >&2',
    ...(more.silent ? [] : [
      `echo "\${prefix}"${more.journey ?? line({ facts, problem: null })} >&2`,
      `echo "\${prefix}"${more.totals ?? line({ iterations: more.iterations ?? 1, http_reqs: facts.length })}`,
    ]),
    `exit ${more.exit ?? 0}`, '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

const JAILED_K6 = { skip: process.platform === 'darwin' ? false : 'k6 in the Linux jails is not verified' };

/** Replay an empty script with this program, for a journey without an API surface. */
const replayWith = (space: Workspace, k6: string): Promise<ReplayResult> => replayOnce({
  k6, script: '', batchPerHost: 6, scriptEnv: {}, secrets: [SECRET], profile: loadEffectiveProfile(space.controlDir)!,
  workspaceDir: space.ws, controlDir: space.controlDir, webUrl: NOWHERE, proxyEnv: {}, tmpRoot: space.tmp,
});

test('k6 is never a program from the workspace or its control folder', async (t) => {
  const space = newWorkspace(t);
  save(space, guest([DOCUMENT]));
  const inside = /k6 lies inside the workspace or its control folder, where an agent could have written it/;
  const folders = [space.ws, space.controlDir];
  const outside = fakeK6(space, []);
  assert.equal(findK6({ QA_K6_BIN: outside }, folders), outside);
  for (const folder of [path.join(space.ws, 'work', 'bin'), path.join(space.controlDir, 'bin')]) {
    fs.mkdirSync(folder, { recursive: true });
    const planted = path.join(folder, 'k6');
    fs.copyFileSync(outside, planted);
    fs.chmodSync(planted, 0o755);
    const link = path.join(space.root, `link-${path.basename(path.dirname(folder))}`);
    fs.symlinkSync(planted, link);
    // Named, behind a link, and first on the PATH: it is refused, not skipped.
    for (const env of [{ QA_K6_BIN: planted }, { QA_K6_BIN: link }, { PATH: folder }]) assert.throws(() => findK6(env, folders), (error: Error) => error instanceof PerfSynthError && inside.test(error.message), JSON.stringify(env));
    await assert.rejects(replayWith(space, planted), inside);
    await assert.rejects(synth(space, { journey: 'routes-guest', verify: true, env: { ...ENV, QA_K6_BIN: planted } }), inside);
  }
  assert.equal(fs.existsSync(space.scripts), false, 'refused before anything was written');
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

test('an API address of the host does not reach a journey without one, and a result with a prototype key is refused', JAILED_K6, async (t) => {
  const space = newWorkspace(t);
  setEnv(t, { API_URL: `${NOWHERE}/host-only` });
  const { replay } = await replayWith(space, fakeK6(space, [], { journey: '"{\\"facts\\":[],\\"problem\\":\\"web ${WEB_URL-none}, api ${API_URL-none}\\"}"' }));
  assert.equal(replay.problem, `web ${NOWHERE}, api none`);

  const refused = /the result of k6 contains a prototype key/;
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const more = [
      { journey: `'{"facts":[],"problem":null,"${key}":{"facts":[]}}'` }, { journey: `'{"facts":[{"${key}":{"wave":1}}],"problem":null}'` }, { totals: `'{"iterations":1,"http_reqs":0,"${key}":{"iterations":9}}'` },
    ];
    for (const each of more) await assert.rejects(replayWith(space, fakeK6(space, [], each)), (error: Error) => error instanceof PerfSynthError && refused.test(error.message), JSON.stringify(each));
  }
});

test('the command exits 3 for each kind of difference even when k6 exits 0', JAILED_K6, async (t) => {
  const space = newWorkspace(t);
  save(space, guest([DOCUMENT, { path: '/api/a' }, { path: '/api/b' }]));
  setEnv(t, { QA_K6_BIN: undefined, TMPDIR: space.tmp });
  const command = ['perf-synth', '--workspace', space.ws, '--journey', 'routes-guest', '--verify', '--json'];
  const { meta } = await synth(space, { journey: 'routes-guest' });
  const right = (): ReplayFact[] => meta.expected_waves.flatMap(({ wave, calls }) => calls.map(({ method, surface, path_template, status_class }) => ({ wave, method, surface, path_template, status_class })));
  const check = async (facts: ReplayFact[], more?: Parameters<typeof fakeK6>[2]): ReturnType<typeof cli> => {
    process.env.QA_K6_BIN = fakeK6(space, facts, more);
    return cli(command);
  };
  const run = async (...given: Parameters<typeof check>): Promise<{ code: number; status: string; dimensions: FidelityDimension[] }> => {
    const { code, out } = await check(...given);
    const { fidelity } = (JSON.parse(out) as PerfSynthResult).meta;
    return { code, status: fidelity.status, dimensions: fidelity.status === 'failed' ? [...new Set(fidelity.differences.map((item) => item.dimension))] : [] };
  };
  assert.deepEqual(await run(right()), { code: 0, status: 'passed', dimensions: [] });
  const changes: Array<[FidelityDimension[], (facts: ReplayFact[]) => ReplayFact[]]> = [
    [['method'], ([first, ...rest]) => [{ ...first!, method: 'POST' }, ...rest]],
    [['path_template'], ([first, ...rest]) => [{ ...first!, path_template: '/desk/:id' }, ...rest]],
    [['status_class'], ([first, ...rest]) => [{ ...first!, status_class: '4xx' }, ...rest]],
    [['count'], (facts) => facts.slice(0, 2)],
    [['order'], ([first, second, third]) => [first!, { ...third!, wave: 2 }, { ...second!, wave: 3 }]],
  ];
  for (const [dimensions, change] of changes) assert.deepEqual(await run(change(right())), { code: 3, status: 'failed', dimensions });
  assert.deepEqual((await run(right(), { exit: 99 })).dimensions, ['replay'], 'a crossed threshold never passes');
  assert.deepEqual((await run(right(), { iterations: 2 })).dimensions, ['replay']);

  // k6 that ends without a result says nothing about the script, and what it printed may hold data.
  for (const more of [{ silent: true }, { exit: 107 }]) {
    const { code, out, err } = await check(right(), more);
    assert.deepEqual([code, out], [3, '']);
    assert.match(err, /the script was saved, but it is not checked: k6 ended without a result \(exit \d+\); its output is withheld/);
    assert.ok(!err.includes('quiet-meadow'));
    assert.equal((JSON.parse(fs.readFileSync(path.join(space.scripts, 'routes-guest.k6.meta.json'), 'utf8')) as PerfScriptMeta).fidelity.status, 'not_run');
  }
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

test('perf-synth passes every flag on and is exit 3 for everything that is refused', async (t) => {
  const space = newWorkspace(t);
  save(space, checkout(NOWHERE), RULES);
  setEnv(t, { QA_TEST_CRED_MEMBER_USER: undefined, QA_TEST_CRED_MEMBER_SECRET: undefined, QA_K6_BIN: undefined });
  const base = ['perf-synth', '--workspace', space.ws, '--journey', 'routes-member'];
  const refused: Array<[string[], RegExp]> = [
    [['perf-synth'], /--workspace is required/], [base.slice(0, 3), /--journey is required/], [[...base.slice(0, 4), 'routes-nobody'], /has no perf\/routes-nobody\.trace\.json/],
    [[...base, '--journey', 'x'], /--journey may only be specified once/], [[...base, '--batch-per-host', '21'], /from 1 to 20/], [[...base, '--batch-per-host', 'many'], /must be a whole number/],
    [[...base, '--correlations', path.join(space.root, 'none.json')], /does not exist/], [[...base, '--actor', 'nobody'], /has no actor "nobody"/], [[...base, '--vus', '5'], /Unknown option '--vus'/],
    [[...base, '--web-url', ['https:', '', 'staging.example.test'].join('/')], /requires --allow-remote-target/], [[...base.slice(0, 2), path.join(space.root, 'nowhere'), ...base.slice(3)], /workspace does not exist/],
  ];
  for (const [argv, expected] of refused) {
    const { code, out, err } = await cli(argv);
    assert.deepEqual([code, out], [EXIT_CODES.INFRA_OR_PAUSED, ''], argv.join(' '));
    assert.match(err, expected);
  }
  process.env.QA_K6_BIN = 'k6';
  assert.match((await cli([...base, '--verify'])).err, /QA_K6_BIN must be the absolute path/);
  process.env.QA_K6_BIN = path.join(space.root, 'no-k6');
  assert.match((await cli([...base, '--verify'])).err, /QA_K6_BIN names no program/);
  process.env.QA_K6_BIN = process.execPath;
  assert.match((await cli([...base, '--verify'])).err, /environment variables that are not set: QA_ACTOR_MEMBER_SECRET, QA_ACTOR_MEMBER_USER/);
  assert.equal(fs.existsSync(space.scripts), false, 'refused before anything was written');

  const seen: PerfSynthOptions[] = [];
  const meta = (await synth(space)).meta;
  const deps: CliDeps = { perfSynth: async (opts) => { seen.push(opts); return { version: 1, observed_only: true, files: { script: 's', meta: 'm' }, meta }; } };
  const all = [...base, '--correlations', 'r.json', '--batch-per-host', '3', '--verify', '--web-url', 'w', '--api-url', 'a', '--actor', 'member', '--allow-remote-target', '--json'];
  const { code, out } = await cli(all, deps);
  assert.equal(code, EXIT_CODES.GREEN);
  assert.deepEqual(JSON.parse(out).meta, meta);
  assert.deepEqual(seen, [{ workspaceDir: space.ws, journey: 'routes-member', correlations: 'r.json', batchPerHost: 3, verify: true, webUrl: 'w', apiUrl: 'a', actor: 'member', allowRemoteTarget: true }]);
  assert.equal((await cli(['perf-synth', '--help'])).code, EXIT_CODES.GREEN);
  assert.match((await cli(['--help'])).err, /perf-synth --workspace <dir> --journey <id>/);

  // The exit code of the program itself, for an error outside the command too.
  const program = (...argv: string[]): number => {
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'v2', 'cli.ts'), ...argv], { stdio: 'pipe' });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };
  assert.deepEqual([program(...base), program('perf-synth', '--unknown')], [0, 3]);
});

test('a script changes no count, no inbox and no report', async (t) => {
  const space = newWorkspace(t);
  save(space, checkout(NOWHERE), RULES);
  const now = (): unknown => [onboardingSummary(space.ws), loadInbox(space.controlDir), inspectPerfProfiles(space.ws)];
  const files = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).sort();
  const [before, workspace, control] = [now(), files(space.ws), files(space.controlDir)];
  await synth(space);
  assert.deepEqual([now(), files(space.ws)], [before, workspace]);
  const added = ['perf/scripts', 'perf/scripts/routes-member.k6.js', 'perf/scripts/routes-member.k6.meta.json'];
  assert.deepEqual(files(space.controlDir), [...control, ...added].sort());
});

// ---------------------------------------------------------------- real k6

test('a real replay signs in, reads every kind of value, runs calls side by side and matches the trace', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  save(space, checkout(desk.url), RULES);
  let result: PerfSynthResult | undefined;
  const leaks = await leaksDuring(space.root, () => [...desk.issued, SECRET, USER], async () => {
    result = await synth(space, { verify: true, now: '2026-12-24T12:00:00.000Z' });
  });
  const { meta, files } = result!;
  assert.deepEqual(meta.fidelity, {
    status: 'passed', fidelity_verified: true, verified_at: '2026-12-24T12:00:00.000Z', verified_target_hosts: [new URL(desk.url).host],
    script_sha256: meta.script_sha256, k6_version: meta.fidelity.status === 'passed' ? meta.fidelity.k6_version : '', k6_exit_code: 0,
  });
  assert.match(meta.fidelity.status === 'passed' ? meta.fidelity.k6_version : '', /^v\d+\.\d+\.\d+/);
  assert.deepEqual(files, { script: 'perf/scripts/routes-member.k6.js', meta: 'perf/scripts/routes-member.k6.meta.json' });
  assert.deepEqual(savedMeta(space, result!), meta);
  assert.equal(sha256(scriptOf(space, result!)), meta.script_sha256);

  // One iteration of one user, in the order of the trace. The static file, the refused call and the other host are left out.
  const arrived = desk.requests.map((request) => `${request.method} ${request.path.replace(/[0-9a-f]{32}/, '<cart>')}`);
  assert.deepEqual([arrived.slice(0, 2), arrived.slice(2, 5).sort(), arrived.slice(5)], [
    ['POST /api/session', 'GET /desk'],
    ['GET /api/orders', 'GET /api/profile', 'GET /api/visits'],
    ['GET /api/carts/<cart>', 'POST /api/orders', 'GET /api/orders/9001', 'GET /api/legacy'],
  ]);
  const [first, second, third] = desk.requests.slice(2, 5);
  assert.ok(Math.max(first!.from, second!.from, third!.from) < Math.min(first!.to, second!.to, third!.to), 'the three calls were running at the same time');
  for (let at = 5; at < desk.requests.length; at += 1) assert.ok(desk.requests[at]!.from >= desk.requests[at - 1]!.to, 'the others waited for the one before');

  // No value of the session was in a file, not for a moment, and the script was seen while it ran.
  assert.ok(desk.issued.length >= 5 && leaks.seen.includes('journey.k6.js'), leaks.seen.join(' '));
  assert.deepEqual(leaks.hits, []);
  assert.deepEqual(filesWith(space.root, [...desk.issued, SECRET, USER]), []);
  assert.deepEqual(fs.readdirSync(space.tmp), [], 'the private folder is gone');
});

/** Replay a script that was changed by hand and compare it like the command does. */
async function replayChanged(space: Workspace, desk: Desk, result: PerfSynthResult, change: (script: string) => string): Promise<ReplayResult & { dimensions: FidelityDimension[]; differences: FidelityDifference[] }> {
  const original = scriptOf(space, result);
  const script = change(original);
  const profile = loadEffectiveProfile(space.controlDir)!;
  const accounts = resolveActorEnv(profile, ENV);
  const replayed = await replayOnce({
    k6: K6!, script, batchPerHost: 6, scriptEnv: { ...accounts.env, [WEB_ORIGIN_ENV]: desk.url, [API_ORIGIN_ENV]: desk.url }, secrets: accounts.secrets, profile,
    workspaceDir: space.ws, controlDir: space.controlDir, webUrl: desk.url, apiUrl: `${desk.url}/api`, proxyEnv: {}, tmpRoot: space.tmp,
  });
  const differences = compareReplay(result.meta.expected_waves, replayed.replay);
  return { ...replayed, differences, dimensions: [...new Set(differences.map((difference) => difference.dimension))] };
}

/** A changed script must really be changed. */
const replaced = (script: string, from: string | RegExp, to: string): string => {
  const next = script.replace(from, to);
  assert.notEqual(next, script, `the script has no ${from}`);
  return next;
};

test('a script that differs from its trace fails in each of the five ways, although k6 exits 0', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  save(space, checkout(desk.url), RULES);
  const result = await synth(space);
  assert.equal(result.meta.fidelity.status, 'not_run');

  const same = await replayChanged(space, desk, result, (script) => script);
  assert.deepEqual([same.exitCode, same.dimensions], [0, []], 'unchanged, it is faithful');

  const legacy = /  \/\/ Wave 6: one call\.\n  keep\(.*\);\n/;
  const cart = /  \/\/ Wave 3: one call\.\n  keep\(.*\);\n/;
  const cases: Array<[FidelityDimension[], (script: string) => string, string]> = [
    [['method'], (script) => replaced(script, 'seq: 9, method: "GET"', 'seq: 9, method: "PUT"'), 'PUT api /api/legacy 4xx'],
    [['path_template'], (script) => replaced(script, 'path: ["api", "legacy"]', 'path: ["api", "retired"]'), 'GET api /api/retired 4xx'],
    // The script takes the wrong answer for the right one, so k6 has nothing to complain about.
    [['status_class'], (script) => replaced(script, 'template: "/api/legacy", status: "4xx"', 'template: "/api/legacy", status: "5xx"'), 'GET api /api/legacy 5xx'],
    [['count'], (script) => replaced(script, legacy, ''), 'not sent'],
    [['count'], (script) => replaced(script, legacy, `$&\n$&`), 'GET api /api/legacy 4xx'],
    [['order'], (script) => {
      const [moved] = legacy.exec(script)!;
      return replaced(replaced(script, legacy, ''), cart, `$&\n${moved}`);
    }, 'in wave 4'],
  ];
  for (const [dimensions, change, observed] of cases) {
    if (dimensions[0] === 'status_class') desk.broken.set('/api/legacy', 503);
    const changed = await replayChanged(space, desk, result, change);
    desk.broken.clear();
    assert.equal(changed.exitCode, 0, `${dimensions}: k6 saw nothing wrong (${changed.replay.problem})`);
    assert.deepEqual(changed.dimensions, dimensions, JSON.stringify(changed.differences));
    assert.ok(changed.differences.some((difference) => difference.observed === observed), JSON.stringify(changed.differences));
  }
});

test('an application that answers differently fails the check with exit 3, and the script is never marked as checked', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  save(space, checkout(desk.url), RULES);
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp });
  const command = ['perf-synth', '--workspace', space.ws, '--journey', 'routes-member', '--verify'];
  const passed = await cli(command);
  assert.equal(passed.code, EXIT_CODES.GREEN, passed.err);
  assert.match(passed.out, /check with 1 user and 1 iteration: passed on 127\.0\.0\.1:\d+ \(k6 v/);
  assert.match(passed.out, /calls left out: static_asset 1, blocked 1, other_host 1/);

  desk.broken.set('/api/orders/9001', 500);
  const failed = await cli([...command, '--json']);
  assert.equal(failed.code, EXIT_CODES.INFRA_OR_PAUSED);
  const { meta } = JSON.parse(failed.out) as PerfSynthResult;
  assert.ok(meta.fidelity.status === 'failed');
  assert.deepEqual([meta.fidelity.fidelity_verified, meta.fidelity.k6_exit_code, meta.fidelity.differences], [false, 99, [
    { dimension: 'status_class', wave: 5, expected: 'GET api /api/orders/:id 2xx', observed: 'GET api /api/orders/:id 5xx' },
  ]]);
  assert.deepEqual((JSON.parse(fs.readFileSync(path.join(space.scripts, 'routes-member.k6.meta.json'), 'utf8')) as PerfScriptMeta).fidelity, meta.fidelity);

  // A variable that is not in the answer ends the journey there. The message names it and the call, not the answer.
  desk.broken.clear();
  desk.broken.set('/api/session', 401);
  const stopped = await cli(command);
  assert.equal(stopped.code, EXIT_CODES.INFRA_OR_PAUSED);
  assert.match(stopped.out, /FAILED with \d+ difference\(s\) \(exit code of k6: 99, which is no verdict\)/);
  assert.match(stopped.out, /status_class in wave 0: expected POST api \/api\/session 2xx, observed POST api \/api\/session 4xx/);
  assert.deepEqual(filesWith(space.root, [...desk.issued, SECRET, USER]), []);
  assert.ok(![SECRET, USER, ...desk.issued].some((value) => `${passed.out}${failed.out}${stopped.out}`.includes(value)));

  // Without the check the saved result is not the old one.
  const compiled = await cli(command.slice(0, -1));
  assert.equal(compiled.code, EXIT_CODES.GREEN, compiled.err);
  assert.match(compiled.out, /not run; use --verify/);
  assert.match(fs.readFileSync(path.join(space.scripts, 'routes-member.k6.meta.json'), 'utf8'), /"status": "not_run",\n    "fidelity_verified": false/);
});

test('K6_* variables cannot raise the check, and the script sees its own variables only', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  save(space, checkout(desk.url), RULES);
  const raised = {
    K6_VUS: '5', K6_ITERATIONS: '5', K6_DURATION: '5s', K6_STAGES: '5s:5', K6_BATCH: '1', K6_OUT: `json=${path.join(space.root, 'out.json')}`, k6_vus: '5',
    HOST_ONLY_SECRET: 'quiet-meadow', QA_KEY_PROVIDER: 'quiet-meadow',
  };
  setEnv(t, raised);
  const result = await synth(space, { verify: true, env: { ...ENV, ...raised } });
  assert.equal(result.meta.fidelity.status, 'passed', JSON.stringify(result.meta.fidelity));
  assert.equal(desk.requests.length, 9, 'one iteration of one user');
  assert.equal(desk.requests.filter((request) => request.path === '/api/session').length, 1);
  assert.equal(fs.existsSync(path.join(space.root, 'out.json')), false);

  const { replay } = await replayChanged(space, desk, result, (script) => replaced(script, 'problem = null;', 'problem = Object.keys(__ENV).sort().join(" ");'));
  assert.equal(replay.problem, 'QA_ACTOR_MEMBER_SECRET QA_ACTOR_MEMBER_USER QA_PERF_API_ORIGIN QA_PERF_LINE_PREFIX QA_PERF_WEB_ORIGIN');
});

test('k6 runs in the jail: it reads no file of the workspace and reaches no other host', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  save(space, checkout(desk.url), RULES);
  const result = await synth(space);
  const planted = path.join(space.ws, 'inputs', 'note.txt');
  fs.writeFileSync(planted, 'quiet meadow');
  await assert.rejects(
    replayChanged(space, desk, result, (script) => replaced(script, 'let variables', `const planted = open(${JSON.stringify(planted)});\nlet variables`)),
    (error: Error) => /k6 did not start the script \(exit 107\)/.test(error.message) && !error.message.includes('quiet meadow'),
  );
  const elsewhere = ['https:', '', 'elsewhere.example.test'].join('/');
  const left = await replayChanged(space, desk, result, (script) => replaced(script, "const url = origins[surface] + '/'", `const url = (seq === 9 ? ${JSON.stringify(elsewhere)} : origins[surface]) + '/'`));
  assert.deepEqual(left.differences.map(({ dimension, observed }) => [dimension, observed]), [
    ['path_template', 'GET other /(other) failed'], ['status_class', 'GET other /(other) failed'],
  ]);
  assert.deepEqual(fs.readdirSync(space.tmp), []);
});

test('a profile of a real page becomes a script that passes the check', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  const env = { ...process.env, ...CREDENTIALS };
  await perfProfile({ workspaceDir: space.ws, routes: ['/desk'], actor: 'member', maxDurationMs: 4_000, tmpRoot: space.tmp, env });
  const refused = await refusal(synth(space));
  assert.deepEqual(refused.unresolved.map(({ problem }) => problem.replace(/^header "[a-z-]+"/, 'header')), [
    'header has no binding', 'query parameter "build" has no binding', 'query parameter "page" has no binding', 'header has no binding',
    'header has no binding', 'header has no binding', 'segment 3 of its path was hidden and has no binding',
  ]);
  save(space, JSON.parse(fs.readFileSync(path.join(space.perfDir, 'routes-member.trace.json'), 'utf8')) as PerfTrace, {
    auth: 'profile',
    extractions: [
      EXTRACTIONS[0],
      { var: 'cart', from_path_template: '/api/orders', method: 'GET', source: 'json', path: 'cart' },
      { var: 'csrf', from_path_template: '/api/profile', method: 'GET', source: 'json', path: 'csrf' },
    ],
    bindings: [
      ...BINDINGS.slice(0, 2),
      { to_path_template: '/api/orders', method: 'GET', in: 'query', name: 'page', value: '1' },
      { to_path_template: '/api/orders', method: 'GET', in: 'query', name: 'build', var: 'build' },
      BINDINGS[5],
    ],
  });
  desk.requests.length = 0;
  const { meta } = await synth(space, { verify: true });
  assert.deepEqual([meta.fidelity.status, meta.mode, meta.expected_waves.map((wave) => wave.calls.length)], ['passed', 'standalone', [1, 1, 2, 1]], JSON.stringify(meta.fidelity));
  assert.equal(desk.requests.length, 5);
  assert.ok(meta.expected_waves.every((wave) => wave.calls.every((call) => !('item_id' in call))), 'nobody checked anything');
  assert.deepEqual(filesWith(space.root, [...desk.issued, SECRET, USER]), []);
});

test('a recorded spec replays its own sign-in and its writes, and only its attributed calls keep a check item', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newWorkspace(t, desk.url);
  fs.writeFileSync(path.join(space.ws, 'e2e/web/orders-001.spec.ts'), `// case: orders-001
// tickets: [SUP-1]
// name: buy
// tags: [regression]
import { test, expect } from '@playwright/test';
import { signIn } from './support';
test('buy', async ({ page }) => {
  await signIn(page);
  await expect(page.getByText('cart 1')).toBeVisible();
  await test.step('orders-001.1.a: the order is saved', async () => {
    await page.getByRole('button', { name: 'Buy' }).click();
    await expect(page.getByText('bought')).toBeVisible();
  });
});
`);
  const { profile } = await perfProfile({ workspaceDir: space.ws, caseId: 'orders-001', tmpRoot: space.tmp, env: { ...process.env, ...CREDENTIALS } });
  const trace = JSON.parse(fs.readFileSync(path.join(space.perfDir, `${profile.journey.id}.trace.json`), 'utf8')) as PerfTrace;
  assert.equal(trace.complete, true, JSON.stringify(trace.warnings));
  const api = { to_surface: 'api', in: 'header' };
  const rules: Rules = {
    extractions: [
      { var: 'access', from_path_template: '/api/session', method: 'POST', source: 'json', path: 'data.access' },
      EXTRACTIONS[0],
      { var: 'cart', from_path_template: '/api/orders', method: 'GET', source: 'json', path: 'cart' },
      { var: 'item', from_path_template: '/api/orders', method: 'GET', source: 'json', path: 'items[0].id' },
      { var: 'csrf', from_path_template: '/api/profile', method: 'GET', source: 'header', name: 'x-csrf-token' },
      { var: 'order', from_path_template: '/api/orders', method: 'POST', source: 'json', path: 'id' },
    ],
    bindings: [
      { to_path_template: '/api/session', method: 'POST', in: 'body', json: { email: '{{env.QA_TEST_CRED_MEMBER_USER}}', password: '{{env.QA_ACTOR_MEMBER_SECRET}}' } },
      { ...api, name: 'authorization', template: 'Bearer {{access}}' },
      { ...api, name: 'x-csrf-token', var: 'csrf' },
      { to_path_template: '/api/orders', method: 'GET', in: 'query', name: 'page', value: 1 },
      { to_path_template: '/api/orders', method: 'GET', in: 'query', name: 'build', var: 'build' },
      BINDINGS[5],
      { to_path_template: '/api/orders', method: 'POST', in: 'body', json: { item: '{{item}}', quantity: 2 } },
      { to_path_template: '/api/orders/:id', method: 'GET', in: 'path', segment: 3, var: 'order' },
    ],
  };
  save(space, trace, rules);
  desk.requests.length = 0;
  const result = await synth(space, { journey: 'spec-orders-001', verify: true });
  assert.equal(result.meta.fidelity.status, 'passed', JSON.stringify(result.meta.fidelity));
  assert.deepEqual(desk.requests.map((request) => request.method === 'POST' ? request.path : '').filter(Boolean), ['/api/session', '/api/orders']);
  const items = result.meta.expected_waves.flatMap((wave) => wave.calls).map((call) => [`${call.method} ${call.path_template}`, call.item_id]);
  assert.deepEqual(items.slice(-2), [['POST /api/orders', 'orders-001.1.a'], ['GET /api/orders/:id', 'orders-001.1.a']]);
  assert.ok(items.slice(0, -2).every(([, item]) => item === undefined));
  assert.equal(scriptOf(space, result).match(/item: "orders-001\.1\.a"/g)?.length, 2);
  assert.deepEqual(result.meta.required_env_vars, ['QA_ACTOR_MEMBER_SECRET', 'QA_ACTOR_MEMBER_USER', 'QA_PERF_API_ORIGIN', 'QA_PERF_WEB_ORIGIN']);
  assert.deepEqual(filesWith(space.root, [...desk.issued, SECRET, USER]), []);
});
