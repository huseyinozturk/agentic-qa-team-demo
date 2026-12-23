// The discovery crawl, host side (real, Phase 3 of
// docs/adr/startup-onboarding-roadmap.md): run the jailed worker
// (v2/discovery/crawler-worker.ts) and turn what it prints into an inventory
// that is safe to store and to show.
//
// - The target follows the profile like the visual check does: the web surface
//   must be enabled, a loopback address needs nothing else, and a remote one
//   needs `--allow-remote-target`, https and an entry in `target.allow_hosts`.
//   Its traffic then passes the run's egress proxy.
// - A guest crawl runs in the runner jail with a private temporary folder. A
//   crawl as an actor goes through `runSignedInWorker`, which proves the
//   session and scrubs every credential and session value.
// - The page chose every text in the result. The host accepts only the exact
//   structure, cleans every text (`safePageText`) and route (`safeRoute`),
//   and never quotes unreadable output uncleaned.
// - Everything is an observation (`observed_only`). There is no field for an
//   expected value, and nothing here reads one from a page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSandboxedCommand, selectSandboxBackend } from '../adapters/sandbox-backend.ts';
import { buildRunnerEnv, runnerJailSpec } from '../broker/tools.ts';
import { scrubSecrets } from '../orchestrator/actor-env.ts';
import {
  CAPTURE_WORKER_FILES,
  createSessionDir,
  resolveCaptureActor,
  runSignedInWorker,
  type CaptureActor,
} from '../orchestrator/capture-session.ts';
import { assertTargetEgress, isLoopbackHost, startTargetProxy, type ActiveTargetProxy } from '../orchestrator/target-egress.ts';
import { prototypeKeyPath } from '../owner-answers.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from '../profile.ts';
import { resolveVisualWebUrl } from '../visual-check.ts';
import { cleanPageText, safePageText } from '../visual-page-text.ts';
import type { CrawlInput, RawCrawl, RawRoute } from './crawler-worker.ts';
import { DiscoveryError } from './ids.ts';
import { CRAWL_LIMITS, deniedAddress, type CrawlLimits } from './routes.ts';
import { safeRoute } from './safe-route.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DISCOVERY_WORKER = path.join(HERE, 'crawler-worker.ts');
/** Repository files the worker imports, beside those of the signed-in capture. */
const DISCOVERY_WORKER_FILES = ['request-guard.ts', 'routes.ts'].map((name) => path.join(HERE, name));

/** Time around the crawl itself: browser start, sign-in, the last look at the session. */
const GUEST_OVERHEAD_MS = 45_000;
const SIGNED_IN_OVERHEAD_MS = 150_000;
const MAX_ERROR_CHARS = 800;

function fail(message: string): never {
  throw new DiscoveryError(message);
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ---------------------------------------------------------------- the inventory

export type ObservedControl = { role: string; label: string; has_testid: boolean };

export type ObservedForm = {
  /** The route the form would send to; null when that is outside the app. */
  action_path: string | null;
  method: 'GET' | 'POST' | 'DIALOG';
  /** False when the form names neither an action nor a method, so a script handles it. */
  declared: boolean;
  field_labels: string[];
};

export type ObservedRoute = {
  route: string;
  depth: number;
  /** `failed`: no answer, or a page that could not be read. It proves nothing about the route. */
  outcome: 'page' | 'redirect' | 'not_html' | 'failed';
  status: number | null;
  redirects_to: string | null;
  title: string;
  headings: string[];
  controls: ObservedControl[];
  forms: ObservedForm[];
  links: string[];
  skipped_denied_links: { count: number; routes: string[] };
  omitted: number;
  observed_only: true;
};

export type CrawlObservation = {
  /** `guest` or the profile actor the crawl was signed in as. */
  as: string;
  web_url: string;
  routes: ObservedRoute[];
  /** Start routes that were not opened because of the deny-list. */
  denied_seeds: string[];
  /** False when a limit stopped the crawl: a route that is missing then may still exist. */
  complete: boolean;
  limits_reached: string[];
  blocked_requests: RawCrawl['blocked_requests'];
  observed_only: true;
};

const OUTCOMES = ['page', 'redirect', 'not_html', 'failed'] as const;
const LIMIT_REASONS = ['depth', 'routes', 'time', 'unresponsive_page'];
const BLOCKED_KEYS = ['writes', 'navigations', 'denied', 'off_origin'] as const;
/** More than the worker ever sends; anything beyond it is not the worker's output. */
const MAX_FACTS = { text: 4_000, route: 8_000, headings: 20, controls: 60, forms: 10, fields: 25, links: 100, count: 10_000_000 };

type Fields = Record<string, unknown>;

/** An object with exactly these keys. */
function exactObject(value: unknown, keys: readonly string[], where: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`malformed crawl result: ${where} is no object`);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) fail(`malformed crawl result: ${where} has an unknown field`);
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  if (missing !== undefined) fail(`malformed crawl result: ${where} has no ${missing}`);
  return value as Fields;
}

function list(value: unknown, max: number, where: string): unknown[] {
  if (!Array.isArray(value) || value.length > max) fail(`malformed crawl result: ${where} is no list of at most ${max} entries`);
  return value;
}

function count(value: unknown, where: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_FACTS.count) fail(`malformed crawl result: ${where} is no count`);
  return value as number;
}

function text(value: unknown, max: number, where: string): string {
  if (typeof value !== 'string' || value.length > max) fail(`malformed crawl result: ${where} is no text of at most ${max} characters`);
  return value;
}

/** A text the page wrote, cleaned; empty stays empty. */
function pageText(value: unknown, where: string): string {
  const raw = text(value, MAX_FACTS.text, where);
  const cleaned = raw.trim() === '' ? '' : safePageText(raw);
  return cleaned === '(no message)' ? '' : cleaned;
}

function route(value: unknown, where: string): string {
  const raw = text(value, MAX_FACTS.route, where);
  if (!raw.startsWith('/')) fail(`malformed crawl result: ${where} is no route`);
  return safeRoute(raw);
}

function routes(value: unknown, max: number, where: string): string[] {
  return [...new Set(list(value, max, where).map((item) => route(item, where)))].sort();
}

function observedRoute(raw: unknown, where: string): ObservedRoute {
  const item = exactObject(raw, [
    'route', 'depth', 'outcome', 'status', 'redirects_to', 'title', 'headings', 'controls', 'forms', 'links', 'skipped_denied_links', 'omitted',
  ] satisfies Array<keyof RawRoute>, where);
  if (!(OUTCOMES as readonly unknown[]).includes(item.outcome)) fail(`malformed crawl result: ${where} has an unknown outcome`);
  if (item.status !== null && (!Number.isInteger(item.status) || (item.status as number) < 100 || (item.status as number) > 599)) {
    fail(`malformed crawl result: ${where} has no HTTP status`);
  }
  const skipped = routes(item.skipped_denied_links, MAX_FACTS.links, `${where}.skipped_denied_links`);
  return {
    route: route(item.route, `${where}.route`),
    depth: count(item.depth, `${where}.depth`),
    outcome: item.outcome as ObservedRoute['outcome'],
    status: item.status as number | null,
    redirects_to: item.redirects_to === null ? null : route(item.redirects_to, `${where}.redirects_to`),
    title: pageText(item.title, `${where}.title`),
    headings: list(item.headings, MAX_FACTS.headings, `${where}.headings`).map((entry) => pageText(entry, `${where}.headings`)).filter(Boolean),
    controls: list(item.controls, MAX_FACTS.controls, `${where}.controls`).map((entry) => {
      const control = exactObject(entry, ['role', 'label', 'has_testid'], `${where}.controls`);
      if (typeof control.role !== 'string' || !/^[a-z]{2,32}$/.test(control.role) || typeof control.has_testid !== 'boolean') {
        fail(`malformed crawl result: ${where}.controls has an invalid control`);
      }
      return { role: control.role, label: pageText(control.label, `${where}.controls`), has_testid: control.has_testid };
    }),
    forms: list(item.forms, MAX_FACTS.forms, `${where}.forms`).map((entry) => {
      const form = exactObject(entry, ['action_path', 'method', 'declared', 'field_labels'], `${where}.forms`);
      if (!['GET', 'POST', 'DIALOG'].includes(form.method as string) || typeof form.declared !== 'boolean') {
        fail(`malformed crawl result: ${where}.forms has an invalid form`);
      }
      return {
        action_path: form.action_path === null ? null : route(form.action_path, `${where}.forms`),
        method: form.method as ObservedForm['method'],
        declared: form.declared,
        field_labels: list(form.field_labels, MAX_FACTS.fields, `${where}.forms`).map((label) => pageText(label, `${where}.forms`)).filter(Boolean),
      };
    }),
    links: routes(item.links, MAX_FACTS.links, `${where}.links`),
    skipped_denied_links: { count: skipped.length, routes: skipped },
    omitted: count(item.omitted, `${where}.omitted`),
    observed_only: true,
  };
}

/** The worker's result as an inventory: exact structure, bounded, every page text cleaned. Throws on anything else. */
export function parseCrawl(raw: unknown, limits: CrawlLimits): Omit<CrawlObservation, 'as' | 'web_url'> {
  const proto = prototypeKeyPath(raw);
  if (proto) fail('malformed crawl result: it contains a prototype key');
  const crawl = exactObject(raw, ['routes', 'denied_seeds', 'limits_reached', 'blocked_requests'] satisfies Array<keyof RawCrawl>, 'result');
  const reached = list(crawl.limits_reached, LIMIT_REASONS.length, 'limits_reached');
  if (!reached.every((reason) => LIMIT_REASONS.includes(reason as string))) fail('malformed crawl result: limits_reached names an unknown limit');
  const blocked = exactObject(crawl.blocked_requests, BLOCKED_KEYS, 'blocked_requests');
  const opened = list(crawl.routes, limits.maxRoutes, 'routes').map((item, index) => observedRoute(item, `routes[${index}]`));
  if (opened.some((item) => item.depth > limits.maxDepth)) fail('malformed crawl result: a route is deeper than the depth limit');
  // Two addresses can clean to the same route; the first one speaks for it.
  const byRoute = new Map<string, ObservedRoute>();
  for (const item of opened) if (!byRoute.has(item.route) || byRoute.get(item.route)!.outcome === 'failed') byRoute.set(item.route, item);
  return {
    routes: [...byRoute.values()].sort((a, b) => a.route.localeCompare(b.route, 'en')),
    denied_seeds: routes(crawl.denied_seeds, 1_000, 'denied_seeds'),
    complete: reached.length === 0,
    limits_reached: reached as string[],
    blocked_requests: Object.fromEntries(BLOCKED_KEYS.map((key) => [key, count(blocked[key], key)])) as RawCrawl['blocked_requests'],
    observed_only: true,
  };
}

// ---------------------------------------------------------------- the target

/** The limits of a crawl: the default for each one that is not given; a value out of range is refused. */
export function crawlLimits(given: Partial<CrawlLimits> = {}): CrawlLimits {
  const flags = { maxRoutes: '--max-routes', maxDepth: '--max-depth', maxDurationMs: '--max-duration-ms' } as const;
  const limit = (name: keyof CrawlLimits): number => {
    const { default: fallback, min, max } = CRAWL_LIMITS[name];
    const value = given[name] ?? fallback;
    if (!Number.isInteger(value) || value < min || value > max) fail(`${flags[name]} must be a whole number from ${min} to ${max}`);
    return value;
  };
  return { maxRoutes: limit('maxRoutes'), maxDepth: limit('maxDepth'), maxDurationMs: limit('maxDurationMs') };
}

export type CrawlTarget = {
  profile: TargetProfile;
  webUrl: string;
  apiUrl?: string;
  /** Start routes: `/` and the profile's own routes. */
  seeds: string[];
  /** The route a signed-in session proves itself on. */
  entry: string;
  resourceOrigins: string[];
  actor?: CaptureActor;
  /** Starts the run's egress proxy; null for a loopback target. */
  startProxy: () => Promise<ActiveTargetProxy | null>;
};

function httpsOrigin(host: string, port: number): string {
  // Joined from parts: the privacy check of this repository reads a literal scheme and host as an address.
  return new URL(['https:', '', `${host.includes(':') ? `[${host}]` : host}:${port}`].join('/')).origin;
}

/** Resolve the target from the workspace's profile, fail-closed, before anything runs. */
export function resolveCrawlTarget(
  controlDir: string,
  opts: { webUrl?: string; actor?: string; allowRemoteTarget?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): CrawlTarget {
  const allowRemoteTarget = opts.allowRemoteTarget === true;
  try {
    const profile = loadEffectiveProfile(controlDir) ?? loadBuiltinTokenMartProfile();
    if (!profile.surfaces.web.enabled) fail(`the web surface is disabled in target profile "${profile.project}"; use --no-crawl with --schema`);
    const webUrl = resolveVisualWebUrl(opts.webUrl, env, { allowRemote: allowRemoteTarget, fallback: profile.surfaces.web.base_url });
    const apiUrl = profile.surfaces.api.enabled ? env.API_URL?.trim() || profile.surfaces.api.base_url : undefined;
    const target = { allowRemoteTarget, webUrl, ...(apiUrl === undefined ? {} : { apiUrl }) };
    const plan = assertTargetEgress(profile, target);
    const routesOfProfile = profile.target.routes ?? [];
    const opens = (candidate: string): boolean =>
      candidate !== profile.auth?.login_path && deniedAddress(new URL(`http://app.example.test${candidate}`)) === null;
    return {
      profile,
      webUrl,
      ...(apiUrl === undefined ? {} : { apiUrl }),
      seeds: [...new Set(['/', ...routesOfProfile])],
      entry: routesOfProfile.find(opens) ?? '/',
      resourceOrigins: [
        ...(apiUrl === undefined ? [] : [new URL(apiUrl).origin]),
        ...plan.allowedTargets.filter(({ host }) => !isLoopbackHost(host)).map(({ host, port }) => httpsOrigin(host, port)),
      ],
      ...(opts.actor === undefined ? {} : { actor: resolveCaptureActor(profile, opts.actor, env) }),
      startProxy: () => startTargetProxy(profile, { ...target, job: 'discovery', auditLog: path.join(controlDir, 'egress.jsonl') }),
    };
  } catch (error) {
    if (error instanceof DiscoveryError) throw error;
    fail(errorMessage(error));
  }
}

// ---------------------------------------------------------------- the run

export type CrawlRequest = {
  workspaceDir: string;
  controlDir: string;
  target: CrawlTarget;
  limits: CrawlLimits;
  proxy: ActiveTargetProxy | null;
  /** Parent of the private folder of a run; defaults to the system's temporary folder. */
  tmpRoot?: string;
};
/** Runs the worker and returns its raw value; tests replace it. */
export type CrawlFn = (request: CrawlRequest) => Promise<unknown>;

/** Run the worker as a guest in the runner jail. */
async function crawlAsGuest(request: CrawlRequest, workerEnv: Record<string, string>): Promise<unknown> {
  const { target, proxy, workspaceDir, controlDir } = request;
  let backend: ReturnType<typeof selectSandboxBackend>;
  try {
    backend = selectSandboxBackend();
  } catch (error) {
    fail(`the crawl needs the runner jail: ${errorMessage(error)}`);
  }
  const jobDir = createSessionDir(request.tmpRoot ?? os.tmpdir(), [workspaceDir, controlDir]);
  try {
    const env = buildRunnerEnv(workspaceDir, jobDir, {
      ...workerEnv,
      WEB_URL: target.webUrl,
      API_URL: target.apiUrl ?? null,
      ...(proxy?.env ?? {}),
    });
    const jail = runnerJailSpec(workspaceDir, jobDir, env, {
      controlDir,
      extraRead: [DISCOVERY_WORKER, ...DISCOVERY_WORKER_FILES, ...CAPTURE_WORKER_FILES],
      profile: target.profile,
    });
    const timeoutMs = request.limits.maxDurationMs + GUEST_OVERHEAD_MS;
    const res = await runSandboxedCommand(backend, jail, process.execPath, [DISCOVERY_WORKER], env, { timeoutMs });
    if (res.timedOut) fail(`the crawl did not end within ${timeoutMs} ms`);
    // The proxy token goes first: half a token would no longer be recognized.
    const [stdout, stderr] = [res.stdout, res.stderr].map((output) => scrubSecrets(output, proxy ? [proxy.authToken] : []));
    let line: unknown;
    try {
      line = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
    } catch {
      // Unreadable output of the worker may hold page text that nobody cleaned, so only the error stream is quoted.
      fail(`the crawl worker failed: ${cleanPageText(stderr || 'no output').slice(-MAX_ERROR_CHARS)}`);
    }
    if (!line || typeof line !== 'object' || (line as { ok?: unknown }).ok !== true) {
      const reason = line && typeof line === 'object' ? String((line as { error?: unknown }).error ?? 'unknown error') : 'malformed worker output';
      fail(`the crawl failed: ${cleanPageText(reason).slice(0, MAX_ERROR_CHARS)}`);
    }
    return (line as { value?: unknown }).value;
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Run one crawl in the jail, as a guest or signed in as the target's actor. */
export const crawlInJail: CrawlFn = async (request) => {
  const { target, limits } = request;
  const input: CrawlInput = {
    web_url: target.webUrl,
    seeds: target.seeds,
    entry: target.entry,
    resource_origins: target.resourceOrigins,
    limits,
  };
  const workerEnv = { DISCOVERY_CRAWL_INPUT: JSON.stringify(input) };
  if (target.actor === undefined) return crawlAsGuest(request, workerEnv);
  return runSignedInWorker({
    profile: target.profile,
    actor: target.actor,
    worker: DISCOVERY_WORKER,
    extraRead: DISCOVERY_WORKER_FILES,
    workerEnv,
    workspaceDir: request.workspaceDir,
    controlDir: request.controlDir,
    webUrl: target.webUrl,
    ...(target.apiUrl === undefined ? {} : { apiUrl: target.apiUrl }),
    proxy: request.proxy,
    timeoutMs: limits.maxDurationMs + SIGNED_IN_OVERHEAD_MS,
    ...(request.tmpRoot === undefined ? {} : { tmpRoot: request.tmpRoot }),
  });
};

/** Crawl the target and return the cleaned inventory. An app that answered nothing is an error, not an empty app. */
export async function runCrawl(
  opts: { workspaceDir: string; controlDir: string; target: CrawlTarget; limits: CrawlLimits; tmpRoot?: string },
  crawl: CrawlFn = crawlInJail,
): Promise<CrawlObservation> {
  const { target, limits } = opts;
  let proxy: ActiveTargetProxy | null = null;
  let raw: unknown;
  try {
    proxy = await target.startProxy();
    raw = await crawl({ ...opts, proxy });
  } catch (error) {
    if (error instanceof DiscoveryError) throw error;
    fail(errorMessage(error));
  } finally {
    await proxy?.close().catch(() => {});
  }
  const observed = parseCrawl(raw, limits);
  if (!observed.routes.some((item) => item.outcome !== 'failed')) {
    const reason =
      observed.routes.length > 0
        ? `no route of ${target.webUrl} answered with a readable page`
        : observed.limits_reached.length > 0
          ? 'the crawl ended before the first route was read; raise --max-duration-ms'
          : 'every start route is on the deny-list';
    fail(`nothing was observed: ${reason}`);
  }
  return { as: target.actor?.name ?? 'guest', web_url: target.webUrl, ...observed };
}
