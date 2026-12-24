// A saved trace, read back for the load script compiler (real, Phase 4b of
// docs/adr/startup-onboarding-roadmap.md).
//
// The file was written by redact-trace.ts, but a file can be changed. What is in
// it ends up in a script that sends requests, so it is checked like the output of
// a jailed process: the exact structure, bounded values, and only text that the
// cleaning rules leave as it is. A text that a rule would still change was not
// written by Phase 4a, and the trace is refused whole. No error repeats a value.
import { routeTemplate } from '../discovery/routes.ts';
import { safeRoute } from '../discovery/safe-route.ts';
import { readOptionalRegularFileBytes } from '../orchestrator/safe-fs.ts';
import { parseStrictJson, prototypeKeyPath } from '../owner-answers.ts';
import { MAX_PAGE_TEXT_LENGTH, safePagePath, safePageText } from '../visual-page-text.ts';
import { contentType, count, flag, list, number, object, oneOf, optional, safeName, status, text, WITHHELD, word } from './redact-trace.ts';
import { PERF_DIR, SAVED_JOURNEY_RE, sha256Hex } from './store.ts';
import { MAX_REQUESTS, PerfSynthError, type AttributionBasis, type PerfTrace, type StatusClass, type TraceRequest } from './types.ts';

const MAX_TRACE_BYTES = 32 * 1024 * 1024;
const MAX_NAMES = 50;
const MAX_TEXT = 1_000;
/** A check item id as the case schema has it (v2/schemas.ts). */
const ITEM_ID_RE = /^[a-z][a-z0-9-]*-\d{3}\.\d+\.[a-z]+$/;
const SURFACES = ['web', 'api', 'other'] as const;
const MODES = ['spec-attached', 'standalone'] as const;
const STATUS_CLASSES: readonly StatusClass[] = ['1xx', '2xx', '3xx', '4xx', '5xx', 'failed', 'aborted', 'blocked', 'pending'];
const BASES: readonly AttributionBasis[] = ['step', 'expect', 'before_expect'];

/** What the compiler uses of a trace. The rest is checked for its structure and dropped. */
export type ReplayTrace = Pick<PerfTrace, 'journey' | 'mode' | 'actor' | 'web_url' | 'api_url' | 'complete' | 'requests'>;

const TRACE_KEYS: ReadonlyArray<keyof PerfTrace> = [
  'version', 'kind', 'observed_only', 'journey', 'mode', 'actor', 'web_url', 'api_url', 'spec', 'visits', 'captured_at', 'duration_ms', 'complete',
  'omitted_requests', 'checks', 'requests', 'warnings',
];
const REQUEST_KEYS: ReadonlyArray<keyof TraceRequest> = [
  'seq', 'method', 'surface', 'host', 'path', 'path_template', 'query_params', 'resource', 'resource_type', 'navigation', 'route', 'journey_step', 'status',
  'status_class', 'start_ms', 'end_ms', 'duration_ms', 'in_flight', 'request_content_type', 'response_content_type', 'request_body_bytes',
  'response_body_bytes', 'transfer_bytes', 'request_header_names', 'redirected', 'observed_only', 'attribution', 'item_id', 'attribution_basis',
];

function fail(message: string): never {
  throw new Error(message);
}

// ---------------------------------------------------------------- paths

/** A part of a path the capture replaced, so nobody can send it again as it is. */
export function isHidden(segment: string): boolean {
  return segment.includes('[REDACTED:') || segment.includes(WITHHELD);
}

/** A path that is not known to its end: it was cut, or withheld whole (`/[withheld]`), so its number of segments is unknown too. */
export function isCutPath(path: string): boolean {
  return !path.startsWith('/') || path === `/${WITHHELD}` || (path.length >= MAX_PAGE_TEXT_LENGTH - 1 && path.endsWith('...'));
}

/** The template of a path in the spelling of a trace. What was hidden, and what a script does not show, is a record. */
export function templateOf(path: string): string {
  return safeRoute(routeTemplate(path.split('/').map((segment) => (isHidden(segment) ? ':id' : segment)).join('/')));
}

// ---------------------------------------------------------------- the file

/** A text that is stored exactly as the cleaning leaves it. */
function cleaned(value: unknown, clean: (raw: string) => string | null, where: string): string {
  const given = text(value, MAX_TEXT, where);
  return clean(given) === given ? given : fail(`${where} holds a text that a trace does not hold`);
}

const cleanName = (raw: string): string => (raw === WITHHELD ? raw : safeName(raw, 'name'));
const cleanType = (raw: string): string | null => (raw === WITHHELD ? raw : contentType(raw, 'content type'));

function names(value: unknown, where: string): string[] {
  const read = list(value, MAX_NAMES, where).map((name) => cleaned(name, cleanName, where));
  return new Set(read).size === read.length ? read : fail(`${where} names something twice`);
}

/** The address of a surface: scheme, host and base path without a slash at the end. */
function baseUrl(value: unknown, where: string): string {
  const given = text(value, MAX_TEXT, where);
  const url = URL.canParse(given) ? new URL(given) : fail(`${where} is no address`);
  if (!['http:', 'https:'].includes(url.protocol) || `${url.origin}${url.pathname.replace(/\/+$/, '')}` !== given) fail(`${where} is no address`);
  return given;
}

function readRequest(raw: unknown, index: number, mode: PerfTrace['mode']): TraceRequest {
  const where = `requests[${index}]`;
  const item = object<TraceRequest>(raw, REQUEST_KEYS, where);
  const at = (name: keyof TraceRequest): string => `${where}.${name}`;
  if (item.seq !== index + 1) fail(`${at('seq')} is out of order`);
  if (item.observed_only !== true) fail(`${at('observed_only')} must be true`);
  const surface = oneOf(item.surface, SURFACES, at('surface'));
  const path = cleaned(item.path, safePagePath, at('path'));
  const template = cleaned(item.path_template, safeRoute, at('path_template'));
  if (!isCutPath(path) && templateOf(path) !== template) fail(`${at('path')} and ${at('path_template')} do not agree`);
  const answered = status(item.status, at('status'));
  const statusClass = oneOf(item.status_class, STATUS_CLASSES, at('status_class'));
  if (/^\dxx$/.test(statusClass) && `${Math.floor((answered ?? 0) / 100)}xx` !== statusClass) fail(`${at('status')} and ${at('status_class')} do not agree`);
  const start = number(item.start_ms, at('start_ms'));
  const end = optional(item.end_ms, (given) => number(given, at('end_ms')));
  if (end !== null && end < start) fail(`${at('end_ms')} is before the start`);
  const attributed = oneOf(item.attribution, ['attributed', 'unattributed'], at('attribution')) === 'attributed';
  if (attributed && mode === 'standalone') fail(`${at('item_id')} names a check item, which a list of routes does not have`);
  if (!attributed && (item.item_id !== null || item.attribution_basis !== null)) fail(`${at('attribution')} is unattributed, but it names a check item`);
  return {
    seq: index + 1,
    method: word(item.method, /^[A-Z]{1,20}$/, at('method')),
    surface,
    host: surface === 'other' ? text(item.host, MAX_TEXT, at('host')) : item.host === null ? null : fail(`${at('host')} is set for a known surface`),
    path,
    path_template: template,
    query_params: names(item.query_params, at('query_params')),
    resource: count(item.resource, at('resource')),
    resource_type: word(item.resource_type, /^[a-z]{2,30}$/, at('resource_type')),
    navigation: flag(item.navigation, at('navigation')),
    route: optional(item.route, (given) => cleaned(given, safeRoute, at('route'))),
    journey_step: count(item.journey_step, at('journey_step')),
    status: answered,
    status_class: statusClass,
    start_ms: start,
    end_ms: end,
    duration_ms: optional(item.duration_ms, (given) => number(given, at('duration_ms'))),
    in_flight: count(item.in_flight, at('in_flight')),
    request_content_type: optional(item.request_content_type, (given) => cleaned(given, cleanType, at('request_content_type'))),
    response_content_type: optional(item.response_content_type, (given) => cleaned(given, cleanType, at('response_content_type'))),
    request_body_bytes: count(item.request_body_bytes, at('request_body_bytes')),
    response_body_bytes: optional(item.response_body_bytes, (given) => count(given, at('response_body_bytes'))),
    transfer_bytes: optional(item.transfer_bytes, (given) => count(given, at('transfer_bytes'))),
    request_header_names: names(item.request_header_names, at('request_header_names')),
    redirected: flag(item.redirected, at('redirected')),
    observed_only: true,
    ...(attributed
      ? { attribution: 'attributed', item_id: word(item.item_id, ITEM_ID_RE, at('item_id')), attribution_basis: oneOf(item.attribution_basis, BASES, at('attribution_basis')) }
      : { attribution: 'unattributed', item_id: null, attribution_basis: null }),
  };
}

function readTrace(raw: unknown, journey: string): ReplayTrace {
  if (prototypeKeyPath(raw)) fail('it contains a prototype key');
  const trace = object<PerfTrace>(raw, TRACE_KEYS, 'the file');
  if (trace.kind !== 'perf-trace' || trace.version !== 1 || trace.observed_only !== true) fail('kind, version or observed_only is not that of a trace');
  if (trace.journey !== journey) fail('it belongs to another journey');
  const mode = oneOf(trace.mode, MODES, 'mode');
  if ((mode === 'standalone') !== (trace.spec === null)) fail('mode and spec do not agree');
  for (const name of ['visits', 'checks', 'warnings'] as const) list(trace[name], MAX_REQUESTS * 10, name);
  const complete = flag(trace.complete, 'complete');
  if (complete && count(trace.omitted_requests, 'omitted_requests') > 0) fail('complete and omitted_requests do not agree');
  const requests = list(trace.requests, MAX_REQUESTS, 'requests').map((item, index) => readRequest(item, index, mode));
  const apiUrl = optional(trace.api_url, (given) => baseUrl(given, 'api_url'));
  if (apiUrl === null && requests.some((request) => request.surface === 'api')) fail('it has API calls, but no api_url');
  if (requests.some((request, index) => index > 0 && request.start_ms < requests[index - 1]!.start_ms)) fail('its calls are not in the order of their start times');
  return { journey, mode, actor: cleaned(trace.actor, safePageText, 'actor'), web_url: baseUrl(trace.web_url, 'web_url'), api_url: apiUrl, complete, requests };
}

/** The trace of a journey and the hash of its file. */
export function readSavedTrace(controlDir: string, journey: string): { trace: ReplayTrace; sha256: string } {
  if (typeof journey !== 'string' || !SAVED_JOURNEY_RE.test(journey)) {
    throw new PerfSynthError('--journey must be the name of a saved journey, for example routes-guest or spec-orders-001');
  }
  const file = `${PERF_DIR}/${journey}.trace.json`;
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(controlDir, file, { maxBytes: MAX_TRACE_BYTES });
  } catch (error) {
    throw new PerfSynthError(`the trace is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) throw new PerfSynthError(`the control folder has no ${file}; watch the journey with perf-profile first`);
  try {
    return { trace: readTrace(parseStrictJson(bytes, 'the file'), journey), sha256: sha256Hex(bytes) };
  } catch (error) {
    // The checks are shared with the capture, whose messages name a capture result.
    throw new PerfSynthError(`${file} is no trace of perf-profile (fail-closed): ${(error as Error).message.replace(/^malformed capture result: /, '')}`);
  }
}
