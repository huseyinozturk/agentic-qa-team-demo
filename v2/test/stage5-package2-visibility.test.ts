// Package 2 of docs/adr/stage5-95pct-visibility-and-stage7-sharding.md: what the
// atlas sees beside the text of a page, and how little that may touch. `$0`: no
// model is called. The browser is real, and every application here is invented and
// answers on 127.0.0.1.
//
// The tests of Gate 0 carry their ids, G0-P2-01 to G0-P2-19.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import ts from 'typescript';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { runAriaWorker } from '../broker/aria.ts';
import { lockToOrigin, openLockedView } from '../broker/capture-auth.ts';
import {
  closerLook, firstLook, isQuarantined, MAX_OVERLAY_PROBES, MOBILE_PASS_TIMEOUT_MS, mobileOptions, mobileSnapshot, OVERLAY_PROBE_TIMEOUT_MS, OVERLAY_TOTAL_TIMEOUT_MS, probeOverlays, quarantine,
  type CloserLook, type OverlayRecord,
} from '../broker/page-probes.ts';
import { overlayTriggers, readElements } from '../broker/page-structure.ts';
import { ARIA_ROLES } from '../ui-targets.ts';
import { loadBuiltinTokenMartProfile, validateTargetProfile, type TargetProfile } from '../profile.ts';
import type { AreaCasesOutput, CaseStep, TestCase } from '../schemas.ts';
import { ariaSnapshotCapture } from '../orchestrator/stage5/atlas-capture.ts';
import { foldedName, namedNodes, namedNodesWithScope, shownTexts } from '../orchestrator/stage5/aria-page.ts';
import { ATLAS_FILE, atlasSliceForPacket, buildAtlas, loadAtlas, type AtlasCapture, type AtlasPage, type AtlasPair, type AtlasState, type Stage5Atlas } from '../orchestrator/stage5/atlas.ts';
import { collisionsOf, isValueBlindTestId, MAX_ATLAS_REGIONS, structureOf } from '../orchestrator/stage5/atlas-structure.ts';
import { planAreaPackets, TURN1_WINDOW_SHARE, type Packet } from '../orchestrator/stage5/plan.ts';
import { buildDraftFixPrompt, buildPacketAuthorPrompt, conditionalPromptTokens, packetPromptOverheadTokens } from '../orchestrator/stage5/prompts.ts';
import { byteLength, estimateTokens } from '../orchestrator/stage5/shared.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const ARIA_WORKER = path.join(ROOT, 'v2', 'broker', 'aria-worker.ts');

type Cleanup = { after: (fn: () => void | Promise<void>) => void };

function tempDir(t: Cleanup, prefix = 'package2-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------- an application

type Answer = string | { status?: number; headers?: http.OutgoingHttpHeaders; body?: string } | null;
type App = {
  url: string;
  /** `GET /path`, with `mobile ` before a request of a phone. */
  requests: string[];
  /** WebSocket handshakes and the texts that came through them. */
  sockets: string[];
  /** Requests to `path`, whoever sent them. */
  hits: (path: string) => string[];
};

const document_ = (body: string): string => `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"></head><body>${body}</body></html>`;

/** Reads the short masked text frames of a browser, as many as one chunk holds. */
function frameTexts(chunk: Buffer): string[] {
  const texts: string[] = [];
  for (let at = 0; at + 6 <= chunk.length;) {
    const length = chunk[at + 1] & 0x7f;
    if (length > 125) break;
    const mask = chunk.subarray(at + 2, at + 6);
    const data = Buffer.from(chunk.subarray(at + 6, at + 6 + length).map((byte, i) => byte ^ mask[i % 4]));
    if ((chunk[at] & 0x0f) === 1) texts.push(data.toString('utf8'));
    at += 6 + length;
  }
  return texts;
}

async function startApp(t: Cleanup, answer: (req: { method: string; path: string; mobile: boolean; cookie: string; body: string }) => Answer | Promise<Answer>): Promise<App> {
  const app: App = { url: '', requests: [], sockets: [], hits: (wanted) => app.requests.filter((entry) => entry.endsWith(` ${wanted}`)) };
  const server = http.createServer(async (req, res) => {
    const mobile = /Mobile/.test(req.headers['user-agent'] ?? '');
    const at = new URL(req.url ?? '/', 'http://127.0.0.1');
    app.requests.push(`${mobile ? 'mobile ' : ''}${req.method} ${at.pathname}`);
    let body = '';
    for await (const chunk of req) body += chunk;
    const given = await answer({ method: req.method ?? '', path: at.pathname, mobile, cookie: req.headers.cookie ?? '', body });
    if (given === null) return; // Never answered.
    const { status = 200, headers = {}, body: text = '' } = typeof given === 'string' ? { body: document_(given) } : given;
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(text);
  });
  const open = new Set<Duplex>();
  server.on('upgrade', (req, socket) => {
    open.add(socket);
    socket.on('error', () => {});
    app.sockets.push(`open ${req.url}`);
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (chunk: Buffer) => { for (const text of frameTexts(chunk)) app.sockets.push(`text ${text}`); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  app.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    for (const socket of open) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return app;
}

// ---------------------------------------------------------------- the jail side, without the jail

let browser: Browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser.close(); });

type Visit = { context: BrowserContext; page: Page; unchanged: () => Promise<boolean> };

/** The page as the worker has it when it is about to look closer. */
async function visit(t: Cleanup, url: string): Promise<Visit> {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(url);
  // The browser never calls a page with a shared worker idle.
  await page.waitForLoadState('networkidle', { timeout: 2_000 }).catch(() => {});
  const lock = await lockToOrigin(context, page, new URL(url).origin, { underWay: () => false, origins: [] }, (route) => route.continue());
  return { context, page, unchanged: async () => lock.violation() === null };
}

async function overlaysAt(t: Cleanup, url: string): Promise<OverlayRecord[] | 'discarded'> {
  const seen = await visit(t, url);
  return probeOverlays({ browser, ...seen, ownOrigins: [new URL(url).origin] });
}

async function lookAt(t: Cleanup, url: string): Promise<CloserLook & { snapshot: string }> {
  const seen = await visit(t, url);
  const { context, page } = seen;
  const origin = new URL(url).origin;
  const snapshot = await page.locator('body').ariaSnapshot();
  const look = await closerLook(await firstLook(context, page), {
    browser, ...seen, targetUrl: url, ownOrigins: [origin],
    open: async () => openLockedView(browser, { ...mobileOptions(browser), storageState: await context.storageState() }, origin),
  });
  return { ...look, snapshot };
}

/** A menu that opens on a click and closes on Escape, as component libraries build it. */
const MENU_SCRIPT = `
  function overlay(role, name, html) {
    const box = document.createElement('div');
    box.setAttribute('role', role);
    if (name) box.setAttribute('aria-label', name);
    box.innerHTML = html;
    document.body.append(box);
    const close = (event) => { if (event.key === 'Escape') { box.remove(); removeEventListener('keydown', close); } };
    addEventListener('keydown', close);
    return box;
  }`;

/** One button that announces a menu, and what a click on it does. */
const triggerPage = (action: string, more = ''): string =>
  `<main><h1>Jobs</h1><button id="more" aria-haspopup="menu">More actions</button>${more}</main><script>${MENU_SCRIPT}
  document.getElementById('more').addEventListener('click', async () => { ${action} });</script>`;

// ---------------------------------------------------------------- the host side

const rawProfile = (url: string): Record<string, any> => ({
  version: 1,
  project: 'field-service',
  sources: { docs: [{ path: 'docs/PRD.md', prefix: 'PRD', kind: 'prd' }], tickets: { path: 'docs/tickets.json', key_pattern: '^FS-\\d+$' }, intake_mode: 'free-text', hierarchy: ['PRD'] },
  surfaces: { api: { base_url: url, enabled: true, health_path: '/health' }, web: { base_url: url, enabled: true } },
  target: { allow_hosts: ['127.0.0.1'], environment: 'test', routes: ['/login', '/jobs', '/orders'] },
  actors: { clerk: { user_env: 'QA_TEST_CRED_CLERK_USER', secret_env: 'QA_TEST_CRED_CLERK_PASS', role: 'clerk' } },
  auth: {
    mode: 'form', login_path: '/login', signed_in_marker: { role: 'button', name: 'Account' },
    form: { user: { label: 'Email' }, secret: { label: 'Password' }, submit: { role: 'button', name: 'Sign in' } },
  },
  domain: { money_minor_units: 2, timezone: 'UTC', state_sets: { job: ['open', 'done'] } },
  locators: { strategy: 'semantic-first', testids: 'all', forbid: ['css', 'xpath'] },
  harness: {
    prompt_facts: {
      tracker_statuses: 'Every open ticket counts.', analyst_service_note: 'Use only the declared services.', api_helper_line: 'These are API cases: use apiCall from ./support.ts.',
      web_locator_line: 'These are web cases: find an element as a user does.', spec_forbidden_line: 'NEVER write a credential into a spec.',
    },
  },
  test_design: { method: 'test-case-design@1', enforce: true },
});

function profileWith(url = 'http://127.0.0.1:4010', change: (raw: Record<string, any>) => void = () => {}): TargetProfile {
  const raw = rawProfile(url);
  change(raw);
  const result = validateTargetProfile(raw);
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.profile;
}

const BUILD = 'b'.repeat(64);
const PROFILE_HASH = 'c'.repeat(64);

type Built = { atlas: Stage5Atlas; dir: string; opened: Array<AtlasPair & { closer: boolean }> };
async function atlasOf(t: Cleanup, page: AtlasPage | ((pair: AtlasPair) => AtlasPage | Promise<AtlasPage>), over: { controlDir?: string; pairs?: AtlasPair[]; profile?: TargetProfile; secrets?: string[] } = {}): Promise<Built> {
  const dir = over.controlDir ?? tempDir(t);
  const opened: Built['opened'] = [];
  const capture: AtlasCapture = async (pair, { closer }) => {
    opened.push({ ...pair, closer });
    // What the others are compared with shows something else.
    return closer ? (typeof page === 'function' ? page(pair) : page) : { snapshot: `- heading "Reference ${pair.route}"` };
  };
  const atlas = await buildAtlas({
    profile: over.profile ?? profileWith(), profileSha256: PROFILE_HASH, appBuildSha256: BUILD, controlDir: dir, capture, pairs: over.pairs ?? [{ actor: null, route: '/jobs' }], secrets: over.secrets,
  });
  return { atlas, dir, opened };
}
const stateOf = (atlas: Stage5Atlas, route = '/jobs'): AtlasState => {
  const found = atlas.states.find((state) => state.route === route);
  assert.ok(found, `${route} is in the atlas`);
  return found;
};

type CaseOptions = Partial<TestCase> & { step?: Partial<CaseStep> };
function caseOf(id: string, over: CaseOptions = {}): TestCase {
  const { step, ...rest } = over;
  return {
    id, title: 'The clerk opens the list', type: 'regression', suite: 'regression', group: 'G1', tickets: [], status: 'ready', covers_rules: ['R1'],
    can_fail_rationale: 'The list stays empty when the rule is broken.',
    steps: [{ kind: 'check', action: 'open /jobs', expected: 'the list shows the job', sources: ['PRD P1'], route: '/jobs', items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'the list shows the job', source: 'PRD P1' }], ...step }],
    ...rest,
  };
}
const areaOf = (cases: TestCase[]): AreaCasesOutput => ({ area: 'jobs', rules: [], cases, clarifications: [] }) as unknown as AreaCasesOutput;
/** Nobody signs in, so the packets look at the pages of a visitor. */
const visitorProfile = (change: (raw: Record<string, any>) => void = () => {}): TargetProfile => profileWith(undefined, (raw) => { delete raw.auth; delete raw.actors.clerk; raw.actors.visitor = { role: 'anonymous' }; change(raw); });
const packetOf = (cases: TestCase[], over: { window?: number; profile?: TargetProfile } = {}): Packet => {
  const { packets } = planAreaPackets({ area: areaOf(cases), kind: 'web', profile: over.profile ?? visitorProfile(), contextWindowTokens: over.window ?? 128_000 });
  assert.equal(packets.length, 1);
  return packets[0];
};
const ROLE = { id: 'automation-web', purpose: 'Write the spec.' };
const promptOf = (cases: TestCase[], profile = visitorProfile(), atlas: { text: string; omitted_states: number } | null = { text: '', omitted_states: 0 }): string =>
  buildPacketAuthorPrompt({ role: ROLE, packet: packetOf(cases, { profile }), profile, atlas, helpers: null, contract: null, outputPath: 'work/x.json' });
const factsOf = (text: string): Array<Record<string, any>> => text.split('\n').filter(Boolean).map((line) => JSON.parse(line));

// ================================================================ EXP-P2-01, test ids and form controls

test('G0-P2-01 test ids: only the id that names a part of the screen is kept, the ids of records are dropped', async (t) => {
  // All three are regions, so it is the form of the id that decides, and nothing else.
  const app = await startApp(t, () => `<nav data-testid="nav-main" aria-label="Main"><a href="/orders">Orders</a></nav>
    <section data-testid="row-12345" aria-label="One record"><p>x</p></section>
    <section data-testid="user-a1b2c3d4e5" aria-label="One user"><p>x</p></section>
    <div data-testid="total">9</div><button data-testid="save-job">Save</button>`);
  const { snapshot, ...look } = await lookAt(t, `${app.url}/jobs`);
  // The worker gives every element with a test id, with its computed role and name.
  assert.deepEqual(look.testid_elements, [
    { testid: 'nav-main', tag: 'nav', role: 'navigation', name: 'Main' },
    { testid: 'row-12345', tag: 'section', role: 'region', name: 'One record' },
    { testid: 'save-job', tag: 'button', role: 'button', name: 'Save' },
    { testid: 'total', tag: 'div', role: look.testid_elements.find(({ testid }) => testid === 'total')!.role, name: '' },
    { testid: 'user-a1b2c3d4e5', tag: 'section', role: 'region', name: 'One user' },
  ]);
  const { atlas } = await atlasOf(t, { snapshot, look });
  assert.deepEqual(stateOf(atlas).testid_regions, [{ testid: 'nav-main', role: 'navigation', name: 'Main' }]);
  // A policy that names its test ids lets no other through.
  const strict = await atlasOf(t, { snapshot, look }, { profile: profileWith(undefined, (raw) => { raw.locators.testids = ['side-menu']; }) });
  assert.deepEqual(stateOf(strict.atlas).testid_regions, []);
});

test('test ids: the shape check, the roles, the cap and the order of the regions', () => {
  for (const kept of ['nav-main', 'orders-table', 'step-2', 'sidebar_v2', 'Filter.Panel']) assert.equal(isValueBlindTestId(kept), true, kept);
  for (const dropped of ['', 'row-123', 'invoice-2024-01', 'user-a1b2c3d4e5', 'item-6f1c2f0a-1111-4222-8333-444455556666', 'deadbeef', 'card-ada@example.test', 'x'.repeat(201)]) assert.equal(isValueBlindTestId(dropped), false, dropped);
  const rules = { allowsTestId: () => true, secrets: ['quay-lantern'] };
  const elements = [
    ...Array.from({ length: 60 }, (_, n) => ({ testid: `part-${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + Math.floor(n / 26))}`, tag: 'section', role: 'region', name: 'Part' })).reverse(),
    { testid: 'job-form', tag: 'form', role: 'form', name: '' }, { testid: 'job-form-named', tag: 'form', role: 'form', name: 'New job' },
    { testid: 'quay-lantern', tag: 'nav', role: 'navigation', name: '' }, { testid: 'side', tag: 'nav', role: 'navigation', name: 'Hello quay-lantern' },
    { testid: 'cell', tag: 'td', role: 'cell', name: 'x' }, { testid: 7, tag: 'nav', role: 'navigation', name: '' }, null, 'x',
  ];
  const regions = structureOf('- main', { testid_elements: elements } as unknown as CloserLook, rules, 60_000).testid_regions;
  assert.equal(MAX_ATLAS_REGIONS, 40);
  assert.equal(regions.length, 40);
  assert.deepEqual(regions, [...regions].sort((a, b) => (a.role === b.role ? (a.testid < b.testid ? -1 : 1) : a.role < b.role ? -1 : 1)));
  const [form, side] = regions;
  assert.deepEqual([form, side.testid], [{ testid: 'job-form-named', role: 'form', name: 'New job' }, 'side']);
  assert.doesNotMatch(JSON.stringify(regions), /quay-lantern/);
});

test('G0-P2-02 form controls: a list leaves no value, no label and no number of its options', async (t) => {
  const app = await startApp(t, () => `<form aria-label="Filter"><label>Status <select name="s" required><option value="ST_OPEN">Open</option><option value="ST_HOLD" selected>On hold</option><option value="ST_DONE">Finished</option></select></label>
    <label>Title <input value="Secret plan" placeholder="Any title" aria-describedby="hint" aria-invalid="false"></label><label>Due <input type="date" value="2031-05-06"></label>
    <div role="combobox" aria-label="Assignee" aria-expanded="false" aria-controls="who" tabindex="0">Ada Lovelace</div><input type="hidden" value="hid"><input type="submit" value="Apply now"></form>`);
  const { snapshot, ...look } = await lookAt(t, `${app.url}/jobs`);
  const { atlas } = await atlasOf(t, { snapshot, look });
  const meta = stateOf(atlas).controls_meta;
  assert.deepEqual(meta, [
    { role: 'combobox', name: 'Assignee', tag: 'div', type: null, required: false, aria_attr_names: ['aria-controls', 'aria-expanded', 'aria-label'] },
    { role: 'combobox', name: 'Status', tag: 'select', type: null, required: true, aria_attr_names: [] },
    { role: 'textbox', name: 'Due', tag: 'input', type: 'date', required: false, aria_attr_names: [] },
    { role: 'textbox', name: 'Title', tag: 'input', type: null, required: false, aria_attr_names: ['aria-describedby', 'aria-invalid'] },
  ]);
  for (const text of [JSON.stringify(meta), JSON.stringify(look.controls_meta)]) {
    assert.doesNotMatch(text, /ST_|Open|On hold|Finished|Secret plan|Any title|2031|Ada|hint|Apply|hid/);
    assert.doesNotMatch(text, /"options?"|"count"|"value"/);
  }
});

// ================================================================ EXP-P2-02, the page on a phone

/** The menu button shows only on a phone; the script asks once, when it starts, as many applications do. */
const RESPONSIVE = `<style>.phone{display:none}@media (max-width:600px){.phone{display:inline-block}.desk{display:none}}</style>
  <nav aria-label="Main"><button class="phone" aria-label="Open menu">=</button><a class="desk" href="/orders">All orders</a></nav><main><h1>Jobs</h1><div id="root"></div></main>
  <script>document.getElementById('root').innerHTML = (innerWidth < 600 && matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 0) ? '<button>Swipe view</button>' : '<button>Wide view</button>';</script>`;

test('G0-P2-03 phone: a menu button that only a phone shows is in the delta, and the hash of the page does not know about it', async (t) => {
  const app = await startApp(t, () => RESPONSIVE);
  const profile = profileWith(app.url);
  const ws = tempDir(t);
  const capture = ariaSnapshotCapture(profile, { workspaceDir: ws, controlDir: tempDir(t), webUrl: app.url, apiUrl: app.url });
  // Through the sandboxed worker, as in a real run.
  let raw: AtlasPage | undefined;
  const { atlas } = await atlasOf(t, async (pair) => (raw = await capture(pair, { closer: true })), { profile });
  const state = stateOf(atlas);
  assert.equal(state.health, 'ok');
  assert.equal(state.responsive, 'captured');
  assert.deepEqual(state.responsive_delta, {
    mobile_only: [{ role: 'button', name: 'open menu' }, { role: 'button', name: 'swipe view' }],
    desktop_only: [{ role: 'button', name: 'wide view' }, { role: 'link', name: 'all orders' }],
  });
  assert.deepEqual(app.hits('/jobs').filter((entry) => entry.startsWith('mobile ')), ['mobile GET /jobs'], 'a context of its own, with the agent of a phone');

  const without = await atlasOf(t, { snapshot: raw!.snapshot, final_url: raw!.final_url }, { profile });
  assert.equal(stateOf(without.atlas).responsive, 'not-captured');
  assert.equal(state.page_sha256, stateOf(without.atlas).page_sha256);
  assert.deepEqual(state.observed, stateOf(without.atlas).observed);
  // What an agent gets from the tool did not change, and it cannot ask for more.
  const job = { jobId: 'p2', role: 'automation-web', allowedTools: ['aria_snapshot'], workspaceDir: ws, controlDir: tempDir(t), profile };
  const plain = await runAriaWorker(job, ARIA_WORKER, JSON.stringify({ as: 'guest', route: '/jobs' })) as Record<string, unknown>;
  assert.deepEqual(Object.keys(plain).sort(), ['final_url', 'route', 'snapshot', 'testids', 'untrusted']);
  const asked = await runAriaWorker(job, ARIA_WORKER, JSON.stringify({ as: 'guest', route: '/jobs', closerLook: true })) as Record<string, unknown>;
  assert.match(String(asked.__toolError), /does not know the argument/);
});

test('G0-P2-04 phone: a page that never answers a phone costs the look at it and not the page', async (t) => {
  assert.equal(MOBILE_PASS_TIMEOUT_MS, 25_000);
  const app = await startApp(t, ({ mobile }) => (mobile ? null : RESPONSIVE));
  const seen = await visit(t, `${app.url}/jobs`);
  const began = Date.now();
  const open = (): ReturnType<typeof openLockedView> => openLockedView(browser, mobileOptions(browser), app.url);
  const mobile_snapshot = await mobileSnapshot({ open, targetUrl: `${app.url}/jobs`, finalUrl: `${app.url}/jobs`, ownOrigins: [app.url], timeoutMs: 1_000 });
  assert.equal(mobile_snapshot, null);
  assert.ok(Date.now() - began < 5_000, 'it ends when its time is up');
  assert.deepEqual(app.hits('/jobs'), ['GET /jobs', 'mobile GET /jobs']);
  const { atlas } = await atlasOf(t, { snapshot: await seen.page.locator('body').ariaSnapshot(), look: { ...await firstLook(seen.context, seen.page), mobile_snapshot } });
  const state = stateOf(atlas);
  assert.deepEqual([state.health, state.problem, state.responsive, state.responsive_delta], ['ok', null, 'not-captured', null]);
  assert.ok(state.controls.some(({ name }) => name === 'Wide view'));
});

test('phone: a page that is another one, that lost its data to the quarantine or answers with an error is not compared', async (t) => {
  const app = await startApp(t, ({ path: at, mobile, method }) => {
    if (at === '/error' && mobile) return { status: 503, body: document_('<h1>Busy</h1>') };
    if (at === '/moved' && mobile) return { status: 302, headers: { location: '/m' } };
    if (at === '/query') return `<main><h1>List</h1></main><script>fetch('/api/list', { method: 'POST' }).then(() => document.querySelector('main').append('done'))</script>`;
    if (at === '/tracked') return `<main><h1>List</h1><button>Go</button></main><script>navigator.sendBeacon('/beacon', 'x')</script>`;
    return method === 'GET' ? '<main><h1>Any</h1></main>' : { body: '{}' };
  });
  const see = (at: string): Promise<string | null> => mobileSnapshot({ open: () => openLockedView(browser, mobileOptions(browser), app.url), targetUrl: `${app.url}${at}`, finalUrl: `${app.url}${at}`, ownOrigins: [app.url] });
  assert.deepEqual([await see('/error'), await see('/moved'), await see('/query')], [null, null, null]);
  assert.match((await see('/tracked'))!, /button "Go"/, 'a beacon is stopped too, but the page does not need it');
  assert.deepEqual([app.hits('/api/list'), app.hits('/beacon')], [[], []], 'quarantined from the first request on');
});

test('phone: the slice shows the difference only to a case that is about the size of the screen or names such a control', async (t) => {
  const mobile_snapshot = '- navigation "Main":\n  - button "Open  MENU"\n- heading "Jobs"';
  const { atlas } = await atlasOf(t, { snapshot: '- navigation "Main":\n  - link "All orders"\n- heading "Jobs"', look: { mobile_snapshot } });
  const deltaFor = (over: CaseOptions): unknown => factsOf(atlasSliceForPacket(atlas, packetOf([caseOf('jobs-001', over)])).text)[0].responsive_delta;
  assert.equal(deltaFor({}), undefined);
  const delta = { mobile_only: [{ role: 'button', name: 'open menu' }], desktop_only: [{ role: 'link', name: 'all orders' }] };
  for (const words of ['on a mobile phone', 'in a small viewport', 'a responsive list', 'below the breakpoint', 'on a small screen', 'at 375px', 'at 414 px']) assert.deepEqual(deltaFor({ title: `The list ${words}` }), delta, words);
  assert.deepEqual(deltaFor({ ui_targets: [{ role: 'button', name: 'Open menu', route: '/jobs' }] }), delta);
  assert.equal(deltaFor({ ui_targets: [{ role: 'link', name: 'Open menu', route: '/jobs' }] }), undefined, 'another role is another control');
  // The same page on both screens has nothing to show.
  const same = await atlasOf(t, { snapshot: mobile_snapshot, look: { mobile_snapshot } });
  assert.equal(factsOf(atlasSliceForPacket(same.atlas, packetOf([caseOf('jobs-001', { title: 'The mobile list' })])).text)[0].responsive_delta, undefined);
  // 41 of a kind are cut to 40, and it says so.
  const many = await atlasOf(t, { snapshot: '- main', look: { mobile_snapshot: Array.from({ length: 41 }, (_, n) => `- button "B${String(n).padStart(2, '0')}"`).join('\n') } });
  const cut = stateOf(many.atlas).responsive_delta!;
  assert.deepEqual([cut.mobile_only.length, cut.mobile_only[0].name, cut.mobile_only[39].name, cut.truncated], [40, 'b00', 'b39', true]);
});

// ================================================================ EXP-P2-03, what opens behind a control

const WRITES: Array<[string, string]> = [
  ['POST', "fetch('/api/w', { method: 'POST', body: '{}' }).catch(() => {});"],
  ['PUT', "fetch('/api/w', { method: 'PUT', body: '{}' }).catch(() => {});"],
  ['PATCH', "const x = new XMLHttpRequest(); x.open('PATCH', '/api/w'); x.send('{}');"],
  ['DELETE', "fetch('/api/w', { method: 'DELETE', keepalive: true }).catch(() => {});"],
  ['sendBeacon', "navigator.sendBeacon('/api/w', 'x');"],
];

test('G0-P2-05 quarantine: a click that writes reaches no server, and its controls are left out', async (t) => {
  const toast = "overlay('menu', 'Actions', '<button role=\"menuitem\">Edit</button>'); overlay('alertdialog', 'Could not save', '<button>Try again</button>');";
  const app = await startApp(t, ({ path: at }) => {
    const [, action] = WRITES.find(([name]) => at === `/${name}`) ?? ['', WRITES.map(([, code]) => `(() => { ${code} })();`).join('\n')];
    return at === '/api/w' ? '' : triggerPage(`${action} ${toast}`);
  });
  for (const [name] of [...WRITES, ['all']]) {
    const overlays = await overlaysAt(t, `${app.url}/${name}`);
    assert.ok(Array.isArray(overlays), name);
    assert.equal(overlays.length, 1, name);
    assert.deepEqual([overlays[0].trigger, overlays[0].writes_blocked, overlays[0].controls], [{ role: 'button', name: 'More actions' }, true, []], name);
    const { atlas } = await atlasOf(t, { snapshot: '- main', look: { overlays } });
    const [kept] = stateOf(atlas).overlays as Exclude<AtlasState['overlays'], string>;
    assert.deepEqual([kept.writes_blocked, kept.controls], [true, []], name);
    assert.doesNotMatch(JSON.stringify(stateOf(atlas)), /Try again|Edit/, name);
  }
  assert.deepEqual(app.hits('/api/w'), []);
  assert.deepEqual(app.requests.filter((entry) => !entry.startsWith('GET ')), []);
  // A list of what may pass, so a method nobody thought of does not.
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND', 'QUERY']) assert.equal(isQuarantined({ method, url: `${app.url}/api/list`, navigates: false }), true, method);
  for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.equal(isQuarantined({ method, url: `${app.url}/api/list`, navigates: false }), false, method);
});

test('G0-P2-06 quarantine: a click cannot leave the page, submit a form, open a window or a socket', async (t) => {
  const actions: Record<string, string> = {
    '/location': "location.href = '/away';",
    '/link': "const a = document.createElement('a'); a.href = '/away'; document.body.append(a); a.click();",
    '/form': "const f = document.createElement('form'); f.action = '/away'; f.innerHTML = '<input name=q value=1>'; document.body.append(f); f.submit();",
    '/window': "window.open('/away');",
    '/blank': "window.open('about:blank');",
    '/socket': `const s = new WebSocket('ws://' + location.host + '/away'); s.onopen = () => s.send('hello');`,
    '/old-socket': "live.send('click');",
    '/worker': "new Worker(URL.createObjectURL(new Blob(['const s = new WebSocket(\"ws://' + location.host + '/away\"); s.onopen = () => s.send(\"from a worker\")'])));",
    '/old-worker': "running.postMessage('go');",
    '/download': "const a = document.createElement('a'); a.href = '/away'; a.download = 'x.csv'; document.body.append(a); a.click();",
  };
  const before_: Record<string, string> = {
    '/old-socket': "<script>const live = new WebSocket('ws://' + location.host + '/live'); live.onopen = () => live.send('hello before');</script>",
    '/old-worker': `<script>const running = new Worker(URL.createObjectURL(new Blob(['const live = new WebSocket("ws://' + location.host + '/live"); onmessage = () => { live.send("click"); const s = new WebSocket("ws://' + location.host + '/away"); s.onopen = () => s.send("late"); }'])));</script>`,
  };
  const app = await startApp(t, ({ path: at }) => (at in actions ? triggerPage(actions[at], before_[at] ?? '') : '<h1>Somewhere else</h1>'));
  for (const at of Object.keys(actions)) {
    const seen = await visit(t, `${app.url}${at}`);
    await seen.page.waitForTimeout(100);
    const snapshot = await seen.page.locator('body').ariaSnapshot();
    const overlays = await probeOverlays({ browser, ...seen, ownOrigins: [app.url] });
    assert.ok(Array.isArray(overlays) && overlays.length === 1, `${at}: ${JSON.stringify(overlays)}`);
    assert.deepEqual([overlays[0].writes_blocked, overlays[0].controls], [true, []], `${at} was stopped, and that is on record`);
    assert.equal(seen.page.url(), `${app.url}${at}`, 'the document stays');
    assert.equal(seen.context.pages().length, 1, `${at} leaves no window behind`);
    const [state, plain] = [await atlasOf(t, { snapshot, look: { overlays } }), await atlasOf(t, { snapshot })].map(({ atlas }) => stateOf(atlas));
    assert.deepEqual([state.health, state.page_sha256, state.observed], ['ok', plain.page_sha256, plain.observed], at);
  }
  assert.deepEqual(app.hits('/away'), []);
  assert.deepEqual(app.sockets.filter((entry) => entry !== 'open /live'), ['text hello before'], 'what was open before says nothing more, and nothing new opens');
});

test('G0-P2-07 quarantine: a GET whose address speaks of a change is stopped as well', async (t) => {
  const app = await startApp(t, ({ path: at }) => (at === '/jobs' ? triggerPage("await fetch('/api/x/mark-read').catch(() => {}); overlay('menu', 'Actions', '<button role=\"menuitem\">Edit</button>');") : ''));
  const overlays = await overlaysAt(t, `${app.url}/jobs`);
  assert.deepEqual(app.hits('/api/x/mark-read'), []);
  assert.deepEqual(overlays, [{ trigger: { role: 'button', name: 'More actions' }, container: { role: 'menu', name: 'Actions' }, controls: [], writes_blocked: true }]);
  for (const at of ['/logout', '/api/signout', '/auth/sign-out', '/items/3/delete', '/cart/remove', '/jobs/1/approve', '/jobs/1/reject', '/mail/archive', '/unsubscribe', '/report/export', '/files/download', '/x/markread', '/x/mark-read', '/API/Delete']) {
    assert.equal(isQuarantined({ method: 'GET', url: `${app.url}${at}`, navigates: false }), true, at);
  }
  // Only the path counts: a search for the word is a search.
  for (const at of ['/api/jobs', '/menu.json', '/search?q=delete', '/list#remove']) assert.equal(isQuarantined({ method: 'GET', url: `${app.url}${at}`, navigates: false }), false, at);
});

test('review, quarantine: a word inside another one, or in the name of a script, stops nothing, and an address that changes something still does', async (t) => {
  const quarantined = (at: string, resourceType?: string): boolean => isQuarantined({ method: 'GET', url: `http://127.0.0.1:4010${at}`, navigates: false, ...(resourceType === undefined ? {} : { resourceType }) });
  // The files of an application are called after its components.
  for (const [at, type] of [
    ['/assets/DeleteDialog-8f2a.js', 'script'], ['/assets/remove-item.mjs', 'script'], ['/assets/export.css', 'stylesheet'], ['/assets/archive.woff2', 'font'], ['/node_modules/.vite/deps/download.js', 'script'],
  ]) assert.equal(quarantined(at, type), false, at);
  for (const at of ['/api/orders/approved', '/api/orders/rejected', '/api/archived', '/api/removed-items', '/api/exports', '/api/downloads/recent', '/api/undeleted']) assert.equal(quarantined(at, 'fetch'), false, at);
  // Every address of G0-P2-07, whatever the browser wants it for.
  const destructive = ['/logout', '/api/signout', '/auth/sign-out', '/items/3/delete', '/cart/remove', '/jobs/1/approve', '/jobs/1/reject', '/mail/archive', '/unsubscribe', '/report/export', '/files/download', '/x/markread', '/x/mark-read', '/API/Delete'];
  assert.equal(destructive.length, 14);
  for (const at of destructive) for (const type of [undefined, 'fetch', 'xhr', 'image', 'script', 'stylesheet', 'font', 'other']) assert.equal(quarantined(at, type), true, `${at} ${type}`);
  for (const at of ['/api/deleteUser/3', '/api/user_delete', '/api/logOut', '/api/markRead', '/api/user.remove', '/export.csv']) assert.equal(quarantined(at, 'fetch'), true, at);
  // The name of a file alone opens nothing: the browser has to want it as a part of the page, and only to read it.
  for (const [at, type] of [['/api/delete.js', 'fetch'], ['/logout.css', 'image'], ['/logout.png', 'image'], ['/api/delete', 'script']]) assert.equal(quarantined(at, type), true, `${at} ${type}`);
  assert.equal(isQuarantined({ method: 'POST', url: 'http://127.0.0.1:4010/assets/DeleteDialog-8f2a.js', navigates: false, resourceType: 'script' }), true);

  // In a real browser: a menu whose code is loaded on the click is seen, and a picture cannot sign anybody out.
  const js = { 'content-type': 'text/javascript' };
  const app = await startApp(t, ({ path: at }) => {
    if (at === '/assets/DeleteDialog-8f2a.js') return { headers: js, body: 'export const label = "Edit";' };
    if (at === '/api/orders/approved') return { headers: { 'content-type': 'application/json' }, body: '[]' };
    const open = "overlay('menu', 'Actions', `<button role=\"menuitem\">${label}</button>`);";
    const lazy = `const { label } = await import('/assets/DeleteDialog-8f2a.js'); await fetch('/api/orders/approved');`;
    if (at === '/jobs') return triggerPage(`${lazy} ${open}`);
    return triggerPage(`${lazy} document.body.append(Object.assign(new Image(), { src: '/logout' })); await new Promise((done) => setTimeout(done, 100)); ${open}`);
  });
  const seen = { trigger: { role: 'button', name: 'More actions' }, container: { role: 'menu', name: 'Actions' } };
  assert.deepEqual(await overlaysAt(t, `${app.url}/jobs`), [{ ...seen, controls: [{ role: 'menuitem', name: 'Edit' }] }]);
  assert.deepEqual([app.hits('/assets/DeleteDialog-8f2a.js').length, app.hits('/api/orders/approved').length], [1, 1]);
  assert.deepEqual(await overlaysAt(t, `${app.url}/orders`), [{ ...seen, controls: [], writes_blocked: true }]);
  assert.deepEqual(app.hits('/logout'), []);
});

test('G0-P2-08 quarantine: what it lets pass goes on to the origin lock, which still stops another origin', async (t) => {
  const other = await startApp(t, () => '<h1>Another site</h1>');
  const app = await startApp(t, ({ path: at }) => (at === '/jobs' ? '<h1>Jobs</h1>' : '[]'));
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  const page = await context.newPage();
  const passed: string[] = [];
  await lockToOrigin(context, page, app.url, { underWay: () => false, origins: [] }, async (route) => {
    passed.push(new URL(route.request().url()).pathname);
    await route.continue();
  });
  await page.goto(`${app.url}/jobs`);
  passed.length = 0;
  const guard = await quarantine(context, page, { ownOrigins: [app.url] });
  const frame = async (url: string): Promise<void> => {
    await page.evaluate((src) => new Promise((resolve) => {
      const element = Object.assign(document.createElement('iframe'), { src });
      element.onload = element.onerror = () => resolve(null);
      document.body.append(element);
      setTimeout(resolve, 1_000);
    }), url);
  };
  assert.equal(await page.evaluate(() => fetch('/api/list').then((answer) => answer.status)), 200);
  assert.deepEqual(passed, ['/api/list'], 'the handler of the lock was asked, so it was `fallback()`');
  await frame(`${app.url}/frame`);
  await frame(`${other.url}/frame`);
  assert.deepEqual([app.hits('/frame'), other.requests], [['GET /frame'], []], 'the lock stops the frame of another origin');
  assert.equal(guard.stopped(), 0, 'and not the quarantine');
  const source = fs.readFileSync(path.join(ROOT, 'v2', 'broker', 'page-probes.ts'), 'utf8');
  assert.match(source, /route\.fallback\(\)/);
  assert.doesNotMatch(source, /route\.continue\(/);
});

test('G0-P2-09 triggers: what submits, what deletes and an undeclared button of a form are never clicked', async (t) => {
  const app = await startApp(t, () => `<form aria-label="Job"><button type="submit" aria-haspopup="dialog">Save job</button><button aria-haspopup="menu">Options</button><div role="button" tabindex="0" aria-haspopup="menu">More of it</div></form>
    <button aria-haspopup="dialog">Delete</button><button aria-haspopup="menu">Sign out</button><button aria-haspopup="menu">Payment</button><button aria-haspopup="menu" disabled>Disabled one</button>
    <button aria-haspopup="menu" aria-disabled="true">Also disabled</button><button aria-haspopup="menu" style="display:none">Hidden one</button><button aria-haspopup="menu"></button>
    <a href="/orders" aria-haspopup="menu">Orders</a><a href="#list" aria-expanded="false">Jump</a><button aria-haspopup="false">Plain</button><button aria-expanded="true">Open already</button><button>Nothing announced</button>
    <script>window.clicked = []; addEventListener('click', (event) => window.clicked.push(event.target.textContent), true);</script>`);
  const seen = await visit(t, `${app.url}/jobs`);
  assert.deepEqual(overlayTriggers(await readElements(await seen.context.newCDPSession(seen.page))).map(({ name }) => name), []);
  assert.deepEqual(await probeOverlays({ browser, ...seen, ownOrigins: [app.url] }), []);
  assert.deepEqual(await seen.page.evaluate(() => (window as unknown as { clicked: string[] }).clicked), []);

  // The same page with what may be opened, in the order in which it is.
  const open = await startApp(t, () => `<a href="#" aria-haspopup="menu">b link</a><button aria-expanded="false">Zeta</button><form><button type="button" aria-haspopup="dialog">alpha</button></form>
    <button aria-controls="box">Mid</button><dialog id="box"></dialog><div role="tab" tabindex="0" aria-expanded="false">Tab</div><div role="combobox" tabindex="0" aria-label="Who" aria-expanded="false">x</div><div role="menuitem" aria-haspopup="menu" tabindex="0">Sub</div>`);
  const again = await visit(t, `${open.url}/jobs`);
  assert.deepEqual(overlayTriggers(await readElements(await again.context.newCDPSession(again.page))).map(({ role, name }) => `${role} ${name}`),
    ['button alpha', 'button Mid', 'button Zeta', 'combobox Who', 'link b link', 'menuitem Sub', 'tab Tab']);
});

test('G0-P2-10 determinism: whatever renders first, the same three are opened and the records are the same bytes', async (t) => {
  assert.deepEqual([MAX_OVERLAY_PROBES, OVERLAY_PROBE_TIMEOUT_MS, OVERLAY_TOTAL_TIMEOUT_MS], [3, 4_000, 15_000]);
  const names = ['Export view', 'actions', 'Columns', 'Bookmarks', 'Density'];
  const app = await startApp(t, ({ path: at }) => {
    const order = at === '/one' ? [0, 1, 2, 3, 4] : [3, 0, 4, 2, 1];
    return `<main id="root"></main><script>${MENU_SCRIPT}
      window.clicked = [];
      ${JSON.stringify(order.map((n) => names[n]))}.forEach((name, i) => setTimeout(() => {
        const button = Object.assign(document.createElement('button'), { textContent: name, onclick: () => {
          clicked.push(name);
          const box = overlay('menu', name + ' menu', '');
          const items = ['Second ' + name, 'First ' + name];
          ${at === '/one' ? '' : 'items.reverse();'}
          items.forEach((item, n) => setTimeout(() => { box.insertAdjacentHTML('beforeend', '<div role="menuitem">' + item + '</div>'); }, 60 + n * ${at === '/one' ? 70 : 150}));
        } });
        button.setAttribute('aria-haspopup', 'menu');
        root.append(button);
      }, 20 + i * ${at === '/one' ? 40 : 15}));</script>`;
  });
  const look = async (at: string): Promise<{ records: string; clicked: string[] }> => {
    const seen = await visit(t, `${app.url}${at}`);
    await seen.page.locator('button').nth(4).waitFor();
    const records = JSON.stringify(await probeOverlays({ browser, ...seen, ownOrigins: [app.url] }));
    return { records, clicked: await seen.page.evaluate(() => (window as unknown as { clicked: string[] }).clicked) };
  };
  const [one, two] = [await look('/one'), await look('/two')];
  assert.deepEqual([one.clicked, two.clicked], [['actions', 'Bookmarks', 'Columns'], ['actions', 'Bookmarks', 'Columns']]);
  assert.equal(one.records, two.records);
  assert.deepEqual((JSON.parse(one.records) as OverlayRecord[]).map(({ container, controls }) => [container!.name, controls.map(({ name }) => name)]), [
    ['actions menu', ['First actions', 'Second actions']], ['Bookmarks menu', ['First Bookmarks', 'Second Bookmarks']], ['Columns menu', ['First Columns', 'Second Columns']],
  ]);
});

test('G0-P2-11 structure only: the text of an overlay is nowhere in the atlas', async (t) => {
  const app = await startApp(t, () => triggerPage(`overlay('dialog', 'New job', '<p>Total 42</p><h2>Only 3 left</h2><label>Title <input value="Draft 77"></label><select aria-label="State"><option>Approved</option></select><ul role="listbox" aria-label="Pick"><li role="option">Gold plan</li></ul><button>Save</button><button></button>').dataset.testid = 'new-job';`));
  const { snapshot, ...look } = await lookAt(t, `${app.url}/jobs`);
  const { atlas, dir } = await atlasOf(t, { snapshot, look });
  assert.deepEqual(stateOf(atlas).overlays, [{
    trigger: { role: 'button', name: 'More actions' },
    container: { role: 'dialog', name: 'New job', testid: 'new-job' },
    controls: [{ role: 'button', name: 'Save' }, { role: 'combobox', name: 'State' }, { role: 'textbox', name: 'Title' }],
  }]);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, ATLAS_FILE), 'utf8'), /Total|42|Only 3|Draft|Approved|Gold|excerpt/);
  // A worker that says more than it should is not believed.
  const chatty = [{ trigger: { role: 'button', name: 'A' }, container: { role: 'dialog', name: 'D', text_excerpt: 'Total 42' }, controls: [{ role: 'button', name: 'B', text: 'Total 42' }, { role: 'nonsense', name: 'C' }], text_excerpt: 'Total 42' }];
  const kept = stateOf((await atlasOf(t, { snapshot, look: { overlays: chatty as unknown as OverlayRecord[] } })).atlas).overlays;
  assert.deepEqual(kept, [{ trigger: { role: 'button', name: 'A' }, container: { role: 'dialog', name: 'D' }, controls: [{ role: 'button', name: 'B' }] }]);
});

test('probes: one that stays open ends the look, and a page that never comes to rest loses only that', async (t) => {
  const stubborn = "const box = document.createElement('div'); box.setAttribute('role', 'dialog'); box.innerHTML = '<button>Next</button>'; document.body.append(box);";
  const app = await startApp(t, ({ path: at }) => (at === '/busy' ? triggerPage("for (;;) {}")
    : `<button aria-haspopup="dialog" onclick="${stubborn.replaceAll('"', '&quot;')}">A guide</button><button aria-haspopup="menu" onclick="window.second = true">B menu</button>`));
  const seen = await visit(t, `${app.url}/jobs`);
  const overlays = await probeOverlays({ browser, ...seen, ownOrigins: [app.url] });
  assert.deepEqual(overlays, [{ trigger: { role: 'button', name: 'A guide' }, container: { role: 'dialog', name: '' }, controls: [{ role: 'button', name: 'Next' }] }]);
  assert.equal(await seen.page.evaluate(() => 'second' in window), false);
  const began = Date.now();
  const stuck = await overlaysAt(t, `${app.url}/busy`);
  assert.ok(stuck === 'discarded' || stuck.length === 0, JSON.stringify(stuck));
  assert.ok(Date.now() - began < OVERLAY_TOTAL_TIMEOUT_MS + 2_000);
});

test('probes: a page that moves to another address, or that runs code no quarantine reaches, gives nothing', async (t) => {
  const app = await startApp(t, ({ path: at }) => {
    if (at === '/shared.js') return { headers: { 'content-type': 'text/javascript' }, body: "fetch('/api/ready')" };
    return triggerPage(`window.clicked = true; ${at === '/router' ? "history.pushState(null, '', '/other');" : ''} overlay('menu', 'Actions', '<button role="menuitem">Edit</button>');`, at === '/shared' ? "<script>const shared = new SharedWorker('/shared.js');</script>" : '');
  });
  assert.equal(await overlaysAt(t, `${app.url}/router`), 'discarded');
  // No route sees what a shared worker sends, so nothing is clicked at all.
  const seen = await visit(t, `${app.url}/shared`);
  await seen.page.waitForTimeout(200);
  assert.equal(await probeOverlays({ browser, ...seen, ownOrigins: [app.url] }), 'discarded');
  assert.equal(await seen.page.evaluate(() => 'clicked' in window), false);
  assert.equal(((await overlaysAt(t, `${app.url}/plain`)) as OverlayRecord[]).length, 1, 'the same page without either');
});

/** An application with a sign-in. What its menu does is up to the test. */
async function startSignedInApp(t: Cleanup, menu: string): Promise<App & { session: string }> {
  const session = crypto.randomBytes(16).toString('hex');
  const app = await startApp(t, ({ method, path: at, cookie, body }) => {
    const signedIn = cookie.includes(`sid=${session}`);
    if (at === '/login' && method === 'POST') {
      return new URLSearchParams(body).get('password') === 'Harbour-Lamp-31' ? { status: 303, headers: { location: '/jobs', 'set-cookie': [`sid=${session}; Path=/; HttpOnly`, `theme=${session}x; Path=/`] } } : { status: 303, headers: { location: '/login' } };
    }
    if (at === '/session/end') return { headers: { 'set-cookie': 'sid=; Path=/; Max-Age=0' } };
    if (at === '/login' || !signedIn) return '<main><h1>Welcome back</h1><form method="post" action="/login"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form></main>';
    return `<style>@media (max-width:600px){#account{display:none}}@media (min-width:601px){#burger{display:none}}</style><header><button id="account">Account</button><button id="burger">Menu</button></header>
      <main><h1>Page ${at}</h1><button aria-haspopup="menu" id="more">More actions</button></main><script>${MENU_SCRIPT}
      document.getElementById('more').onclick = async () => { ${menu} };</script>`;
  });
  return Object.assign(app, { session });
}

function setCredentials(t: Cleanup): void {
  const entries = { QA_TEST_CRED_CLERK_USER: 'clerk@example.test', QA_TEST_CRED_CLERK_PASS: 'Harbour-Lamp-31' };
  Object.assign(process.env, entries);
  t.after(() => { for (const key of Object.keys(entries)) delete process.env[key]; });
}

test('G0-P2-12 signed in: a click that ends the session discards what was opened and keeps the page', async (t) => {
  setCredentials(t);
  // The address says nothing of a sign-out, so the request passes; the marker tells.
  const app = await startSignedInApp(t, "await fetch('/session/end'); document.getElementById('account').remove(); overlay('menu', 'Actions', '<button role=\"menuitem\">Edit</button>');");
  const profile = profileWith(app.url);
  const capture = ariaSnapshotCapture(profile, { workspaceDir: tempDir(t), controlDir: tempDir(t), webUrl: app.url, apiUrl: app.url });
  const { atlas } = await atlasOf(t, (pair) => capture(pair, { closer: true }), { profile, pairs: [{ actor: 'clerk', route: '/jobs' }] });
  const state = stateOf(atlas);
  assert.equal(app.hits('/session/end').length, 1, 'the click happened');
  assert.equal(state.overlays, 'discarded');
  assert.deepEqual([state.health, state.problem], ['ok', null]);
  assert.ok(state.controls.some(({ name }) => name === 'Account') && state.observed!.text.includes('Page /jobs'));
  assert.equal(state.responsive, 'captured', 'the phone was looked at before the click');
});

test('signed in: the phone takes the session along without a second sign-in, and no session value stands in the atlas', async (t) => {
  setCredentials(t);
  const app = await startSignedInApp(t, "overlay('menu', 'Key ' + document.cookie.split('=')[1], '<button role=\"menuitem\">Edit</button>');");
  const profile = profileWith(app.url);
  const capture = ariaSnapshotCapture(profile, { workspaceDir: tempDir(t), controlDir: tempDir(t), webUrl: app.url, apiUrl: app.url });
  const { atlas, dir } = await atlasOf(t, (pair) => capture(pair, { closer: true }), { profile, pairs: [{ actor: 'clerk', route: '/jobs' }] });
  const state = stateOf(atlas);
  assert.deepEqual(state.responsive_delta, { mobile_only: [{ role: 'button', name: 'menu' }], desktop_only: [{ role: 'button', name: 'account' }] });
  assert.deepEqual(app.requests.filter((entry) => entry.includes('POST')), ['POST /login'], 'one sign-in');
  const [record] = state.overlays as Exclude<AtlasState['overlays'], string>;
  assert.deepEqual([record.container!.role, record.controls], ['menu', [{ role: 'menuitem', name: 'Edit' }]]);
  const saved = fs.readFileSync(path.join(dir, ATLAS_FILE), 'utf8');
  for (const secret of [app.session, 'Harbour-Lamp-31']) assert.equal(saved.includes(secret), false);
});

test('G0-P2-13 cache: an atlas of the first version is not read, so the pages are looked at again', async (t) => {
  const first = await atlasOf(t, { snapshot: '- main:\n  - button "Save"' });
  const file = path.join(first.dir, ATLAS_FILE);
  const key = { appBuildSha256: BUILD, profileSha256: PROFILE_HASH };
  assert.equal(first.atlas.version, 3);
  assert.deepEqual(loadAtlas(first.dir, key), first.atlas);
  assert.deepEqual((await atlasOf(t, { snapshot: '- main' }, { controlDir: first.dir })).opened, [], 'a file of this version is enough');
  const edited = (change: (atlas: any) => void): void => {
    const value = structuredClone(first.atlas);
    change(value);
    fs.writeFileSync(file, JSON.stringify(value));
  };
  edited((atlas) => {
    atlas.version = 1;
    for (const state of atlas.states) for (const field of ['testid_regions', 'controls_meta', 'responsive', 'responsive_delta', 'overlays', 'collisions']) delete state[field];
  });
  assert.equal(loadAtlas(first.dir, key), null);
  const again = await atlasOf(t, { snapshot: '- main:\n  - button "Save"' }, { controlDir: first.dir });
  assert.deepEqual([again.opened, again.atlas], [first.opened, first.atlas]);
  // Neither is one that only says that it is of this version.
  for (const change of [
    (atlas: any) => { delete atlas.states[0].overlays; }, (atlas: any) => { atlas.states[0].overlays = [{ trigger: 'x' }]; }, (atlas: any) => { atlas.states[0].responsive = 'captured'; },
    (atlas: any) => { atlas.states[0].collisions = {}; }, (atlas: any) => { atlas.states[0].testid_regions = Array.from({ length: 41 }, () => ({ testid: 'a', role: 'main', name: '' })); },
  ]) {
    edited(change);
    assert.equal(loadAtlas(first.dir, key), null, change.toString());
  }
});

test('atlas: only the pages of the packets are looked at closely, not those they are compared with', async (t) => {
  const { opened } = await atlasOf(t, ({ route }) => ({ snapshot: `- heading "${route}"` }), { pairs: [{ actor: 'clerk', route: '/jobs' }] });
  assert.deepEqual(opened.map(({ route, closer }) => [route, closer]), [['/jobs', true], ['/login', false], ['/', false], ['/stage5-atlas-no-such-page', false]]);
});

// ================================================================ EXP-P2-04, names that collide

const COLLIDING = [
  '- navigation "Main":', '  - list:', '    - listitem:', '      - button "Save"', '- main:', '  - button "Save  draft"', '  - text: Save', '  - table "Jobs":', '    - rowgroup:',
  '      - \'row "INV: 7 Open"\':', '        - cell "Open":', '          - button "Open"', '      - row "INV 8 Open":', '        - cell "Open":', '          - button "Open"', '- dialog "Edit job":', '  - button "SAVE"',
].join('\n');

test('G0-P2-14 collisions: the three tiers, each with what tells the elements apart', async (t) => {
  const { atlas } = await atlasOf(t, { snapshot: COLLIDING });
  const { collisions, non_unique_controls } = stateOf(atlas);
  assert.deepEqual(collisions.exact_duplicates.slice(0, 2), [
    { role: 'button', name: 'Open', count: 2, scopes: [{ role: 'row', name: '', count: 2, views: ['desktop'] }] },
    { role: 'button', name: 'Save', count: 2, scopes: [{ role: 'dialog', name: 'Edit job', count: 1, views: ['desktop'] }, { role: 'navigation', name: 'Main', count: 1, views: ['desktop'] }] },
  ]);
  assert.deepEqual(collisions.substring_collisions, [{ role: 'button', name: 'Save', contained_in: ['Save draft'] }]);
  assert.deepEqual(collisions.cross_role_text_collisions, [{ text: 'Save', roles: ['button', 'text'] }]);
  // The older field compares names as they are written, and still does.
  assert.deepEqual(non_unique_controls.filter(({ role }) => role === 'button'), [{ role: 'button', name: 'Open', count: 2 }]);
  // No name of a row: it is the record itself.
  assert.doesNotMatch(JSON.stringify(collisions), /INV/);

  const facts = factsOf(atlasSliceForPacket(atlas, packetOf([caseOf('jobs-001', { ui_targets: [{ role: 'button', name: 'Save', route: '/jobs' }] })])).text)[0];
  assert.deepEqual(facts.collisions.exact_duplicates[0], { role: 'button', name: 'Save', count: 2, scopes: [{ role: 'dialog', name: 'Edit job' }, { role: 'navigation', name: 'Main' }] }, 'what the case names comes first');
  assert.deepEqual(Object.keys(facts).indexOf('collisions') < Object.keys(facts).indexOf('observed'), true);
  const withoutIds = promptOf([caseOf('jobs-001')], visitorProfile((raw) => { raw.locators.testids = 'none'; }));
  assert.match(withoutIds, /look inside the landmark, dialog, or row that holds yours/, 'no hint that the policy would refuse');
  const web = promptOf([caseOf('jobs-001')]);
  assert.match(web, /exact_duplicates: look inside the landmark, dialog, test id region or row that holds yours; exact: true alone does not help/);
  assert.match(web, /substring_collisions: add exact: true/);
  assert.match(web, /cross_role_text_collisions: no unscoped getByText/);
});

test('collisions: a phone shows the same elements again, and an overlay adds its own', () => {
  const trigger = { role: 'button', name: 'New job' };
  const seen = collisionsOf('- main:\n  - button "Save"\n  - button "New job"', '- main:\n  - button "Save"\n- navigation:\n  - button "New job"', [
    { trigger, container: { role: 'dialog', name: 'New job' }, controls: [{ role: 'button', name: 'Save' }, { role: 'link', name: 'New job' }] },
  ]);
  assert.deepEqual(seen.exact_duplicates, [
    { role: 'button', name: 'New job', count: 2, scopes: [{ role: 'main', name: '', count: 1, views: ['desktop'] }, { role: 'navigation', name: '', count: 1, views: ['mobile'] }] },
    { role: 'button', name: 'Save', count: 2, scopes: [{ role: 'dialog', name: 'New job', count: 1, views: ['overlay'] }, { role: 'main', name: '', count: 1, views: ['desktop', 'mobile'] }] },
  ]);
  assert.deepEqual(seen.cross_role_text_collisions, [{ text: 'New job', roles: ['button', 'link'] }]);
  assert.deepEqual(collisionsOf('- main:\n  - button "Save"', '- main:\n  - button "Save"', []).exact_duplicates, []);
});

test('aria tree: scopes come from the indentation, and one text on nested elements counts once', () => {
  const nodes = namedNodesWithScope(COLLIDING);
  assert.deepEqual(nodes.map(({ role, name }) => ({ role, name })), namedNodes(COLLIDING), 'the same elements in the same order');
  assert.deepEqual(nodes.filter(({ name }) => foldedName(name) === 'open').map(({ role, scopes }) => [role, scopes.map((scope) => `${scope.role} ${scope.name}`.trim())]).slice(0, 2),
    [['cell', ['main', 'table Jobs', 'row INV: 7 Open']], ['button', ['main', 'table Jobs', 'row INV: 7 Open']]]);
  const form = namedNodesWithScope('- form:\n  - button "A"\n- form "Job":\n  - group "G":\n    - button "B" [disabled]');
  assert.deepEqual(form.filter(({ role }) => role === 'button').map(({ scopes }) => scopes), [[], [{ role: 'form', name: 'Job' }]], 'a form without a name is no place to look in');
  assert.deepEqual(shownTexts([
    '- cell "Pay":', '  - button "Pay":', '    - img', '    - text: Pay', '- text: Title', '- textbox "Title": Pay', '- paragraph: Pay', '- link "More" [active]:', '  - /url: /Pay', '- text: "a: b"', '- combobox "S": Pay',
  ].join('\n')), [
    { role: 'button', text: 'Pay' }, { role: 'text', text: 'Title' }, { role: 'paragraph', text: 'Pay' }, { role: 'link', text: 'More' }, { role: 'text', text: 'a: b' },
  ], 'a field shows a value, and its name is the text of its label');
});

/** `namedNodes` as it was before this package, word for word. Alias and sign-in detection depend on what it returns. */
function namedNodesBefore(snapshot: string): Array<{ role: string; name: string }> {
  return snapshot.split('\n').flatMap((line) => {
    const entry = /^\s*-\s+(.*)$/.exec(line)?.[1];
    if (entry === undefined) return [];
    const quoted = /^'((?:[^']|'')*)'/.exec(entry);
    const key = quoted ? quoted[1].replaceAll("''", "'") : entry;
    const node = /^([a-z]+)\s+("(?:\\.|[^"\\])*")/.exec(key);
    if (!node || !ARIA_ROLES.has(node[1])) return [];
    let name: unknown;
    try {
      name = JSON.parse(node[2]);
    } catch {
      return [];
    }
    if (typeof name !== 'string') return [];
    const flat = name.replace(/\s+/g, ' ').trim();
    return flat === '' || flat.length > 200 ? [] : [{ role: node[1], name: flat }];
  });
}

test('G0-P2-15 aria tree: `namedNodes` gives the same bytes as before for every page in the fixtures and tests', () => {
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name);
    return entry.isDirectory() ? files(at) : /\.(?:ts|md|json|ya?ml|txt|html)$/.test(entry.name) ? [at] : [];
  });
  /** The texts of a source, and the lists of them, which the tests join to pages. */
  const textsIn = (file: string, source: string): string[] => {
    const texts: string[] = [];
    const visit_ = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) texts.push(node.text);
      if (ts.isArrayLiteralExpression(node)) texts.push(node.elements.filter(ts.isStringLiteralLike).map(({ text }) => text).join('\n'));
      ts.forEachChild(node, visit_);
    };
    visit_(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
    return texts;
  };
  const same = (page: string, where: string): number => {
    const was = namedNodesBefore(page);
    assert.equal(JSON.stringify(namedNodes(page)), JSON.stringify(was), where);
    assert.equal(JSON.stringify(namedNodesWithScope(page).map(({ role, name }) => ({ role, name }))), JSON.stringify(was), where);
    return was.length;
  };
  let nodes = 0;
  for (const file of files(path.join(ROOT, 'v2', 'test'))) {
    const source = fs.readFileSync(file, 'utf8');
    for (const page of [source, ...(file.endsWith('.ts') ? textsIn(file, source) : [])]) nodes += same(page, path.relative(ROOT, file));
  }
  assert.ok(nodes > 100, `the pages have ${nodes} elements`);

  // And for every form a line can take, well-formed or not, at every depth.
  const names = ['Save', 'a \\"b\\"', "it''s", "it's", 'two  spaces', ' ', '', 'x: y', '[level=2]', 'ş ğ 漢', 'tab\\t', '\\u00e9', '\\x', 'l'.repeat(200), 'l'.repeat(201), '- button', '#', '{}'];
  const lines = ['button', 'row', 'text', 'nonsense', 'Button', '/url', 'heading', 'form', 'list', ''].flatMap((role, r) => names.flatMap((name, n) => ['', ' [disabled]', ' [level=1] [active]'].flatMap((mark) => ['', ':', ': inline', ': "quo: ted"'].flatMap((rest) => {
    const key = `${role} "${name}"${mark}`;
    return [key, `'${key}'`, `'${key.replaceAll("'", "''")}'`, `${role}${mark}`, `${role}  "${name}`].map((entry, i) => `${' '.repeat(((r + n + i) % 5) * 2)}- ${entry}${rest}`);
  }))));
  assert.ok(lines.length > 10_000);
  const found = same(lines.join('\n'), 'all forms');
  assert.ok(found > 1_000, `${found} elements`);
  for (const line of lines) same(line, line);
});

// ================================================================ EXP-P2-05, the prompt

/** A large page of an application in which nearly every name collides, with everything a closer look can add. */
function crowdedPage(route: string): AtlasPage {
  const buttons = Array.from({ length: 120 }, (_, n) => `  - button "Edit entry ${n % 30}"`);
  const snapshot = [`- heading "${route}"`, '- navigation "Main":', ...buttons, '- main:', ...buttons, ...Array.from({ length: 400 }, (_, n) => `  - paragraph: Some long text of the page number ${n}, which nobody has to read in full.`)].join('\n');
  const named = (role: string, word: string): Array<{ role: string; name: string }> => Array.from({ length: 40 }, (_, n) => ({ role, name: `${word} ${String.fromCharCode(65 + (n % 26))}${n}` }));
  return {
    snapshot,
    look: {
      testid_elements: Array.from({ length: 40 }, (_, n) => ({ testid: `part-${String.fromCharCode(97 + (n % 26))}${n}`, tag: 'section', role: 'region', name: `Part ${n}` })),
      controls_meta: named('textbox', 'Field').map((control) => ({ ...control, tag: 'input', type: 'text', required: true, aria_attr_names: ['aria-label'] })),
      mobile_snapshot: named('button', 'Phone button').map(({ name }) => `- button "${name}"`).join('\n'),
      overlays: ['Alpha', 'Beta', 'Gamma'].map((name) => ({ trigger: { role: 'button', name }, container: { role: 'dialog', name: `${name} dialog` }, controls: named('button', `${name} action`) })),
    },
  };
}

test('G0-P2-16 budget: on 32k the first turn stays below 24,000 bytes and the pages below 7,200, with every new section', async (t) => {
  const profile = visitorProfile();
  const { atlas } = await atlasOf(t, ({ route }) => crowdedPage(route), { profile, pairs: ['/jobs', '/orders'].map((route) => ({ actor: null, route })) });
  const look = 'On a mobile viewport the button has the color #1a73e8 and a visible focus indicator';
  const target = { role: 'textbox', name: 'Field A0', route: '/jobs' };
  const cases = Array.from({ length: 5 }, (_, n) => caseOf(`jobs-00${n + 1}`, { title: `${look} (${n})`, ui_targets: [target, { role: 'button', name: 'Edit entry 1', route: '/orders' }], step: { action: `open /jobs, then /orders. ${'Look at every entry. '.repeat(20)}` } }));
  const { packets } = planAreaPackets({ area: areaOf(cases), kind: 'web', profile, contextWindowTokens: 32_000 });
  assert.deepEqual(packets.flatMap((packet) => packet.cases.map(({ id }) => id)).sort(), cases.map(({ id }) => id));
  for (const packet of packets) {
    const { budget } = packet;
    assert.equal(budget.turn1_ceiling_tokens, 32_000 * TURN1_WINDOW_SHARE);
    assert.ok(budget.overhead_tokens + budget.case_tokens + budget.contract_tokens + budget.atlas_tokens + conditionalPromptTokens('web', packet.cases) <= budget.turn1_ceiling_tokens, JSON.stringify(budget));
    const slice = atlasSliceForPacket(atlas, packet);
    assert.ok(byteLength(slice.text) <= 7_200, `${byteLength(slice.text)} bytes of pages`);
    const prompt = buildPacketAuthorPrompt({ role: ROLE, packet, profile, atlas: slice, helpers: null, contract: null, outputPath: 'work/automation/packets/x.json' });
    assert.ok(byteLength(prompt) <= 24_000, `${byteLength(prompt)} bytes`);
    assert.match(prompt, /toHaveCSS/);
    // The page keeps the larger part of its room, and the sections came before it.
    const [facts] = factsOf(slice.text);
    assert.ok(facts.collisions && facts.observed.text.length > 500, Object.keys(facts).join());
    assert.equal(facts.collisions.truncated, true);
    // What had no room is named.
    assert.ok(slice.omitted_sections.length > 0);
    assert.ok(slice.omitted_sections.every((entry) => /^guest \/(?:jobs|orders): (?:collisions|overlays|responsive_delta|testid_regions|controls_meta)$/.test(entry)), slice.omitted_sections.join());
    assert.ok('omitted_sections' in factsOf(slice.text).at(-1)!, slice.text.slice(-300));
  }
  // With more room the sections stand whole, in their order, and nothing is left out.
  const [wide] = planAreaPackets({ area: areaOf(cases.slice(0, 1)), kind: 'web', profile, contextWindowTokens: 1_000_000 }).packets;
  const all = atlasSliceForPacket(atlas, wide, 200_000);
  assert.deepEqual([all.omitted_sections, all.omitted_states], [[], 0]);
  assert.deepEqual(Object.keys(factsOf(all.text)[0]).slice(-6), ['collisions', 'overlays', 'responsive_delta', 'testid_regions', 'controls_meta', 'observed']);
  assert.deepEqual(factsOf(all.text)[0].controls_meta.map(({ name }: { name: string }) => name), ['Field A0'], 'only the fields that a case names');
});

test('budget: at every size the slice is whole JSON lines, keeps its limit and drops the sections in their order', async (t) => {
  const { atlas } = await atlasOf(t, ({ route }) => crowdedPage(route), { profile: visitorProfile() });
  const packet = packetOf([caseOf('jobs-001', { title: 'The mobile list' })]);
  const order = ['collisions', 'overlays', 'responsive_delta', 'testid_regions', 'controls_meta'];
  let before = -1;
  for (const limit of [150, 400, 900, 1_500, 3_000, 7_200, 24_000, 60_000]) {
    const slice = atlasSliceForPacket(atlas, packet, limit);
    assert.ok(byteLength(slice.text) <= limit, `${limit}: ${byteLength(slice.text)}`);
    const facts = factsOf(slice.text).find((line) => line.route === '/jobs');
    const shown = Object.keys(facts ?? {}).filter((key) => order.includes(key));
    assert.deepEqual(shown, order.filter((key) => shown.includes(key)), `${limit}`);
    assert.ok(shown.length >= before, `${limit}: more room never shows less`);
    before = shown.length;
    if (facts) assert.deepEqual([...shown, ...slice.omitted_sections.map((entry) => entry.split(': ')[1])].sort(), order.filter((key) => key !== 'controls_meta').sort(), `${limit}: shown or named as left out`);
    assert.equal(slice.text.includes('omitted_sections'), slice.omitted_sections.length > 0, `${limit}`);
  }
  assert.equal(before, 4);
});

test('budget: the text that every author gets grew by at most 900 bytes', () => {
  // Measured on the commit before this package, for the profile of the bench and for the one here.
  const before = 2_741;
  const grown = packetPromptOverheadTokens('web', loadBuiltinTokenMartProfile()) - before;
  assert.ok(grown > 0 && grown * 3 <= 900, `${grown * 3} bytes`);
  assert.equal(packetPromptOverheadTokens('api', loadBuiltinTokenMartProfile()), 2_252, 'an API author has no pages');
});

test('css lines: only a packet whose case speaks of a look gets them, and the plan takes them from the pages', () => {
  const plain = caseOf('jobs-001');
  assert.doesNotMatch(promptOf([plain]), /toHaveCSS|rgb\(/);
  assert.equal(conditionalPromptTokens('web', [plain]), 0);
  for (const text of ['the badge is #1a73e8', 'the text is #FFF', 'the border is rgb(1, 2, 3)', 'the font weight is 600', 'the title is bold', 'a gap of 8px', 'a visible focus indicator', 'the background-color changes', 'border-radius is set', 'letter-spacing']) {
    const styled = caseOf('jobs-001', { step: { expected: text } });
    const prompt = promptOf([styled]);
    assert.match(prompt, /`rgb\(r, g, b\)`, or `rgba\(r, g, b, a\)`/, text);
    assert.match(prompt, /font-weight as a number \(bold is 700\); a length in px/, text);
    assert.match(prompt, /not\.toHaveCSS\('outline-style', 'none'\)/, text);
    assert.ok(conditionalPromptTokens('web', [styled]) > 0, text);
  }
  for (const text of ['ticket #1234 is closed', 'the job is saved', 'the list has 5 rows']) assert.doesNotMatch(promptOf([caseOf('jobs-001', { step: { expected: text } })]), /toHaveCSS/, text);
  assert.equal(conditionalPromptTokens('api', [caseOf('jobs-001', { type: 'api', step: { expected: 'color #1a73e8' } })]), 0);
  // The example is right: #1a73e8 is what the line says.
  assert.deepEqual(['1a', '73', 'e8'].map((part) => Number.parseInt(part, 16)), [26, 115, 232]);
  // In the smallest window that fits the case, the hint goes and the packet stays.
  const styled = caseOf('jobs-001', { step: { expected: 'the badge is #1a73e8' } });
  const packet = packetOf([styled]);
  const full = estimateTokens(buildPacketAuthorPrompt({ role: ROLE, packet, profile: visitorProfile(), atlas: null, helpers: null, outputPath: 'x' }));
  const tight = { ...packet, budget: { ...packet.budget, turn1_ceiling_tokens: full - 1 } };
  assert.doesNotMatch(buildPacketAuthorPrompt({ role: ROLE, packet: tight, profile: visitorProfile(), atlas: null, helpers: null, outputPath: 'x' }), /toHaveCSS/);
});

test('G0-P2-17 styles: no computed style of a page is in the atlas, in a prompt or in the evidence of a fix', async (t) => {
  const app = await startApp(t, () => triggerPage("overlay('dialog', 'Colors', '<button style=\"color:rgb(12, 34, 56)\">Apply</button>');",
    '<button style="color:rgb(12, 34, 56);background-color:#0c2238;font-weight:650;outline:3px dashed rgb(9, 8, 7);border-radius:7px">Styled</button>'));
  const { snapshot, ...look } = await lookAt(t, `${app.url}/jobs`);
  const { atlas, dir } = await atlasOf(t, { snapshot, look }, { profile: visitorProfile() });
  assert.ok(Array.isArray(stateOf(atlas).overlays) && stateOf(atlas).overlays.length === 1, 'the page was looked at in full');
  const testCase = caseOf('jobs-001');
  const profile = visitorProfile();
  const evidence = [
    fs.readFileSync(path.join(dir, ATLAS_FILE), 'utf8'),
    JSON.stringify(look),
    promptOf([testCase], profile, atlasSliceForPacket(atlas, packetOf([testCase]))),
    buildDraftFixPrompt({ role: ROLE, testCase, specPath: 'e2e/web/jobs-001-x.spec.ts', specSource: 'x', error: 'locator not found', ariaExcerpt: { text: snapshot, truncated: false }, profile, outputPath: 'work/x.json' }),
  ];
  for (const text of evidence) assert.doesNotMatch(text, /rgba?\(|#0c2238|\b650\b|dashed|\b7px\b|font-?weight|outline-?(?:style|color|width)|border-?radius|"styles?"|computedStyle/i);

  // One place in the product reads a computed style: the booleans of the visual check, which no author sees.
  const sources = (dir_: string): string[] => fs.readdirSync(dir_, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir_, entry.name);
    if (entry.isDirectory()) return ['test', 'node_modules', 'fixtures'].includes(entry.name) ? [] : sources(at);
    return /\.(?:ts|mjs|js)$/.test(entry.name) ? [at] : [];
  });
  const readers = sources(path.join(ROOT, 'v2')).filter((file) => /getComputedStyle|computedStyleMap|CSS\.getComputedStyle/.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(ROOT, file));
  assert.deepEqual(readers, [path.join('v2', 'visual-capture-worker.ts')]);
});

test('G0-P2-18 prompt: a page leads to a text and never says what to expect', () => {
  const web = promptOf([caseOf('jobs-001')]);
  assert.match(web, /A text that a case quotes is asserted as it stands there\. When the case only paraphrases a text, a page tells you where it stands and never what to expect: assert that its element is there, by role or region, and toContainText with key terms that the case itself states\./);
  assert.match(web, /Totals, counts, permitted actions, status values, banner texts and option lists never come from "observed" or another field of a page\./);
  // Nothing of the rule it replaces is left, in these or in other words.
  assert.doesNotMatch(web, /assert that wording|how the screen words it|look up in "observed"/i);
  for (const sentence of web.split(/(?<=[.:;])\s+|\n/)) {
    if (/\bobserved\b/.test(sentence) && /\bassert|\bexpect/.test(sentence)) assert.match(sentence, /never/, sentence);
  }
  // Acting on an element by the name the page shows is still right, and a wrong label still a finding.
  assert.match(web, /To act on an element \(click, fill\) use the observed name/);
  assert.match(web, /keep the designed text, even if it will fail: a wrong label is a finding/);
});

test('G0-P2-19 prompt: where the policy forbids a position, no author hears of .first()', () => {
  const forbids = (...forbid: string[]): TargetProfile => visitorProfile((raw) => { raw.locators.forbid = forbid; });
  for (const cases of [[caseOf('jobs-001')], [caseOf('jobs-001', { step: { expected: 'the badge is #1a73e8' } })]]) assert.doesNotMatch(promptOf(cases, forbids('css', 'nth')), /\.first\(|\.nth\(|\.last\(/);
  const allowed = promptOf([caseOf('jobs-001')], forbids('css'));
  // One sentence: a last resort for an action, after every scope, and never for a check.
  assert.equal(allowed.split('.first()').length - 1, 1);
  assert.match(allowed, /Only when no such scope singles out a control, \.first\(\) may follow on an action \(click, fill\), never on an assertion\./);
});
