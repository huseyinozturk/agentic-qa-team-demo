// From what a jailed process printed to a trace that is safe to save (real,
// Phase 4a of docs/adr/startup-onboarding-roadmap.md).
//
// The jail side has replaced every session value it knows, and the host has done
// so once more with those values and the actor's credentials. This module is the
// last gate before a file, and it trusts neither: it accepts only the exact
// structure and bounded values, and cleans every text the application chose. A
// path loses each part that looks like a token (v2/visual-page-text.ts); a name
// that looks like one is withheld whole.
//
// Pure.
import { looksLikeToken, readsAsWords, routeTemplate } from '../discovery/routes.ts';
import { safeRoute } from '../discovery/safe-route.ts';
import { prototypeKeyPath } from '../owner-answers.ts';
import { safePagePath, safePageText } from '../visual-page-text.ts';
import {
  MAX_MARKS,
  MAX_REQUESTS,
  PerfProfileError,
  RAW_OUTCOMES,
  type Attribution,
  type RawMark,
  type RawRequest,
  type RawRouteRun,
  type RawSpecRun,
  type RawVisit,
  type StatusClass,
  type TraceRequest,
} from './types.ts';

const VISIT_OUTCOMES = ['page', 'not_html', 'left_app', 'failed'];
const TEST_STATUSES = ['passed', 'failed', 'timedOut', 'skipped', 'interrupted'];
const MAX_ADDRESS = 10_000;
const MAX_NAMES = 50;
const MAX_COUNT = 1_000_000_000_000;
export const WITHHELD = '[withheld]';

function fail(message: string): never {
  throw new PerfProfileError(`malformed capture result: ${message}`);
}

type Fields = Record<string, unknown>;

/** An object with exactly these keys. */
function object<T>(value: unknown, keys: ReadonlyArray<keyof T & string>, where: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${where} is no object`);
  if (Object.keys(value).some((key) => !(keys as readonly string[]).includes(key))) fail(`${where} has an unknown field`);
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  if (missing !== undefined) fail(`${where} has no ${missing}`);
  return value as Fields;
}

function list(value: unknown, max: number, where: string): unknown[] {
  if (!Array.isArray(value) || value.length > max) fail(`${where} is no list of at most ${max} entries`);
  return value;
}

function text(value: unknown, max: number, where: string): string {
  if (typeof value !== 'string' || value.length > max) fail(`${where} is no text of at most ${max} characters`);
  return value;
}

function word(value: unknown, pattern: RegExp, where: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) fail(`${where} has an unexpected value`);
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
  if (!(allowed as readonly unknown[]).includes(value)) fail(`${where} has an unexpected value`);
  return value as T;
}

function number(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_COUNT * 10) fail(`${where} is no number`);
  return value;
}

function count(value: unknown, where: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_COUNT) fail(`${where} is no count`);
  return value as number;
}

function flag(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') fail(`${where} is not true or false`);
  return value;
}

function optional<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null ? null : read(value);
}

function status(value: unknown, where: string): number | null {
  return optional(value, (given) => {
    // 0 is how a browser reports an answer it did not let the page see.
    if (given !== 0 && (!Number.isInteger(given) || (given as number) < 100 || (given as number) > 599)) fail(`${where} is no HTTP status`);
    return given as number;
  });
}

function route(value: unknown, where: string): string {
  const raw = text(value, MAX_ADDRESS, where);
  if (!raw.startsWith('/')) fail(`${where} is no route`);
  return safeRoute(raw);
}

/** A name an address or a header uses, or a marker when it could be a value: `?eyJhbGciOi...` is a name too. */
function safeName(value: unknown, where: string): string {
  const raw = text(value, MAX_ADDRESS, where);
  // Part by part: `address_line_1` and `x-b3-traceid` are names.
  const holdsToken = raw.split(/[^A-Za-z0-9]+/).some((part) => looksLikeToken(part) && !readsAsWords(part.replace(/\d+$/, '')));
  return /^[A-Za-z_$][\w.\-[\]$:]{0,59}$/.test(raw) && !holdsToken && safePageText(raw) === raw ? raw : WITHHELD;
}

function names(value: unknown, where: string): string[] {
  return [...new Set(list(value, MAX_NAMES, where).map((name) => safeName(name, where)))].sort();
}

/** `application/json; charset=utf-8` is `application/json`; anything unusual is not repeated. */
function contentType(value: unknown, where: string): string | null {
  return optional(value, (given) => {
    const essence = text(given, MAX_ADDRESS, where).split(';')[0]!.trim().toLowerCase();
    return /^[a-z]{1,20}\/[a-z0-9.+-]{1,80}$/.test(essence) && safePageText(essence) === essence ? essence : WITHHELD;
  });
}

// For read-trace.ts, which reads a saved trace back by the same rules.
export { contentType, count, flag, list, number, object, oneOf, optional, safeName, status, text, word };

const REQUEST_KEYS: ReadonlyArray<keyof RawRequest> = [
  'method', 'origin', 'path', 'query_params', 'resource', 'resource_type', 'navigation', 'page_route', 'visit', 'outcome', 'status', 'started_at',
  'ended_at', 'request_content_type', 'response_content_type', 'request_body_bytes', 'response_body_bytes', 'transfer_bytes',
  'request_header_names', 'redirected',
];

/** One call, checked. Only `origin` and `path` are still as the application chose them; `traceRequests` cleans them. */
function readRequest(raw: unknown, where: string): RawRequest {
  const item = object<RawRequest>(raw, REQUEST_KEYS, where);
  const method = text(item.method, MAX_ADDRESS, where);
  return {
    method: /^[A-Z]{1,20}$/.test(method) ? method : 'OTHER',
    origin: text(item.origin, MAX_ADDRESS, where),
    path: text(item.path, MAX_ADDRESS, where),
    query_params: names(item.query_params, `${where}.query_params`),
    resource: count(item.resource, `${where}.resource`),
    resource_type: word(item.resource_type, /^[a-z]{2,30}$/, `${where}.resource_type`),
    navigation: flag(item.navigation, `${where}.navigation`),
    page_route: optional(item.page_route, (given) => route(given, `${where}.page_route`)),
    visit: count(item.visit, `${where}.visit`),
    outcome: oneOf(item.outcome, RAW_OUTCOMES, `${where}.outcome`),
    status: status(item.status, `${where}.status`),
    started_at: number(item.started_at, `${where}.started_at`),
    ended_at: optional(item.ended_at, (given) => number(given, `${where}.ended_at`)),
    request_content_type: contentType(item.request_content_type, `${where}.request_content_type`),
    response_content_type: contentType(item.response_content_type, `${where}.response_content_type`),
    request_body_bytes: count(item.request_body_bytes, `${where}.request_body_bytes`),
    response_body_bytes: optional(item.response_body_bytes, (given) => count(given, `${where}.response_body_bytes`)),
    transfer_bytes: optional(item.transfer_bytes, (given) => count(given, `${where}.transfer_bytes`)),
    request_header_names: names(item.request_header_names, `${where}.request_header_names`),
    redirected: flag(item.redirected, `${where}.redirected`),
  };
}

function readRequests(value: unknown): RawRequest[] {
  return list(value, MAX_REQUESTS, 'requests')
    .map((item, index) => readRequest(item, `requests[${index}]`))
    .sort((a, b) => a.started_at - b.started_at);
}

function assertNoPrototypeKey(raw: unknown): void {
  if (prototypeKeyPath(raw)) fail('it contains a prototype key');
}

export function readRouteRun(raw: unknown, routes: number): RawRouteRun {
  assertNoPrototypeKey(raw);
  const run = object<RawRouteRun>(raw, ['started_at', 'ended_at', 'visits', 'requests', 'omitted', 'time_limit_reached'], 'result');
  const visits = list(run.visits, routes, 'visits').map((entry, index): RawVisit => {
    const where = `visits[${index}]`;
    const visit = object<RawVisit>(entry, ['visit', 'outcome', 'status', 'shown_route', 'tried_to_leave', 'started_at', 'ended_at'], where);
    if (visit.visit !== index + 1) fail(`${where} is out of order`);
    return {
      visit: index + 1,
      outcome: oneOf(visit.outcome, VISIT_OUTCOMES, `${where}.outcome`) as RawVisit['outcome'],
      status: status(visit.status, `${where}.status`),
      shown_route: optional(visit.shown_route, (given) => route(given, `${where}.shown_route`)),
      tried_to_leave: flag(visit.tried_to_leave, `${where}.tried_to_leave`),
      started_at: number(visit.started_at, `${where}.started_at`),
      ended_at: number(visit.ended_at, `${where}.ended_at`),
    };
  });
  const requests = readRequests(run.requests);
  if (requests.some((request) => request.visit < 1 || request.visit > visits.length)) fail('a request belongs to no visit');
  return {
    started_at: number(run.started_at, 'started_at'),
    ended_at: number(run.ended_at, 'ended_at'),
    visits,
    requests,
    omitted: count(run.omitted, 'omitted'),
    time_limit_reached: flag(run.time_limit_reached, 'time_limit_reached'),
  };
}

export function readSpecRun(raw: unknown): RawSpecRun {
  assertNoPrototypeKey(raw);
  const run = object<RawSpecRun>(raw, [
    'started_at', 'ended_at', 'tests', 'projects', 'contexts_opened', 'contexts_recorded', 'contexts_unreadable', 'write_refused', 'marks', 'requests', 'omitted',
  ], 'result');
  const marks: RawMark[] = [];
  for (const [index, entry] of list(run.marks, MAX_MARKS, 'marks').entries()) {
    const where = `marks[${index}]`;
    const mark = object<RawMark>(entry, ['kind', 'test', 'item_ids', 'inside', 'started_at', 'ended_at'], where);
    const inside = optional(mark.inside, (given) => count(given, `${where}.inside`));
    if (inside !== null && marks[inside]?.kind !== 'step') fail(`${where}.inside names no step`);
    marks.push({
      kind: oneOf(mark.kind, ['action', 'expect', 'step'], `${where}.kind`),
      test: count(mark.test, `${where}.test`),
      // An id that is no item of the case is dropped later, so a scrubbed one may stay here.
      item_ids: list(mark.item_ids, 20, `${where}.item_ids`).map((id) => text(id, 1_000, `${where}.item_ids`)),
      inside,
      started_at: number(mark.started_at, `${where}.started_at`),
      ended_at: number(mark.ended_at, `${where}.ended_at`),
    });
  }
  return {
    started_at: number(run.started_at, 'started_at'),
    ended_at: number(run.ended_at, 'ended_at'),
    tests: list(run.tests, 10_000, 'tests').map((entry) => oneOf(entry, TEST_STATUSES, 'tests')),
    projects: count(run.projects, 'projects'),
    contexts_opened: count(run.contexts_opened, 'contexts_opened'),
    contexts_recorded: count(run.contexts_recorded, 'contexts_recorded'),
    contexts_unreadable: count(run.contexts_unreadable, 'contexts_unreadable'),
    write_refused: flag(run.write_refused, 'write_refused'),
    marks,
    requests: readRequests(run.requests),
    omitted: count(run.omitted, 'omitted'),
  };
}

/** Milliseconds with one decimal, never negative. */
export function millis(value: number): number {
  return Math.max(0, Math.round(value * 10) / 10);
}

type Surface = { origin: string; basePath: string };

function surfaceOf(url: string): Surface {
  const { origin, pathname } = new URL(url);
  return { origin, basePath: pathname.replace(/\/+$/, '') };
}

function onSurface(request: RawRequest, { origin, basePath }: Surface): boolean {
  return request.origin === origin && (basePath === '' || request.path === basePath || request.path.startsWith(`${basePath}/`));
}

/** The host of a surface the profile does not name. */
function safeHost(origin: string): string {
  try {
    const { host } = new URL(origin);
    return /^[a-z0-9.\-:[\]]{1,253}$/.test(host) && safePageText(host) === host ? host : WITHHELD;
  } catch {
    return WITHHELD;
  }
}

function statusClass({ outcome, status: answered }: RawRequest): StatusClass {
  if (outcome !== 'answered') return outcome;
  return answered !== null && answered >= 100 ? (`${Math.floor(answered / 100)}xx` as StatusClass) : 'failed';
}

export type TraceContext = {
  startedAt: number;
  webUrl: string;
  apiUrl: string | null;
  routeOf: (request: RawRequest) => string | null;
  stepOf: (request: RawRequest) => number;
  attributionOf: (request: RawRequest) => Attribution;
};

/** The calls as they are saved. The input is in the order of the start times. */
export function traceRequests(requests: readonly RawRequest[], context: TraceContext): TraceRequest[] {
  const web = surfaceOf(context.webUrl);
  const surfaces = [
    { name: 'web' as const, ...web },
    ...(context.apiUrl === null ? [] : [{ name: 'api' as const, ...surfaceOf(context.apiUrl) }]),
  ].sort((a, b) => b.basePath.length - a.basePath.length); // Two surfaces on one origin are told apart by the longer base path.
  return requests.map((request, index) => {
    const surface = surfaces.find((candidate) => onSurface(request, candidate))?.name ?? (request.origin === web.origin ? 'web' : 'other');
    const running = requests.slice(0, index).filter((other) => other.ended_at === null || other.ended_at > request.started_at);
    return {
      seq: index + 1,
      method: request.method,
      surface,
      host: surface === 'other' ? safeHost(request.origin) : null,
      path: safePagePath(request.path),
      path_template: safeRoute(routeTemplate(request.path)),
      query_params: request.query_params,
      resource: request.resource,
      resource_type: request.resource_type,
      navigation: request.navigation,
      route: context.routeOf(request),
      journey_step: context.stepOf(request),
      status: request.status,
      status_class: statusClass(request),
      start_ms: millis(request.started_at - context.startedAt),
      end_ms: request.ended_at === null ? null : millis(request.ended_at - context.startedAt),
      duration_ms: request.ended_at === null ? null : millis(request.ended_at - request.started_at),
      in_flight: running.length,
      request_content_type: request.request_content_type,
      response_content_type: request.response_content_type,
      request_body_bytes: request.request_body_bytes,
      response_body_bytes: request.response_body_bytes,
      transfer_bytes: request.transfer_bytes,
      request_header_names: request.request_header_names,
      redirected: request.redirected,
      observed_only: true,
      ...context.attributionOf(request),
    };
  });
}
