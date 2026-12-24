// `perf-profile`, host side (real, Phase 4a of
// docs/adr/startup-onboarding-roadmap.md): watch the network calls of one user
// journey, look for wasteful patterns, and save both as advice. `$0`: no model is
// called.
//
// This is a tool beside the pipeline, not a surface of it and not a role. Nothing
// here is read by a gate: no exit code, no coverage count and no requirement
// depends on a profile.
//
// Two modes:
// - `standalone`: a jailed worker opens a list of routes (profile-worker.ts). It
//   only navigates. Its calls never belong to a check item, because nobody
//   checked anything.
// - `spec-attached`: a project spec runs unmodified in the runner jail, as it
//   does in a pipeline run and behind the same preflight, with a recorder beside
//   it (spec-attach.ts, spec-reporter.ts). Its calls belong to the check items of
//   the spec by the rule in attribute.ts.
//
// Secrets: a jailed process keeps the recorded calls in memory, replaces every
// session value it knows and prints the rest to a pipe. This module replaces them
// again, together with the actor's credentials and the proxy token, and
// redact-trace.ts cleans what is left. Only then is a file written. Once a session
// may exist, unreadable output is withheld and never quoted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ROOT } from '../../control/lib.ts';
import { projectSpecPreflightProblems, runnerCommand } from '../broker/tools.ts';
import { readableOrigins } from '../discovery/crawler.ts';
import { deniedAddress, navigationAddress, routeKey } from '../discovery/routes.ts';
import { safeRoute } from '../discovery/safe-route.ts';
import { CAPTURE_SESSION_STARTED, resolveActorEnv, scrubSecrets, scrubSecretsDeep, type ResolvedActorEnv } from '../orchestrator/actor-env.ts';
import {
  CAPTURE_WORKER_FILES,
  createSessionDir,
  resolveCaptureActor,
  runSignedInWorker,
  type CaptureActor,
} from '../orchestrator/capture-session.ts';
import { runGuestWorker } from '../orchestrator/guest-worker.ts';
import { collectCaseItems } from '../orchestrator/mapping.ts';
import { listProjectSpecs, type ProjectSpec } from '../orchestrator/project-runner.ts';
import { listRegularFiles, readJsonFile, resolveRegularFile } from '../orchestrator/safe-fs.ts';
import { assertTargetEgress, startTargetProxy, type ActiveTargetProxy } from '../orchestrator/target-egress.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from '../profile.ts';
import { openInputsTarget } from '../requirements-intake.ts';
import type { AreaCasesOutput } from '../schemas.ts';
import { resolveVisualReportOutPath, resolveVisualWebUrl, validateRoute, writeVisualReportCopy } from '../visual-check.ts';
import { cleanPageText } from '../visual-page-text.ts';
import { analyzeTrace } from './analyze.ts';
import { attributeSpec } from './attribute.ts';
import type { RouteRunInput } from './profile-worker.ts';
import { millis, readRouteRun, readSpecRun, traceRequests } from './redact-trace.ts';
import type { SpecRunLine } from './spec-reporter.ts';
import { assertPerfDir, PERF_DIR, writePerfProfile, type PerfFiles } from './store.ts';
import {
  LINE_PREFIX_ENV,
  PERF_LIMITS,
  PerfProfileError,
  SPEC_DURATION_MS,
  UNATTRIBUTED,
  type PerfProfile,
  type PerfTrace,
  type RawSpecRun,
} from './types.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTE_WORKER = path.join(HERE, 'profile-worker.ts');
const SPEC_ATTACH = path.join(HERE, 'spec-attach.ts');
const SPEC_REPORTER = path.join(HERE, 'spec-reporter.ts');
/** Repository files the jailed side imports, beside those of a signed-in capture. */
const JAILED_FILES = [
  path.join(HERE, 'recorder.ts'),
  path.join(HERE, 'types.ts'),
  path.join(ROOT, 'v2', 'discovery', 'routes.ts'),
];
const REQUEST_GUARD = path.join(ROOT, 'v2', 'discovery', 'request-guard.ts');
/** Playwright compiles the reporter itself and reads the settings next to it. */
const TSCONFIG = path.join(ROOT, 'v2', 'tsconfig.json');

/** Time around the visits: browser start, sign-in, the last look at the session. */
const GUEST_OVERHEAD_MS = 45_000;
const SIGNED_IN_OVERHEAD_MS = 150_000;
const OBSERVE_MS = { min: 1_000, max: 5_000 };
const MAX_ERROR_CHARS = 800;
const CASE_ID_RE = /^[a-z][a-z0-9-]*-\d{3}$/;

function fail(message: string): never {
  throw new PerfProfileError(message);
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export type PerfProfileOptions = {
  workspaceDir: string;
  /** At most one of `caseId`, `spec` and `routes`; without any, the routes of the profile are opened. */
  caseId?: string;
  spec?: string;
  routes?: string[];
  webUrl?: string;
  apiUrl?: string;
  actor?: string;
  maxRoutes?: number;
  maxDurationMs?: number;
  largePayloadBytes?: number;
  allowRemoteTarget?: boolean;
  /** Also write the Markdown to this file, outside the repository, the workspace and its control folder. */
  out?: string;
  env?: NodeJS.ProcessEnv;
  /** Parent of the private folder of the run; defaults to the system's temporary folder. */
  tmpRoot?: string;
  now?: string;
};

export type PerfProfileResult = {
  version: 1;
  observed_only: true;
  /** Names in the control folder. */
  files: PerfFiles;
  profile: PerfProfile;
};

type Run = {
  opts: PerfProfileOptions;
  env: NodeJS.ProcessEnv;
  workspaceDir: string;
  controlDir: string;
  profile: TargetProfile;
  webUrl: string;
  apiUrl?: string;
  resourceOrigins: string[];
};

type Captured = Omit<PerfTrace, 'version' | 'kind' | 'observed_only' | 'web_url' | 'api_url' | 'captured_at'>;

// ---------------------------------------------------------------- options and target

function limit(given: number | undefined, name: keyof typeof PERF_LIMITS, flag: string, fallback: number): number {
  const { min, max } = PERF_LIMITS[name];
  const value = given ?? fallback;
  if (!Number.isInteger(value) || value < min || value > max) fail(`${flag} must be a whole number from ${min} to ${max}`);
  return value;
}

/** The base URL of the API; `assertTargetEgress` decides whether its host may be reached. */
export function apiAddress(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail(`${label} is not a valid URL`);
  }
  if (url.username || url.password || url.search || url.hash) fail(`${label} must not carry credentials, a query or a fragment`);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Resolve the target from the workspace's profile, fail-closed, before anything runs. */
function resolveRun(opts: PerfProfileOptions): Run {
  const env = opts.env ?? process.env;
  const { wsAbs, ctrlDir, controlExists } = openInputsTarget(opts.workspaceDir);
  if (!controlExists) fail('the workspace has no control folder; create it with init first');
  assertPerfDir(ctrlDir);
  const profile = loadEffectiveProfile(ctrlDir) ?? loadBuiltinTokenMartProfile();
  if (!profile.surfaces.web.enabled) fail(`the web surface is disabled in target profile "${profile.project}", so there is no page to watch`);
  const allowRemoteTarget = opts.allowRemoteTarget === true;
  const webUrl = resolveVisualWebUrl(opts.webUrl, env, { allowRemote: allowRemoteTarget, fallback: profile.surfaces.web.base_url });
  if (opts.apiUrl !== undefined && !profile.surfaces.api.enabled) fail(`--api-url needs the API surface, which target profile "${profile.project}" disables`);
  const apiUrl = profile.surfaces.api.enabled
    ? apiAddress(opts.apiUrl ?? (env.API_URL?.trim() || profile.surfaces.api.base_url), opts.apiUrl === undefined ? 'API_URL' : '--api-url')
    : undefined;
  const target = { webUrl, ...(apiUrl === undefined ? {} : { apiUrl }) };
  const plan = assertTargetEgress(profile, { allowRemoteTarget, ...target });
  return { opts, env, workspaceDir: wsAbs, controlDir: ctrlDir, profile, ...target, resourceOrigins: readableOrigins(plan, apiUrl) };
}

/** Run `work` with the egress proxy of a remote target; a loopback target has none. */
async function withProxy<T>(run: Run, work: (proxy: ActiveTargetProxy | null) => Promise<T>): Promise<T> {
  const proxy = await startTargetProxy(run.profile, {
    allowRemoteTarget: run.opts.allowRemoteTarget === true,
    webUrl: run.webUrl,
    ...(run.apiUrl === undefined ? {} : { apiUrl: run.apiUrl }),
    job: 'perf-profile',
    auditLog: path.join(run.controlDir, 'egress.jsonl'),
  });
  try {
    return await work(proxy);
  } finally {
    await proxy?.close().catch(() => {});
  }
}

const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ---------------------------------------------------------------- standalone: a list of routes

type PlannedRoute = { address: string; route: string };

/** The routes to open: those that were asked for, or those of the profile that can be opened. */
function plannedRoutes(run: Run, signedIn: boolean, warnings: string[]): PlannedRoute[] {
  const { opts, profile } = run;
  const asked = opts.routes !== undefined && opts.routes.length > 0;
  const base = new URL(run.webUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const planned = new Map<string, PlannedRoute>();
  const skipped: string[] = [];
  for (const raw of asked ? opts.routes! : (profile.target.routes ?? ['/'])) {
    const url = new URL(`${base.origin}${basePath}${validateRoute(raw, '--route')}`);
    const key = routeKey(url, basePath);
    if (key === null || url.origin !== base.origin) fail('--route must stay below the base path of the application');
    const route = safeRoute(key);
    const denied = deniedAddress(url, basePath);
    // The sign-in screen shows a signed-in user nothing, or ends the proof of the session.
    const isLogin = signedIn && profile.auth !== undefined && route === safeRoute(profile.auth.login_path);
    if (denied !== null || isLogin) {
      const reason = isLogin ? 'it is the sign-in screen' : 'its address names an action, for example a sign-out';
      if (asked) fail(`--route ${route} is refused: ${reason}`);
      skipped.push(route);
      continue;
    }
    const address = navigationAddress(url).slice(base.origin.length + basePath.length);
    if (!planned.has(address)) planned.set(address, { address, route });
  }
  if (skipped.length > 0) warnings.push(`routes of the profile that were not opened, because they are the sign-in screen or name an action: ${skipped.join(', ')}`);
  const routes = [...planned.values()];
  if (routes.length === 0) fail('the target profile names no route that can be opened; name one with --route');
  const maxRoutes = limit(opts.maxRoutes, 'maxRoutes', '--max-routes', PERF_LIMITS.maxRoutes.default);
  if (routes.length > maxRoutes) fail(`${routes.length} routes are more than --max-routes allows (${maxRoutes}); name fewer with --route or raise it`);
  return routes;
}

async function captureRoutes(run: Run): Promise<Captured> {
  const { opts, profile } = run;
  const warnings: string[] = [];
  const maxDurationMs = limit(opts.maxDurationMs, 'maxDurationMs', '--max-duration-ms', PERF_LIMITS.maxDurationMs.default);
  const planned = plannedRoutes(run, opts.actor !== undefined, warnings);
  const actor: CaptureActor | undefined = opts.actor === undefined ? undefined : resolveCaptureActor(profile, opts.actor, run.env);
  const input: RouteRunInput = {
    web_url: run.webUrl,
    routes: planned.map(({ address }) => address),
    resource_origins: run.resourceOrigins,
    max_duration_ms: maxDurationMs,
    observe_ms: Math.min(OBSERVE_MS.max, Math.max(OBSERVE_MS.min, Math.floor(maxDurationMs / planned.length / 2))),
  };
  const raw = await withProxy(run, (proxy) => {
    const job = {
      profile,
      worker: ROUTE_WORKER,
      extraRead: [...JAILED_FILES, REQUEST_GUARD],
      workerEnv: { PERF_ROUTES_INPUT: JSON.stringify(input) },
      workspaceDir: run.workspaceDir,
      controlDir: run.controlDir,
      webUrl: run.webUrl,
      ...(run.apiUrl === undefined ? {} : { apiUrl: run.apiUrl }),
      proxy,
      ...(opts.tmpRoot === undefined ? {} : { tmpRoot: opts.tmpRoot }),
    };
    return actor === undefined
      ? runGuestWorker({ ...job, what: 'profile', timeoutMs: maxDurationMs + GUEST_OVERHEAD_MS })
      : runSignedInWorker({ ...job, actor, timeoutMs: maxDurationMs + SIGNED_IN_OVERHEAD_MS });
  });
  const result = readRouteRun(raw, planned.length);
  if (!result.visits.some((visit) => visit.outcome === 'page')) {
    fail(result.time_limit_reached
      ? 'the time limit was reached before a route was shown; raise --max-duration-ms'
      : `no route of ${run.webUrl} answered with a readable page`);
  }
  const visits = result.visits.map(({ visit, started_at, ended_at, ...shown }) => ({
    visit, route: planned[visit - 1]!.route, ...shown, duration_ms: millis(ended_at - started_at),
  }));
  const routesOf = (picked: typeof visits): string => picked.map((visit) => visit.route).join(', ');
  const [failed, left] = [visits.filter((visit) => visit.outcome === 'failed'), visits.filter((visit) => visit.outcome === 'left_app')];
  if (failed.length > 0) warnings.push(`routes without a readable page: ${routesOf(failed)}`);
  if (left.length > 0) warnings.push(`routes that led out of the application or to an address that is not opened: ${routesOf(left)}`);
  if (result.time_limit_reached) {
    const missing = planned.slice(visits.length).map(({ route }) => route);
    warnings.push(`the time limit was reached${missing.length > 0 ? ` before these routes were opened: ${missing.join(', ')}` : ' during the last route'}`);
  }
  if (result.omitted > 0) warnings.push(`${result.omitted} further call(s) were not recorded`);
  return {
    journey: `routes-${actor === undefined ? 'guest' : slug(actor.name)}`,
    mode: 'standalone',
    actor: actor?.name ?? 'guest',
    spec: null,
    visits,
    duration_ms: millis(result.ended_at - result.started_at),
    complete: !result.time_limit_reached && result.omitted === 0,
    omitted_requests: result.omitted,
    checks: [],
    requests: traceRequests(result.requests, {
      startedAt: result.started_at,
      webUrl: run.webUrl,
      apiUrl: run.apiUrl ?? null,
      routeOf: (request) => request.page_route ?? planned[request.visit - 1]!.route,
      stepOf: (request) => request.visit,
      attributionOf: () => UNATTRIBUTED,
    }),
    warnings,
  };
}

// ---------------------------------------------------------------- spec-attached

function selectSpec(run: Run): { spec: ProjectSpec; journey: string } {
  const { opts, workspaceDir } = run;
  const specs = listProjectSpecs(workspaceDir);
  const wanted = opts.spec?.replace(/^\.\//, '');
  const found = wanted === undefined ? specs.filter((spec) => spec.caseId === opts.caseId) : specs.filter((spec) => spec.relative === wanted);
  if (found.length === 0) {
    fail(wanted === undefined
      ? `no spec of the workspace has the case id ${JSON.stringify(opts.caseId!.slice(0, 80))} in its header`
      : '--spec must be the workspace path of a *.spec.ts file below e2e/web, for example e2e/web/orders-001.spec.ts');
  }
  if (found.length > 1) fail(`${found.length} specs have the case id "${opts.caseId}"; name one with --spec: ${found.map((spec) => spec.relative).join(', ')}`);
  const [spec] = found as [ProjectSpec];
  if (!CASE_ID_RE.test(spec.caseId)) fail(`${spec.relative} has no "// case: <case id>" header, so its checks belong to no case`);
  const alone = specs.filter((other) => other.caseId === spec.caseId).length === 1;
  return { spec, journey: `spec-${alone ? spec.caseId : slug(spec.relative.replace(/^e2e\/web\//, '').replace(/\.spec\.ts$/, ''))}` };
}

/** The check items of a case; null when the workspace has no such case. */
function itemsOfCase(workspaceDir: string, caseId: string): Set<string> | null {
  for (const { name } of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const area = readJsonFile<Partial<AreaCasesOutput>>(workspaceDir, `work/cases/${name}`);
    const found = Array.isArray(area?.cases) ? area.cases.find((item) => item?.id === caseId) : undefined;
    if (found) return new Set(Array.isArray(found.steps) ? collectCaseItems(found).map((item) => item.id) : []);
  }
  return null;
}

/** The accounts a spec may use: all of the profile, as in an ordinary run, or only the named one. */
function specActor(run: Run): { label: string } & ResolvedActorEnv {
  const { profile, opts } = run;
  if (opts.actor === undefined) {
    const all = resolveActorEnv(profile, run.env);
    return { label: all.secrets.length === 0 ? 'guest' : 'as-the-spec-signs-in', ...all };
  }
  if (!Object.hasOwn(profile.actors, opts.actor)) fail(`unknown actor ${JSON.stringify(opts.actor.slice(0, 40))}`);
  const { user_env: userEnv, secret_env: secretEnv } = profile.actors[opts.actor];
  for (const name of [userEnv, secretEnv]) {
    if (name === undefined) fail(`actor "${opts.actor}" has no user_env and secret_env, so it cannot sign in`);
    if (!run.env[name]?.trim()) fail(`actor "${opts.actor}" cannot sign in: environment variable ${name} is not set`);
  }
  return { label: opts.actor, ...resolveActorEnv({ ...profile, actors: { [opts.actor]: profile.actors[opts.actor] } }, run.env) };
}

/** Run the spec with the recorder beside it and return the checked result. */
async function runSpec(run: Run, spec: ProjectSpec, actor: ResolvedActorEnv, timeoutMs: number): Promise<RawSpecRun> {
  const { workspaceDir, controlDir, profile } = run;
  const config = ['e2e/web/playwright.config.mjs', 'e2e/web/playwright.config.ts'].find((name) => resolveRegularFile(workspaceDir, name));
  if (config === undefined) fail('the workspace has no regular e2e/web/playwright.config.mjs or .ts');
  const prefix = `qa-perf-${crypto.randomBytes(16).toString('hex')} `;
  const dir = createSessionDir(run.opts.tmpRoot ?? os.tmpdir(), [workspaceDir, controlDir]);
  // Never created and not writable in the jail: whatever goes there (a trace, a video, a download) holds page data.
  const output = path.join(dir, 'output');
  try {
    return await withProxy(run, async (proxy) => {
      const secrets = [...actor.secrets, ...(proxy ? [proxy.authToken] : [])];
      const res = await runnerCommand(
        workspaceDir,
        [
          '--import', pathToFileURL(SPEC_ATTACH).href,
          path.join(workspaceDir, 'node_modules', '@playwright', 'test', 'cli.js'),
          'test', path.join(workspaceDir, spec.relative),
          '--config', path.join(workspaceDir, config),
          `--reporter=${SPEC_REPORTER}`,
          // One run in one worker, and no trace archive: it would hold headers and bodies.
          '--workers=1', '--retries=0', '--repeat-each=1', '--trace=off',
          '--output', output,
        ],
        {
          ...actor.env,
          ...(proxy?.env ?? {}),
          WEB_URL: run.webUrl,
          ...(run.apiUrl === undefined ? {} : { API_URL: run.apiUrl }),
          PW_OUTPUT_DIR: output,
          PLAYWRIGHT_LAST_RUN_OUTPUT_FILE: '/dev/null',
          // A failed test looks for nothing to write about its page.
          PLAYWRIGHT_NO_COPY_PROMPT: '1',
          [LINE_PREFIX_ENV]: prefix,
        },
        {
          controlDir,
          profile,
          extraRead: [SPEC_ATTACH, SPEC_REPORTER, TSCONFIG, ...JAILED_FILES, ...CAPTURE_WORKER_FILES],
          readOnlyWorkspace: true,
          ...(run.opts.tmpRoot === undefined ? {} : { tmpRoot: run.opts.tmpRoot }),
          timeoutMs,
          // Replaced below, after the line was read: a replacement inside JSON could break it.
          actorSecrets: [],
          ...(run.apiUrl === undefined ? { omitEnv: ['API_URL'] } : {}),
        },
      );
      if (res.timedOut) fail(`the spec did not end within ${timeoutMs} ms; raise --max-duration-ms`);
      const clean = (text: string): string => cleanPageText(scrubSecrets(text, secrets));
      let line: SpecRunLine | undefined;
      try {
        line = JSON.parse(res.stdout.split('\n').findLast((candidate) => candidate.startsWith(prefix))?.slice(prefix.length) ?? '') as SpecRunLine;
      } catch {
        fail(res.stdout.includes(CAPTURE_SESSION_STARTED)
          ? `Playwright ended without a result (exit ${res.status ?? 'unknown'}); its output is withheld because it may hold session data`
          : `Playwright did not start the spec: ${clean(res.stderr || res.stdout || 'no output').slice(0, MAX_ERROR_CHARS)}`);
      }
      const values = line.session_values;
      if (!Array.isArray(values) || !values.every((value) => typeof value === 'string')) fail('malformed capture result: it has no session values');
      const result = readSpecRun(scrubSecretsDeep(line.value, [...secrets, ...values]));
      if (result.tests.length === 0 && line.load_error) fail(`no test of ${spec.relative} ran: ${clean(String(line.load_error)).slice(0, MAX_ERROR_CHARS)}`);
      return result;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Why a finished run of a spec is no profile; null when it is one. */
function unusable(result: RawSpecRun, spec: ProjectSpec): string | null {
  if (result.projects > 1) return `the Playwright config runs ${spec.relative} in ${result.projects} browser projects; a profile needs exactly one`;
  if (result.tests.every((status) => status === 'skipped')) return `no test of ${spec.relative} ran; run it in the ordinary way to see why`;
  if (result.write_refused) {
    return `${spec.relative} writes a file (a trace, a video, an archive, a storage state or a download); a profile run may not, because it could hold session data`;
  }
  if (result.contexts_opened === 0) return `${spec.relative} opened no Chromium page, so there is no network to watch`;
  if (result.contexts_unreadable > 0) {
    return 'the cookies and the storage of a page could not be read (a window that closes itself takes them with it), so its calls could not be cleaned and nothing was saved';
  }
  if (result.contexts_recorded === 0) return `the browser of ${spec.relative} ended before its calls could be read`;
  return result.requests.length === 0 ? `${spec.relative} made no network call` : null;
}

async function captureSpec(run: Run): Promise<Captured> {
  const { opts, workspaceDir, profile } = run;
  if (profile.project === 'tokenmart') fail('--case and --spec need a project workspace (init --project); a bench workspace can be profiled with --route');
  if (opts.maxRoutes !== undefined) fail('--max-routes belongs to --route and cannot be combined with --case or --spec');
  const timeoutMs = limit(opts.maxDurationMs, 'maxDurationMs', '--max-duration-ms', SPEC_DURATION_MS);
  const { spec, journey } = selectSpec(run);
  const problems = projectSpecPreflightProblems(workspaceDir, spec.relative, profile);
  if (problems.length > 0) fail(`spec refused before execution: ${problems.join('; ')}`);
  const actor = specActor(run);
  const result = await runSpec(run, spec, actor, timeoutMs);
  const reason = unusable(result, spec);
  if (reason !== null) fail(reason);

  const items = itemsOfCase(workspaceDir, spec.caseId);
  const isItem = (id: string): boolean => id.startsWith(`${spec.caseId}.`) && (items === null || items.has(id));
  const { checks, attributionOf, stepOf } = attributeSpec(result.marks, isItem);
  const passed = result.tests.every((status) => status === 'passed' || status === 'skipped');
  const lost = result.contexts_opened - result.contexts_recorded;
  const named = new Set(result.marks.flatMap((mark) => mark.item_ids));
  const unknown = [...named].filter((id) => !isItem(id)).length;
  const warnings = [
    ...(passed ? [] : ['the spec did not pass, so the journey may have ended early']),
    ...(checks.length === 0 ? ['no check of the spec names a check item of its case, so no call has one'] : []),
    ...(unknown > 0 ? [`${unknown} check item id(s) in the spec are no item of case ${spec.caseId} and were not used`] : []),
    ...(lost > 0 ? [`${lost} browser context(s) ended before their calls could be read`] : []),
    ...(result.omitted > 0 ? [`${result.omitted} further call(s) were not recorded`] : []),
  ];
  const relative = (time: number): number => millis(time - result.started_at);
  return {
    journey: `${journey}${opts.actor === undefined ? '' : `-as-${slug(opts.actor)}`}`,
    mode: 'spec-attached',
    actor: actor.label,
    spec: { path: spec.relative, case_id: spec.caseId, outcome: passed ? 'passed' : 'not_passed' },
    visits: [],
    duration_ms: relative(result.ended_at),
    complete: passed && lost === 0 && result.omitted === 0,
    omitted_requests: result.omitted,
    checks: checks.map((check) => ({
      item_id: check.item_id, kind: check.kind, window_start_ms: relative(check.from), start_ms: relative(check.started_at), end_ms: relative(check.ended_at),
    })),
    requests: traceRequests(result.requests, {
      startedAt: result.started_at,
      webUrl: run.webUrl,
      apiUrl: run.apiUrl ?? null,
      routeOf: (request) => request.page_route,
      stepOf: (request) => stepOf(request.started_at),
      attributionOf: (request) => attributionOf(request.started_at),
    }),
    warnings,
  };
}

// ---------------------------------------------------------------- the command

/** Profile one journey and save it. Everything that can be refused is refused before a browser starts. */
export async function perfProfile(opts: PerfProfileOptions): Promise<PerfProfileResult> {
  try {
    const modes = [opts.caseId !== undefined, opts.spec !== undefined, (opts.routes ?? []).length > 0].filter(Boolean).length;
    if (modes > 1) fail('--case, --spec and --route cannot be combined: a profile covers one spec or one list of routes');
    const largePayloadBytes = limit(opts.largePayloadBytes, 'largePayloadBytes', '--large-payload-bytes', PERF_LIMITS.largePayloadBytes.default);
    const run = resolveRun(opts);
    const outTarget = opts.out === undefined ? undefined : resolveVisualReportOutPath(opts.out, run.workspaceDir, {
      hint: `the profile is always saved in ${path.join(run.controlDir, PERF_DIR)}/`, controlDir: run.controlDir,
    });
    const captured = await (opts.caseId !== undefined || opts.spec !== undefined ? captureSpec(run) : captureRoutes(run));
    const trace: PerfTrace = {
      version: 1,
      kind: 'perf-trace',
      observed_only: true,
      web_url: run.webUrl,
      api_url: run.apiUrl ?? null,
      captured_at: opts.now ?? new Date().toISOString(),
      ...captured,
    };
    const profile = analyzeTrace(trace, { large_payload_bytes: largePayloadBytes });
    const { files, markdown } = writePerfProfile(run.controlDir, trace, profile);
    if (outTarget !== undefined) writeVisualReportCopy(outTarget, markdown);
    return { version: 1, observed_only: true, files, profile };
  } catch (error) {
    if (error instanceof PerfProfileError) throw error;
    fail(errorMessage(error));
  }
}
