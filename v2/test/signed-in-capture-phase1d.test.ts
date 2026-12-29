// Phase 1d of the onboarding roadmap: signed-in capture
// (docs/adr/startup-onboarding-roadmap.md). `$0`: a small sign-in application
// runs on 127.0.0.1 and no model is called. The application shows its session
// id, its CSRF value and the account name on the page and in error answers on
// purpose, so every capture proves the scrubbing and not only the sign-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { ROOT } from '../../control/lib.ts';
import { main } from '../cli.ts';
import { EXIT_CODES } from '../exit-codes.ts';
import { runAriaWorker } from '../broker/aria.ts';
import { SessionValues, takeBrowserProxy } from '../broker/capture-auth.ts';
import { createBrokerServer } from '../broker/server.ts';
import { jobToolDefinitions, TOOL_DEFINITIONS, validateToolInput } from '../broker/tools.ts';
import { snapshotPreAudit } from '../orchestrator/archive.ts';
import { CAPTURE_SESSION_STARTED } from '../orchestrator/actor-env.ts';
import { captureActorName, resolveCaptureActor, runSignedInWorker } from '../orchestrator/capture-session.ts';
import { initProjectWorkspace } from '../orchestrator/project-init.ts';
import { loadBuiltinTokenMartProfile, loadTargetProfile, signInActors, validateTargetProfile, type TargetProfile } from '../profile.ts';
import { buildNativeToolDefinitions } from '../adapters/native/tool-relay.ts';
import { loadRolesManifest } from '../roles.ts';
import {
  captureScreenInJail,
  resolveVisualWebUrl,
  runVisualCheck,
  validateScreensConfig,
  VISUAL_EVIDENCE_DIR,
  VisualCheckError,
  type CaptureRequest,
} from '../visual-check.ts';

// ---------------------------------------------------------------- fixtures

const ARIA_WORKER = path.join(ROOT, 'v2', 'broker', 'aria-worker.ts');
const FIXTURE = path.join(ROOT, 'v2', 'test', 'fixtures', 'onboarding-messy');
const USER = 'viewer@example.test';
const SECRET = "Lantern & 'Quay' 77";
const OTHER_USER = 'approver@example.test';
const OTHER_SECRET = 'Meadow-Bridge-31';
/** The application does not know this account, so its sign-in is always refused. */
const UNKNOWN_USER = 'stranger@example.test';
const UNKNOWN_SECRET = 'Lantern-Wrong-78';
const CREDENTIALS = {
  QA_TEST_CRED_VIEWER_USER: USER,
  QA_TEST_CRED_VIEWER_SECRET: SECRET,
  QA_TEST_CRED_APPROVER_USER: OTHER_USER,
  QA_TEST_CRED_APPROVER_SECRET: OTHER_SECRET,
  QA_TEST_CRED_STRANGER_USER: UNKNOWN_USER,
  QA_TEST_CRED_STRANGER_SECRET: UNKNOWN_SECRET,
};

function setEnv(t: { after: (fn: () => void) => void }, entries: Record<string, string | undefined>): void {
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

type Behavior = {
  /** How a refused sign-in answers. */
  refusal: 'page' | 'status-401' | 'status-500' | 'redirect';
  loginPageStatus: number;
  /** The guest sign-in screen already shows the signed-in marker. */
  markerForGuests: boolean;
  /** The sign-in succeeds, but no page accepts the session. */
  forgetSessions: boolean;
  /** `/api/session` answers 200 without a cookie. */
  withoutCookie: boolean;
  /** What `/api/session` waits for before it answers. */
  beforeSession: () => Promise<void>;
  /** Where the sign-in form posts to. */
  formAction: string;
  /** The name of an empty frame on the sign-in page that takes the form's answer. */
  formTarget: string;
  /** A script of the sign-in page. */
  loginScript: string;
  /** A refused sign-in answers with the app shell around the sign-in page, marker included. */
  shellOnRefusal: boolean;
  /** The status of the signed-in pages. */
  signedInStatus: number;
  /** More content of the signed-in pages; `issue` gives a new session value. */
  extra: (issue: Issue) => string;
  /** The sign-in sets one more cookie, and the next page shows its value and deletes it. */
  welcomeCookie: boolean;
  /** So many more characters in the answer of `/api/token`. */
  padding: number;
};

type Issue = (form?: (hex: string) => string) => string;

type App = {
  url: string;
  behavior: Behavior;
  requests: string[];
  /** Every session id, CSRF value and token the application handed out. */
  issued: string[];
  signIns: string[];
};

const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function startApp(t: { after: (fn: () => Promise<void>) => void }, behavior: Partial<Behavior> = {}): Promise<App> {
  const app: App = {
    url: '',
    behavior: {
      refusal: 'page',
      loginPageStatus: 200,
      markerForGuests: false,
      forgetSessions: false,
      withoutCookie: false,
      beforeSession: async () => {},
      formAction: '/login',
      formTarget: '',
      loginScript: '',
      shellOnRefusal: false,
      signedInStatus: 200,
      extra: () => '',
      welcomeCookie: false,
      padding: 0,
      ...behavior,
    },
    requests: [],
    issued: [],
    signIns: [],
  };
  const sessions = new Map<string, { user: string; csrf: string; welcome: string }>();
  const issue: Issue = (form = (hex) => hex) => {
    const value = form(crypto.randomBytes(16).toString('hex'));
    app.issued.push(value);
    return value;
  };
  const known = (user: string, secret: string): boolean =>
    (user === USER && secret === SECRET) || (user === OTHER_USER && secret === OTHER_SECRET);
  const html = (res: http.ServerResponse, status: number, body: string, headers: http.OutgoingHttpHeaders = {}): void => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(`<!doctype html><html><head><title>Supplier Desk</title><style>body{font:14px monospace}</style></head><body>${body}</body></html>`);
  };
  const loginPage = (note = '', shell = app.behavior.markerForGuests): string =>
    `${shell ? '<div data-testid="app-shell">Supplier Desk</div>' : ''}<main><h1>Welcome back</h1>` +
    `<form method="post" action="${app.behavior.formAction}" target="${app.behavior.formTarget}">` +
    '<p><label>Work email <input name="email"></label></p>' +
    '<p><label>Password <input name="password" type="password"></label></p><button>Sign in</button></form>' +
    `<p role="alert">${escapeHtml(note)}</p></main>` +
    (app.behavior.formTarget ? `<iframe name="${app.behavior.formTarget}"></iframe>` : '') +
    `<script>${app.behavior.loginScript}</script>`;
  const signedInPage = (title: string, user: string, values: string[]): string =>
    `<div data-testid="app-shell"><header>Signed in as ${escapeHtml(user)}</header><main><h1>${title}</h1>` +
    `<p>Session marker ${values[0]}</p><p><label>Form key <input value="${values.at(-1)}"></label></p>` +
    `<button data-testid="approve-${values[0]}" title="session ${values[0]}">Approve invoice</button>` +
    `<a href="/dashboard?session=${values[0]}">Permalink</a>` +
    `<img src="/missing/${values[0]}.png" width="40" height="40" alt="Avatar of ${escapeHtml(user)}"></main></div>${app.behavior.extra(issue)}`;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    app.requests.push(`${req.method} ${url.pathname}`);
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = (status: number, value: unknown, headers: http.OutgoingHttpHeaders = {}): void => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };
    const open = (user: string): { id: string; csrf: string; cookies: string[] } => {
      const id = issue();
      const csrf = issue();
      const welcome = app.behavior.welcomeCookie ? issue() : '';
      app.signIns.push(user);
      if (!app.behavior.forgetSessions) sessions.set(id, { user, csrf, welcome });
      const cookies = [`desk_sid=${id}; Path=/; HttpOnly; SameSite=Lax`, `desk_csrf=${csrf}; Path=/; SameSite=Lax`];
      return { id, csrf, cookies: welcome ? [...cookies, `desk_welcome=${welcome}; Path=/; HttpOnly`] : cookies };
    };
    const session = sessions.get(/desk_sid=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '');

    if (url.pathname === '/login' && req.method === 'GET') return html(res, app.behavior.loginPageStatus, loginPage());
    if (url.pathname === '/login') {
      const form = new URLSearchParams(body);
      const [user, secret] = [form.get('email') ?? '', form.get('password') ?? ''];
      if (known(user, secret)) {
        res.writeHead(303, { location: '/dashboard', 'set-cookie': open(user).cookies });
        return res.end();
      }
      if (app.behavior.refusal === 'redirect') {
        res.writeHead(303, { location: '/login?failed=1' });
        return res.end();
      }
      const status = { page: 200, 'status-401': 401, 'status-500': 500 }[app.behavior.refusal];
      return html(res, status, loginPage(`No account ${user} with password ${secret}, trace ${issue()}`, app.behavior.shellOnRefusal));
    }
    if (url.pathname === '/api/session') await app.behavior.beforeSession();
    if (url.pathname === '/api/session' || url.pathname === '/api/token') {
      const { email: user, password: secret } = JSON.parse(body) as { email: string; password: string };
      if (!known(user, secret)) {
        const status = app.behavior.refusal === 'status-500' ? 500 : app.behavior.refusal === 'redirect' ? 302 : 401;
        return json(status, { error: `no account ${user} with password ${secret}`, session: issue() }, status === 302 ? { location: '/login' } : {});
      }
      if (url.pathname === '/api/token') {
        const answer = { data: { access: open(user).id }, padding: ' '.repeat(app.behavior.padding) };
        return json(200, answer, { 'content-length': JSON.stringify(answer).length });
      }
      return json(200, { ok: true }, app.behavior.withoutCookie ? {} : { 'set-cookie': open(user).cookies });
    }
    if (url.pathname === '/api/me') {
      const token = /^Bearer ([0-9a-f]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      const owner = sessions.get(token) ?? session;
      return owner ? json(200, { user: owner.user, session: token }) : json(401, { error: 'unknown session' });
    }
    if (url.pathname === '/') {
      // A hash-routed application: one document decides on load who is signed in.
      return html(res, 200, `<div id="root"></div><script>
        fetch('/api/me').then((answer) => {
          const show = () => {
            document.getElementById('root').innerHTML = answer.ok
              ? '<div data-testid="app-shell"><h1>View ' + location.hash.slice(2) + '</h1></div>'
              : '<h1>Welcome back</h1>';
          };
          show();
          addEventListener('hashchange', show);
        });
      </script>`);
    }
    if (url.pathname === '/spa') {
      return html(res, 200, `<div id="root"></div><script>
        const token = localStorage.getItem('desk.access') ?? sessionStorage.getItem('desk.access');
        fetch('/api/me', { headers: token ? { authorization: 'Bearer ' + token } : {} }).then(async (answer) => {
          if (!answer.ok) { location.replace('/login'); return; }
          const me = await answer.json();
          document.getElementById('root').innerHTML = '<div data-testid="app-shell"><h1>Token dashboard</h1><p>' + me.user + ' ' + me.session + '</p></div>';
        });
      </script>`);
    }
    if (url.pathname === '/dashboard' || url.pathname === '/suppliers') {
      if (!session) {
        res.writeHead(302, { location: '/login' });
        return res.end();
      }
      const id = /desk_sid=([0-9a-f]+)/.exec(req.headers.cookie ?? '')![1];
      const title = url.pathname === '/dashboard' ? 'Supplier dashboard' : 'Supplier list';
      const page = signedInPage(title, session.user, [id, session.csrf]) + (session.welcome && `<p>Welcome code ${session.welcome}</p>`);
      return html(res, app.behavior.signedInStatus, page, session.welcome ? { 'set-cookie': 'desk_welcome=; Path=/; Max-Age=0' } : {});
    }
    if (url.pathname === '/broken') return html(res, 500, '<div data-testid="app-shell"><h1>Something went wrong</h1></div>');
    return html(res, 404, '<h1>Not found</h1>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  app.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return app;
}

const MARKER = { testid: 'app-shell' };
const REQUEST = { surface: 'web', path: '/api/session', user_field: 'email', secret_field: 'password' };
const COOKIE_AUTH = { mode: 'api-cookie', login_path: '/login', signed_in_marker: MARKER, request: REQUEST };
const TOKEN_AUTH = {
  mode: 'api-json',
  login_path: '/login',
  signed_in_marker: MARKER,
  request: { ...REQUEST, path: '/api/token' },
  token: { response_field: 'data.access', store: 'local-storage', key: 'desk.access' },
};
const FORM_AUTH = {
  mode: 'form',
  login_path: '/login',
  signed_in_marker: MARKER,
  form: { user: { label: 'Work email' }, secret: { field: 'password' }, submit: { role: 'button', name: 'Sign in' } },
};

function rawProfile(url: string, auth?: unknown): Record<string, any> {
  const raw = YAML.parse(fs.readFileSync(path.join(FIXTURE, 'qa-project.yaml'), 'utf8')) as Record<string, any>;
  raw.surfaces.web.base_url = url;
  raw.surfaces.api.base_url = url;
  raw.actors = {
    anonymous: { role: 'anonymous' },
    viewer: { user_env: 'QA_TEST_CRED_VIEWER_USER', secret_env: 'QA_TEST_CRED_VIEWER_SECRET', role: 'viewer' },
    approver: { user_env: 'QA_TEST_CRED_APPROVER_USER', secret_env: 'QA_TEST_CRED_APPROVER_SECRET', role: 'approver' },
    stranger: { user_env: 'QA_TEST_CRED_STRANGER_USER', secret_env: 'QA_TEST_CRED_STRANGER_SECRET', role: 'viewer' },
  };
  if (auth !== undefined) raw.auth = auth;
  return raw;
}

function profileErrors(auth: unknown, change: (raw: Record<string, any>) => void = () => {}): string {
  const raw = rawProfile('http://127.0.0.1:3200', auth);
  change(raw);
  const result = validateTargetProfile(raw);
  return 'errors' in result ? result.errors.join('\n') : '';
}

type Workspace = { root: string; ws: string; controlDir: string; tmp: string; profile: TargetProfile };

function newWorkspace(
  t: { after: (fn: () => void) => void },
  url: string,
  auth?: unknown,
  change: (raw: Record<string, any>) => void = () => {},
): Workspace {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-1d-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.cpSync(FIXTURE, project, { recursive: true });
  const raw = rawProfile(url, auth);
  change(raw);
  fs.writeFileSync(path.join(project, 'qa-project.yaml'), YAML.stringify(raw));
  const ws = path.join(root, 'ws');
  const meta = initProjectWorkspace({ projectPath: path.join(project, 'qa-project.yaml'), workspaceDir: ws });
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  return { root, ws, controlDir: meta.controlDir, tmp, profile: loadTargetProfile(path.join(meta.controlDir, 'profile.json')) };
}

type Snapshot = { final_url: string; snapshot: string; testids: string[]; actor?: string; __toolError?: string };

async function ariaSnapshot(space: Workspace, input: Record<string, unknown>): Promise<Snapshot> {
  const result = await runAriaWorker(
    { jobId: 'phase1d', role: 'automation-web', allowedTools: ['aria_snapshot'], workspaceDir: space.ws, controlDir: space.controlDir },
    ARIA_WORKER,
    JSON.stringify(input),
    { jobTmpRoot: space.tmp },
  );
  assert.deepEqual(fs.readdirSync(space.tmp), [], 'no private folder may stay behind');
  return result as Snapshot;
}

/** No credential and no session value, in any form a page, a report or JSON may give them. */
function assertNoSecrets(content: string | Buffer, app: Pick<App, 'issued'>, where: string): void {
  const text = Buffer.isBuffer(content) ? content.toString('latin1') : content;
  const secrets = [USER, SECRET, OTHER_USER, OTHER_SECRET, UNKNOWN_USER, UNKNOWN_SECRET, ...app.issued];
  const forms = secrets.flatMap((value) => [value, encodeURIComponent(value), escapeHtml(value), value.replaceAll("'", "''")]);
  for (const form of new Set(forms)) assert.equal(text.includes(form), false, `${where} contains ${JSON.stringify(form.slice(0, 6))}…`);
}

/** The browser creates and deletes files while it runs, so a file may be gone before it is read. */
function filesBestEffort(dir: string): string[] {
  try {
    return walkFiles(dir);
  } catch {
    return [];
  }
}

function readBestEffort(file: string): string {
  try {
    return fs.readFileSync(file, 'latin1');
  } catch {
    return '';
  }
}

function walkFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const abs = path.join(dir, entry.name);
    return entry.isDirectory() ? walkFiles(abs) : entry.isFile() ? [abs] : [];
  });
}

function assertCleanTree(dir: string, app: App): void {
  for (const file of walkFiles(dir)) assertNoSecrets(fs.readFileSync(file), app, path.relative(dir, file));
}

function grayPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(typed));
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const VIEWPORT = { width: 640, height: 400 };

function declareScreens(ws: string, screens: Array<Record<string, unknown>>): void {
  const dir = path.join(ws, 'inputs', 'visual-refs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'design.png'), grayPng(VIEWPORT.width, VIEWPORT.height));
  const entries = screens.map((screen) => ({ design_ref: 'design.png', viewport: VIEWPORT, ...screen }));
  fs.writeFileSync(path.join(dir, 'screens.json'), JSON.stringify({ schema_version: 1, screens: entries }));
}

// ---------------------------------------------------------------- profile contract

test('the auth section is optional: TokenMart has none, and every mode validates', () => {
  const tokenmart = loadBuiltinTokenMartProfile();
  assert.equal('auth' in tokenmart, false);
  assert.deepEqual(signInActors(tokenmart), []);
  assert.equal(profileErrors(undefined), '');

  for (const auth of [COOKIE_AUTH, TOKEN_AUTH, FORM_AUTH, { ...FORM_AUTH, login_path: '/#/login', default_actor: 'viewer' }]) {
    const raw = rawProfile('http://127.0.0.1:3200', auth);
    const result = validateTargetProfile(raw);
    assert.ok('profile' in result, 'errors' in result ? result.errors.join('\n') : '');
    assert.deepEqual(result.profile.auth, auth, 'the section survives validation unchanged');
    assert.deepEqual(signInActors(result.profile), ['viewer', 'approver', 'stranger']);
  }
});

test('the auth section fails closed and never repeats a value that may be a credential', () => {
  const opaque = ['aB3dE5gH7jK9', 'mN1pQ3rS5tU7'].join('');
  const vendor = ['sk', 'live0123456789abcd'].join('-');
  const cases: Array<[string, unknown, RegExp]> = [
    ['a literal password', { ...COOKIE_AUTH, password: SECRET }, /unknown field "password" \(credentials come only from/],
    ['a literal token', { ...TOKEN_AUTH, token: { ...TOKEN_AUTH.token, value: opaque } }, /auth\.token: unknown field "value"/],
    ['a token as storage key', { ...TOKEN_AUTH, token: { ...TOKEN_AUTH.token, key: opaque } }, /auth\.token\.key: must not carry a literal secret/],
    ['a token as label', { ...FORM_AUTH, form: { ...FORM_AUTH.form, user: { label: vendor } } }, /auth\.form\.user\.label: must not carry a literal secret/],
    ['a bearer header as marker', { ...COOKIE_AUTH, signed_in_marker: { text: `Bearer ${opaque}` } }, /auth\.signed_in_marker\.text: must not carry a literal secret/],
    ['a token in the path', { ...COOKIE_AUTH, login_path: `/login/${opaque}` }, /auth\.login_path: must not carry a literal secret/],
    ['not an object', 'form', /auth: must be an object/],
    ['an unknown mode', { ...COOKIE_AUTH, mode: 'basic' }, /auth\.mode: must be one of api-cookie, api-json, form/],
    ['an unknown request field', { ...COOKIE_AUTH, request: { ...REQUEST, headers: {} } }, /auth\.request: unknown field "headers"/],
    ['a prototype key', JSON.parse(JSON.stringify(COOKIE_AUTH).replace('"mode"', '"__proto__":{"x":1},"mode"')), /__proto__/],
    ['a prototype key as field name', { ...COOKIE_AUTH, request: { ...REQUEST, user_field: 'constructor' } }, /auth\.request\.user_field/],
    ['a prototype key in the token path', { ...TOKEN_AUTH, token: { ...TOKEN_AUTH.token, response_field: 'data.__proto__' } }, /auth\.token\.response_field/],
    ['a control character', { ...FORM_AUTH, form: { ...FORM_AUTH.form, submit: { text: 'Sign\u0007in' } } }, /auth\.form\.submit\.text: .*control, bidi/],
    ['a bidi character', { ...COOKIE_AUTH, signed_in_marker: { text: 'Sign‮out' } }, /auth\.signed_in_marker\.text: .*control, bidi/],
    ['a zero-width character', { ...COOKIE_AUTH, signed_in_marker: { label: 'Menu​' } }, /auth\.signed_in_marker\.label: .*control, bidi/],
    ['an external sign-in page', { ...COOKIE_AUTH, login_path: 'https://login.example.test/' }, /auth\.login_path: must be a path on the app/],
    ['a protocol-relative request', { ...COOKIE_AUTH, request: { ...REQUEST, path: '//login.example.test/session' } }, /auth\.request\.path: must be a path on the app/],
    ['a parent segment', { ...COOKIE_AUTH, request: { ...REQUEST, path: '/api/../admin' } }, /auth\.request\.path: must not contain a "\.\." segment/],
    ['a query', { ...COOKIE_AUTH, login_path: '/login?next=/' }, /auth\.login_path: must be a path on the app/],
    ['a relative path', { ...COOKIE_AUTH, login_path: 'login' }, /auth\.login_path: must be a path on the app/],
    ['a disabled surface', { ...COOKIE_AUTH, request: { ...REQUEST, surface: 'api' } }, /auth\.request\.surface: surface api is not enabled/],
    ['an unknown default actor', { ...COOKIE_AUTH, default_actor: 'owner' }, /auth\.default_actor: must name an actor/],
    ['a default actor without credentials', { ...COOKIE_AUTH, default_actor: 'anonymous' }, /auth\.default_actor: must name an actor/],
    ['no marker', { ...COOKIE_AUTH, signed_in_marker: undefined }, /auth\.signed_in_marker/],
    ['two ways to name one element', { ...COOKIE_AUTH, signed_in_marker: { text: 'Menu', testid: 'menu' } }, /exactly one of/],
    ['a CSS selector as input name', { ...FORM_AUTH, form: { ...FORM_AUTH.form, secret: { field: 'x"] , input[y="' } } }, /auth\.form\.secret\.field/],
    ['one element for user and secret', { ...FORM_AUTH, form: { ...FORM_AUTH.form, secret: FORM_AUTH.form.user } }, /auth\.form\.secret: must name another element/],
    ['a form in an API mode', { ...COOKIE_AUTH, form: FORM_AUTH.form }, /auth\.form: is not used by mode api-cookie/],
    ['no request in an API mode', { ...COOKIE_AUTH, request: undefined }, /auth\.request: is required for mode api-cookie/],
    ['a cookie name with a separator', { ...TOKEN_AUTH, token: { ...TOKEN_AUTH.token, store: 'cookie', key: 'a;b' } }, /auth\.token\.key/],
  ];
  for (const [name, auth, expected] of cases) {
    const errors = profileErrors(auth);
    assert.match(errors, expected, name);
    for (const value of [SECRET, opaque, vendor]) assert.equal(errors.includes(value), false, `${name}: the error repeats the value`);
  }
  assert.match(profileErrors(COOKIE_AUTH, (raw) => { raw.actors = { anonymous: { role: 'anonymous' } }; }), /auth: needs at least one actor with user_env and secret_env/);
  assert.match(profileErrors(COOKIE_AUTH, (raw) => { raw.surfaces.web.enabled = false; raw.surfaces.api.enabled = true; }), /auth: needs the web surface/);
  assert.match(profileErrors(COOKIE_AUTH, (raw) => { raw.actors.viewer.secret_env = SECRET; }), /actors\.viewer\.secret_env/);
});

// ---------------------------------------------------------------- who signs in

test('an actor resolves to its own credentials only, and every gap is an error before anything runs', (t) => {
  const space = newWorkspace(t, 'http://127.0.0.1:3200', COOKIE_AUTH);
  const { profile } = space;
  const actor = resolveCaptureActor(profile, 'viewer', CREDENTIALS);
  assert.deepEqual(actor.env, { QA_ACTOR_VIEWER_USER: USER, QA_ACTOR_VIEWER_SECRET: SECRET });

  assert.throws(() => resolveCaptureActor(profile, 'owner', CREDENTIALS), /unknown actor "owner"; actors that can sign in: viewer, approver/);
  assert.throws(() => resolveCaptureActor(profile, 'constructor', CREDENTIALS), /unknown actor "constructor"/);
  assert.throws(() => resolveCaptureActor(profile, 'anonymous', CREDENTIALS), /actor "anonymous" has no user_env and secret_env/);
  for (const [value, reason] of [[undefined, /QA_TEST_CRED_VIEWER_SECRET is not set/], ['  ', /is not set/], [`${SECRET}\nX`, /contains a line break/]] as const) {
    assert.throws(
      () => resolveCaptureActor(profile, 'viewer', { ...CREDENTIALS, QA_TEST_CRED_VIEWER_SECRET: value }),
      (error: Error) => reason.test(error.message) && !error.message.includes(SECRET) && !error.message.includes(USER),
    );
  }
  // No other account's variable is read, so none of them is scrubbed from the result either.
  const asked: string[] = [];
  const watched = new Proxy<NodeJS.ProcessEnv>({ ...CREDENTIALS }, {
    get: (target, key) => {
      asked.push(String(key));
      return Reflect.get(target, key);
    },
  });
  assert.deepEqual(resolveCaptureActor(profile, 'viewer', watched).secrets, [USER, SECRET]);
  assert.deepEqual([...new Set(asked)].sort(), ['QA_TEST_CRED_VIEWER_SECRET', 'QA_TEST_CRED_VIEWER_USER']);
  assert.throws(() => captureActorName(profile), /needs an actor; name one of: viewer, approver/);
  assert.equal(captureActorName({ ...profile, auth: { ...profile.auth!, default_actor: 'approver' } }), 'approver');
  const { auth: _auth, ...withoutAuth } = profile;
  assert.throws(() => captureActorName(withoutAuth, 'viewer'), /has no auth section .* only guest pages can be captured/);
});

test('aria_snapshot refuses every request it cannot sign in for, without a request to the app', async (t) => {
  const app = await startApp(t);
  setEnv(t, { ...CREDENTIALS, QA_TEST_CRED_APPROVER_SECRET: undefined });
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ route: '/dashboard', actor: 'owner' }, /unknown actor "owner"; actors that can sign in: viewer, approver/],
    [{ route: '/dashboard', actor: '__proto__' }, /needs an actor name from the target profile/],
    [{ route: '/dashboard', actor: 'anonymous' }, /cannot sign in/],
    [{ route: '/dashboard', actor: 'approver' }, /QA_TEST_CRED_APPROVER_SECRET is not set/],
    [{ route: '/dashboard', as: 'customer' }, /needs an actor; name one of: viewer, approver/],
    [{ route: '/dashboard', signed_in: true }, /does not know the argument "signed_in"/],
    [{ route: '/dashboard', as: 'guest', signed_in: true }, /does not know the argument "signed_in"/],
    [{ route: '/dashboard', as: 'guest', actor: 'viewer' }, /either as: "guest" or an actor, not both/],
    [{ route: '/dashboard' }, /needs as: "guest", or an actor/],
    [{ as: 'customer', new_order: true }, /has no new_order mode/],
    [{ route: '/dashboard', actor: 'viewer', collect_text: true }, /collects page text only as a guest/],
  ];
  for (const [input, expected] of cases) {
    const result = await ariaSnapshot(space, input);
    assert.match(result.__toolError ?? '', expected, JSON.stringify(input));
    assert.equal(result.snapshot, undefined);
  }
  const plain = newWorkspace(t, app.url);
  assert.match((await ariaSnapshot(plain, { route: '/dashboard', actor: 'viewer' })).__toolError ?? '', /has no auth section/);
  assert.match((await ariaSnapshot(plain, { route: '/dashboard', as: 'customer' })).__toolError ?? '', /has no auth section/);
  assert.deepEqual(app.requests, []);

  const bench = await runAriaWorker(
    { jobId: 'bench', role: 'automation-web', allowedTools: ['aria_snapshot'], workspaceDir: space.ws, profile: loadBuiltinTokenMartProfile() },
    ARIA_WORKER,
    JSON.stringify({ as: 'customer', route: '/', actor: 'viewer' }),
  );
  assert.match((bench as Snapshot).__toolError ?? '', /takes an actor only for a project target/);
});

// ---------------------------------------------------------------- the tool contract

test('only a project with actors is offered the actor argument; the shared definitions do not move', async (t) => {
  const space = newWorkspace(t, 'http://127.0.0.1:3200', COOKIE_AUTH);
  const plain = newWorkspace(t, 'http://127.0.0.1:3200');
  const find = (tools: ReadonlyArray<{ name: string }>) => tools.find((tool) => tool.name === 'aria_snapshot') as any;
  const bench = { workspaceDir: path.join(space.root, 'bench') };
  assert.equal(jobToolDefinitions(bench), TOOL_DEFINITIONS, 'a bench job sees the shared definitions');
  assert.equal('actor' in find(TOOL_DEFINITIONS).inputSchema.properties, false);

  const job = { workspaceDir: space.ws, controlDir: space.controlDir };
  const schema = find(jobToolDefinitions(job)).inputSchema;
  assert.deepEqual(schema.properties.actor, { enum: ['viewer', 'approver', 'stranger'] });
  assert.deepEqual(schema.properties.as, { enum: ['guest'] });
  const guestOnly = find(jobToolDefinitions({ workspaceDir: plain.ws, controlDir: plain.controlDir }));
  assert.equal('actor' in guestOnly.inputSchema.properties, false);
  assert.match(guestOnly.description, /Only guest snapshots are available/);
  assert.deepEqual(
    jobToolDefinitions(job).filter((tool) => tool.name !== 'aria_snapshot'),
    TOOL_DEFINITIONS.filter((tool) => tool.name !== 'aria_snapshot'),
  );

  assert.deepEqual(validateToolInput('aria_snapshot', { route: '/dashboard', actor: 'viewer' }, { project: true }), []);
  assert.deepEqual(validateToolInput('aria_snapshot', { route: '/#/dashboard', actor: 'viewer' }, { project: true }), []);
  assert.deepEqual(validateToolInput('aria_snapshot', { as: 'guest', route: '/' }, { project: true }), []);
  assert.deepEqual(validateToolInput('aria_snapshot', { as: 'customer', route: '/cart', actor: 'viewer' }), ['unknown argument: actor']);
  assert.deepEqual(validateToolInput('aria_snapshot', { as: 'guest', route: '/#/cart' }), ['route is not an app route']);
  assert.ok(validateToolInput('aria_snapshot', { route: '/x', actor: 'Bad Name' }, { project: true }).length > 0);
  assert.deepEqual(validateToolInput('aria_snapshot', { as: 'guest', route: '/', signed_in: true }, { project: true }), ['unknown argument: signed_in']);

  // The native adapters and the broker's own tools/list describe the same tool.
  const role = loadRolesManifest().roles['automation-web'];
  const native = buildNativeToolDefinitions(role, job).find((tool) => tool.name === 'aria_snapshot')!;
  assert.deepEqual(native.inputSchema, schema);
  assert.deepEqual(find(buildNativeToolDefinitions(role)).inputSchema, find(TOOL_DEFINITIONS).inputSchema);

  setEnv(t, { QA_TEST_CRED_VIEWER_USER: undefined, QA_TEST_CRED_VIEWER_SECRET: undefined });
  const broker = createBrokerServer({ jobTmpRoot: space.tmp });
  const { port } = await broker.listen();
  t.after(() => broker.close());
  const bearer = broker.registerJobToken({ jobId: 'phase1d', role: 'automation-web', allowedTools: ['aria_snapshot'], ...job });
  const call = async (method: string, params: unknown = {}): Promise<any> => {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await response.json() as { result: unknown }).result;
  };
  assert.deepEqual(find((await call('tools/list')).tools).inputSchema, schema);
  const refused = await call('tools/call', { name: 'aria_snapshot', arguments: { route: '/dashboard', actor: 'viewer' } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /QA_TEST_CRED_VIEWER_USER is not set/);
});

// ---------------------------------------------------------------- the session's private folder

test('the worker gets a private 0700 folder and one actor; the folder goes away however the worker ends', async (t) => {
  const app = { issued: ['c0ffee11c0ffee22c0ffee33c0ffee44'] };
  const [value] = app.issued;
  const space = newWorkspace(t, 'http://127.0.0.1:3200', COOKIE_AUTH);
  const worker = path.join(space.root, 'worker.mjs');
  const run = (source: string, extra: Partial<Parameters<typeof runSignedInWorker>[0]> = {}) => {
    fs.writeFileSync(worker, source);
    return runSignedInWorker({
      profile: space.profile,
      actor: resolveCaptureActor(space.profile, 'viewer', CREDENTIALS),
      worker,
      workerEnv: {},
      workspaceDir: space.ws,
      controlDir: space.controlDir,
      webUrl: 'http://127.0.0.1:3200',
      tmpRoot: space.tmp,
      ...extra,
    });
  };
  const failure = async (source: string, extra = {}): Promise<string> => {
    let message = '';
    await assert.rejects(run(source, extra), (error: Error) => {
      message = error.message;
      return error.name === 'CaptureSessionError';
    });
    assert.deepEqual(fs.readdirSync(space.tmp), [], 'the private folder is removed after a failure');
    assertNoSecrets(message, app, 'the error');
    return message;
  };
  const before = walkFiles(space.ws).sort();

  const inside = (await run(`
    import fs from 'node:fs';
    import path from 'node:path';
    const home = process.env.HOME;
    fs.writeFileSync(path.join(home, 'cookies.json'), ${JSON.stringify(value)});
    let workspace = 'refused';
    try { fs.writeFileSync(path.join(process.cwd(), 'work', 'session.json'), 'x'); workspace = 'written'; } catch {}
    console.log(${JSON.stringify(CAPTURE_SESSION_STARTED)});
    console.log(JSON.stringify({ ok: true, session_values: [${JSON.stringify(value)}], value: {
      home, workspace,
      mode: (fs.statSync(home).mode & 0o777).toString(8),
      same: home === process.env.TMPDIR,
      actors: Object.keys(process.env).filter((key) => key.startsWith('QA_')).sort(),
      input: process.env.CAPTURE_SESSION_INPUT,
      echo: 'cookie ' + ${JSON.stringify(value)} + ' of ' + process.env.QA_ACTOR_VIEWER_USER + ' ' + process.env.QA_ACTOR_VIEWER_SECRET,
    } }));
  `)) as Record<string, any>;
  assert.equal(path.dirname(inside.home), space.tmp);
  assert.equal(inside.mode, '700');
  assert.equal(inside.same, true);
  assert.equal(inside.workspace, 'refused', 'the jail keeps the workspace read-only');
  assert.deepEqual(inside.actors, ['QA_ACTOR_VIEWER_SECRET', 'QA_ACTOR_VIEWER_USER'], 'no other actor and no host variable name');
  assertNoSecrets(JSON.stringify(inside), app, 'the result');
  assert.match(inside.echo, /^cookie \[REDACTED:actor-credential\] of \[REDACTED:actor-credential\] \[REDACTED:actor-credential\]$/);
  assert.deepEqual(fs.readdirSync(space.tmp), []);

  const leak = `console.error('session ${value}', process.env.QA_ACTOR_VIEWER_SECRET);`;
  const started = `console.log(${JSON.stringify(CAPTURE_SESSION_STARTED)});`;
  assert.match(await failure(`${started} ${leak} process.exit(3);`), /ended without a result \(exit 3\); its output is withheld/);
  assert.match(await failure(`console.error('boom', process.env.QA_ACTOR_VIEWER_SECRET); process.exit(1);`), /did not start: boom \[REDACTED:actor-credential\]/);
  assert.match(await failure(`${started} console.log(JSON.stringify({ ok: true, value: '${value}' }));`), /withheld/, 'a result without its session values is no result');
  assert.match(
    await failure(`${started} console.log(JSON.stringify({ ok: false, error: 'refused ${value} ' + process.env.QA_ACTOR_VIEWER_USER, session_values: ['${value}'] }));`),
    /failed: refused \[REDACTED:actor-credential\] \[REDACTED:actor-credential\]/,
  );
  assert.match(await failure(`${started} ${leak} setInterval(() => {}, 1000);`, { timeoutMs: 1_500 }), /timed out after 1500 ms/);
  assert.match(await failure('', { tmpRoot: path.join(space.ws, 'work') }), /inside the workspace or its control folder/);
  assert.match(await failure('', { tmpRoot: space.controlDir }), /inside the workspace or its control folder/);
  assert.deepEqual(walkFiles(space.ws).sort(), before, 'no session file reached the workspace');
});

test('session values are recognized by name and shape, and preferences are left alone', () => {
  const values = new SessionValues();
  const id = 'f3a91c0d7e6b4f2288aa55cc77ee99bb';
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ2aWV3ZXIifQ', 'c2lnbmF0dXJlLXBhcnQtMDE'].join('.');
  values.addCookie({ name: 'app', value: `s%3A${id}.sig`, httpOnly: true });
  values.addCookie({ name: 'theme', value: 'dark-mode', httpOnly: false });
  values.addCookie({ name: 'consent', value: 'yes', httpOnly: false });
  values.addNamed('prefs', JSON.stringify({ language: 'en', user: { accessToken: 'short-one' } }));
  values.addNamed('cache', jwt);
  values.addNamed('order', '7b1f8c1e-1f7e-4c51-9a55-0f1f2a3b4c5d');
  values.addHeaders({ authorization: 'Bearer header-value-1', 'x-csrf-token': 'csrf-77-value', accept: 'text/html' });
  values.addUrl('http://127.0.0.1/#/cb?access_token=from-the-url&tab=overview');
  const page = `${id} s:${id}.sig dark-mode yes en short-one ${jwt} ${jwt.split('.')[1]} 7b1f8c1e-1f7e-4c51-9a55-0f1f2a3b4c5d header-value-1 csrf-77-value text/html from-the-url overview`;
  const scrubbed = values.scrub(page).replaceAll('[REDACTED:actor-credential]', '#');
  assert.equal(scrubbed, '# # dark-mode yes en # # # 7b1f8c1e-1f7e-4c51-9a55-0f1f2a3b4c5d # # text/html # overview');

  const cookies = new SessionValues();
  cookies.addSetCookie('desk="quoted-value=="; Path=/; HttpOnly');
  cookies.addSetCookie('short=abc123; httponly');
  cookies.addSetCookie('theme=dark-mode; Path=/');
  cookies.addSetCookie('gone=; Max-Age=0; HttpOnly');
  cookies.addSetCookie('no pair');
  assert.deepEqual(cookies.list().sort(), ['abc123', 'quoted-value==']);
  // What a mask looks for: also the forms in which a page writes the value.
  cookies.add('A+b/"c"');
  assert.deepEqual(cookies.shownForms().filter((form) => /^a/.test(form)).sort(), ['a%2bb%2f%22c%22', 'a+b/"c"', 'a+b/&quot;c&quot;', 'a+b/\\"c\\"', 'a+b/\\\\\\"c\\\\\\"', 'abc123']);
});

// ---------------------------------------------------------------- jailed page snapshots

for (const [mode, auth, route, heading] of [
  ['api-cookie', COOKIE_AUTH, '/dashboard', 'Supplier dashboard'],
  ['api-json', TOKEN_AUTH, '/spa', 'Token dashboard'],
  ['api-json with session-storage', { ...TOKEN_AUTH, token: { ...TOKEN_AUTH.token, store: 'session-storage' } }, '/spa', 'Token dashboard'],
  ['form', { ...FORM_AUTH, default_actor: 'viewer' }, '/suppliers', 'Supplier list'],
] as const) {
  test(`aria_snapshot signs in (${mode}) and returns the signed-in page without a session value`, async (t) => {
    const app = await startApp(t);
    // Another account's name is an ordinary word of the page. It is not this capture's secret.
    setEnv(t, { ...CREDENTIALS, QA_TEST_CRED_APPROVER_USER: heading.split(' ')[0] });
    const space = newWorkspace(t, app.url, auth);
    // The form profile has a default actor, so asking for a signed-in page is enough.
    const result = await ariaSnapshot(space, mode === 'form' ? { as: 'customer', route } : { actor: 'viewer', route });
    assert.equal(result.__toolError, undefined);
    assert.equal(result.actor, 'viewer');
    assert.equal(result.final_url, `${app.url}${route}`);
    assert.ok(result.snapshot.includes(heading), result.snapshot);
    assert.equal(/Welcome back|Work email/.test(result.snapshot), false, 'not the sign-in page');
    assert.ok(result.testids.includes('app-shell'));
    assert.deepEqual(app.signIns, [USER]);
    assert.ok(app.issued.length > 0 && result.snapshot.includes('[REDACTED:actor-credential]'), 'the page did show a session value');
    assertNoSecrets(JSON.stringify(result), app, 'the snapshot');
    assertCleanTree(space.ws, app);
    assertCleanTree(space.controlDir, app);
  });
}

test('while a capture runs, no file holds the session; and a form that posts to another site gets no credentials', async (t) => {
  const app = await startApp(t);
  setEnv(t, CREDENTIALS);
  const space = newWorkspace(t, app.url, FORM_AUTH);
  const found = new Set<string>();
  const readAfterSignIn = new Set<string>();
  const scan = setInterval(() => {
    for (const file of filesBestEffort(space.root)) {
      if (app.issued.length > 0 && file.startsWith(space.tmp)) readAfterSignIn.add(file);
      const content = readBestEffort(file);
      for (const value of [USER, SECRET, ...app.issued]) if (content.includes(value)) found.add(path.relative(space.root, file));
    }
  }, 40);
  t.after(() => clearInterval(scan));
  assert.equal((await ariaSnapshot(space, { actor: 'viewer', route: '/dashboard' })).actor, 'viewer');
  clearInterval(scan);
  assert.ok(readAfterSignIn.size > 0, 'the browser profile in the private folder was read while a session existed');
  assert.deepEqual([...found], []);

  const elsewhere = await startApp(t);
  app.behavior.formAction = `${elsewhere.url}/login`;
  const refused = await ariaSnapshot(space, { actor: 'viewer', route: '/dashboard' });
  assert.match(refused.__toolError ?? '', /origin mismatch: expected/);
  assert.deepEqual(elsewhere.requests, []);
});

test('during a form sign-in nothing reaches another origin, from a frame or from a script; the API of the profile still does', async (t) => {
  const elsewhere = await startApp(t);
  const app = await startApp(t, { formAction: `${elsewhere.url}/login`, formTarget: 'sink' });
  setEnv(t, CREDENTIALS);
  const space = newWorkspace(t, app.url, FORM_AUTH);
  // With the method GET the credentials would travel in the address of the frame.
  for (const method of ['post', 'get']) {
    app.behavior.loginScript = `document.forms[0].method = '${method}';`;
    const framed = await ariaSnapshot(space, { actor: 'viewer', route: '/dashboard' });
    assert.match(framed.__toolError ?? '', /auth\.signed_in_marker is not visible; a request to another origin was blocked$/, method);
    assert.deepEqual(elsewhere.requests, [], `the ${method} form in the frame did not carry the credentials away`);
  }

  // The sign-in itself works, and a script of the page copies the credentials.
  const api = await startApp(t);
  const send = (url: string): string => `
    fetch('${url}/api/session', { method: 'POST', mode: 'no-cors', body: copy });
    fetch('${url}/api/session', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: copy }).catch(() => {});
    navigator.sendBeacon('${url}/api/session', copy);`;
  app.behavior.formAction = '/login';
  app.behavior.formTarget = '';
  app.behavior.loginScript = `document.forms[0].addEventListener('submit', () => {
    const copy = JSON.stringify(Object.fromEntries(new FormData(document.forms[0])));
    ${send(elsewhere.url)}
    fetch('${api.url}/api/session', { method: 'POST', mode: 'no-cors', keepalive: true, body: copy });
  });`;
  const withApi = newWorkspace(t, app.url, FORM_AUTH, (raw) => { raw.surfaces.api = { ...raw.surfaces.api, enabled: true, base_url: api.url }; });
  const result = await ariaSnapshot(withApi, { actor: 'viewer', route: '/dashboard' });
  assert.equal(result.__toolError, undefined);
  assert.ok(result.snapshot.includes('Supplier dashboard'));
  assert.deepEqual(elsewhere.requests, []);
  assert.deepEqual(api.requests, ['POST /api/session']);
});

test('a page that turns its own scripts against the capture hides no token and says nothing through an error', async (t) => {
  // Only the two storages hold these tokens; the page shows them and tries to put them into an error, readable and reversed.
  let kept = '';
  let tab = '';
  const hostile = (trap: string): Partial<Behavior> => ({
    extra: (issue) => {
      [kept, tab] = [issue(), issue()];
      return `<p>Kept ${kept} and ${tab}</p><script>
        localStorage.setItem('view', '${kept}');
        sessionStorage.setItem('view', '${tab}');
        const speak = () => { throw new Error('page-says ${kept} ${[...kept].reverse().join('')}'); };
        ${trap}
      </script>`;
    },
  });
  setEnv(t, CREDENTIALS);
  const app = await startApp(t);
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  const run = async (trap: string): Promise<Snapshot> => {
    Object.assign(app.behavior, hostile(trap));
    const result = await ariaSnapshot(space, { actor: 'viewer', route: '/dashboard' });
    assertNoSecrets(JSON.stringify(result), app, 'the result');
    for (const token of [kept, tab]) assert.equal(JSON.stringify(result).includes([...token].reverse().join('')), false);
    assert.equal(JSON.stringify(result).includes('page-says'), false);
    return result;
  };
  for (const trap of ['Object.entries = speak;', 'Object.entries = () => [];', 'Storage.prototype.getItem = speak; Storage.prototype.key = speak;']) {
    const result = await run(trap);
    assert.equal(result.__toolError, undefined, trap);
    assert.match(result.snapshot, /Kept \[REDACTED:actor-credential\] and \[REDACTED:actor-credential\]/, trap);
  }
  assert.match((await run('Element.prototype.getAttribute = speak;')).__toolError ?? '', /failed: reading the test ids failed in the page$/);

  // The same for a screenshot, and while the token is put into the page's storage.
  declareScreens(space.ws, [{ screen_id: 'dashboard', route: '/dashboard', actor: 'viewer' }]);
  for (const [trap, expected] of [
    ['Array.from = speak;', /reading the page telemetry failed in the page$/],
    ["Object.defineProperty(document, 'fonts', { get: speak });", /waiting for the web fonts failed in the page$/],
  ] as const) {
    Object.assign(app.behavior, hostile(trap));
    await assert.rejects(runVisualCheck({ workspaceDir: space.ws }), (error: Error) => expected.test(error.message) && !error.message.includes('page-says'), trap);
  }
  app.behavior.loginScript = "Storage.prototype.setItem = (name, value) => { throw new Error('page-says ' + [...value].reverse().join('')); };";
  const storing = await ariaSnapshot(newWorkspace(t, app.url, TOKEN_AUTH), { actor: 'viewer', route: '/spa' });
  assert.match(storing.__toolError ?? '', /failed: storing the token failed in the page$/);

  // An address that the page chose is quoted in the error, without the token that only its storage holds.
  const token = crypto.randomBytes(16).toString('hex');
  app.behavior.loginScript = `localStorage.setItem('view', '${token}');
    document.forms[0].addEventListener('submit', (event) => { event.preventDefault(); fetch('/trace/${token}', { method: 'POST' }); });`;
  const refused = await ariaSnapshot(newWorkspace(t, app.url, FORM_AUTH), { actor: 'viewer', route: '/dashboard' });
  assert.match(refused.__toolError ?? '', /the app answered HTTP 404 for POST \/trace\/\[REDACTED:actor-credential\]$/);
});

test('a cookie that the app replaced right after the sign-in is still recognized on the page', async (t) => {
  const app = await startApp(t, { welcomeCookie: true });
  setEnv(t, CREDENTIALS);
  const result = await ariaSnapshot(newWorkspace(t, app.url, FORM_AUTH), { actor: 'viewer', route: '/suppliers' });
  assert.match(result.snapshot, /Welcome code \[REDACTED:actor-credential\]/);
  assertNoSecrets(JSON.stringify(result), app, 'the snapshot');
});

/** Run a worker of the test in the runner jail on the signed-in dashboard; `capture` is the body of its capture function. */
async function captureWith(space: Workspace, app: App, capture: string, route = '/dashboard'): Promise<any> {
  const worker = path.join(space.root, 'worker.mjs');
  fs.writeFileSync(worker, `
    import { runSignedInCapture } from ${JSON.stringify(path.join(ROOT, 'v2', 'broker', 'capture-auth.ts'))};
    await runSignedInCapture({ targetUrl: process.env.TARGET_PAGE, capture: async (session) => { ${capture} } });
  `);
  return runSignedInWorker({
    profile: space.profile,
    actor: resolveCaptureActor(space.profile, 'viewer', CREDENTIALS),
    worker,
    workerEnv: { TARGET_PAGE: `${app.url}${route}` },
    workspaceDir: space.ws,
    controlDir: space.controlDir,
    webUrl: app.url,
    tmpRoot: space.tmp,
  });
}

test('a field or frame that the page removes while the masks are built neither hangs nor fails the capture', async (t) => {
  const app = await startApp(t, {
    extra: () => `<iframe src="/login"></iframe><script>
      document.body.prepend(Object.assign(document.createElement('input'), { value: 'plain' }));
    </script>`,
  });
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  const result = await captureWith(space, app, `
    const { page } = session;
    const frame = page.mainFrame();
    const locator = frame.locator;
    // The first field and the frame go away as soon as the first field was read, so the other field moves up unread.
    frame.locator = (selector) => {
      const fields = locator.call(frame, selector);
      const nth = fields.nth;
      fields.nth = (index) => {
        const field = nth.call(fields, index);
        const read = field.inputValue;
        field.inputValue = async (options) => {
          const value = await read.call(field, options);
          if (index === 0) await page.evaluate(() => { document.querySelector('input').remove(); document.querySelector('iframe').remove(); });
          return value;
        };
        return field;
      };
      return fields;
    };
    const started = Date.now();
    const masks = await session.secretElements();
    const took = Date.now() - started;
    const masked = await masks.at(-1).evaluateAll((fields) => fields.map((field) => field.value));
    const picture = await page.screenshot({ mask: masks });
    return { took, masked, frames: page.frames().length, picture: picture.length };
  `);
  assert.equal(result.frames, 1, 'the frame is gone');
  assert.deepEqual(result.masked, ['[REDACTED:actor-credential]'], 'the field that moved up is masked');
  assert.ok(result.took < 6_000, `${result.took} ms`);
  assert.ok(result.picture > 0);
});

test('a page that turns into an error answer during the capture gives no result, marker or not', async (t) => {
  const app = await startApp(t);
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  await assert.rejects(
    captureWith(space, app, "await session.page.goto(new URL('/broken', process.env.TARGET_PAGE).href); return 'captured';"),
    /failed: the page answered HTTP 500, so auth\.signed_in_marker proves nothing$/,
  );
});

test('the worker cuts a huge snapshot itself, after the scrubbing', async (t) => {
  const app = await startApp(t, {
    // The token is on every line, so a cut before the scrubbing would leave the start of one.
    extra: (issue) => {
      const token = issue();
      return `<script>localStorage.setItem('view', '${token}');</script>${`<p>${token} ${token}</p>`.repeat(3_000)}`;
    },
  });
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  const value = (await runSignedInWorker({
    profile: space.profile,
    actor: resolveCaptureActor(space.profile, 'viewer', CREDENTIALS),
    worker: ARIA_WORKER,
    workerEnv: { ARIA_INPUT: JSON.stringify({ actor: 'viewer', route: '/dashboard' }), ARIA_ROUTE_STYLE: 'path' },
    workspaceDir: space.ws,
    controlDir: space.controlDir,
    webUrl: app.url,
    tmpRoot: space.tmp,
  })) as Snapshot;
  assert.equal(value.snapshot.length, 60_000);
  for (const token of app.issued) assert.equal(value.snapshot.includes(token.slice(0, 4) + token.slice(4, 6)), false);
});

test('the browser does not inherit the proxy token, and Node keeps its own proxy', async (t) => {
  const seen: string[] = [];
  const proxy = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(204, { connection: 'close' }).end();
  });
  // Node asks for a tunnel, also for http; the proxy answers for the host behind it.
  proxy.on('connect', (_req, socket) => {
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    proxy.emit('connection', socket);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
  });
  const { port } = proxy.address() as AddressInfo;
  const secret = ['proxy', 'token', '77'].join('-');
  const url = ['http:', '', `proxy:${secret}@127.0.0.1:${port}`].join('/');
  const variables = { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url };
  const env: NodeJS.ProcessEnv = { ...variables, NO_PROXY: 'localhost' };
  assert.deepEqual(takeBrowserProxy(env), { server: `http://127.0.0.1:${port}`, username: 'proxy', password: secret, bypass: '127.0.0.1,localhost,::1' });
  assert.deepEqual(env, { NO_PROXY: 'localhost' });
  assert.equal(takeBrowserProxy(env), null);

  // The guest workers ask the app for a redirect with Node's own fetch after they took the proxy.
  const source = `
    import { execFileSync } from 'node:child_process';
    import { takeBrowserProxy } from ${JSON.stringify(path.join(ROOT, 'v2', 'broker', 'capture-auth.ts'))};
    takeBrowserProxy();
    const inherited = execFileSync(process.execPath, ['-p', 'JSON.stringify(process.env)'], { encoding: 'utf8' });
    const answer = await fetch('http://desk.example.test/');
    console.log(JSON.stringify({ status: answer.status, inherited }));
  `;
  const child = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], {
    env: { PATH: process.env.PATH, ...variables, NODE_USE_ENV_PROXY: '1' },
    timeout: 20_000,
  });
  const { status, inherited } = JSON.parse(child.stdout) as { status: number; inherited: string };
  assert.equal(status, 204);
  assert.equal(seen.length, 1, 'the request went through the proxy');
  assert.equal(inherited.includes(secret), false);
});

test('an API sign-in also reaches a hash route of the document that a guest already loaded', async (t) => {
  const app = await startApp(t);
  setEnv(t, CREDENTIALS);
  const space = newWorkspace(t, app.url, { ...COOKIE_AUTH, login_path: '/' });
  const result = await ariaSnapshot(space, { actor: 'viewer', route: '/#/approvals' });
  assert.equal(result.__toolError, undefined);
  assert.equal(result.final_url, `${app.url}/#/approvals`);
  assert.match(result.snapshot, /heading "View approvals"/);
});

test('a guest snapshot of the same project still works and carries no credentials', async (t) => {
  const app = await startApp(t);
  setEnv(t, CREDENTIALS);
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  const result = await ariaSnapshot(space, { as: 'guest', route: '/dashboard' });
  assert.equal(result.final_url, `${app.url}/login`);
  assert.ok(result.snapshot.includes('Welcome back'));
  assert.equal('actor' in result, false);
  assert.deepEqual(app.signIns, []);
});

test('a failed sign-in is always an error, never a guest or sign-in page snapshot', { concurrency: 3 }, async (t) => {
  setEnv(t, CREDENTIALS);
  const absent = { testid: 'admin-only' };
  const cases: Array<{ name: string; auth: unknown; behavior?: Partial<Behavior>; actor?: string; expected: RegExp }> = [
    { name: 'API: wrong password (401)', auth: COOKIE_AUTH, actor: 'stranger', expected: /POST \/api\/session was refused with HTTP 401/ },
    { name: 'API: HTTP 500', auth: COOKIE_AUTH, actor: 'stranger', behavior: { refusal: 'status-500' }, expected: /refused with HTTP 500/ },
    { name: 'API: a redirect to the sign-in page', auth: COOKIE_AUTH, actor: 'stranger', behavior: { refusal: 'redirect' }, expected: /refused with HTTP 302/ },
    { name: 'API: no cookie', auth: COOKIE_AUTH, behavior: { withoutCookie: true }, expected: /answered HTTP 200 but set no cookie/ },
    { name: 'API: no token at the declared field', auth: { ...TOKEN_AUTH, token: { ...TOKEN_AUTH.token, response_field: 'data.jwt' } }, expected: /without a token in data\.jwt/ },
    { name: 'API: an answer too large to search', auth: TOKEN_AUTH, behavior: { padding: 1_000_001 }, expected: /POST \/api\/token answered HTTP 200 with a body over 1000000 characters/ },
    { name: 'API: the session is not accepted', auth: COOKIE_AUTH, behavior: { forgetSessions: true }, expected: /shows the sign-in route \/login again/ },
    { name: 'form: wrong password on the same page', auth: FORM_AUTH, actor: 'stranger', expected: /shows the sign-in route \/login again$/ },
    { name: 'form: HTTP 401', auth: FORM_AUTH, actor: 'stranger', behavior: { refusal: 'status-401' }, expected: /shows the sign-in route \/login again \(HTTP 401\); the app answered HTTP 401 for POST \/login/ },
    { name: 'form: HTTP 500', auth: FORM_AUTH, actor: 'stranger', behavior: { refusal: 'status-500' }, expected: /HTTP 500/ },
    { name: 'form: HTTP 401 with the marker on the page', auth: FORM_AUTH, actor: 'stranger', behavior: { refusal: 'status-401', shellOnRefusal: true }, expected: /the sign-in form was submitted: .* \(HTTP 401\); the app answered HTTP 401 for POST \/login/ },
    { name: 'form: the page after the sign-in answers HTTP 401 with the marker', auth: FORM_AUTH, behavior: { signedInStatus: 401 }, expected: /the sign-in form was submitted: the answer is an error \(HTTP 401\), so auth\.signed_in_marker would prove nothing/ },
    {
      name: 'form: a script is refused, and shows the marker all the same',
      auth: FORM_AUTH,
      behavior: {
        loginScript: `document.forms[0].addEventListener('submit', async (event) => {
          event.preventDefault();
          await fetch('/api/session', { method: 'POST', body: JSON.stringify({ email: 'nobody', password: 'nothing' }) });
          document.body.insertAdjacentHTML('beforeend', '<div data-testid="app-shell">Supplier Desk</div>');
        });`,
      },
      expected: /the answer is an error, so auth\.signed_in_marker would prove nothing; the app answered HTTP 401 for POST \/api\/session/,
    },
    { name: 'the requested page answers HTTP 500 with the marker', auth: COOKIE_AUTH, behavior: { signedInStatus: 500 }, expected: /did not open signed in: the answer is an error \(HTTP 500\)/ },
    { name: 'form: redirect back', auth: FORM_AUTH, actor: 'stranger', behavior: { refusal: 'redirect' }, expected: /shows the sign-in route \/login again$/ },
    { name: 'form: the page has no such field', auth: { ...FORM_AUTH, form: { ...FORM_AUTH.form, user: { label: 'User name' } } }, expected: /no element for auth\.form\.user/ },
    { name: 'the sign-in page answers HTTP 503', auth: COOKIE_AUTH, behavior: { loginPageStatus: 503 }, expected: /sign-in route \/login answered HTTP 503/ },
    { name: 'the marker proves nothing', auth: COOKIE_AUTH, behavior: { markerForGuests: true }, expected: /visible before the sign-in, so it cannot prove one/ },
    { name: 'the marker never shows', auth: { ...COOKIE_AUTH, signed_in_marker: absent }, expected: /auth\.signed_in_marker is not visible/ },
  ];
  const runs = cases.map(({ name, auth, behavior, actor = 'viewer', expected }) =>
    t.test(name, async (st) => {
      const app = await startApp(st, behavior);
      const space = newWorkspace(st, app.url, auth);
      const result = await ariaSnapshot(space, { actor, route: '/dashboard' });
      assert.match(result.__toolError ?? '', expected);
      assert.ok(result.__toolError!.startsWith(`signed-in capture as "${actor}" failed: `));
      assert.deepEqual(Object.keys(result), ['__toolError'], 'no page data comes with the error');
      assertNoSecrets(result.__toolError!, app, 'the error');
      assertCleanTree(space.ws, app);
    }),
  );
  runs.push(
    t.test('the application is down', async (st) => {
      const closed = http.createServer();
      await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', () => resolve()));
      const { port } = closed.address() as AddressInfo;
      await new Promise<void>((resolve) => closed.close(() => resolve()));
      const space = newWorkspace(st, `http://127.0.0.1:${port}`, COOKIE_AUTH);
      assert.match((await ariaSnapshot(space, { actor: 'viewer', route: '/dashboard' })).__toolError ?? '', /could not open \/login/);
    }),
  );
  await Promise.all(runs);
});

/**
 * A sign-in screen that draws its signed-in shell at once and asks the application only
 * then. The shell stays whatever the answer is, also on the other hash routes of the page.
 */
const optimistic = (body = 'Object.fromEntries(new FormData(document.forms[0]))'): string => `
  document.forms[0].addEventListener('submit', (event) => {
    event.preventDefault();
    const body = JSON.stringify(${body});
    document.body.insertAdjacentHTML('beforeend', '<div data-testid="app-shell">Supplier Desk</div>');
    setTimeout(() => fetch('/api/session', { method: 'POST', body }), 0);
  });`;

test('a marker that shows before the answer to the sign-in proves nothing until that answer is here', { concurrency: 3 }, async (t) => {
  setEnv(t, CREDENTIALS);
  const slowly = { loginScript: optimistic(), beforeSession: () => new Promise<void>((resolve) => setTimeout(resolve, 900)) };
  await Promise.all([
    t.test('a refusal that comes late is a refusal', async (st) => {
      const app = await startApp(st, slowly);
      const result = await ariaSnapshot(newWorkspace(st, app.url, FORM_AUTH), { actor: 'stranger', route: '/login#/approvals' });
      assert.match(result.__toolError ?? '', /the sign-in form was submitted: the answer is an error, so auth\.signed_in_marker would prove nothing; the app answered HTTP 401 for POST \/api\/session$/);
      assert.deepEqual([Object.keys(result), app.signIns], [['__toolError'], []]);
    }),
    t.test('a sign-in that is accepted late is one', async (st) => {
      const app = await startApp(st, slowly);
      const result = await ariaSnapshot(newWorkspace(st, app.url, FORM_AUTH), { actor: 'viewer', route: '/login#/approvals' });
      assert.equal(result.__toolError, undefined);
      assert.deepEqual([result.final_url, result.testids, app.signIns], [`${app.url}/login#/approvals`, ['app-shell'], [USER]]);
    }),
    // A request may stay open for as long as the page lives. It costs time, and its refusal still counts whenever it comes.
    t.test('a refusal that comes after the sign-in was taken for done ends the capture', async (st) => {
      const isReleased = (): boolean => app.requests.includes('GET /release');
      const app: App = await startApp(st, {
        loginScript: optimistic("{ email: 'nobody', password: 'nothing' }"),
        beforeSession: async () => { while (!isReleased()) await new Promise((resolve) => setTimeout(resolve, 20)); },
      });
      await assert.rejects(captureWith(newWorkspace(st, app.url, FORM_AUTH), app, `
        const { page, context } = session;
        if (!(await session.stillSignedIn())) throw new Error('an open request is no refusal');
        const answered = page.waitForResponse((response) => response.url().endsWith('/api/session'));
        await context.request.get(new URL('/release', process.env.TARGET_PAGE).href);
        await answered;
        if (await session.stillSignedIn()) throw new Error('the refusal was overlooked');
        return 'captured';
      `, '/login#/approvals'), /failed: the app answered HTTP 401 for POST \/api\/session to the sign-in, so auth\.signed_in_marker proves nothing$/);
      assert.ok(isReleased());
    }),
  ]);
});

// ---------------------------------------------------------------- jailed visual captures

test('screens.json takes an actor name and nothing else in its place', () => {
  const config = (actor: unknown) => ({ schema_version: 1, screens: [{ screen_id: 'home', route: '/', design_ref: 'a.png', actor }] });
  assert.equal(validateScreensConfig(config('viewer'))[0].actor, 'viewer');
  assert.equal('actor' in validateScreensConfig({ schema_version: 1, screens: [{ screen_id: 'home', route: '/', design_ref: 'a.png' }] })[0], false);
  for (const actor of ['', 'Viewer', 'a b', '../x', 'constructor', null, 7, { name: 'viewer' }]) {
    assert.throws(() => validateScreensConfig(config(actor)), /screens\[0\]\.actor must be the name of an actor/, JSON.stringify(actor));
  }
});

test('visual-check captures a screen as its actor and leaves no session data in evidence, reports or archive', async (t) => {
  const app = await startApp(t);
  const space = newWorkspace(t, app.url, FORM_AUTH);
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp, WEB_URL: undefined, WEB_PORT: undefined });
  declareScreens(space.ws, [
    { screen_id: 'dashboard', route: '/dashboard', actor: 'viewer', mask_selectors: ['h1'] },
    { screen_id: 'sign-in', route: '/login' },
  ]);
  const result = await runVisualCheck({ workspaceDir: space.ws });
  const [dashboard, guest] = result.report.screens;
  assert.equal(result.report.web_url, app.url, 'a check with an actor takes the app from the profile');
  assert.equal(dashboard.actor, 'viewer');
  assert.equal('actor' in guest, false);
  assert.deepEqual(app.signIns, [USER], 'only the screen with an actor signs in');
  assert.deepEqual(dashboard.masks_applied, [{ selector: 'h1', matched: 1 }]);
  assert.equal(dashboard.checks.broken_images.status, 'advisory', 'the telemetry is the signed-in page, which has a broken image');
  assert.equal(guest.checks.broken_images.status, 'pass');
  assert.match(result.markdown, /- Signed in as: `viewer`/);

  const evidence = path.join(space.ws, VISUAL_EVIDENCE_DIR);
  assert.deepEqual(fs.readdirSync(evidence).sort(), ['dashboard.png', 'report.json', 'report.md', 'sign-in.png']);
  assert.deepEqual(fs.readdirSync(space.tmp), [], 'the session and capture folders are gone');
  assert.ok(app.issued.length >= 2);
  assertCleanTree(space.ws, app);
  assertCleanTree(space.controlDir, app);
  assertCleanTree(snapshotPreAudit(space.ws, path.join(space.root, 'archive')), app);

  // The page shows a new session id after every sign-in. Equal pixels prove
  // that the masks cover it: an unmasked id would change the picture.
  const again = await runVisualCheck({ workspaceDir: space.ws, screens: ['dashboard'] });
  assert.equal(app.signIns.length, 2);
  assert.equal(again.report.screens[0].live_sha256, dashboard.live_sha256);
});

test('a screenshot also masks a token that the page writes URL-encoded or escaped, in text and in a field', async (t) => {
  const app = await startApp(t, {
    extra: (issue) => {
      const base64 = issue((hex) => `${hex.slice(0, 20)}+${hex.slice(20, 26)}/${hex.slice(26)}==`);
      // Quotes keep the parts short, so only the whole value is known.
      const quoted = issue((hex) => `${hex.slice(0, 10)}"${hex.slice(10, 20)}"&${hex.slice(20, 30)}`);
      const json = JSON.stringify(quoted).slice(1, -1);
      return `<script>
          localStorage.setItem('link.token', ${JSON.stringify(base64)});
          sessionStorage.setItem('note.token', ${JSON.stringify(quoted)});
        </script>
        <p>Share link ${encodeURIComponent(base64)}</p>
        <p><input size="60" value="next=${encodeURIComponent(base64)}"></p>
        <p><input size="60" placeholder="${encodeURIComponent(base64)}"></p>
        <p>${escapeHtml(json)}</p>
        <p><textarea cols="60">${escapeHtml(json)}</textarea></p>
        <p>${escapeHtml(escapeHtml(quoted))}</p>`;
    },
  });
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp, WEB_URL: undefined, WEB_PORT: undefined });
  declareScreens(space.ws, [{ screen_id: 'dashboard', route: '/dashboard', actor: 'viewer', viewport: { width: 640, height: 800 } }]);
  // Every sign-in issues new tokens: equal pictures prove that none of them is on one.
  const first = await runVisualCheck({ workspaceDir: space.ws });
  const second = await runVisualCheck({ workspaceDir: space.ws });
  assert.equal(new Set(app.issued).size, 8);
  assert.equal(second.report.screens[0].live_sha256, first.report.screens[0].live_sha256);
  assertCleanTree(space.ws, app);
});

test('a screenshot that cannot be proven masked is an error and its file is removed', async (t) => {
  const app = await startApp(t, {
    extra: () => "<script>setInterval(() => sessionStorage.setItem('token', 'rolling-' + Math.random()), 10);</script>",
  });
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  const outDir = path.join(space.root, 'out');
  fs.mkdirSync(outDir);
  const screen = { screen_id: 'dashboard', route: '/dashboard', design_ref: 'design.png', viewport: VIEWPORT, mask_selectors: [], title: null };
  const request: CaptureRequest = {
    workspaceDir: space.ws,
    webUrl: app.url,
    targetUrl: `${app.url}/dashboard`,
    screen: { ...screen, actor: 'viewer' },
    outDir,
    screenshotPath: path.join(outDir, 'dashboard.png'),
    signIn: { profile: space.profile, actor: resolveCaptureActor(space.profile, 'viewer', CREDENTIALS) },
  };
  await assert.rejects(captureScreenInJail(request), /issued new session values or removed a frame during each of 3 screenshots/);
  assert.deepEqual(fs.readdirSync(outDir), []);
  app.behavior.extra = () => '';
  await captureScreenInJail(request);
  assert.deepEqual(fs.readdirSync(outDir), ['dashboard.png'], 'the same request leaves its file when it succeeds');

  // A guest capture passes on what the browser says, without the token of the run's proxy.
  const authToken = crypto.randomBytes(16).toString('hex');
  await assert.rejects(
    captureScreenInJail({
      ...request,
      webUrl: 'http://127.0.0.1:9',
      targetUrl: `http://127.0.0.1:9/${authToken}`,
      screen,
      signIn: undefined,
      proxy: { authToken, env: {} } as CaptureRequest['proxy'],
    }),
    (error: Error) => /capture of dashboard failed: .*\[REDACTED:actor-credential\]/.test(error.message) && !error.message.includes(authToken),
  );
});

test('guest screens of a project use its profile: its address, its web surface and its egress rules', async (t) => {
  const app = await startApp(t);
  setEnv(t, { WEB_URL: undefined, WEB_PORT: undefined });
  const space = newWorkspace(t, app.url);
  declareScreens(space.ws, [{ screen_id: 'sign-in', route: '/login' }]);
  const result = await runVisualCheck({ workspaceDir: space.ws });
  assert.equal(result.report.web_url, app.url, 'not the default port of the bench');
  assert.ok(app.requests.includes('GET /login'));

  const captures: string[] = [];
  const captureScreen = async (request: CaptureRequest) => {
    captures.push(request.targetUrl);
    fs.writeFileSync(request.screenshotPath, grayPng(VIEWPORT.width, VIEWPORT.height));
    const telemetry = { images: [], media: [], scroll_width: 640, client_width: 640, visible_text_length: 5, root_element_count: 1 };
    return { final_url: request.targetUrl, telemetry, masks_applied: [] };
  };
  const refuse = (ws: string, expected: RegExp, opts = {}) =>
    assert.rejects(runVisualCheck({ workspaceDir: ws, captureScreen, ...opts }), (error: Error) => error instanceof VisualCheckError && expected.test(error.message));

  const remote = newWorkspace(t, app.url);
  const profilePath = path.join(remote.controlDir, 'profile.json');
  const raw = JSON.parse(fs.readFileSync(profilePath, 'utf8')) as Record<string, any>;
  raw.surfaces.web.base_url = 'https://desk.example.test';
  raw.target = { ...raw.target, environment: 'staging', allow_hosts: ['desk.example.test'] };
  fs.writeFileSync(profilePath, JSON.stringify(raw));
  declareScreens(remote.ws, [{ screen_id: 'sign-in', route: '/login' }]);
  await refuse(remote.ws, /must be a loopback host/);
  // A local address does not get around the project's own target.
  const gated = /surfaces\.web\.base_url: remote https target desk\.example\.test requires --allow-remote-target/;
  await refuse(remote.ws, gated, { webUrl: app.url });
  await refuse(remote.ws, gated, { env: { WEB_PORT: '5173' } });
  assert.deepEqual(captures, []);
  await runVisualCheck({ workspaceDir: remote.ws, captureScreen, allowRemoteTarget: true });
  assert.deepEqual(captures.splice(0), ['https://desk.example.test/login']);

  const apiOnly = newWorkspace(t, app.url, undefined, (raw) => {
    raw.surfaces.web.enabled = false;
    raw.surfaces.api.enabled = true;
  });
  declareScreens(apiOnly.ws, [{ screen_id: 'sign-in', route: '/login' }]);
  await refuse(apiOnly.ws, /the web surface is disabled in target profile/);
  fs.writeFileSync(path.join(space.controlDir, 'profile.json'), '{');
  await refuse(space.ws, /not valid JSON/);
  assert.deepEqual(captures, []);

  // A bench workspace has no stored profile and keeps its default address.
  const bench = path.join(space.root, 'bench');
  fs.mkdirSync(bench);
  declareScreens(bench, [{ screen_id: 'home', route: '/' }]);
  assert.equal((await runVisualCheck({ workspaceDir: bench, captureScreen })).report.web_url, 'http://127.0.0.1:5173');
  assert.equal((await runVisualCheck({ workspaceDir: bench, captureScreen, env: { WEB_PORT: '4100' } })).report.web_url, 'http://127.0.0.1:4100');
});

test('visual-check fails closed when a screen cannot be captured signed in', async (t) => {
  const app = await startApp(t);
  const space = newWorkspace(t, app.url, COOKIE_AUTH);
  setEnv(t, { ...CREDENTIALS, TMPDIR: space.tmp, WEB_URL: undefined, WEB_PORT: undefined });
  const evidence = path.join(space.ws, VISUAL_EVIDENCE_DIR);
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, 'earlier.txt'), 'kept');
  const refuse = async (expected: RegExp, opts = {}): Promise<void> => {
    await assert.rejects(runVisualCheck({ workspaceDir: space.ws, ...opts }), (error: Error) => {
      assert.ok(error instanceof VisualCheckError);
      assert.match(error.message, expected);
      assertNoSecrets(error.message, app, 'the error');
      return true;
    });
    assert.deepEqual(fs.readdirSync(space.tmp), []);
  };

  // Input errors are found before anything is written or requested.
  declareScreens(space.ws, [{ screen_id: 'home', route: '/dashboard' }, { screen_id: 'admin', route: '/dashboard', actor: 'owner' }]);
  await refuse(/unknown actor "owner"; actors that can sign in: viewer, approver/);
  declareScreens(space.ws, [{ screen_id: 'home', route: '/dashboard', actor: 'viewer' }]);
  const { QA_TEST_CRED_VIEWER_SECRET: _secret, ...incomplete } = CREDENTIALS;
  await refuse(/QA_TEST_CRED_VIEWER_SECRET is not set/, { env: incomplete });
  await refuse(/loopback host/, { webUrl: 'https://desk.example.test' });
  await refuse(/not listed in target\.allow_hosts/, { webUrl: 'https://desk.example.test', allowRemoteTarget: true });
  await refuse(/non-loopback http target .* always refused/, { webUrl: 'http://desk.example.test', allowRemoteTarget: true });
  assert.deepEqual(app.requests, []);
  assert.deepEqual(fs.readdirSync(evidence), ['earlier.txt']);

  // A workspace without a project profile has no actors to sign in as.
  const bench = path.join(space.root, 'bench');
  fs.mkdirSync(bench);
  declareScreens(bench, [{ screen_id: 'home', route: '/', actor: 'viewer' }]);
  await assert.rejects(runVisualCheck({ workspaceDir: bench }), /project "tokenmart" has no auth section/);

  // A sign-in that fails leaves no picture and no report.
  await refuse(/capture as "viewer" failed: POST \/api\/session was refused with HTTP 401/, {
    env: { ...CREDENTIALS, QA_TEST_CRED_VIEWER_SECRET: 'Lantern-Wrong-78' },
  });
  assert.deepEqual(fs.readdirSync(evidence), []);
  assert.deepEqual(app.signIns, []);

  const errors: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.join(' '));
  try {
    app.behavior.forgetSessions = true;
    assert.equal(await main(['visual-check', '--workspace', space.ws]), EXIT_CODES.INFRA_OR_PAUSED);
  } finally {
    console.error = consoleError;
  }
  assert.match(errors.join('\n'), /shows the sign-in route \/login again/);
  assertNoSecrets(errors.join('\n'), app, 'the CLI error');
  assert.deepEqual(fs.readdirSync(evidence), []);
});

test('--allow-remote-target reaches a remote app only through the run proxy, for guests and actors', async (t) => {
  const remote = 'https://desk.example.test';
  assert.throws(() => resolveVisualWebUrl(remote), /loopback host/);
  assert.equal(resolveVisualWebUrl(remote, {}, { allowRemote: true }), remote);
  assert.equal(resolveVisualWebUrl(undefined, {}, { fallback: 'http://127.0.0.1:3200' }), 'http://127.0.0.1:3200');
  assert.equal(resolveVisualWebUrl(undefined, { WEB_PORT: '4000' }, { fallback: 'http://127.0.0.1:3200' }), 'http://127.0.0.1:4000');

  const space = newWorkspace(t, 'http://127.0.0.1:3200', COOKIE_AUTH);
  setEnv(t, { ...CREDENTIALS, WEB_URL: undefined, WEB_PORT: undefined });
  const profilePath = path.join(space.controlDir, 'profile.json');
  const raw = JSON.parse(fs.readFileSync(profilePath, 'utf8')) as Record<string, any>;
  raw.surfaces.web.base_url = remote;
  raw.target.allow_hosts = ['desk.example.test'];
  raw.target.environment = 'staging';
  fs.writeFileSync(profilePath, JSON.stringify(raw));
  declareScreens(space.ws, [{ screen_id: 'home', route: '/' }, { screen_id: 'dashboard', route: '/dashboard', actor: 'viewer' }]);

  const captures: CaptureRequest[] = [];
  const options = {
    workspaceDir: space.ws,
    captureScreen: async (request: CaptureRequest) => {
      captures.push(request);
      fs.writeFileSync(request.screenshotPath, grayPng(VIEWPORT.width, VIEWPORT.height));
      const telemetry = { images: [], media: [], scroll_width: 640, client_width: 640, visible_text_length: 5, root_element_count: 1 };
      return { final_url: request.targetUrl, telemetry, masks_applied: [] };
    },
  };
  await assert.rejects(runVisualCheck(options), /WEB_URL must be a loopback host/);
  assert.equal(captures.length, 0);
  const result = await runVisualCheck({ ...options, allowRemoteTarget: true });
  assert.equal(result.report.web_url, remote);
  assert.deepEqual(captures.map((request) => request.signIn?.actor.name), [undefined, 'viewer']);
  assert.ok(captures.every((request) => request.proxy?.plan.allowedHosts.join() === 'desk.example.test'));
  const report = fs.readFileSync(path.join(space.ws, VISUAL_EVIDENCE_DIR, 'report.json'), 'utf8');
  assert.equal(report.includes(captures[0].proxy!.authToken), false);

  // The flag travels from both commands to the check.
  const seen: unknown[] = [];
  const log = console.log;
  console.log = () => {};
  try {
    const deps = { runVisualCheck: async (opts: { allowRemoteTarget?: boolean }) => (seen.push(opts.allowRemoteTarget), result) };
    await main(['visual-check', '--workspace', space.ws, '--allow-remote-target'], deps);
    await main(['visual-check', '--workspace', space.ws], deps);
  } finally {
    console.log = log;
  }
  assert.deepEqual(seen, [true, undefined]);
});
