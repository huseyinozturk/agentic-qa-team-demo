// Phase 4c of docs/adr/startup-onboarding-roadmap.md: a person approves a checked
// load script, `perf-run` runs it within the caps, and `perf-export` hands it over.
// `$0`: no model is called. Approvals, refusals and exports run everywhere. The
// load runs use the real k6 against an application on 127.0.0.1 that checks every
// value it gets; they are skipped where k6 is not installed.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import YAML from 'yaml';
import { ROOT } from '../../control/lib.ts';
import { main, type CliDeps } from '../cli.ts';
import { EXIT_CODES } from '../exit-codes.ts';
import { loadInbox } from '../inbox.ts';
import { secretForms } from '../orchestrator/actor-env.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { approvePerfRun, listPerfApprovals, MAX_APPROVALS_BYTES, revokePerfApproval, type PerfApproveOptions, type PerfApproveResult } from '../perf/approvals.ts';
import { perfExport, type PerfExportResult } from '../perf/export.ts';
import { findK6 } from '../perf/k6-runner.ts';
import { perfRun, problemsOf, takeTurn, type PerfRunOptions, type PerfRunResult } from '../perf/run.ts';
import { inspectPerfProfiles } from '../perf/store.ts';
import { perfSynth, type PerfSynthResult } from '../perf/synth.ts';
import { scriptEnv } from '../perf/target.ts';
import { PerfLoadError, SMOKE_CEILINGS, UNATTRIBUTED, type LoadMetrics, type PerfApproval, type PerfExportManifest, type PerfLoadRun, type PerfScriptMeta, type PerfTrace, type TraceRequest } from '../perf/types.ts';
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
const JAILED_K6 = { skip: process.platform === 'darwin' ? false : 'k6 in the Linux jails is not verified' };

// ---------------------------------------------------------------- the application

const USER = 'member@example.test';
const SECRET = "Harbor & 'Slate' 41";
const CREDENTIALS = { QA_TEST_CRED_MEMBER_USER: USER, QA_TEST_CRED_MEMBER_SECRET: SECRET };
/** The environment of the command: nothing of this computer, so that a test sees what is used. */
const ENV: NodeJS.ProcessEnv = { ...CREDENTIALS, PATH: process.env.PATH };
/** The caps of most approvals here. */
const CAPS = { maxVus: 3, maxDurationS: 2, maxRps: 20 };

type Desk = {
  url: string;
  host: string;
  hits: Array<{ call: string; at: number }>;
  /** The most requests that were open at the same time. */
  mostOpen: number;
  /** Every session, page key and token it handed out. */
  issued: string[];
  /** Answer this path with this status, or cut the connection with 0. */
  broken: Map<string, number>;
};

/** Its page key travels in a query value, so an address that k6 prints or writes would show it. */
async function startDesk(t: After): Promise<Desk> {
  const desk: Desk = { url: '', host: '', hits: [], mostOpen: 0, issued: [], broken: new Map() };
  const [sessions, builds, tokens] = [new Set<string>(), new Set<string>(), new Set<string>()];
  const issue = (known: Set<string>): string => {
    const value = crypto.randomBytes(16).toString('hex');
    desk.issued.push(value);
    known.add(value);
    return value;
  };
  let open = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    desk.hits.push({ call: `${req.method} ${url.pathname}`, at: performance.now() });
    desk.mostOpen = Math.max(desk.mostOpen, ++open);
    let body = '';
    for await (const chunk of req) body += chunk;
    const broken = desk.broken.get(url.pathname);
    if (broken === 0) {
      open -= 1;
      return void req.socket.destroy();
    }
    const send = (status: number, type: string, text: string, headers: http.OutgoingHttpHeaders = {}): void => {
      setTimeout(() => {
        open -= 1;
        res.writeHead(broken ?? status, { 'content-type': type, ...headers }).end(text);
      }, 15);
    };
    const json = (status: number, value: unknown, headers: http.OutgoingHttpHeaders = {}): void => send(status, 'application/json', JSON.stringify(value), headers);
    const given = (): Record<string, unknown> => (req.headers['content-type'] === 'application/json' ? JSON.parse(body) as Record<string, unknown> : {});

    if (url.pathname === '/desk') {
      const session = /(?:^|; )desk_sid=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
      return sessions.has(session) ? send(200, 'text/html', `<title>Desk</title><meta name="build" content="${issue(builds)}">`) : send(403, 'text/html', 'no session');
    }
    if (url.pathname === '/api/session') {
      const { email, password } = given();
      if (email !== USER || password !== SECRET) return json(401, { error: `no account ${email} with ${password}` });
      const access = issue(sessions);
      return json(200, { data: { access } }, { 'set-cookie': `desk_sid=${access}; Path=/; HttpOnly` });
    }
    if (!sessions.has(/^Bearer ([0-9a-f]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '')) return json(401, { error: 'no session' });
    if (url.pathname === '/api/profile') return json(200, { csrf: issue(tokens) });
    if (url.pathname === '/api/orders' && req.method === 'GET') return builds.has(url.searchParams.get('build') ?? '') ? json(200, { items: [{ id: 7 }] }) : json(400, { error: 'no such page' });
    if (url.pathname === '/api/orders') return tokens.has(String(req.headers['x-csrf-token'] ?? '')) && given().item === 7 ? json(201, { id: 9001 }) : json(422, { error: 'no such order' });
    return json(404, { error: 'nothing here' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  desk.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  desk.host = new URL(desk.url).host;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return desk;
}

// ---------------------------------------------------------------- the workspace

const FIXTURE = path.join(ROOT, 'v2', 'test', 'fixtures', 'onboarding-messy');
/** An address nobody listens on: enough for everything that is refused. */
const NOWHERE = 'http://127.0.0.1:9';
const REMOTE = ['https:', '', 'staging.example.test'].join('/');

type Space = { root: string; ws: string; controlDir: string; tmp: string; perfDir: string; approvals: string; script: string; meta: string; trace: string };

function newSpace(t: After, url = NOWHERE): Space {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-p4c-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.cpSync(FIXTURE, project, { recursive: true });
  const raw = YAML.parse(fs.readFileSync(path.join(FIXTURE, 'qa-project.yaml'), 'utf8')) as Record<string, any>;
  raw.surfaces.web.base_url = url;
  raw.surfaces.api = { base_url: `${url}/api`, enabled: true };
  raw.target.routes = ['/desk'];
  raw.target.allow_hosts = ['127.0.0.1', 'localhost', 'staging.example.test'];
  raw.actors = { member: { user_env: 'QA_TEST_CRED_MEMBER_USER', secret_env: 'QA_TEST_CRED_MEMBER_SECRET', role: 'member' }, visitor: { role: 'visitor' } };
  raw.auth = {
    mode: 'api-json',
    login_path: '/login',
    signed_in_marker: { testid: 'app-shell' },
    request: { surface: 'api', path: '/session', user_field: 'email', secret_field: 'password' },
    token: { response_field: 'data.access', store: 'local-storage', key: 'desk.access' },
  };
  fs.writeFileSync(path.join(project, 'qa-project.yaml'), YAML.stringify(raw));
  const ws = path.join(root, 'ws');
  const { controlDir } = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws, allowRemoteTarget: true });
  const tmp = path.join(root, 'tmp');
  const perfDir = path.join(controlDir, 'perf');
  for (const dir of [tmp, perfDir]) fs.mkdirSync(dir);
  return {
    root, ws, controlDir, tmp, perfDir, approvals: path.join(perfDir, 'approvals.json'), trace: path.join(perfDir, 'routes-member.trace.json'),
    script: path.join(perfDir, 'scripts', 'routes-member.k6.js'), meta: path.join(perfDir, 'scripts', 'routes-member.k6.meta.json'),
  };
}

/** The recorded journey: the page, two calls side by side, one write, and one call that was already broken. The API can have an address of its own. */
function traceOf(url: string, api = url): PerfTrace {
  const calls: Array<Partial<TraceRequest> & { at: [number, number] }> = [
    { surface: 'web', path: '/desk', resource_type: 'document', navigation: true, response_content_type: 'text/html', at: [0, 60] },
    { path: '/api/orders', query_params: ['build'], request_header_names: ['authorization'], at: [100, 160] },
    { path: '/api/profile', request_header_names: ['authorization'], at: [101, 165] },
    {
      method: 'POST', path: '/api/orders', request_header_names: ['authorization', 'content-type', 'x-csrf-token'], request_content_type: 'application/json',
      request_body_bytes: 10, status: 201, at: [200, 260],
    },
    { path: '/api/legacy', request_header_names: ['authorization'], status: 404, status_class: '4xx', at: [300, 360] },
  ];
  return {
    version: 1, kind: 'perf-trace', observed_only: true, journey: 'routes-member', mode: 'standalone', actor: 'member', web_url: url, api_url: `${api}/api`,
    spec: null, visits: [], captured_at: '2026-12-24T10:00:00.000Z', duration_ms: 5_000, complete: true, omitted_requests: 0, checks: [], warnings: [],
    requests: calls.map(({ at: [start, end], ...call }, index) => ({
      seq: index + 1, method: 'GET', surface: 'api', host: null, path: '', path_template: call.path, query_params: [], resource: index + 1, resource_type: 'fetch',
      navigation: false, route: '/desk', journey_step: 1, status: 200, status_class: '2xx', start_ms: start, end_ms: end, duration_ms: end - start,
      in_flight: calls.slice(0, index).filter((other) => other.at[1] > start).length, request_content_type: null, response_content_type: 'application/json',
      request_body_bytes: 0, response_body_bytes: 100, transfer_bytes: 300, request_header_names: [], redirected: false, observed_only: true, ...UNATTRIBUTED, ...call,
    }) as TraceRequest),
  };
}
/** Calls of one journey: the sign-in and the five above. */
const CALLS = 6;

const RULES = {
  version: 1, kind: 'perf-correlations',
  extractions: [
    { var: 'build', from_path_template: '/desk', method: 'GET', source: 'regex', pattern: '<meta name="build" content="([^"]+)">' },
    { var: 'item', from_seq: 2, source: 'json', path: 'items[0].id' },
    { var: 'csrf', from_seq: 3, source: 'json', path: 'csrf' },
  ],
  bindings: [
    { to_surface: 'api', in: 'header', name: 'authorization', template: 'Bearer {{auth_token}}' },
    { to_seq: 2, in: 'query', name: 'build', var: 'build' },
    { to_seq: 4, in: 'header', name: 'x-csrf-token', var: 'csrf' },
    { to_seq: 4, in: 'body', json: { item: '{{item}}' } },
  ],
};

const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const writeJson = (file: string, value: unknown): void => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const sha256 = (bytes: string | Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

/** Compile the journey, and check it with the real k6 when `verify` is set. */
function compile(space: Space, url: string, verify = false, api = url): Promise<PerfSynthResult> {
  writeJson(space.trace, traceOf(url, api));
  writeJson(path.join(space.perfDir, 'perf-correlations.json'), RULES);
  return perfSynth({ workspaceDir: space.ws, journey: 'routes-member', env: ENV, tmpRoot: space.tmp, verify });
}

const changeMeta = (space: Space, change: (meta: Record<string, any>) => void): void => {
  const meta = readJson<Record<string, any>>(space.meta);
  change(meta);
  writeJson(space.meta, meta);
};

/** A workspace whose script counts as checked. It writes what a passed check writes, so that it works without k6. */
async function checkedSpace(t: After, url = NOWHERE, api = url): Promise<Space> {
  const space = newSpace(t, url);
  await compile(space, url, false, api);
  changeMeta(space, (meta) => {
    meta.fidelity = {
      status: 'passed', fidelity_verified: true, verified_at: '2026-12-24T10:30:00.000Z', verified_target_hosts: meta.target_hosts, script_sha256: meta.script_sha256,
      k6_version: 'v2.0.0', k6_exit_code: 0,
    };
  });
  return space;
}

const approve = (space: Space, more: Partial<PerfApproveOptions> = {}): PerfApproveResult =>
  approvePerfRun({ workspaceDir: space.ws, journey: 'routes-member', approvedBy: 'human:kim', ...CAPS, ...more });
const run = (space: Space, more: Partial<PerfRunOptions> = {}): Promise<PerfRunResult> =>
  perfRun({ workspaceDir: space.ws, approval: 'PERF-APR-1', env: ENV, tmpRoot: space.tmp, ...more });
const exported = (space: Space, more: { journey?: string; out?: string } = {}): PerfExportResult =>
  perfExport({ workspaceDir: space.ws, journey: 'routes-member', out: path.join(space.root, 'bundle'), ...more });

/** The message of a refusal, which must be one of this phase and hold no secret. */
async function refusal(work: () => unknown): Promise<string> {
  const error = await (async () => work())().then(() => null, (caught: unknown) => caught);
  assert.ok(error instanceof PerfLoadError, `expected a refusal, got ${error}`);
  assert.ok(![USER, SECRET].some((value) => error.message.includes(value)), error.message);
  return error.message;
}

/** Every file below a folder, relative, sorted. */
const filesBelow = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).sort();

/** Every regular file below a folder that holds one of the values, in any form a file can hold it. */
function filesWith(dir: string, values: readonly string[]): string[] {
  const forms = [...new Set(values.flatMap(secretForms))];
  return filesBelow(dir).map((file) => path.join(dir, file)).filter((file) => fs.lstatSync(file).isFile())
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
  const feed = setInterval(() => watcher.postMessage(values().flatMap(secretForms)), 25);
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

// ---------------------------------------------------------------- approving

test('an approval names one checked script by its hash, its hosts, the parallel calls and three caps', async (t) => {
  const space = await checkedSpace(t);
  const meta = readJson<PerfScriptMeta>(space.meta);
  const first = approve(space, { now: '2026-12-24T11:00:00.000Z' });
  const { entry_sha256: seal, ...entry } = first.approval;
  assert.deepEqual(entry, {
    id: 'PERF-APR-1', journey: 'routes-member', script_sha256: sha256(fs.readFileSync(space.script)), target_hosts: ['127.0.0.1:9'], target_origins: { web: NOWHERE, api: NOWHERE }, batch_per_host: 6,
    max_vus: 3, max_duration_s: 2, max_rps: 20, approved_by: 'human:kim', approved_at: '2026-12-24T11:00:00.000Z', expires_at: null, status: 'active', revoked_at: null,
  });
  assert.match(seal, /^[0-9a-f]{64}$/);
  assert.equal(meta.script_sha256, entry.script_sha256);
  assert.deepEqual([first.version, first.file], [1, 'perf/approvals.json']);
  assert.match(first.warnings.join('\n'), /up to 641 requests for one run.*\n.*1 POST call\(s\), which can change data.*\n.*signs in again/);

  const second = approve(space, { approvedBy: 'human:sam@example.test', maxVus: SMOKE_CEILINGS.max_vus, maxDurationS: SMOKE_CEILINGS.max_duration_s, maxRps: SMOKE_CEILINGS.max_rps, now: '2026-12-24T11:00:00.000Z', expiresAt: '2026-12-24T12:00Z' });
  assert.deepEqual([second.approval.id, second.approval.expires_at], ['PERF-APR-2', '2026-12-24T12:00:00.000Z']);
  assert.deepEqual(readJson(space.approvals), { version: 1, kind: 'perf-approvals', approvals: [first.approval, second.approval] });
  assert.deepEqual(filesBelow(space.perfDir).filter((file) => /approvals/.test(file)), ['approvals.json'], 'no temporary file is left');
});

test('a script that never passed its check, failed it or was changed cannot be approved, run or exported', async (t) => {
  const desk = await startDesk(t);
  const space = await checkedSpace(t, desk.url);
  const [script, meta, trace] = [space.script, space.meta, space.trace].map((file) => fs.readFileSync(file));
  approve(space);
  const approvals = fs.readFileSync(space.approvals);
  const other = 'a'.repeat(64);
  const elsewhere = path.join(space.root, 'elsewhere');
  fs.writeFileSync(elsewhere, script!);
  const failed = { status: 'failed', fidelity_verified: false, checked_at: '2026-12-24T10:30:00.000Z', checked_target_hosts: [desk.host], script_sha256: sha256(script!), k6_version: 'v2.0.0', k6_exit_code: 99, differences: [], omitted_differences: 0 };
  const cases: Array<[string, RegExp, () => void]> = [
    ['no script', /has no perf\/scripts\/routes-member\.k6\.js; compile and check/, () => fs.rmSync(space.script)],
    ['no meta file', /has no perf\/scripts\/routes-member\.k6\.meta\.json/, () => fs.rmSync(space.meta)],
    ['not checked', /was never compared with its recording/, () => changeMeta(space, (raw) => { raw.fidelity = { status: 'not_run', fidelity_verified: false }; })],
    ['failed', /failed its check with 1 virtual user/, () => changeMeta(space, (raw) => { raw.fidelity = failed; })],
    ['passed, but not verified', /does not say that the check passed/, () => changeMeta(space, (raw) => { raw.fidelity.fidelity_verified = false; })],
    ['passed with another exit code', /k6_exit_code is not that of a passed check/, () => changeMeta(space, (raw) => { raw.fidelity.k6_exit_code = 99; })],
    ['checked another script', /is not the script that was checked: its SHA-256 differs/, () => changeMeta(space, (raw) => { raw.fidelity.script_sha256 = other; })],
    ['another hash in the meta file', /is not the script that was checked/, () => changeMeta(space, (raw) => { raw.script_sha256 = other; })],
    ['one more byte', /is not the script that was checked/, () => fs.appendFileSync(space.script, '\n')],
    ['the check ran elsewhere', /target_hosts are not the hosts of the check/, () => changeMeta(space, (raw) => { raw.fidelity.verified_target_hosts = ['staging.example.test']; })],
    ['no origins', /the file has no target_origins/, () => changeMeta(space, (raw) => { delete raw.target_origins; })],
    ['origins as a text', /target_origins is no object/, () => changeMeta(space, (raw) => { raw.target_origins = desk.url; })],
    ['an origin with a path', /target_origins\.web is no origin/, () => changeMeta(space, (raw) => { raw.target_origins.web = `${desk.url}/desk`; })],
    ['an origin with a slash', /target_origins\.api is no origin/, () => changeMeta(space, (raw) => { raw.target_origins.api = `${desk.url}/`; })],
    ['an origin with a query', /target_origins\.web is no origin/, () => changeMeta(space, (raw) => { raw.target_origins.web = `${desk.url}?a=b`; })],
    ['an origin with an account', /target_origins\.web is no origin/, () => changeMeta(space, (raw) => { raw.target_origins.web = desk.url.replace('//', '//kim@'); })],
    ['an origin of another kind', /target_origins\.web is no origin/, () => changeMeta(space, (raw) => { raw.target_origins.web = desk.url.replace('http:', 'ftp:'); })],
    ['no web origin', /target_origins\.web is no text/, () => changeMeta(space, (raw) => { raw.target_origins.web = null; })],
    ['an origin on another host', /target_origins and target_hosts do not agree/, () => changeMeta(space, (raw) => { raw.target_origins.api = NOWHERE; })],
    ['any variable of the host',/malformed|required_env_vars/, () => changeMeta(space, (raw) => { raw.required_env_vars.push('AWS_SECRET_ACCESS_KEY'); })],
    ['another journey', /belongs to another journey/, () => changeMeta(space, (raw) => { raw.journey = 'routes-guest'; })],
    ['an unknown field', /refused \(fail-closed\)/, () => changeMeta(space, (raw) => { raw.note = 'x'; })],
    ['a prototype key', /prototype key/, () => fs.writeFileSync(space.meta, meta!.toString('utf8').replace('{', '{"__proto__": {"fidelity_verified": true},'))],
    ['no JSON', /refused \(fail-closed\)/, () => fs.writeFileSync(space.meta, '{')],
    ['a linked script', /unreadable or unsafe \(fail-closed\)/, () => { fs.rmSync(space.script); fs.symlinkSync(elsewhere, space.script); }],
    ['a linked meta file', /unreadable or unsafe \(fail-closed\)/, () => { fs.writeFileSync(elsewhere, meta!); fs.rmSync(space.meta); fs.symlinkSync(elsewhere, space.meta); }],
  ];
  for (const [name, expected, change] of cases) {
    change();
    for (const work of [() => approve(space), () => run(space), () => exported(space)]) assert.match(await refusal(work), expected, name);
    const [listed] = listPerfApprovals(space.ws);
    assert.equal(listed!.state, 'refused', name);
    assert.match(listed!.detail!, expected, name);
    for (const [file, bytes] of [[space.script, script], [space.meta, meta]] as const) {
      fs.rmSync(file, { force: true });
      fs.writeFileSync(file, bytes!);
    }
  }
  // The script is still the checked one, but its recording is not there as it was.
  fs.writeFileSync(elsewhere, trace!);
  const recordings: Array<[string, RegExp, () => void]> = [
    ['recorded again', /was recorded again after its script was compiled/, () => writeJson(space.trace, { ...JSON.parse(trace!.toString('utf8')) as object, duration_ms: 5_001 })],
    ['no recording', /has no perf\/routes-member\.trace\.json/, () => fs.rmSync(space.trace)],
    ['a broken recording', /is no trace of perf-profile \(fail-closed\)/, () => fs.writeFileSync(space.trace, trace!.subarray(0, 100))],
    ['a linked recording', /the trace is unreadable or unsafe \(fail-closed\)/, () => { fs.rmSync(space.trace); fs.symlinkSync(elsewhere, space.trace); }],
  ];
  for (const [name, expected, change] of recordings) {
    change();
    for (const work of [() => approve(space), () => run(space), () => exported(space)]) assert.match(await refusal(work), expected, name);
    const [listed] = listPerfApprovals(space.ws);
    assert.equal(listed!.state, 'refused', name);
    assert.match(listed!.detail!, expected, name);
    fs.rmSync(space.trace, { force: true });
    fs.writeFileSync(space.trace, trace!);
  }

  assert.equal(listPerfApprovals(space.ws)[0]!.state, 'runnable', 'everything is as it was approved again');
  assert.deepEqual(fs.readFileSync(space.approvals), approvals, 'no refusal wrote an approval');
  assert.equal(desk.hits.length, 0, 'nothing was sent');
  assert.deepEqual([fs.existsSync(path.join(space.perfDir, 'runs')), fs.existsSync(path.join(space.root, 'bundle')), fs.readdirSync(space.tmp)], [false, false, []]);
});

test('an approval needs the name of a person, all three caps within the ceilings, and an end in the future', async (t) => {
  const space = await checkedSpace(t);
  const now = '2026-12-24T11:00:00.000Z';
  const cases: Array<[Partial<PerfApproveOptions>, RegExp]> = [
    [{ approvedBy: undefined }, /--by is required/],
    ...['kim', 'human:', 'agent:strategist', 'human:kim‮', 'human:kim\n', 'human:a b'].map((approvedBy): [Partial<PerfApproveOptions>, RegExp] => [{ approvedBy }, /--by must name a person as human:<name>/]),
    [{ approvedBy: `human:${'0123456789abcdef'.repeat(2)}` }, /--by holds what looks like a secret/],
    [{ maxVus: undefined }, /--max-vus is required/], [{ maxDurationS: undefined }, /--max-duration-s is required/], [{ maxRps: undefined }, /--max-rps is required/],
    [{ maxVus: 11 }, /--max-vus must be a whole number from 1 to 10; export the script with perf-export/], [{ maxDurationS: 61 }, /--max-duration-s must be a whole number from 1 to 60/],
    [{ maxRps: 26 }, /--max-rps must be a whole number from 1 to 25/], [{ maxVus: 0 }, /from 1 to 10/], [{ maxRps: 2.5 }, /from 1 to 25/], [{ maxDurationS: Number.NaN }, /from 1 to 60/],
    ...['tomorrow', '2027-01-31', '2027-02-30T10:00:00Z', '2027-01-31T18:00:00+03:00', '2027-01-31T25:00:00Z'].map((expiresAt): [Partial<PerfApproveOptions>, RegExp] => [{ expiresAt }, /--expires-at must be a UTC time/]),
    [{ expiresAt: now }, /--expires-at must be in the future/], [{ expiresAt: '2026-12-24T10:59:59Z' }, /--expires-at must be in the future/],
    [{ journey: 'routes-nobody' }, /has no perf\/scripts\/routes-nobody/], [{ journey: '../routes-member' }, /--journey must be the name of a saved journey/],
    [{ workspaceDir: path.join(space.root, 'nowhere') }, /workspace does not exist/],
  ];
  for (const [more, expected] of cases) assert.match(await refusal(() => approve(space, { now, ...more })), expected, JSON.stringify(more));
  assert.equal(fs.existsSync(space.approvals), false);
});

test('an approvals file that was edited by hand, linked or broken stops every command', async (t) => {
  const desk = await startDesk(t);
  const space = await checkedSpace(t, desk.url);
  approve(space);
  approve(space, { approvedBy: 'human:sam' });
  revokePerfApproval(space.ws, 'PERF-APR-2');
  const good = fs.readFileSync(space.approvals, 'utf8');
  type Raw = { approvals: Array<Record<string, any>>; [key: string]: unknown };
  const edited = (change: (raw: Raw) => void) => () => {
    const raw = JSON.parse(good) as Raw;
    change(raw);
    writeJson(space.approvals, raw);
  };
  const outside = path.join(space.root, 'outside.json');
  const cases: Array<[string, RegExp, () => void]> = [
    ['a raised cap', /was changed after it was written: its hash differs/, edited(({ approvals }) => { approvals[0]!.max_vus = 10; })],
    ['a cap over the ceiling', /max_rps must be a whole number from 1 to 25/, edited(({ approvals }) => { approvals[0]!.max_rps = 500; })],
    ['another host', /its hash differs/, edited(({ approvals }) => { Object.assign(approvals[0]!, { target_hosts: ['staging.example.test'], target_origins: { web: REMOTE, api: REMOTE } }); })],
    ['another scheme', /its hash differs/, edited(({ approvals }) => { approvals[0]!.target_origins.web = desk.url.replace('http:', 'https:'); })],
    ['no API any more', /its hash differs/, edited(({ approvals }) => { approvals[0]!.target_origins.api = null; })],
    ['an origin on another host', /target_origins and target_hosts do not agree/, edited(({ approvals }) => { approvals[0]!.target_origins.api = REMOTE; })],
    ['an origin with a path', /approvals\[0\]\.target_origins\.web is no origin/, edited(({ approvals }) => { approvals[0]!.target_origins.web += '/desk'; })],
    ['no origins', /approvals\[0\] has no target_origins/, edited(({ approvals }) => { delete approvals[0]!.target_origins; })],
    ['another script', /its hash differs/, edited(({ approvals }) => { approvals[0]!.script_sha256 = 'b'.repeat(64); })],
    ['a revoked entry made active', /its hash differs/, edited(({ approvals }) => { Object.assign(approvals[1]!, { status: 'active', revoked_at: null }); })],
    ['half revoked', /status and .*revoked_at do not agree/, edited(({ approvals }) => { approvals[1]!.status = 'active'; })],
    ['an entry that is gone', /out of order: an entry was removed/, edited(({ approvals }) => { approvals.shift(); })],
    ['another order', /out of order/, edited(({ approvals }) => { approvals.reverse(); })],
    ['an unknown field', /cannot be trusted/, edited(({ approvals }) => { approvals[0]!.note = 'x'; })],
    ['no approver', /approved_by must name a person/, edited(({ approvals }) => { approvals[0]!.approved_by = 'agent:x'; })],
    ['another kind', /kind or version is not that of an approvals file/, edited((raw) => { raw.kind = 'perf-approval'; })],
    ['a prototype key', /prototype key/, () => fs.writeFileSync(space.approvals, good.replace('{', '{"__proto__": {},'))],
    ['a key twice', /cannot be trusted/, () => fs.writeFileSync(space.approvals, good.replace('"max_vus": 3', '"max_vus": 3, "max_vus": 10'))],
    ['no JSON', /cannot be trusted/, () => fs.writeFileSync(space.approvals, '')],
    ['null', /cannot be trusted/, () => fs.writeFileSync(space.approvals, 'null')],
    ['too large', /cannot be trusted/, () => fs.writeFileSync(space.approvals, good + ' '.repeat(MAX_APPROVALS_BYTES))],
    ['a link', /cannot be trusted/, () => { fs.writeFileSync(outside, good); fs.symlinkSync(outside, space.approvals); }],
  ];
  for (const [name, expected, change] of cases) {
    change();
    const before = fs.readFileSync(space.approvals);
    for (const work of [() => approve(space), () => listPerfApprovals(space.ws), () => revokePerfApproval(space.ws, 'PERF-APR-1'), () => run(space)]) {
      const message = await refusal(work);
      assert.match(message, /perf\/approvals\.json cannot be trusted \(fail-closed\)/, name);
      assert.match(message, expected, name);
    }
    assert.deepEqual(fs.readFileSync(space.approvals), before, `${name}: nothing was repaired or overwritten`);
    fs.rmSync(space.approvals);
  }
  fs.writeFileSync(space.approvals, good);
  assert.equal(listPerfApprovals(space.ws).length, 2);

  // A folder that is a link is refused too.
  for (const dir of ['runs', 'scripts', '']) {
    const real = path.join(space.perfDir, dir);
    if (dir === 'runs') fs.mkdirSync(real);
    fs.renameSync(real, path.join(space.root, 'moved'));
    fs.symlinkSync(path.join(space.root, 'moved'), real);
    for (const work of [() => approve(space), () => listPerfApprovals(space.ws), () => run(space), () => exported(space)]) assert.match(await refusal(work), /must be a real directory, not a symlink/, dir);
    fs.unlinkSync(real);
    fs.renameSync(path.join(space.root, 'moved'), real);
  }
  assert.equal(desk.hits.length, 0, 'nothing was sent');
});

test('the list says which approvals perf-run would accept now, and a revoked one never comes back', async (t) => {
  const desk = await startDesk(t);
  const space = await checkedSpace(t, desk.url);
  assert.deepEqual(listPerfApprovals(space.ws), []);
  const at = (hour: number): string => `2026-12-24T${hour}:00:00.000Z`;
  approve(space, { now: at(11) });
  approve(space, { now: at(11), expiresAt: at(12) });
  approve(space, { now: at(11) });
  const states = (now: string, status?: 'active' | 'revoked' | 'all'): string[] => listPerfApprovals(space.ws, { now, status }).map(({ id, state }) => `${id} ${state}`);
  assert.deepEqual(states(at(11)), ['PERF-APR-1 runnable', 'PERF-APR-2 runnable', 'PERF-APR-3 runnable']);
  assert.deepEqual(states(at(12)), ['PERF-APR-1 runnable', 'PERF-APR-2 refused', 'PERF-APR-3 runnable'], 'the end itself is too late');
  assert.match(listPerfApprovals(space.ws, { now: at(12) })[1]!.detail!, /approval PERF-APR-2 expired at 2026-12-24T12:00:00\.000Z/);

  const revoked = revokePerfApproval(space.ws, 'PERF-APR-3', { now: at(13) });
  assert.deepEqual([revoked.status, revoked.revoked_at], ['revoked', at(13)]);
  assert.deepEqual(states(at(11)), ['PERF-APR-1 runnable', 'PERF-APR-2 runnable', 'PERF-APR-3 revoked']);
  assert.deepEqual([states(at(11), 'active').length, states(at(11), 'revoked')], [2, ['PERF-APR-3 revoked']]);
  assert.match(await refusal(() => revokePerfApproval(space.ws, 'PERF-APR-3')), /already revoked, since 2026-12-24T13:00:00\.000Z/);
  assert.match(await refusal(() => revokePerfApproval(space.ws, 'PERF-APR-9')), /there is no approval PERF-APR-9/);
  assert.match(await refusal(() => revokePerfApproval(space.ws, '__proto__')), /--revoke must be the id/);
  assert.match(await refusal(() => run(space, { approval: 'PERF-APR-3' })), /approval PERF-APR-3 was revoked/);
  assert.equal(approve(space).approval.id, 'PERF-APR-4', 'the id is not used again');

  // The same journey, compiled for more parallel calls: another script, so every approval is stale.
  await perfSynth({ workspaceDir: space.ws, journey: 'routes-member', env: ENV, tmpRoot: space.tmp, batchPerHost: 2 });
  changeMeta(space, (meta) => {
    meta.fidelity = { status: 'passed', fidelity_verified: true, verified_at: at(14), verified_target_hosts: meta.target_hosts, script_sha256: meta.script_sha256, k6_version: 'v2.0.0', k6_exit_code: 0 };
  });
  assert.deepEqual(states(at(11), 'active'), ['PERF-APR-1 refused', 'PERF-APR-2 refused', 'PERF-APR-4 refused']);
  assert.match(await refusal(() => run(space)), /is not the one that approval PERF-APR-1 names: its SHA-256 differs; a person must approve the new one/);
  assert.equal(desk.hits.length, 0, 'nothing was sent');
});

// ---------------------------------------------------------------- refused before k6 starts

test('perf-run sends nothing when the approval, the host, a cap, a variable or --out does not fit', async (t) => {
  const desk = await startDesk(t);
  const other = await startDesk(t);
  const space = await checkedSpace(t, desk.url);
  approve(space, { now: '2026-12-24T11:00:00.000Z', expiresAt: '2026-12-24T12:00:00Z' });
  approve(space);
  revokePerfApproval(space.ws, 'PERF-APR-2');
  const inTime = { now: '2026-12-24T11:30:00.000Z' };
  const port = desk.host.split(':')[1]!;
  const link = path.join(space.root, 'linked.md');
  fs.symlinkSync(path.join(space.root, 'target.md'), link);
  const cases: Array<[Partial<PerfRunOptions>, RegExp]> = [
    [{ approval: '' }, /--approval must be the id/], [{ approval: 'constructor' }, /--approval must be the id/], [{ approval: 'PERF-APR-01' }, /--approval must be the id/],
    [{ approval: 'PERF-APR-7' }, /there is no approval PERF-APR-7/], [{ approval: 'PERF-APR-2' }, /was revoked/], [{ now: '2026-12-24T12:00:00.000Z' }, /expired at/],
    [{ webUrl: other.url, apiUrl: `${other.url}/api` }, /is not what approval PERF-APR-1 names .*nothing was sent/], [{ apiUrl: `${other.url}/api` }, /is not what approval PERF-APR-1 names/],
    [{ webUrl: `http://localhost:${port}` }, /is not what approval PERF-APR-1 names/], [{ webUrl: REMOTE, apiUrl: `${REMOTE}/api` }, /requires --allow-remote-target/],
    [{ webUrl: REMOTE, apiUrl: `${REMOTE}/api`, allowRemoteTarget: true }, /the target staging\.example\.test is not what approval PERF-APR-1 names/],
    [{ webUrl: `${desk.url}/other` }, /same base path/],
    [{ vus: 4 }, /--vus 4 is more than approval PERF-APR-1 allows \(3\); nothing was sent/], [{ durationS: 3 }, /--duration-s 3 is more than/], [{ rps: 21 }, /--rps 21 is more than/],
    [{ vus: SMOKE_CEILINGS.max_vus + 1 }, /--vus 11 is more than/], [{ vus: 0 }, /--vus must be a whole number from 1/], [{ rps: 0.5 }, /--rps must be a whole number/], [{ durationS: -1 }, /--duration-s must be/],
    [{ env: { PATH: process.env.PATH } }, /needs environment variables that are not set: QA_ACTOR_MEMBER_SECRET, QA_ACTOR_MEMBER_USER/],
    ...['\n', '\r', '\0'].flatMap((mark): Array<[Partial<PerfRunOptions>, RegExp]> => [
      [{ env: { ...ENV, QA_TEST_CRED_MEMBER_SECRET: `${SECRET}${mark}x-role: admin` } }, /the run cannot use a value with a line break or a NUL character: QA_ACTOR_MEMBER_SECRET \(/],
      [{ env: { ...ENV, QA_TEST_CRED_MEMBER_USER: `${USER}${mark}` } }, /cannot use a value with a line break or a NUL character: QA_ACTOR_MEMBER_USER \(/],
    ]),
    [{ env: { ...ENV, QA_K6_BIN: path.join(space.ws, 'k6') } }, /QA_K6_BIN names no program/],
    [{ out: path.join(space.root, 'run.txt') }, /must name a \.md file/], [{ out: path.join(ROOT, 'run.md') }, /outside the repository/], [{ out: path.join(space.ws, 'run.md') }, /outside the workspace/],
    [{ out: path.join(space.controlDir, 'run.md') }, /outside the control folder/], [{ out: link }, /must not be a symlink/], [{ out: path.join(space.root, 'no', 'run.md') }, /directory does not exist/],
  ];
  for (const [more, expected] of cases) assert.match(await refusal(() => run(space, { ...inTime, ...more })), expected, JSON.stringify(more));
  assert.deepEqual([desk.hits.length, other.hits.length], [0, 0], 'nothing was sent');
  assert.equal(fs.existsSync(path.join(space.perfDir, 'runs')), false);
  assert.deepEqual([fs.readdirSync(space.tmp), fs.existsSync(path.join(space.root, 'target.md'))], [[], false]);
});

test('a run keeps the origin of each surface: the two swapped, or one without encryption, sends nothing', async (t) => {
  const [web, api] = [await startDesk(t), await startDesk(t)];
  setEnv(t, { ...CREDENTIALS, QA_K6_BIN: undefined });
  const refused = async (space: Space, flags: string[], expected: string): Promise<void> => {
    const { code, out, err } = await cli(['perf-run', '--workspace', space.ws, '--approval', 'PERF-APR-1', ...flags]);
    assert.deepEqual([code, out, err], [EXIT_CODES.INFRA_OR_PAUSED, '', `v2 error: ${expected}`], flags.join(' '));
  };

  // The API gets the writes and the sign-in, so its host is not the one of the web application.
  const apart = await checkedSpace(t, web.url, api.url);
  const { approval } = approve(apart);
  assert.deepEqual([approval.target_origins, approval.target_hosts], [{ web: web.url, api: api.url }, [web.host, api.host].sort()]);
  assert.deepEqual(exported(apart).manifest.target_origins, approval.target_origins);
  await refused(apart, ['--web-url', api.url, '--api-url', `${web.url}/api`], `the target web ${api.url}, API ${web.url} is not what approval PERF-APR-1 names (web ${web.url}, API ${api.url}); nothing was sent`);

  // The host and the port are the approved ones, also where the scheme decides about the port.
  for (const plain of [web.url, 'http://127.0.0.1']) {
    const secure = plain.replace('http:', 'https:');
    const encrypted = await checkedSpace(t, secure);
    assert.deepEqual(approve(encrypted).approval.target_origins, { web: secure, api: secure });
    const names = `is not what approval PERF-APR-1 names (web ${secure}, API ${secure}); nothing was sent`;
    await refused(encrypted, ['--web-url', plain, '--api-url', `${plain}/api`], `the target web ${plain}, API ${plain} ${names}`);
    await refused(encrypted, ['--web-url', plain], `the target web ${plain}, API ${secure} ${names}`);
    await refused(encrypted, ['--api-url', `${plain}/api`], `the target web ${secure}, API ${plain} ${names}`);

    // The script holds no address, so a new check without encryption leaves its hash and its hosts as they were.
    changeMeta(encrypted, (meta) => { meta.target_origins = { web: plain, api: plain }; });
    const stale = `the last check of routes-member ran against web ${plain}, API ${plain}, but approval PERF-APR-1 is for web ${secure}, API ${secure}`;
    await refused(encrypted, ['--web-url', plain, '--api-url', `${plain}/api`], stale);
    const [listed] = listPerfApprovals(encrypted.ws);
    assert.deepEqual([listed!.state, listed!.detail], ['refused', stale]);
  }
  assert.deepEqual([web.hits.length, api.hits.length], [0, 0], 'nothing was sent');
  assert.equal(fs.existsSync(path.join(apart.perfDir, 'runs')), false);
});

test('no variable of a script can hold a line break or a NUL character, and the message does not repeat the value', () => {
  const names = ['QA_ACTOR_MEMBER_SECRET', 'QA_PERF_VALUE_BOARD', 'QA_PERF_WEB_ORIGIN'];
  const values = (secret: string, board: string): Record<string, string> => scriptEnv(names, { webUrl: `${NOWHERE}/shop` }, { QA_ACTOR_MEMBER_SECRET: secret }, { QA_PERF_VALUE_BOARD: board }, 'the check');
  assert.deepEqual(values(SECRET, 'north\twing'), { QA_ACTOR_MEMBER_SECRET: SECRET, QA_PERF_VALUE_BOARD: 'north\twing', QA_PERF_WEB_ORIGIN: NOWHERE });
  const refusedFor = (secret: string, board: string, message: string): void =>
    assert.throws(() => values(secret, board), { name: 'PerfSynthError', message: `the check ${message} (QA_ACTOR_* come from user_env and secret_env of the actor)` });
  for (const mark of ['\n', '\r', '\r\n', '\0']) {
    refusedFor(SECRET, `north${mark}wing`, 'cannot use a value with a line break or a NUL character: QA_PERF_VALUE_BOARD');
    refusedFor(`${SECRET}${mark}`, `${mark}north`, 'cannot use a value with a line break or a NUL character: QA_ACTOR_MEMBER_SECRET, QA_PERF_VALUE_BOARD');
  }
  refusedFor(SECRET, ' \n', 'needs environment variables that are not set: QA_PERF_VALUE_BOARD');
});

test('a time in another spelling is refused before it can make the approvals file unreadable', async (t) => {
  const desk = await startDesk(t);
  const space = await checkedSpace(t, desk.url);
  approve(space);
  const before = fs.readFileSync(space.approvals);
  for (const now of ['2026-12-24T11:00:00Z', '2026-12-24T11:00:00.000+00:00', '2026-12-24', '2026-02-30T11:00:00.000Z', 'tomorrow', '', 1_798_110_000_000 as unknown as string]) {
    for (const work of [() => approve(space, { now }), () => listPerfApprovals(space.ws, { now }), () => revokePerfApproval(space.ws, 'PERF-APR-1', { now }), () => run(space, { now })]) {
      assert.match(await refusal(work), /^now is no ISO-8601 UTC timestamp$/, String(now));
    }
  }
  assert.deepEqual(fs.readFileSync(space.approvals), before);
  assert.equal(listPerfApprovals(space.ws)[0]!.state, 'runnable');
  assert.equal(desk.hits.length, 0, 'nothing was sent');
});

// ---------------------------------------------------------------- one run at a time

const markOf = (space: Space): string => path.join(space.perfDir, 'runs', '.running');
const filesOfRuns = (space: Space): string[] => fs.readdirSync(path.dirname(markOf(space))).sort();
/** The number of a process that has ended. */
const deadProcess = (): number => spawnSync(process.execPath, ['-e', '']).pid;
const BUSY = /another load run of this workspace is going on \(process (\d+|unknown)\); wait for it, or delete perf\/runs\/\.running/;

/** Let something happen right before this file is opened for the first time. */
function beforeOpening(t: TestContext, file: string, writing: boolean, act: () => void): void {
  const open = fs.openSync;
  let done = false;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (!done && args[0] === file && ((Number(args[1]) & fs.constants.O_CREAT) !== 0) === writing) {
      done = true;
      act();
    }
    return open(...args);
  });
}

test('the mark of a run holds its process, and only the mark of a process that is dead for sure is taken away', (t) => {
  const space = newSpace(t);
  const mark = markOf(space);
  const endTurn = takeTurn(space.controlDir);
  assert.equal(fs.readFileSync(mark, 'utf8'), `${process.pid}\n`);
  assert.throws(() => takeTurn(space.controlDir), BUSY);
  endTurn();
  assert.deepEqual(filesOfRuns(space), []);

  const dead = deadProcess();
  for (const content of [`${dead}\n`, `${dead}`]) {
    fs.writeFileSync(mark, content);
    const end = takeTurn(space.controlDir);
    assert.deepEqual([fs.readFileSync(mark, 'utf8'), filesOfRuns(space)], [`${process.pid}\n`, ['.running']]);
    end();
    assert.deepEqual(filesOfRuns(space), []);
  }

  // A part of these reads as the number of a dead process, and no process can have the last number.
  for (const content of ['', '\n', 'x', '0', '-1', `${dead}x`, `${dead} 1`, ` ${dead}`, `${dead}\n\n`, `${dead}\nx`, `0${dead}`, `${dead}.5`, `${dead}\n${' '.repeat(64)}`, '12345678901', '9999999999']) {
    fs.writeFileSync(mark, content);
    assert.throws(() => takeTurn(space.controlDir), BUSY, JSON.stringify(content));
    assert.deepEqual([fs.readFileSync(mark, 'utf8'), filesOfRuns(space)], [content, ['.running']], 'the mark stays as it is');
  }
  fs.rmSync(mark);

  // A link is not followed, wherever it leads.
  const outside = path.join(space.root, 'outside');
  fs.writeFileSync(outside, `${dead}\n`);
  for (const target of [outside, path.join(space.root, 'nothing')]) {
    fs.symlinkSync(target, mark);
    assert.throws(() => takeTurn(space.controlDir), /perf\/runs\/\.running in the control folder is no regular file \(refused\)/);
    assert.equal(fs.readlinkSync(mark), target);
    fs.unlinkSync(mark);
  }
  assert.deepEqual([fs.readFileSync(outside, 'utf8'), fs.existsSync(path.join(space.root, 'nothing'))], [`${dead}\n`, false]);
  fs.mkdirSync(mark);
  assert.throws(() => takeTurn(space.controlDir), /is no regular file \(refused\)/);
});

test('the end of a run takes away its own mark and never the one of another run', (t) => {
  const space = newSpace(t);
  const mark = markOf(space);
  const later = new Date(Date.now() + 60_000);
  const replacements: Array<[string, () => void]> = [
    ['a new file', () => { fs.writeFileSync(`${mark}.new`, '4711\n'); fs.renameSync(`${mark}.new`, mark); }],
    // What a file system does that gives the number of a deleted file to the next one.
    ['a file with the same number', () => { fs.writeFileSync(mark, '4711\n'); fs.utimesSync(mark, later, later); }],
    ['a link', () => { fs.writeFileSync(path.join(space.root, 'other'), '4711\n'); fs.rmSync(mark); fs.symlinkSync(path.join(space.root, 'other'), mark); }],
  ];
  for (const [name, replace] of replacements) {
    const endTurn = takeTurn(space.controlDir);
    replace();
    endTurn();
    assert.equal(fs.readFileSync(mark, 'utf8'), '4711\n', name);
    fs.unlinkSync(mark);
  }
  const endTurn = takeTurn(space.controlDir);
  fs.rmSync(mark);
  endTurn();
  assert.deepEqual(filesOfRuns(space), []);
});

test('a run that ends while its mark is read leaves the turn to the next one', async (t) => {
  for (const [name, writing] of [['before the mark is read', true], ['while the mark is read', false]] as const) {
    await t.test(name, (inner) => {
      const space = newSpace(inner);
      const mark = markOf(space);
      const endFirst = takeTurn(space.controlDir);
      if (writing) {
        // The system has already answered that the file exists.
        const open = fs.openSync;
        let answered = false;
        inner.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
          try {
            return open(...args);
          } catch (error) {
            if (!answered && args[0] === mark) endFirst();
            answered = true;
            throw error;
          }
        });
      } else beforeOpening(inner, mark, false, endFirst);
      const endTurn = takeTurn(space.controlDir);
      assert.equal(fs.readFileSync(mark, 'utf8'), `${process.pid}\n`);
      endTurn();
      assert.deepEqual(filesOfRuns(space), []);
    });
  }
});

test('of several runs that find the mark of a killed one, none takes away the new mark of another', async (t) => {
  const space = newSpace(t);
  const mark = markOf(space);
  const dead = deadProcess();
  fs.mkdirSync(path.dirname(mark));

  // A faster run took the turn after this one had read the old mark.
  await t.test('the mark is read again', (inner) => {
    fs.writeFileSync(mark, `${dead}\n`);
    beforeOpening(inner, `${mark}.reclaim`, true, () => fs.writeFileSync(mark, `${process.ppid}\n`));
    assert.throws(() => takeTurn(space.controlDir), new RegExp(`going on \\(process ${process.ppid}\\)`));
    assert.deepEqual([fs.readFileSync(mark, 'utf8'), filesOfRuns(space)], [`${process.ppid}\n`, ['.running']]);
  });

  await t.test('only one does it at a time', () => {
    fs.writeFileSync(mark, `${dead}\n`);
    fs.writeFileSync(`${mark}.reclaim`, `${process.ppid}\n`);
    assert.throws(() => takeTurn(space.controlDir), /is taking the place of one that was killed; try again, or delete perf\/runs\/\.running\.reclaim in the control folder when there is none/);
    assert.deepEqual([fs.readFileSync(mark, 'utf8'), fs.readFileSync(`${mark}.reclaim`, 'utf8')], [`${dead}\n`, `${process.ppid}\n`]);
    fs.rmSync(`${mark}.reclaim`);
  });

  // Processes that take turns for a while. Most of them leave their mark behind like a run that was killed.
  const inside = path.join(space.root, 'inside');
  const program = `
    import fs from 'node:fs';
    const { takeTurn } = await import(process.argv[1]);
    const [controlDir, mark, inside, dead] = process.argv.slice(2);
    const seen = { turns: 0, together: 0, errors: [] };
    for (const end = Date.now() + 1500; Date.now() < end;) {
      let endTurn;
      try {
        endTurn = takeTurn(controlDir);
      } catch (error) {
        if (error.name !== 'PerfLoadError') seen.errors.push(String(error));
        continue;
      }
      seen.turns += 1;
      try { fs.mkdirSync(inside); } catch { seen.together += 1; }
      fs.rmSync(inside, { recursive: true, force: true });
      if (seen.turns % 4 === 0) endTurn();
      else fs.writeFileSync(mark, dead + '\\n');
    }
    console.log(JSON.stringify(seen));
  `;
  fs.writeFileSync(mark, `${dead}\n`);
  const results = await Promise.all(Array.from({ length: 4 }, () => new Promise<{ turns: number; together: number; errors: string[] }>((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', program, pathToFileURL(path.join(ROOT, 'v2', 'perf', 'run.ts')).href, space.controlDir, mark, inside, String(dead)], { timeout: 60_000 },
      (error, out) => (error ? reject(error) : resolve(JSON.parse(out) as { turns: number; together: number; errors: string[] })));
  })));
  assert.deepEqual(results.map(({ together, errors }) => [together, errors]), results.map(() => [0, []]), JSON.stringify(results));
  assert.ok(results.reduce((sum, { turns }) => sum + turns, 0) > 20, JSON.stringify(results));
  assert.equal(fs.existsSync(`${mark}.reclaim`), false);
});

// ---------------------------------------------------------------- what k6 reports

type Metrics = Record<string, { values?: Record<string, number>; thresholds?: Record<string, { ok: boolean }> }>;

/** Numbers of a good run of 2 seconds with 3 users, as k6 prints them. */
const goodMetrics = (): Metrics => ({
  iterations: { values: { count: 5, rate: 2.5 } }, http_reqs: { values: { count: 30, rate: 15 } }, http_req_failed: { values: { passes: 5, fails: 25, rate: 1 / 6 } },
  checks: { values: { passes: 35, fails: 0, rate: 1 }, thresholds: { 'rate==1': { ok: true } } },
  http_req_duration: { values: { min: 1.2345, avg: 2, med: 2, max: 9.999, 'p(90)': 5, 'p(95)': 6 } }, vus_max: { values: { value: 3, min: 3, max: 3 } },
});

/** A program that takes the place of k6 in the same jail. It checks that it got the caps as flags and no `K6_*` variable. */
function fakeK6(space: Space, stdout: string, exit = 0, flags = '--vus 3 --duration 2s --rps 20 ', seconds = 0): string {
  const file = path.join(space.root, 'fake-k6');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ "$1" = version ]; then echo "k6 v0.0.0-fake"; exit 0; fi',
    // Exit codes that no test expects.
    'if env | grep -qi "^k6_"; then exit 41; fi',
    `case "$*" in "run ${flags}--batch-per-host 6 --batch 6 --include-system-env-vars=false --no-usage-report --address  --quiet --no-color --log-format raw -e "*) ;; *) exit 42;; esac`,
    'echo "GET /api/orders?build=quiet-meadow failed" >&2',
    ...(seconds > 0 ? [`sleep ${seconds}`] : []),
    `printf '%s\\n' '${stdout}'`,
    `exit ${exit}`, '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

test('exit code 0 of k6 is no verdict: a run without a journey, with a failed check or over a cap is saved as failed', JAILED_K6, async (t) => {
  const space = await checkedSpace(t);
  approve(space);
  setEnv(t, { K6_VUS: '50', K6_OUT: 'json=x', k6_rps: '999' });
  const env = { ...ENV, ...process.env, ...CREDENTIALS, QA_K6_BIN: path.join(space.root, 'fake-k6') };
  const runWith = async (change: (metrics: Metrics) => void, exit = 0): Promise<PerfLoadRun> => {
    const metrics = goodMetrics();
    change(metrics);
    fakeK6(space, JSON.stringify(metrics), exit);
    const { run: result, files } = await run(space, { env });
    assert.deepEqual(readJson(path.join(space.controlDir, files.json)), result);
    return result;
  };
  const good = await runWith(() => {});
  assert.deepEqual([good.status, good.problems], ['completed', []]);
  assert.deepEqual(good.metrics, {
    iterations: 5, requests: 30, failed_requests: { count: 5, rate: 0.1667 }, checks: { passed: 35, failed: 0, rate: 1 }, latency_ms: { min: 1.23, avg: 2, med: 2, p90: 5, p95: 6, max: 10 },
    effective_rps: 15, duration_s: 2, max_vus: 3, thresholds: 'passed',
  });
  const cases: Array<[RegExp, (metrics: Metrics) => void, number?]> = [
    [/no journey ran to its end/, (metrics) => { delete metrics.iterations; }],
    [/no journey ran to its end/, (metrics) => { metrics.iterations!.values!.count = 0; }],
    [/no request was sent/, (metrics) => { delete metrics.http_reqs; }],
    [/^4 of 35 checks failed/, (metrics) => { metrics.checks = { values: { passes: 31, fails: 4, rate: 31 / 35 }, thresholds: { 'rate==1': { ok: false } } }; }, 99],
    [/^1 of 35 checks failed/, (metrics) => { metrics.checks!.values = { passes: 34, fails: 1, rate: 34 / 35 }; }],
    [/the threshold "every check passes" was not evaluated/, (metrics) => { delete metrics.checks; }],
    [/^no check passed, so no answer is known to be like the recorded one$/, (metrics) => { delete metrics.checks; }],
    [/^no check passed/, (metrics) => { metrics.checks!.values = { passes: 0, fails: 0, rate: 0 }; }],
    [/^no check passed/, (metrics) => { metrics.checks = { values: { passes: 0, fails: 35, rate: 0 }, thresholds: { 'rate==1': { ok: false } } }; }, 99],
    [/k6 exited with 99, which does not fit/, () => {}, 99],
    [/CAP VIOLATED: 50 virtual users, but 3 were allowed/, (metrics) => { metrics.vus_max!.values!.max = 50; }],
    [/CAP VIOLATED: the run took 60 s/, (metrics) => { metrics.http_reqs!.values = { count: 60, rate: 1 }; }],
    [/CAP VIOLATED: 300 requests in 2 s are more than 20 per second/, (metrics) => { metrics.http_reqs!.values = { count: 300, rate: 150 }; }],
  ];
  for (const [expected, change, exit] of cases) {
    const result = await runWith(change, exit);
    assert.equal(result.status, 'failed', String(expected));
    assert.ok(result.problems.some((problem) => expected.test(problem)), result.problems.join(' | '));
  }

  // A result that cannot be read is an error and saves nothing. What k6 printed is not shown.
  const runs = path.join(space.perfDir, 'runs');
  const saved = fs.readdirSync(runs).length;
  const text = JSON.stringify(goodMetrics());
  const unusable: Array<[string, RegExp, number?]> = [
    ['', /ended without a result \(exit 0\)/], ['quiet-meadow', /ended without a result/], ['null', /ended without a result/], [`${text}\n${text}`, /ended without a result/], [text, /ended without a result \(exit 107\)/, 107],
    [text.replace('{', '{"__proto__":{},'), /contains a prototype key/], [text.replace('"count":30', '"count":"quiet-meadow"'), /http_reqs\.count/], [text.replace('"count":30', '"count":-1'), /http_reqs\.count/],
  ];
  for (const [stdout, expected, exit] of unusable) {
    fakeK6(space, stdout, exit);
    const message = await refusal(() => run(space, { env }));
    assert.match(message, expected, stdout.slice(0, 80));
    assert.ok(!message.includes('quiet-meadow'));
  }
  assert.equal(fs.readdirSync(runs).length, saved);
  assert.deepEqual([fs.readdirSync(space.tmp), fs.existsSync(path.join(runs, '.running'))], [[], false]);

  // Without a request k6 does not say how long it ran, so the clock does.
  for (const requests of [undefined, { values: { count: 0, rate: 0 } }, { values: { count: 0, rate: 15 } }, { values: { count: 1, rate: 0 } }]) {
    fakeK6(space, JSON.stringify({ ...goodMetrics(), http_reqs: requests }), 0, undefined, 1);
    const { status, metrics } = (await run(space, { env })).run;
    assert.ok(metrics.duration_s >= 1 && metrics.duration_s < 30, `${metrics.duration_s} s`);
    assert.equal(status, requests?.values.count === 1 ? 'completed' : 'failed');
  }

  // Smaller caps than approved reach k6 as they were asked for.
  fakeK6(space, text, 0, '--vus 1 --duration 1s --rps 5 ');
  const smaller = (await run(space, { env, vus: 1, durationS: 1, rps: 5 })).run;
  assert.deepEqual([smaller.caps, smaller.approved_caps], [{ vus: 1, duration_s: 1, rps: 5 }, { vus: 3, duration_s: 2, rps: 20 }]);
});

test('a run without a passed check, or one that sent nothing for too long, is never completed', () => {
  const caps = { vus: 3, duration_s: 2, rps: 20 };
  const metrics: LoadMetrics = { iterations: 5, requests: 30, failed_requests: null, checks: { passed: 35, failed: 0, rate: 1 }, latency_ms: null, effective_rps: 15, duration_s: 2, max_vus: 3, thresholds: 'passed' };
  const problems = (change: Partial<LoadMetrics>): string[] => problemsOf({ metrics: { ...metrics, ...change }, exitCode: 0, k6Version: 'v2.0.0' }, caps);
  const unchecked = 'no check passed, so no answer is known to be like the recorded one';
  assert.deepEqual(problems({}), []);
  assert.deepEqual(problems({ checks: null }), [unchecked]);
  assert.deepEqual(problems({ checks: { passed: 0, failed: 0, rate: 0 } }), [unchecked]);
  const silent = { requests: 0, effective_rps: 0 };
  assert.deepEqual(problems({ ...silent, duration_s: 37 }), ['no request was sent']);
  assert.deepEqual(problems({ ...silent, duration_s: 37.01 }), ['no request was sent', 'CAP VIOLATED: the run took 37.01 s, but 2 s and at most 30 s to finish were allowed']);
});

test('a workspace has one load run at a time, and the mark of a run that was killed is taken away', JAILED_K6, async (t) => {
  const space = await checkedSpace(t);
  approve(space);
  const env = { ...ENV, QA_K6_BIN: fakeK6(space, JSON.stringify(goodMetrics())) };
  const together = await Promise.allSettled([run(space, { env }), run(space, { env })]);
  assert.deepEqual(together.map(({ status }) => status), ['fulfilled', 'rejected']);
  const busy = /another load run of this workspace is going on \(process (\d+|unknown)\)/;
  assert.match(String((together[1] as PromiseRejectedResult).reason), busy);

  const mark = path.join(space.perfDir, 'runs', '.running');
  assert.equal(fs.existsSync(mark), false);
  for (const content of [`${process.pid}\n`, 'x']) {
    fs.writeFileSync(mark, content);
    assert.match(await refusal(() => run(space, { env })), busy);
    assert.equal(fs.readFileSync(mark, 'utf8'), content, 'the mark of another run stays');
  }
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(mark, `${dead}\n`);
  assert.equal((await run(space, { env })).run.status, 'completed');
  assert.equal(fs.existsSync(mark), false);
  fs.symlinkSync(path.join(space.root, 'elsewhere'), mark);
  assert.match(await refusal(() => run(space, { env })), /\.running in the control folder is no regular file/);
  assert.equal(fs.existsSync(path.join(space.root, 'elsewhere')), false);
});

// ---------------------------------------------------------------- real k6

/** The most hits in any window of this length. */
const mostWithin = (desk: Desk, ms: number): number => Math.max(0, ...desk.hits.map(({ at: from }) => desk.hits.filter(({ at }) => at >= from && at < from + ms).length));

test('an approved run with several signed-in users is saved with its numbers and no secret', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newSpace(t, desk.url);
  const synth = await compile(space, desk.url, true);
  assert.equal(synth.meta.fidelity.status, 'passed', JSON.stringify(synth.meta.fidelity));
  assert.equal(desk.hits.length, CALLS, 'the check itself is one journey');
  desk.hits.length = 0;
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp, QA_K6_BIN: undefined });
  const workspace = ['--workspace', space.ws];

  const approved = await cli(['perf-approve', ...workspace, '--journey', 'routes-member', '--by', 'human:kim', '--max-vus', '3', '--max-duration-s', '2', '--max-rps', '25']);
  assert.equal(approved.code, EXIT_CODES.GREEN, approved.err);
  assert.match(approved.out, /^approved PERF-APR-1: routes-member on 127\.0\.0\.1:\d+, at most 3 virtual user\(s\), 2 s and 25 request\(s\) per second; by human:kim/);

  const copy = path.join(space.root, 'copy.md');
  let result: Awaited<ReturnType<typeof cli>> | undefined;
  const leaks = await leaksDuring(space.root, () => [...desk.issued, SECRET, USER], async () => {
    result = await cli(['perf-run', ...workspace, '--approval', 'PERF-APR-1', '--out', copy, '--json']);
  });
  assert.equal(result!.code, EXIT_CODES.GREEN, `${result!.err}${result!.out}`);
  const { run: saved, files, observed_only: observed } = JSON.parse(result!.out) as PerfRunResult;

  // The numbers are those of the application.
  const { metrics } = saved;
  assert.deepEqual([observed, saved.observed_only, saved.kind, saved.status, saved.problems, saved.k6_exit_code], [true, true, 'perf-load-run', 'completed', [], 0]);
  assert.match(saved.k6_version, /^v\d+\.\d+\.\d+/);
  assert.equal(metrics.requests, desk.hits.length);
  assert.ok(metrics.iterations >= 1 && metrics.iterations * CALLS === metrics.requests, JSON.stringify(metrics));
  assert.equal(desk.hits.filter(({ call }) => call === 'POST /api/session').length, metrics.iterations, 'every journey signed in');
  // One check for each answer and one for the end of the journey. The recorded 404 is as recorded, and counts as failed for k6.
  assert.deepEqual(metrics.checks, { passed: metrics.iterations * (CALLS + 1), failed: 0, rate: 1 });
  assert.deepEqual(metrics.failed_requests, { count: metrics.iterations, rate: Math.round((1 / CALLS) * 10_000) / 10_000 });
  const { min, avg, med, p90, p95, max } = metrics.latency_ms!;
  // The application waits 15 ms; a timer may be a little early.
  assert.ok(min > 10 && min <= med && med <= p90 && p90 <= p95 && p95 <= max && avg >= min && avg <= max, JSON.stringify(metrics.latency_ms));
  assert.deepEqual([metrics.max_vus, metrics.thresholds], [3, 'passed']);
  assert.ok(metrics.effective_rps <= 26 && metrics.duration_s < 2 + 30, JSON.stringify(metrics));
  const signIns = desk.hits.flatMap(({ call }, index) => (call === 'POST /api/session' ? [index] : []));
  assert.ok(signIns[1]! < CALLS, 'a second user signed in before the first journey had ended');

  // Both files, and the copy.
  assert.deepEqual(files, { json: `perf/runs/${saved.run_id}.json`, markdown: `perf/runs/${saved.run_id}.md` });
  assert.deepEqual(readJson(path.join(space.controlDir, files.json)), saved);
  const markdown = fs.readFileSync(path.join(space.controlDir, files.markdown), 'utf8');
  assert.equal(fs.readFileSync(copy, 'utf8'), markdown);
  assert.match(markdown, /\*\*Observed only\.\*\*[\s\S]*PERF-APR-1 by human:kim[\s\S]*Latency p90 \/ p95 \/ max \(ms\)/);
  assert.deepEqual(filesBelow(path.join(space.perfDir, 'runs')), [`${saved.run_id}.json`, `${saved.run_id}.md`]);

  // No value of a session and no credential was in a file, not for a moment, and the script was seen while it ran.
  assert.ok(desk.issued.length > CALLS && leaks.seen.includes('journey.k6.js'), leaks.seen.join(' '));
  assert.deepEqual(leaks.hits, []);
  assert.deepEqual(filesWith(space.root, [...desk.issued, SECRET, USER]), []);
  assert.deepEqual(fs.readdirSync(space.tmp), [], 'the private folder is gone');
  assert.ok(![SECRET, USER, ...desk.issued].some((value) => `${approved.out}${result!.out}${result!.err}`.includes(value)));
});

test('K6_* variables of the caller raise no cap and write no file', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newSpace(t, desk.url);
  await compile(space, desk.url, true);
  approve(space, { maxVus: 2, maxDurationS: 2, maxRps: 8 });
  const leak = (name: string): string => path.join(space.root, name);
  writeJson(leak('k6.json'), { vus: 40, duration: '30s', rps: 900, scenarios: { x: { executor: 'constant-vus', vus: 30, duration: '30s' } } });
  const raised = {
    K6_VUS: '50', K6_DURATION: '60s', K6_ITERATIONS: '500', K6_RPS: '999', K6_STAGES: '10s:20', K6_BATCH: '20', K6_BATCH_PER_HOST: '20', K6_CONFIG: leak('k6.json'),
    K6_SCENARIOS: '{"x":{"executor":"constant-vus","vus":30,"duration":"30s"}}', K6_OUT: `json=${leak('leak.json')}`, K6_SUMMARY_EXPORT: leak('leak-summary.json'),
    K6_LOG_OUTPUT: `file=${leak('leak.log')}`, K6_CONSOLE_OUTPUT: leak('leak-console.log'), K6_HTTP_DEBUG: 'full', K6_NO_THRESHOLDS: 'true', k6_vus: '50',
  };
  setEnv(t, { ...raised, ...CREDENTIALS, TMPDIR: space.tmp, QA_K6_BIN: undefined });
  desk.hits.length = 0;
  desk.mostOpen = 0;
  const from = performance.now();
  const { code, out, err } = await cli(['perf-run', '--workspace', space.ws, '--approval', 'PERF-APR-1', '--json']);
  const took = performance.now() - from;
  assert.equal(code, EXIT_CODES.GREEN, `${err}${out}`);
  const { run: saved } = JSON.parse(out) as PerfRunResult;
  const starts = desk.hits.filter(({ call }) => call === 'POST /api/session').map(({ at }) => at - desk.hits[0]!.at);

  // The application saw it, not only the report: 2 users with at most 2 calls at once, 8 calls a second, no new journey after 2 seconds.
  // The bounds of one second and of the last start leave room for a busy computer, and are far below the raised caps.
  assert.deepEqual([saved.metrics.max_vus, saved.caps], [2, { vus: 2, duration_s: 2, rps: 8 }]);
  assert.ok(desk.mostOpen <= 4, `${desk.mostOpen} at once`);
  assert.equal(saved.metrics.requests, desk.hits.length);
  assert.ok(desk.hits.length <= 8 * saved.metrics.duration_s + 2, `${desk.hits.length} calls in ${saved.metrics.duration_s} s`);
  assert.ok(mostWithin(desk, 1_000) <= 16, `${mostWithin(desk, 1_000)} calls in one second`);
  assert.ok(starts.every((at) => at < 5_000) && took < 25_000, `the last journey started after ${Math.max(...starts)} ms, and it took ${took} ms`);
  assert.deepEqual(fs.readdirSync(space.root).filter((name) => name.startsWith('leak')), []);
  assert.deepEqual(filesWith(space.root, [...desk.issued, SECRET, USER]), []);

  // The same variables do change a k6 that is started without this protection.
  const control = await k6Direct(['run', '--vus', '1', '--iterations', '1', '--quiet', '-e', `QA_PERF_WEB_ORIGIN=${desk.url}`, '-e', `QA_PERF_API_ORIGIN=${desk.url}`, '-e', `QA_ACTOR_MEMBER_USER=${USER}`, '-e', `QA_ACTOR_MEMBER_SECRET=${SECRET}`, space.script],
    { PATH: process.env.PATH, HOME: space.tmp, K6_OUT: raised.K6_OUT });
  assert.equal(control.code, 0, control.err);
  assert.equal(fs.existsSync(leak('leak.json')), true, 'K6_OUT writes a file beside every flag');
});

/** k6 without the jail and the wrapper. */
function k6Direct(args: string[], env: NodeJS.ProcessEnv, command = K6!, cwd?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { env, cwd, timeout: 60_000 }, (error, out, err) => resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, out, err }));
  });
}

test('an application that answers differently makes the run fail with exit 3, and nothing k6 printed is shown', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newSpace(t, desk.url);
  await compile(space, desk.url, true);
  approve(space, { maxVus: 2, maxDurationS: 1, maxRps: 25 });
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp, QA_K6_BIN: undefined });
  const command = ['perf-run', '--workspace', space.ws, '--approval', 'PERF-APR-1'];

  // The connection is cut on the call that has a key in its address.
  desk.broken.set('/api/orders', 0);
  const cut = await cli(command);
  assert.equal(cut.code, EXIT_CODES.INFRA_OR_PAUSED);
  assert.match(cut.out, /: FAILED \(exit code of k6: 99, which is no verdict\)[\s\S]*problem: \d+ of \d+ checks failed/);
  desk.broken.clear();
  desk.broken.set('/api/session', 401);
  const refused = await cli([...command, '--json']);
  assert.equal(refused.code, EXIT_CODES.INFRA_OR_PAUSED);
  const { run: saved } = JSON.parse(refused.out) as PerfRunResult;
  assert.deepEqual([saved.status, saved.metrics.thresholds], ['failed', 'crossed']);
  assert.equal(filesBelow(path.join(space.perfDir, 'runs')).length, 4, 'both runs are saved');
  assert.deepEqual(filesWith(space.root, [...desk.issued, SECRET, USER]), []);
  assert.ok(![SECRET, USER, ...desk.issued].some((value) => `${cut.out}${cut.err}${refused.out}${refused.err}`.includes(value)));

  // Nobody answers at all: the run fails too, whatever k6 returned.
  const gone = newSpace(t);
  await checkedInto(gone);
  approve(gone, { maxVus: 1, maxDurationS: 1 });
  assert.equal((await run(gone)).run.status, 'failed');
});

/** Compile for the address nobody listens on and mark it as checked. */
async function checkedInto(space: Space): Promise<void> {
  await compile(space, NOWHERE);
  changeMeta(space, (meta) => {
    meta.fidelity = { status: 'passed', fidelity_verified: true, verified_at: '2026-12-24T10:30:00.000Z', verified_target_hosts: meta.target_hosts, script_sha256: meta.script_sha256, k6_version: 'v2.0.0', k6_exit_code: 0 };
  });
}

// ---------------------------------------------------------------- the export

test('an export holds the checked script byte for byte, its hashes and the names of its variables', async (t) => {
  const space = await checkedSpace(t);
  const meta = readJson<PerfScriptMeta>(space.meta);
  const before = filesBelow(space.controlDir);
  setEnv(t, CREDENTIALS);
  const { directory, files, manifest } = exported(space);
  assert.equal(directory, path.join(space.root, 'bundle'));
  assert.deepEqual(filesBelow(directory), ['README.md', 'env.example', 'manifest.json', 'routes-member.k6.js']);
  assert.deepEqual([...files].sort(), filesBelow(directory));
  assert.deepEqual(fs.readFileSync(path.join(directory, 'routes-member.k6.js')), fs.readFileSync(space.script));
  const expected: PerfExportManifest = {
    version: 1, kind: 'perf-export-manifest', observed_only: true, journey: 'routes-member', mode: 'standalone', script_file: 'routes-member.k6.js', script_sha256: sha256(fs.readFileSync(space.script)),
    trace_sha256: sha256(fs.readFileSync(space.trace)), batch_per_host: 6, target_hosts: ['127.0.0.1:9'], target_origins: { web: NOWHERE, api: NOWHERE },
    required_env_vars: ['QA_ACTOR_MEMBER_SECRET', 'QA_ACTOR_MEMBER_USER', 'QA_PERF_API_ORIGIN', 'QA_PERF_WEB_ORIGIN'], fidelity: meta.fidelity as PerfExportManifest['fidelity'],
  };
  assert.deepEqual(manifest, expected);
  assert.deepEqual(readJson(path.join(directory, 'manifest.json')), expected);
  const lines = fs.readFileSync(path.join(directory, 'env.example'), 'utf8').split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  assert.deepEqual(lines, expected.required_env_vars.map((name) => `${name}=`));
  const readme = fs.readFileSync(path.join(directory, 'README.md'), 'utf8');
  for (const part of ['--include-system-env-vars=false', 'Do not use `--out json`', 'Never run load against\n   production', '1 POST can change data', 'env -i ', 'Exit code 0 only means']) assert.ok(readme.includes(part), part);
  assert.deepEqual(filesWith(directory, [SECRET, USER]), []);
  assert.deepEqual(filesBelow(space.controlDir), before, 'the control folder did not change');

  // An empty folder is taken, one with content is not.
  const empty = path.join(space.root, 'empty');
  fs.mkdirSync(empty);
  assert.equal(exported(space, { out: empty }).directory, empty);
  assert.match(await refusal(() => exported(space, { out: empty })), /already exists and is not empty/);
});

test('an export goes to no place inside the repository or the workspace, behind no link and over nothing', async (t) => {
  const space = await checkedSpace(t);
  const at = (...parts: string[]): string => path.join(space.root, ...parts);
  fs.mkdirSync(at('full'));
  fs.writeFileSync(at('full', 'note.txt'), 'x');
  fs.writeFileSync(at('file'), 'x');
  fs.mkdirSync(at('real', 'below'), { recursive: true });
  fs.symlinkSync(at('real'), at('link'));
  fs.symlinkSync(at('nothing'), at('dangling'));
  const before = filesBelow(space.root);
  const cases: Array<[string, RegExp]> = [
    [path.join(ROOT, 'bundle'), /outside the repository/], [ROOT, /outside the repository/], [path.join(space.ws, 'bundle'), /outside the workspace/], [space.ws, /outside the workspace/],
    [path.join(space.controlDir, 'bundle'), /outside the control folder/], [path.join(space.perfDir, 'scripts'), /outside the control folder/], [at('full'), /not empty/], [at('file'), /not a file/],
    [at('file', 'bundle'), /not a file/], [at('link'), /symlink/], [at('dangling'), /symlink/], [at('link', 'bundle'), /symlink/], [at('link', 'below', 'bundle'), /symlink/], [at('no', 'bundle'), /does not exist/], ['', /--out must be/], ['a\0b', /--out must be/],
    ...(process.platform === 'darwin' ? [[path.join(space.root, 'WS', 'bundle'), /outside the workspace/] as [string, RegExp]] : []),
  ];
  for (const [out, expected] of cases) assert.match(await refusal(() => exported(space, { out })), expected, out);
  assert.deepEqual(filesBelow(space.root), before, 'nothing was written');
  assert.equal(fs.existsSync(path.join(ROOT, 'bundle')), false);
});

test('an exported script runs on its own, with the command of its README', REAL_K6, async (t) => {
  const desk = await startDesk(t);
  const space = newSpace(t, desk.url);
  await compile(space, desk.url, true);
  const { directory, manifest } = exported(space);
  assert.equal(manifest.fidelity.k6_exit_code, 0);
  // The person fills in the values beside the folder, in quotes as env.example says.
  const values: Record<string, string> = { QA_ACTOR_MEMBER_USER: USER, QA_ACTOR_MEMBER_SECRET: SECRET, QA_PERF_WEB_ORIGIN: desk.url, QA_PERF_API_ORIGIN: desk.url };
  const filled = fs.readFileSync(path.join(directory, 'env.example'), 'utf8').replace(/^(\w+)=$/gm, (_line, name: string) => `${name}='${values[name]!.replaceAll("'", "'\\''")}'`);
  fs.writeFileSync(path.join(space.root, 'load.env'), filled);
  const command = /```sh\n([\s\S]+?)```/.exec(fs.readFileSync(path.join(directory, 'README.md'), 'utf8'))![1]!;
  const small = command.replace('--vus 50 --duration 10m --rps 200', '--vus 2 --duration 1s --rps 25');
  assert.notEqual(small, command);
  desk.hits.length = 0;
  // `K6_VUS` and `K6_OUT` of the shell do not get through `env -i`.
  const leak = path.join(space.root, 'leak.json');
  const { code, out, err } = await k6Direct(['-c', small], { PATH: `${path.dirname(K6!)}:/usr/bin:/bin`, HOME: space.tmp, TMPDIR: space.tmp, K6_VUS: '40', K6_OUT: `json=${leak}` }, '/bin/sh', directory);
  assert.equal(code, 0, err);
  const metrics = JSON.parse(out) as Record<string, { values: Record<string, number> }>;
  assert.ok(metrics.iterations!.values.count! >= 1);
  assert.deepEqual([metrics.http_reqs!.values.count, metrics.checks!.values.fails, metrics.vus_max!.values.max], [desk.hits.length, 0, 2]);
  assert.equal(desk.hits.length % CALLS, 0);
  assert.equal(fs.existsSync(leak), false);
  assert.ok(!desk.issued.some((value) => `${out}${err}`.includes(value)));
  assert.deepEqual(filesWith(directory, [...desk.issued, SECRET, USER]), []);

  // The other way the script fails to start instead of sending something wrong.
  const without = await k6Direct(['run', '--quiet', path.join(directory, manifest.script_file)], { PATH: process.env.PATH, HOME: space.tmp });
  assert.notEqual(without.code, 0);
  assert.match(without.err, /must be set to a scheme, a host and a port/);
});

// ---------------------------------------------------------------- the command line and the report

test('the four commands exit 0 or 3 and pass every flag on', async (t) => {
  const space = await checkedSpace(t);
  setEnv(t, { QA_TEST_CRED_MEMBER_USER: undefined, QA_TEST_CRED_MEMBER_SECRET: undefined, QA_K6_BIN: undefined });
  const workspace = ['--workspace', space.ws];
  const approval = ['perf-approve', ...workspace, '--journey', 'routes-member', '--by', 'human:kim', '--max-vus', '2', '--max-duration-s', '5', '--max-rps', '10'];
  const load = ['perf-run', ...workspace, '--approval', 'PERF-APR-1'];
  const bundle = path.join(space.root, 'bundle');
  const refused = async (cases: Array<[string[], RegExp]>): Promise<void> => {
    for (const [argv, expected] of cases) {
      const { code, out, err } = await cli(argv);
      assert.deepEqual([code, out], [EXIT_CODES.INFRA_OR_PAUSED, ''], argv.join(' '));
      assert.match(err, expected, argv.join(' '));
    }
  };
  const without = (argv: string[], flag: string): string[] => argv.filter((_value, index) => argv[index] !== flag && argv[index - 1] !== flag);
  await refused([
    ...['perf-approve', 'perf-approvals', 'perf-run', 'perf-export'].flatMap((name): Array<[string[], RegExp]> => [[[name], /--workspace is required/], [[name, '--unknown'], /Unknown option/]]),
    [without(approval, '--journey'), /--journey is required/], [without(approval, '--by'), /--by is required/], [without(approval, '--max-vus'), /--max-vus is required/],
    [[...without(approval, '--max-rps'), '--max-rps', '26'], /from 1 to 25/], [[...without(approval, '--max-rps'), '--max-rps', 'many'], /--max-rps must be a whole number/], [[...approval, '--max-rps', '9'], /--max-rps may only be specified once/],
    [[...approval, '--expires-at', '2020-01-01T00:00:00Z'], /must be in the future/], [load, /there is no approval PERF-APR-1/], [without(load, '--approval'), /--approval is required/],
    [['perf-approvals', ...workspace, '--revoke', 'PERF-APR-1'], /there is no approval/], [['perf-approvals', ...workspace, '--status', 'open'], /invalid --status value "open"/],
    [['perf-export', ...workspace, '--out', bundle], /--journey is required/], [['perf-export', ...workspace, '--journey', 'routes-member'], /--out is required/], [['perf-export', ...workspace, '--journey', 'routes-member', '--out', space.ws], /outside the workspace/],
  ]);
  assert.equal(fs.existsSync(space.approvals), false);

  const given = await cli([...approval, '--expires-at', '2999-01-01T00:00:00Z', '--json']);
  assert.equal(given.code, EXIT_CODES.GREEN, given.err);
  assert.deepEqual((JSON.parse(given.out) as { approval: PerfApproval }).approval, readJson<{ approvals: PerfApproval[] }>(space.approvals).approvals[0]);
  const listed = await cli(['perf-approvals', ...workspace]);
  assert.match(listed.out, /^PERF-APR-1 runnable: routes-member on 127\.0\.0\.1:9, at most 2 virtual user\(s\), 5 s and 10 request\(s\) per second; by human:kim at .*, until 2999-01-01T00:00:00\.000Z$/);
  await refused([[load, /environment variables that are not set/], [[...load, '--vus', '3'], /--vus 3 is more than/], [[...load, '--duration-s', '6'], /more than/], [[...load, '--rps', '11'], /more than/], [[...load, '--web-url', REMOTE], /requires --allow-remote-target/], [[...load, '--max-vus', '9'], /Unknown option '--max-vus'/]]);

  const seen: PerfRunOptions[] = [];
  const saved = { run_id: 'run-x', status: 'failed', problems: ['p'], caveats: ['c'], metrics: {} } as unknown as PerfLoadRun;
  const deps = (status: PerfLoadRun['status']): CliDeps => ({ perfRun: async (opts) => { seen.push(opts); return { version: 1, observed_only: true, files: { json: 'j', markdown: 'm' }, run: { ...saved, status } }; } });
  const all = [...load, '--vus', '1', '--duration-s', '4', '--rps', '9', '--web-url', 'w', '--api-url', 'a', '--allow-remote-target', '--out', 'o.md', '--json'];
  assert.equal((await cli(all, deps('completed'))).code, EXIT_CODES.GREEN);
  assert.equal((await cli(all, deps('failed'))).code, EXIT_CODES.INFRA_OR_PAUSED);
  assert.deepEqual(seen[0], { workspaceDir: space.ws, approval: 'PERF-APR-1', vus: 1, durationS: 4, rps: 9, webUrl: 'w', apiUrl: 'a', allowRemoteTarget: true, out: 'o.md' });

  const written = await cli(['perf-export', ...workspace, '--journey', 'routes-member', '--out', bundle]);
  assert.equal(written.code, EXIT_CODES.GREEN, written.err);
  assert.match(written.out, /^exported routes-member to .*: routes-member\.k6\.js, manifest\.json, env\.example, README\.md/);
  assert.match((await cli(['perf-approvals', ...workspace, '--revoke', 'PERF-APR-1'])).out, /^revoked PERF-APR-1 at /);
  await refused([[load, /was revoked/], [['perf-approvals', ...workspace, '--revoke', 'PERF-APR-1'], /already revoked/], [['perf-approvals', ...workspace, '--revoke', 'PERF-APR-1', '--status', 'all'], /cannot be used together/]]);
  assert.match((await cli(['perf-approvals', ...workspace, '--status', 'revoked'])).out, /^PERF-APR-1 revoked: [\s\S]*\n  revoked at /);
  assert.equal((await cli(['perf-approvals', ...workspace, '--status', 'active'])).out, 'no approvals of load runs');
  const help = (await cli(['--help'])).err;
  for (const name of ['perf-approve', 'perf-approvals', 'perf-run', 'perf-export']) {
    assert.ok(help.includes(`  ${name} --workspace <dir>`), name);
    assert.equal((await cli([name, '--help'])).code, EXIT_CODES.GREEN);
  }

  // The exit code of the program itself.
  const program = (...argv: string[]): number => {
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'v2', 'cli.ts'), ...argv], { stdio: 'pipe' });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };
  assert.deepEqual([program('perf-approvals', ...workspace), program(...approval), program(...load), program('perf-export', '--unknown'), program('perf-approve')], [0, 0, 3, 3, 3]);
});

test('approvals, runs and exports change no count, no inbox and no report', JAILED_K6, async (t) => {
  const space = await checkedSpace(t);
  const now = (): unknown => [onboardingSummary(space.ws), loadInbox(space.controlDir), inspectPerfProfiles(space.ws)];
  const [before, workspace, control] = [now(), filesBelow(space.ws), filesBelow(space.controlDir)];
  approve(space);
  approve(space);
  revokePerfApproval(space.ws, 'PERF-APR-2');
  const { files } = await run(space, { env: { ...ENV, QA_K6_BIN: fakeK6(space, JSON.stringify(goodMetrics())) } });
  exported(space);
  assert.deepEqual([now(), filesBelow(space.ws)], [before, workspace]);
  assert.deepEqual(filesBelow(space.controlDir), [...control, 'perf/approvals.json', 'perf/runs', files.json, files.markdown].sort());
});
