// What a failing draft and the application said to each other, without what they
// said (docs/adr/stage5-packet-decomposition.md, amendment of 28 December 2026).
//
// "Expected 201, received 400" does not tell a draft fix which field was refused.
// So a draft that failed and was never accepted runs once more through a proxy on
// this machine, which notes each call: method, address, status, the names and
// types of the answer, and the fields a refusal names. It keeps no value of the
// application. A fix that saw one could copy it into an expected value, and the
// test would then agree with whatever the application does.
//
// Three rules hold everywhere here:
// - A rerun through this proxy is no check. It gives a trace and whether it
//   passed, and no caller may accept a draft because of it. The runs that decide
//   never go through a proxy.
// - The proxy talks to the pinned targets and to nothing else. It listens on the
//   loopback interface only and refuses a request that names another host.
// - No header is ever kept, so no `Authorization`, `Cookie` or `Set-Cookie`.
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { isLoopbackHost } from '../target-egress.ts';
import { byteLength, byText, hashOf, isPlainObject, safeLine, scrubbed } from './shared.ts';

export const MAX_CAPTURED_BODY_BYTES = 64 * 1024;
export const MAX_RECORDED_CALLS = 60;
export const MAX_DIAGNOSTIC_SUMMARY_BYTES = 2_000;
const UPSTREAM_TIMEOUT_MS = 30_000;
const MAX_SHAPE_DEPTH = 6;
const MAX_SHAPE_KEYS = 60;
const MAX_VALIDATION_FIELDS = 20;

/** Names and types only: `{ user: { id: "string" } }`, `[{ id: "number" }]`, `"null|string"`. */
export type ValueShape = string | ValueShape[] | { [key: string]: ValueShape };

export type DiagnosticCall = {
  /** The order in which the calls started, from 1. A gap is a call that is not listed. */
  index: number;
  method: string;
  /** Records are `{id}`, and a query shows its names only. */
  path: string;
  /** Null when the target gave no answer or the proxy refused the call. */
  status: number | null;
  content_type: string | null;
  response_shape: ValueShape | null;
  error_code: string | null;
  /** What a 4xx says about the input. `field` is null for a message about the whole request. */
  validation_fields: Array<{ field: string | null; message: string | null }>;
  /** A body was longer than the proxy keeps, so its shape or its messages are missing. */
  truncated: boolean;
  /** Why the proxy did not pass the call on, or why no answer came. */
  refused: string | null;
  /**
   * Who sent it: a page of the browser, or the HTTP client of the spec. Left out where
   * nobody can tell, and in a trace from before this field existed.
   */
  client?: CallClient;
};
export type CallClient = 'browser' | 'node';

export type DiagnosticTrace = {
  version: 1;
  untrusted: true;
  calls: DiagnosticCall[];
  /** Every call that was not a style sheet, a script, an image or a font. */
  total_calls: number;
  truncated: boolean;
};

/**
 * The result of a diagnostic rerun. `passed_on_diagnostic_rerun` is a hint about
 * a draft that does not always fail; it never accepts one.
 */
export type DiagnosticRun = { trace: DiagnosticTrace; passed_on_diagnostic_rerun: boolean };

export const diagnosticSha256 = (run: DiagnosticRun): string => hashOf(run);

/** Deeper than any shape of this module, and shallow enough that no damaged file can exhaust the stack. */
const MAX_READ_SHAPE_DEPTH = 16;
const isShape = (value: unknown, depth = 0): value is ValueShape => typeof value === 'string'
  || (depth < MAX_READ_SHAPE_DEPTH && (Array.isArray(value) ? value : isPlainObject(value) ? Object.values(value) : [undefined]).every((part) => isShape(part, depth + 1)));
const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';

function isDiagnosticCall(value: unknown): value is DiagnosticCall {
  if (!isPlainObject(value)) return false;
  const { index, method, path, status, content_type: type, response_shape: shape, error_code: code, validation_fields: fields, truncated, refused, client } = value;
  return Number.isSafeInteger(index) && typeof method === 'string' && typeof path === 'string' && (status === null || Number.isSafeInteger(status))
    && isTextOrNull(type) && (shape === null || isShape(shape)) && isTextOrNull(code) && typeof truncated === 'boolean' && isTextOrNull(refused)
    && (client === undefined || client === 'browser' || client === 'node')
    && Array.isArray(fields) && fields.length <= MAX_VALIDATION_FIELDS && fields.every((entry) => isPlainObject(entry) && isTextOrNull(entry.field) && isTextOrNull(entry.message));
}

/** Whether a value read from a file is a trace this module wrote, down to its last field: a damaged file is no trace, and it stops nothing. */
export function isDiagnosticRun(value: unknown): value is DiagnosticRun {
  if (!isPlainObject(value) || typeof value.passed_on_diagnostic_rerun !== 'boolean' || !isPlainObject(value.trace)) return false;
  const { version, untrusted, calls, total_calls: total, truncated } = value.trace;
  return version === 1 && untrusted === true && Number.isSafeInteger(total) && typeof truncated === 'boolean' && Array.isArray(calls) && calls.length <= MAX_RECORDED_CALLS
    && calls.every(isDiagnosticCall);
}

// ---------------------------------------------------------------- shapes

/** A key that may itself be a value: an id, an address, a name with spaces. */
const PLAIN_KEY_RE = /^[A-Za-z_$@][\w$.@:-]{0,63}$/;
const isPlainKey = (key: string): boolean => PLAIN_KEY_RE.test(key) && !/\d{4}|[0-9a-f]{12}|@.*\./i.test(key) && !/^(?=.*\d)(?=.*[a-z])[a-z0-9_-]{16,}$/i.test(key);

/** A key as it may be shown. `*` stands for every key that could be data. */
const shownKey = (key: string, secrets: readonly string[]): string => (isPlainKey(key) && safeLine(key, 80, secrets) === key ? key : '*');

function mergedShape(a: ValueShape, b: ValueShape): ValueShape {
  if (typeof a === 'string' && typeof b === 'string') return [...new Set([...a.split('|'), ...b.split('|')])].sort(byText).join('|');
  // An object that is sometimes null keeps its names; those are what a reader needs.
  if (typeof a === 'string') return b;
  if (typeof b === 'string') return a;
  if (Array.isArray(a) !== Array.isArray(b)) return Array.isArray(a) ? b : a;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === 0 ? b : b.length === 0 ? a : [mergedShape(a[0], b[0])];
  const out = new Map<string, ValueShape>(Object.entries(a));
  for (const [key, value] of Object.entries(b)) out.set(key, out.has(key) ? mergedShape(out.get(key)!, value) : value);
  return Object.fromEntries(out);
}

/** The names and types of a JSON value and nothing of what it holds. The elements of a list become one. */
export function shapeOf(value: unknown, secrets: readonly string[] = [], depth = 0): ValueShape {
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  if (depth >= MAX_SHAPE_DEPTH) return Array.isArray(value) ? 'array' : 'object';
  if (Array.isArray(value)) return value.length === 0 ? [] : [value.slice(0, 200).map((item) => shapeOf(item, secrets, depth + 1)).reduce(mergedShape)];
  const out = new Map<string, ValueShape>();
  for (const [key, item] of Object.entries(value).slice(0, 500)) {
    const shown = shownKey(key, secrets);
    if (!out.has(shown) && out.size >= MAX_SHAPE_KEYS) {
      out.set('...', 'more');
      break;
    }
    const shape = shapeOf(item, secrets, depth + 1);
    out.set(shown, out.has(shown) ? mergedShape(out.get(shown)!, shape) : shape);
  }
  return Object.fromEntries(out);
}

// ---------------------------------------------------------------- addresses

/** Every text and number of a JSON value with the key it stands under, for finding it again in an address or a message. */
function leavesOf(value: unknown): Array<{ key: string; text: string }> {
  const out: Array<{ key: string; text: string }> = [];
  const visit = (node: unknown, key: string, depth: number): void => {
    if (out.length > 5_000 || depth > 20) return;
    if (typeof node === 'object' && node !== null) for (const [name, item] of Object.entries(node)) visit(item, Array.isArray(node) ? key : name, depth + 1);
    else if ((typeof node === 'string' && node.trim() !== '') || typeof node === 'number') out.push({ key, text: String(node) });
  };
  visit(value, '', 0);
  return out;
}
/** The name of a kind of thing is often a part of the address, too. In a message it is a value like any other. */
const KIND_KEY_RE = /^(?:_?type|kind|object|resource|__typename)$/i;

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** An address without the values in it: `/jobs/{id}?page&status`. */
export function redactedPath(target: string, observed: ReadonlySet<string> = new Set(), secrets: readonly string[] = []): string {
  const [address, query = ''] = target.replace(/#.*$/s, '').split(/\?(.*)/s, 2);
  const segments = address.split('/').map((raw, i) => {
    if (raw === '') return raw;
    const segment = decoded(raw);
    const word = /^(?:v\d{1,3}(?:\.\d{1,3})?|[A-Za-z][A-Za-z_-]{0,39}(?:\.[a-z]{1,5})?)$/.test(segment);
    // The first segment names a part of the application, whatever values are called.
    return word && !(i > 1 && observed.has(segment)) && safeLine(segment, 80, secrets) === segment ? segment : '{id}';
  });
  const names = [...new Set(query.split('&').filter(Boolean).map((pair) => shownKey(decoded(pair.split('=', 1)[0].replaceAll('+', ' ')), secrets)))];
  return `${segments.join('/')}${names.length > 0 ? `?${names.join('&')}` : ''}`.slice(0, 300);
}

// ---------------------------------------------------------------- what a refusal says

const CODE_RE = /^(?=.{2,64}$)(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*|[a-z][a-z0-9]*(?:[_.-][a-z][a-z0-9]*)+|[A-Z][a-z]+(?:[A-Z][a-z]+)+(?:Error|Exception)?|\d{1,6})$/;
const FIELD_KEYS = ['field', 'path', 'param', 'property', 'propertyPath', 'name', 'loc', 'pointer', 'attribute', 'key', 'instancePath', 'dataPath'] as const;
const MESSAGE_KEYS = ['message', 'msg', 'reason', 'detail', 'description', 'error', 'title', 'code', 'type'] as const;
const LIST_KEYS = /^(?:errors?|details?|issues|violations|fields|field_?errors|invalid_?params|validation(?:_?errors)?|messages?|data)$/i;
const MAP_KEYS = /^(?:errors|fields|details|field_?errors|validation(?:_?errors)?|violations)$/i;
const own = (value: unknown, key: string): unknown => (isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);

/** A field as an error names it: `title`, `["body","title"]`, `/data/title`. */
function fieldPath(value: unknown, secrets: readonly string[]): string | null {
  const parts = (Array.isArray(value) ? value.map(String) : typeof value === 'string' ? value.replace(/\[(\d+)\]/g, '.$1').split(/[./]/) : []).filter((part) => part !== '' && part !== '#');
  if (parts.length === 0 || parts.length > 10) return null;
  const names = parts.length > 1 && ['body', 'query', 'params', 'path'].includes(parts[0]) ? parts.slice(1) : parts;
  return names.map((part) => (/^\d+$/.test(part) ? '[]' : shownKey(part, secrets))).join('.').replaceAll('.[]', '[]');
}

const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
/** What makes a number the size of an input, as in `3 to 80 characters`. That is a rule, also when an earlier answer holds the same number. */
const SIZE_AFTER_RE = /^\s*(?:(?:-|–|to|and)\s*\d+\s*)?(?:characters?|chars?|letters?|digits?)\b/i;

/** A message of a refusal without anything that was sent or stored. Field names stay, because they are what it is about. */
function redactedMessage(text: string, sent: ReadonlySet<string>, known: ReadonlySet<string>, names: ReadonlySet<string>, secrets: readonly string[]): string {
  let out = scrubbed(text.slice(0, 2_000), secrets).replace(/\s+/g, ' ');
  const folded = out.toLowerCase();
  for (const value of [...new Set([...sent, ...known])].sort((a, b) => b.length - a.length)) {
    if (names.has(value) || value.length > 4_096 || !folded.includes(value.toLowerCase().replace(/\s+/g, ' '))) continue;
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${value.replace(/\s+/g, ' ').replace(ESCAPE_RE, '\\$&')}(?![\\p{L}\\p{N}_])`, 'giu'),
      (found: string, at: number) => (!sent.has(value) && /^\d+$/.test(value) && SIZE_AFTER_RE.test(out.slice(at + found.length)) ? found : '[value]'));
  }
  out = out.replace(/"([^"]{0,300})"|'([^']{0,300})'(?![\p{L}])|`([^`]{0,300})`|“([^”]{0,300})”/gu, (whole, ...groups: unknown[]) => {
    const inner = groups.slice(0, 4).find((group) => typeof group === 'string') as string | undefined;
    return inner !== undefined && (names.has(inner) || inner === '[value]') ? whole : '"[value]"';
  }).replace(/\S+@\S+\.\S+|\bhttps?:\/\/\S+|\b[0-9a-f]{8}-[0-9a-f-]{27,}\b|\b(?=\w*\d)(?=\w*[a-z])\w{16,}\b/gi, '[value]');
  return safeLine(out, 160, secrets);
}

type Refusal = Pick<DiagnosticCall, 'error_code' | 'validation_fields'>;

/**
 * The code and the fields of an error answer, from the forms APIs commonly use.
 * `known` are values that the message may repeat although the body did not send them:
 * the credentials of the request, and what the application answered before.
 */
function refusalOf(body: unknown, status: number, sent: { values: ReadonlySet<string> | null; names: ReadonlySet<string> }, known: ReadonlySet<string>, secrets: readonly string[]): Refusal {
  const found: Array<{ field: string | null; raw: unknown }> = [];
  let code: string | null = null;
  const asCode = (value: unknown): string | null => {
    const text = typeof value === 'number' && value !== status ? String(value) : value;
    return typeof text === 'string' && CODE_RE.test(text) && !(sent.values?.has(text) ?? false) && !known.has(text) && safeLine(text, 80, secrets) === text ? text : null;
  };
  const messageOf = (entry: Record<string, unknown>): unknown => MESSAGE_KEYS.map((key) => own(entry, key)).find((value) => typeof value === 'string');
  /** What an error says about one field: a text, a list of texts, or an object with a message. */
  const textsOf = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap((item) => (typeof item === 'object' ? textsOf(item) : typeof item === 'string' ? [item] : []));
    const text = isPlainObject(value) ? own(value, 'message') ?? own(value, 'msg') ?? own(value, 'reason') : value;
    return typeof text === 'string' ? [text] : [];
  };
  const visit = (value: unknown, key: string, depth: number): void => {
    if (depth > 6 || found.length > 100) return;
    if (Array.isArray(value)) {
      if (!LIST_KEYS.test(key) && depth > 0) return;
      for (const entry of value.slice(0, 50)) {
        if (typeof entry === 'string') {
          // "title must be longer than or equal to 3 characters"
          const first = /^([A-Za-z_][\w.]{0,63}) /.exec(entry)?.[1];
          found.push({ field: first !== undefined && sent.names.has(first) ? first : null, raw: entry });
        } else if (isPlainObject(entry)) {
          const named = own(own(entry, 'source'), 'pointer') ?? FIELD_KEYS.map((name) => own(entry, name)).find((item) => typeof item === 'string' || Array.isArray(item));
          const field = fieldPath(named, secrets);
          if (field !== null || messageOf(entry) !== undefined) found.push({ field, raw: messageOf(entry) ?? null });
          code ??= asCode(own(entry, 'code'));
          for (const name of ['errors', 'children', 'details']) if (Array.isArray(own(entry, name))) visit(own(entry, name), 'errors', depth + 1);
        }
      }
      return;
    }
    if (!isPlainObject(value)) return;
    const entries = Object.entries(value).slice(0, 200);
    // `{ title: "too short" }`. A field can be called `title` or `type`, but an object with a `message` describes one error.
    const single = /^details?$/i.test(key) ? /^(?:message|msg|reason|code|type)$/ : /^(?:message|msg)$/;
    if (MAP_KEYS.test(key) && entries.length > 0 && entries.every(([name, item]) => !single.test(name) && textsOf(item).length > 0 && !(LIST_KEYS.test(name) && isPlainObject(item)))) {
      for (const [name, item] of entries) found.push({ field: fieldPath(name, secrets), raw: textsOf(item)[0] });
      return;
    }
    for (const name of ['code', 'error_code', 'errorCode', 'error', 'key', 'type', 'name']) code ??= asCode(own(value, name));
    for (const [name, item] of entries) if (LIST_KEYS.test(name) && typeof item === 'object') visit(item, name, depth + 1);
    const message = own(value, 'message') ?? own(value, 'detail') ?? own(value, 'title') ?? own(value, 'error');
    if (typeof message === 'string' && asCode(message) === null) found.push({ field: null, raw: message });
  };
  visit(body, '', 0);
  // Of a 5xx only the code counts: its message speaks about the inside of the application.
  if (status >= 500) return { error_code: code, validation_fields: [] };
  const names = new Set([...sent.names, ...found.flatMap(({ field }) => (field === null ? [] : [field, field.split('.').at(-1)!]))]);
  const seen = new Set<string>();
  const fields = found
    // What was sent is not fully known, so a message could repeat it.
    .map(({ field, raw }) => ({ field, message: typeof raw === 'string' && sent.values !== null ? redactedMessage(raw, sent.values, known, names, secrets) : null }))
    .filter((entry) => (entry.field !== null || entry.message !== null) && !seen.has(JSON.stringify(entry)) && Boolean(seen.add(JSON.stringify(entry))));
  // A named field says more than the sentence above all of them.
  return { error_code: code, validation_fields: [...fields.filter(({ field }) => field !== null), ...fields.filter(({ field }) => field === null)].slice(0, MAX_VALIDATION_FIELDS) };
}

// ---------------------------------------------------------------- one call

/** The start of a body, at most as long as the proxy may keep. */
class Capture {
  private readonly limit: number;
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(limit: number) {
    this.limit = limit;
  }

  add(chunk: Buffer): void {
    const room = this.limit - this.size;
    if (chunk.length > room) this.truncated = true;
    if (room <= 0) return;
    this.chunks.push(chunk.subarray(0, room));
    this.size += Math.min(room, chunk.length);
  }

  bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

function inflated(bytes: Buffer, encoding: string, limit: number): Buffer | null {
  const options = { maxOutputLength: limit };
  try {
    if (encoding === '' || encoding === 'identity') return bytes;
    if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.gunzipSync(bytes, options);
    if (encoding === 'br') return zlib.brotliDecompressSync(bytes, options);
    if (encoding === 'deflate') return zlib.inflateSync(bytes, options);
  } catch {
    // Too long, or no such data: the body stays unknown.
  }
  return null;
}

const mimeType = (header: unknown): string | null => {
  const type = String(Array.isArray(header) ? header[0] : header ?? '').split(';', 1)[0].trim().toLowerCase();
  return /^[a-z0-9.+-]{1,60}\/[a-z0-9.+-]{1,60}$/.test(type) ? type : null;
};
const isJson = (type: string | null): boolean => type !== null && /[/+]json$/.test(type);
const ASSET_RE = /^(?:image|font|audio|video)\/|\/(?:css|javascript|x-javascript|ecmascript|wasm|manifest\+json|font-woff2?)$/;

function parsedJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8').replace(/^﻿/, ''));
  } catch {
    return undefined;
  }
}

/** The values and names a request carried; `values` is null when they are not fully known. */
function sentBy(target: string, type: string | null, body: Capture): { values: Set<string> | null; names: Set<string> } {
  const names = new Set<string>();
  const values = new Set<string>();
  const query = new URLSearchParams(target.split(/\?(.*)/s, 2)[1] ?? '');
  const add = (pairs: URLSearchParams): void => {
    for (const [name, value] of pairs) {
      names.add(name);
      if (value !== '') values.add(value);
    }
  };
  add(query);
  for (const segment of target.split('?', 1)[0].split('/')) if (/\d/.test(segment) && !/^v\d+$/.test(segment)) values.add(decoded(segment));
  const bytes = body.bytes();
  if (bytes.length === 0) return { values, names };
  if (body.truncated) return { values: null, names };
  if (type === 'application/x-www-form-urlencoded') {
    add(new URLSearchParams(bytes.toString('utf8')));
    return { values, names };
  }
  const json = parsedJson(bytes);
  if (json === undefined) return { values: null, names };
  const collect = (value: unknown, depth: number): void => {
    if (typeof value !== 'object' || value === null || depth > 20) return;
    for (const [name, item] of Object.entries(value)) {
      if (!Array.isArray(value)) names.add(name);
      collect(item, depth + 1);
    }
  };
  collect(json, 0);
  for (const { text } of leavesOf(json)) values.add(text);
  return { values, names };
}

const CREDENTIAL_HEADER_RE = /^(?:proxy-)?authorization$|^cookie$|token|secret|session|csrf|xsrf|api-?key|auth/i;

/**
 * The credentials a request carries, in every form an answer could repeat them. They
 * are looked for in the messages of this one answer and written down nowhere.
 */
function credentialsOf(headers: http.IncomingHttpHeaders): ReadonlySet<string> {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || !CREDENTIAL_HEADER_RE.test(name)) continue;
    for (const text of Array.isArray(value) ? value : [value]) {
      const parts = name === 'cookie' ? text.split(';').map((pair) => pair.slice(pair.indexOf('=') + 1).trim().replace(/^"(.*)"$/, '$1')) : [text.trim(), text.trim().replace(/^[\w-]+\s+/, '')];
      const basic = /^\s*basic\s+(\S+)/i.exec(text)?.[1];
      if (basic !== undefined) {
        const pair = Buffer.from(basic, 'base64').toString('utf8');
        parts.push(pair, ...pair.split(/:(.*)/s, 2));
      }
      // A shorter one is a setting such as `lang=en`, and a common word of messages.
      for (const part of parts.flatMap((entry) => [entry, decoded(entry)])) if (part.length >= 4) out.add(part);
    }
  }
  return out;
}

/** The calls of one rerun. It never holds more than `limit` of them. */
class Recording {
  private readonly limit: number;
  private readonly secrets: readonly string[];
  private readonly calls: DiagnosticCall[] = [];
  /** Values the application gave out. They live as long as the rerun and are only looked for, never shown: these in an address, */
  private readonly observed = new Set<string>();
  /** and these, from its good answers, in the message of a later refusal. */
  private readonly answered = new Set<string>();
  private started = 0;
  private total = 0;
  private dropped = false;

  constructor(limit: number, secrets: readonly string[]) {
    this.limit = limit;
    this.secrets = secrets;
  }

  next(): number {
    this.started += 1;
    return this.started;
  }

  add(call: DiagnosticCall): void {
    this.total += 1;
    this.calls.push(call);
    this.calls.sort((a, b) => a.index - b.index);
    if (this.calls.length <= this.limit) return;
    this.dropped = true;
    // The end of a run and its refusals say most about a failure, so the oldest success goes first.
    const success = this.calls.findIndex(({ status }) => status !== null && status < 400);
    this.calls.splice(success < 0 ? 0 : success, 1);
  }

  finish(index: number, method: string, target: string, sent: { type: string | null; body: Capture; credentials: ReadonlySet<string>; client: CallClient }, answer: { status: number; type: string | null; encoding: string; body: Capture; complete: boolean }): void {
    if (method === 'GET' && answer.status < 400 && answer.type !== null && ASSET_RE.test(answer.type)) return;
    const { secrets } = this;
    const bytes = answer.body.truncated || !answer.complete ? null : inflated(answer.body.bytes(), answer.encoding, MAX_CAPTURED_BODY_BYTES * 4);
    const json = bytes !== null && isJson(answer.type) ? parsedJson(bytes) : undefined;
    const path = redactedPath(target, this.observed, secrets);
    const refusal: Refusal = json !== undefined && answer.status >= 400
      ? refusalOf(json, answer.status, sentBy(target, sent.type, sent.body), new Set([...sent.credentials, ...this.answered]), secrets) : { error_code: null, validation_fields: [] };
    for (const { key, text } of json === undefined ? [] : leavesOf(json)) {
      if (this.observed.size < 20_000 && !KIND_KEY_RE.test(key)) this.observed.add(text);
      if (this.answered.size < 20_000 && answer.status >= 200 && answer.status < 300) this.answered.add(text);
    }
    this.add({
      index, method, path, status: answer.status, content_type: answer.type,
      response_shape: json === undefined ? null : shapeOf(json, secrets),
      ...refusal,
      truncated: answer.body.truncated || sent.body.truncated || !answer.complete,
      refused: null,
      client: sent.client,
    });
  }

  refuse(index: number, method: string, target: string, reason: string, client?: CallClient): void {
    this.add({ index, method, path: redactedPath(target, this.observed, this.secrets), status: null, content_type: null, response_shape: null, error_code: null, validation_fields: [], truncated: false, refused: reason, ...(client === undefined ? {} : { client }) });
  }

  trace(): DiagnosticTrace {
    return { version: 1, untrusted: true, calls: structuredClone(this.calls), total_calls: this.total, truncated: this.dropped || this.calls.some((call) => call.truncated) };
  }
}

// ---------------------------------------------------------------- the proxy

export type RecorderOptions = {
  /** The targets of the run, as the orchestrator pinned them. Nothing else can be reached. */
  apiUrl?: string;
  webUrl?: string;
  secrets?: readonly string[];
  maxBodyBytes?: number;
  maxCalls?: number;
  timeoutMs?: number;
};

export type DiagnosticRecorder = {
  /** Where the spec has to look for the API or the pages. Left out for a target that was not given. */
  apiUrl?: string;
  webUrl?: string;
  trace: () => DiagnosticTrace;
  /** Closes every socket on both sides. Safe to call twice. */
  close: () => Promise<void>;
};

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect']);
/** These would send the browser past the proxy, or to another protocol. */
const NOT_PASSED_BACK = new Set(['strict-transport-security', 'alt-svc']);

function pinnedTarget(label: string, value: string): URL {
  if (!URL.canParse(value)) throw new Error(`${label} is no web address`);
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${label} must be http or https`);
  if (url.username !== '' || url.password !== '') throw new Error(`${label} must not carry credentials`);
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) throw new Error(`${label} must use https outside this machine`);
  return url;
}

/** A cookie the browser accepts from the proxy: no domain of the target, and no `Secure` on plain http. */
function localCookie(cookie: string): string {
  const [pair, ...attributes] = cookie.split(';');
  // The browser itself demands `Secure` for these names, and treats the loopback address as secure.
  const bound = /^\s*__(?:Host|Secure)-/i.test(pair);
  const kept = attributes.filter((attribute) => !/^\s*domain\s*=/i.test(attribute) && (bound || !/^\s*secure\s*$/i.test(attribute)));
  return [pair, ...kept.map((attribute) => (bound ? attribute : attribute.replace(/^\s*samesite\s*=\s*none\s*$/i, ' SameSite=Lax')))].join(';');
}

/**
 * Who sends a request. Chromium says of each of its own requests where it came from
 * (`Sec-Fetch-Site`), and no HTTP client of Node does, `page.request` included. Its
 * companion `Sec-Fetch-Mode` proves nothing: the `fetch` of Node sends that one, too, and
 * many helpers of a spec are built on it. Only whether the header is there counts:
 * neither its name nor its value is kept.
 */
const clientOf = (headers: http.IncomingHttpHeaders): CallClient => (headers['sec-fetch-site'] !== undefined ? 'browser' : 'node');

/** Whether a request names a path of its server. `//host/x` names another server in many clients, and `\\` is a slash in some of them. */
const isOwnPath = (target: string): boolean => target.startsWith('/') && !target.startsWith('//') && !/[\r\n\0\\]/.test(target);

/**
 * Starts one loopback proxy for each origin of the target. Call `close` in a
 * `finally`; `recordDiagnosticRun` does so.
 */
export async function startDiagnosticRecorder(options: RecorderOptions): Promise<DiagnosticRecorder> {
  const secrets = options.secrets ?? [];
  const limit = options.maxBodyBytes ?? MAX_CAPTURED_BODY_BYTES;
  const timeout = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const recording = new Recording(options.maxCalls ?? MAX_RECORDED_CALLS, secrets);
  const targets = new Map<'apiUrl' | 'webUrl', URL>();
  if (options.apiUrl !== undefined) targets.set('apiUrl', pinnedTarget('apiUrl', options.apiUrl));
  if (options.webUrl !== undefined) targets.set('webUrl', pinnedTarget('webUrl', options.webUrl));
  if (targets.size === 0) throw new Error('a diagnostic recorder needs a target');

  const servers = new Map<string, http.Server>();
  /** Origin of a target -> address of its proxy. */
  const local = new Map<string, string>();
  const pending = new Set<http.ClientRequest>();
  const agents = { http: new http.Agent({ keepAlive: false }), https: new https.Agent({ keepAlive: false }) };
  let closing: Promise<void> | null = null;

  const toTarget = (text: string): string => [...local].reduce((out, [origin, address]) => (out === address || out.startsWith(`${address}/`) ? `${origin}${out.slice(address.length)}` : out), text);
  const toLocal = (text: string): string => [...local].reduce((out, [origin, address]) => out.replaceAll(origin, address), text);

  const handle = (upstream: URL, server: http.Server, req: http.IncomingMessage, res: http.ServerResponse): void => {
    const index = recording.next();
    const method = (req.method ?? 'GET').toUpperCase();
    const target = req.url ?? '';
    const client = clientOf(req.headers);
    const answer = (status: number, reason: string): void => {
      recording.refuse(index, method, isOwnPath(target) ? target : '/', reason, client);
      req.resume();
      if (res.headersSent) res.destroy();
      else res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end(`diagnostic recorder: ${reason}\n`);
    };
    const { port } = server.address() as AddressInfo;
    // An absolute address or another host would ask this proxy for somebody else's server.
    if (!isOwnPath(target)) return answer(400, 'only a path of the target is allowed');
    const hosts = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'host').length;
    if (hosts !== 1 || ![`127.0.0.1:${port}`, `localhost:${port}`].includes((req.headers.host ?? '').toLowerCase())) return answer(421, 'the request names another host');

    const headers: http.OutgoingHttpHeaders = {};
    const named = new Set(String(req.headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim()));
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || name === 'host' || HOP_BY_HOP.has(name) || named.has(name)) continue;
      headers[name] = name === 'origin' || name === 'referer' ? toTarget(String(value)) : value;
    }
    headers.host = upstream.host;
    headers['accept-encoding'] = 'identity';
    const sent = { type: mimeType(req.headers['content-type']), body: new Capture(limit), credentials: credentialsOf(req.headers), client };
    const secure = upstream.protocol === 'https:';
    let settled = false;
    const failed = (reason: string, status: number): void => {
      if (settled) return;
      settled = true;
      answer(status, reason);
    };
    const request = (secure ? https : http).request({
      protocol: upstream.protocol, hostname: upstream.hostname.replace(/^\[|\]$/g, ''), port: upstream.port || (secure ? 443 : 80), method, path: target, headers,
      agent: secure ? agents.https : agents.http, timeout,
    }, (response) => {
      const status = response.statusCode ?? 502;
      const passed: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(response.headers)) {
        if (value === undefined || HOP_BY_HOP.has(name) || NOT_PASSED_BACK.has(name)) continue;
        passed[name] = name === 'set-cookie' ? (value as string[]).map(localCookie)
          : name === 'access-control-allow-origin' ? toLocal(String(value))
            : name === 'content-security-policy' ? toLocal(String(value)).replace(/(?:^|;)\s*upgrade-insecure-requests\s*(?=;|$)/gi, '') : value;
      }
      if (typeof response.headers.location === 'string' && status >= 300 && status < 400) {
        const from = new URL(target, upstream);
        const to = URL.canParse(response.headers.location, from.href) ? new URL(response.headers.location, from.href) : null;
        const address = to === null ? undefined : local.get(to.origin);
        if (to === null || address === undefined) {
          response.resume();
          return failed('the target redirects to an address outside the allowlist', 502);
        }
        // A relative address stays as it is, because the browser is on the proxy already.
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(response.headers.location)) passed.location = `${address}${to.pathname}${to.search}${to.hash}`;
      }
      const body = new Capture(limit);
      const finish = (complete: boolean): void => {
        if (settled) return;
        settled = true;
        recording.finish(index, method, target, sent, { status, type: mimeType(response.headers['content-type']), encoding: String(response.headers['content-encoding'] ?? '').toLowerCase(), body, complete });
        if (!complete) res.destroy();
      };
      response.on('data', (chunk: Buffer) => body.add(chunk));
      response.on('end', () => finish(true));
      response.on('error', () => finish(false));
      response.on('close', () => finish(false));
      res.writeHead(status, passed);
      response.pipe(res);
    });
    pending.add(request);
    request.on('close', () => pending.delete(request));
    request.on('timeout', () => {
      failed('the target gave no answer in time', 504);
      request.destroy();
    });
    request.on('error', () => failed('the target could not be reached', 502));
    // A client that gives up leaves nothing open behind it.
    res.on('close', () => {
      if (!res.writableFinished) request.destroy();
    });
    req.on('data', (chunk: Buffer) => sent.body.add(chunk));
    req.on('error', () => request.destroy());
    req.pipe(request);
  };

  const close = (): Promise<void> => {
    closing ??= (async () => {
      for (const request of pending) request.destroy();
      await Promise.all([...servers.values()].map((server) => new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })));
      agents.http.destroy();
      agents.https.destroy();
    })();
    return closing;
  };

  try {
    for (const url of targets.values()) {
      if (servers.has(url.origin)) continue;
      const server = http.createServer((req, res) => handle(url, server, req, res));
      servers.set(url.origin, server);
      const refuseSocket = (req: http.IncomingMessage, socket: { end: (text: string) => unknown; on: (event: 'error', listener: () => void) => unknown }): void => {
        recording.refuse(recording.next(), (req.method ?? 'GET').toUpperCase(), isOwnPath(req.url ?? '') ? req.url! : '/', req.method === 'CONNECT' ? 'tunnels are not allowed' : 'an upgraded connection is not recorded');
        socket.on('error', () => undefined);
        socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      };
      server.on('connect', refuseSocket);
      server.on('upgrade', refuseSocket);
      server.on('clientError', (_error, socket) => socket.destroy());
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      local.set(url.origin, ['http:', '', `127.0.0.1:${(server.address() as AddressInfo).port}`].join('/'));
    }
  } catch (error) {
    await close();
    throw error;
  }
  const addressOf = (url: URL): string => `${local.get(url.origin)!}${url.pathname.replace(/\/+$/, '')}`;
  return {
    ...Object.fromEntries([...targets].map(([name, url]) => [name, addressOf(url)])),
    trace: () => recording.trace(),
    close,
  };
}

/**
 * Which addresses of a run go through a proxy; null when none can. The calls of the
 * spec itself always do. The pages do only when they ask for the API at the address
 * they came from: a page that names another one would call it across origins from
 * the proxy, be refused there, and fail for a reason the application does not have.
 */
export function recordableTargets(kind: 'api' | 'web', target: { apiUrl?: string; webUrl?: string }, bundleOrigins: readonly string[] = []): { apiUrl?: string; webUrl?: string } | null {
  const originOf = (url: string | undefined): string | null => (url !== undefined && URL.canParse(url) ? new URL(url).origin : null);
  const [api, web] = [originOf(target.apiUrl), originOf(target.webUrl)];
  const pages = kind === 'web' && web !== null && (api === null || api === web) && !bundleOrigins.some((origin) => originOf(origin) === web);
  if (api === null && !pages) return null;
  return { ...(api === null ? {} : { apiUrl: target.apiUrl! }), ...(pages ? { webUrl: target.webUrl! } : {}) };
}

/**
 * Runs `run` once against the proxies and returns what they saw. A run that
 * passes here has proven nothing: the caller keeps its own result.
 */
export async function recordDiagnosticRun(options: RecorderOptions & { run: (target: { apiUrl?: string; webUrl?: string }) => Promise<{ ok: boolean }> }): Promise<DiagnosticRun> {
  const { run, ...rest } = options;
  const recorder = await startDiagnosticRecorder(rest);
  try {
    const { ok } = await run({ ...(recorder.apiUrl === undefined ? {} : { apiUrl: recorder.apiUrl }), ...(recorder.webUrl === undefined ? {} : { webUrl: recorder.webUrl }) });
    return { trace: recorder.trace(), passed_on_diagnostic_rerun: ok };
  } finally {
    await recorder.close();
  }
}

// ---------------------------------------------------------------- shapes nobody asked for

export type ObservedShapes = {
  observed: true;
  untrusted: true;
  shapes: Array<{ method: string; path: string; status: number; response_shape: ValueShape }>;
};

/**
 * The names and types of the JSON answers a page loaded by itself while the atlas
 * looked at it. They say what the application does, never what it should do, so
 * nothing here may become an expected value.
 */
export function collectPassiveShapes(responses: ReadonlyArray<{ method: string; url: string; status: number; contentType?: string | null; body: string }>, secrets: readonly string[] = []): ObservedShapes {
  const shapes = new Map<string, ObservedShapes['shapes'][number]>();
  for (const { method, url, status, contentType, body } of responses) {
    if (!isJson(mimeType(contentType)) || status < 200 || status > 299 || byteLength(body) > MAX_CAPTURED_BODY_BYTES || !URL.canParse(url)) continue;
    const json = parsedJson(Buffer.from(body));
    if (json === undefined) continue;
    const { pathname, search } = new URL(url);
    const entry = { method: method.toUpperCase(), path: redactedPath(`${pathname}${search}`, undefined, secrets), status, response_shape: shapeOf(json, secrets) };
    const key = `${entry.method} ${entry.path} ${status}`;
    const earlier = shapes.get(key);
    if (earlier === undefined && shapes.size >= MAX_RECORDED_CALLS) continue;
    shapes.set(key, earlier === undefined ? entry : { ...entry, response_shape: mergedShape(earlier.response_shape, entry.response_shape) });
  }
  return { observed: true, untrusted: true, shapes: [...shapes.entries()].sort(([a], [b]) => byText(a, b)).map(([, entry]) => entry) };
}

/**
 * The shapes of every good answer that the failing drafts of an area got, one per
 * address. A draft that was refused early has never seen the answer it reads next,
 * and another draft of the area may have. Only a draft fix hears of them.
 */
export function pooledShapes(runs: readonly DiagnosticRun[]): ObservedShapes {
  const shapes = new Map<string, ObservedShapes['shapes'][number]>();
  for (const { trace } of runs) {
    for (const { method, path, status, response_shape: shape, truncated } of trace.calls) {
      if (status === null || status < 200 || status > 299 || shape === null || truncated) continue;
      const entry = { method: method.toUpperCase(), path, status, response_shape: shape };
      const key = `${entry.method} ${path} ${status}`;
      const earlier = shapes.get(key);
      if (earlier === undefined && shapes.size >= MAX_RECORDED_CALLS) continue;
      shapes.set(key, earlier === undefined ? entry : { ...entry, response_shape: mergedShape(earlier.response_shape, shape) });
    }
  }
  return { observed: true, untrusted: true, shapes: [...shapes.entries()].sort(([a], [b]) => byText(a, b)).map(([, entry]) => entry) };
}

// ---------------------------------------------------------------- the text for a draft fix

type ShownCall = Record<string, unknown> & { status: number | string | null };

/** A shape down to some level, below which only the kind of a value stands. */
const flatShape = (shape: ValueShape, depth: number): ValueShape => {
  if (typeof shape === 'string') return shape;
  if (depth === 0) return Array.isArray(shape) ? 'array' : 'object';
  return Array.isArray(shape) ? shape.map((item) => flatShape(item, depth)) : Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, flatShape(value, depth - 1)]));
};

export const MAX_POOLED_SHAPES_BYTES = 1_500;

/** The pooled shapes as JSON of at most `maxBytes`, those of `first` in front. Null when there are none, or no room for one. */
export function formatPooledShapes({ shapes }: ObservedShapes, first: ReadonlySet<string> = new Set(), maxBytes: number = MAX_POOLED_SHAPES_BYTES): string | null {
  const nameOf = ({ method, path }: ObservedShapes['shapes'][number]): string => `${method} ${path}`;
  const sorted = [...shapes.filter((entry) => first.has(nameOf(entry))), ...shapes.filter((entry) => !first.has(nameOf(entry)))];
  for (let count = sorted.length; count > 0; count -= 1) {
    for (const depth of [4, 2, 1]) {
      const text = JSON.stringify({ untrusted: true, answers: sorted.slice(0, count).map((entry) => ({ call: nameOf(entry), answer_shape: flatShape(entry.response_shape, depth) })) });
      if (byteLength(text) <= maxBytes) return text;
    }
  }
  return null;
}

/** The trace as JSON of at most `maxBytes`: refusals and the last calls stay longest. */
export function formatDiagnosticSummary(run: DiagnosticRun, opts: { maxBytes?: number } = {}): string {
  const maxBytes = opts.maxBytes ?? MAX_DIAGNOSTIC_SUMMARY_BYTES;
  const { trace } = run;
  const isBad = (call: DiagnosticCall): boolean => call.status === null || call.status >= 400;
  const shown = (call: DiagnosticCall, depth: number, messages: boolean): ShownCall => ({
    n: call.index, call: `${call.method} ${call.path}`, status: call.status,
    ...(call.refused === null ? {} : { not_recorded: call.refused }),
    ...(call.error_code === null ? {} : { error_code: call.error_code }),
    ...(call.validation_fields.length === 0 ? {} : { fields: call.validation_fields.map(({ field, message }) => (messages && message !== null ? { field, message } : { field })) }),
    // A refusal that names its fields needs no shape. Of another one the keys of its details may be all that says what it is about.
    ...(call.response_shape === null || depth === 0 || (isBad(call) && call.validation_fields.some(({ field }) => field !== null)) ? {} : { answer_shape: flatShape(call.response_shape, depth) }),
    ...(call.response_shape === null && call.content_type !== null && !isJson(call.content_type) ? { content_type: call.content_type } : {}),
    ...(call.truncated ? { truncated: true } : {}),
  });
  const render = (calls: DiagnosticCall[], depth: number, messages: boolean): string => JSON.stringify({
    untrusted: true, passed_on_this_rerun: run.passed_on_diagnostic_rerun, calls_seen: trace.total_calls, ...(calls.length < trace.total_calls ? { calls_shown: calls.length } : {}),
    calls: calls.map((call) => shown(call, depth, messages)),
  });
  let calls = [...trace.calls];
  for (;;) {
    for (const depth of [4, 2, 1]) {
      const text = render(calls, depth, true);
      if (byteLength(text) <= maxBytes) return text;
    }
    // At least the last eight keep their place before the shapes go.
    if (calls.length <= 8) {
      const text = [render(calls, 0, true), render(calls, 0, false)].find((candidate) => byteLength(candidate) <= maxBytes);
      if (text !== undefined || calls.length === 0) return text ?? render([], 0, false);
    }
    const success = calls.findIndex((call) => !isBad(call));
    calls = calls.filter((_, i) => i !== (success < 0 ? 0 : success));
  }
}

// ---------------------------------------------------------------- values in the text of an error

/** What Playwright says about an element in place of a value. It holds nothing of the application. */
const STATE_RE = /^(?:undefined|visible|hidden|enabled|disabled|editable|readonly|checked|unchecked|attached|detached|focused|inactive|empty|not empty|serializes to the same string|.{0,20}element\(s\) not found.{0,20})$/i;
/** A line that starts something new, so a value of several lines ended before it. */
const NEXT_PART_RE = /^\s*(?:Expected\b.{0,60}:|Received\b.{0,60}:|Timeout:|Locator:|Call log:|Error:|Difference:|at \S+ ?\(|\d+ × |- )/;
const RECEIVED_RE = /(?<![\p{L}\p{N}_("'`])((?:Received(?!\s+has type)(?: [a-z ]{1,40})?|(?:Resolved|Rejected) to value|Thrown (?:value|message)):[ \t]*)/u;
/** `Expected:` and `Expected substring:` name the expected side. "Expected 201, got 400: {...}" is a sentence, and what follows its colon is an answer. */
const EXPECTED_RE = /^\s*Expected(?:(?! (?:but|got|received|returned|answered|was|response|answer|server|instead)\b) [a-z]+){0,4}:/;
/** The head of a diff. Without one, a line that begins with `-` is an entry of a list. */
const DIFF_HEAD_RE = /^\s*-\s+Expected\b\s*(?:-\s*\d+)?\s*$/;

/** The kind of a printed value, which is all a reader may know of it. */
function kindOf(text: string): string {
  const value = text.trim().replace(/,$/, '');
  if (/^["'`]/.test(value)) return 'string';
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return 'number';
  if (/^(?:true|false)$/.test(value)) return 'boolean';
  if (value === 'null') return 'null';
  if (/^(?:Array )?\[/.test(value)) return 'array';
  if (/^(?:[A-Z]\w* )?\{/.test(value)) return 'object';
  return 'value';
}
/** Masking a masked text changes nothing. */
const masked = (text: string): string => /^\[masked [a-z]+\]/.exec(text.trim())?.[0] ?? `[masked ${kindOf(text)}]`;

/** Hears of every value that is taken out of a text. */
type Take = (raw: string) => void;

/** The name of a property. One that could be data, such as an address, is a value itself. */
function shownName(quoted: string, take: Take): string {
  const key = quoted.slice(1, -1);
  if (shownKey(key, []) === key || key === '*') return quoted;
  take(quoted);
  return '"*"';
}
/** An error code is what a fix needs, and no value of the application. */
const isKeptCode = (key: string | null, value: string): boolean => key !== null && /^(?:error_?)?code$/i.test(key) && CODE_RE.test(value.replace(/^"|"$/g, ''));

const JSON_PART_RE = /\s+|\[masked [a-z]+\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w.])|(?:true|false|null|undefined|NaN)\b|[{}[\],:]/gimy;
/** Where JSON may begin: no index such as `rows[0]`, no `[level=1]` and no `{ name: 'Save' }`. The last form is JSON that was put into a JSON text. */
const JSON_START_RE = /(?<![\p{L}\p{N}_)\]'"])\[(?=\s*(?:["{[\d-]|true\b|false\b|null\b))|\{(?=\s*")|"(?=\s*[{[]\s*(?:\\"|[{[]))/gu;

/**
 * The JSON that begins at `start`, with every text, number and boolean in it masked,
 * however deep it lies. A body that a helper cut off counts as far as it goes. The text
 * is null for a bracket that only looks like the start of a list, such as `[12:30]`.
 */
function maskedJson(text: string, start: number, take: Take): { text: string | null; end: number } {
  /** The brackets that are open, the inmost last. In an object a name comes first, then its value. */
  const open: Array<{ close: string; key: string | null; isValue: boolean }> = [];
  const taken: string[] = [];
  let out = '';
  let end = start;
  let isJson = text[start] !== '[';
  JSON_PART_RE.lastIndex = start;
  for (let part = JSON_PART_RE.exec(text); part !== null; part = JSON_PART_RE.exec(text)) {
    const [raw] = part;
    const next = JSON_PART_RE.lastIndex;
    const top = open.at(-1);
    let shown = raw;
    if (raw === '{' || raw === '[') {
      isJson ||= open.length > 0;
      open.push({ close: raw === '{' ? '}' : ']', key: null, isValue: raw === '[' });
    } else if (raw === '}' || raw === ']') {
      if (top?.close !== raw) break;
      open.pop();
      isJson ||= open.length === 0;
    } else if (raw === ':') {
      if (top?.close !== '}' || top.isValue) break;
      top.isValue = true;
    } else if (raw === ',') {
      if (top?.close === '}') Object.assign(top, { key: null, isValue: false });
    } else if (raw.startsWith('"') && top?.close === '}' && !top.isValue && /^\s*:/.test(text.slice(next, next + 50))) {
      top.key = raw.slice(1, -1);
      shown = shownName(raw, (name) => taken.push(name));
    } else if (raw.trim() !== '' && !raw.startsWith('[') && !(top?.close === '}' && isKeptCode(top.key, raw))) {
      isJson ||= raw.startsWith('"');
      taken.push(raw);
      shown = masked(raw);
    }
    out += shown;
    end = next;
    if (open.length === 0) break;
  }
  if (isJson) taken.forEach(take);
  return { text: isJson ? out : null, end };
}

/** A text without the values of the JSON in it. Everything else stays word for word. */
function withoutJsonValues(text: string, take: Take): string {
  let out = '';
  let at = 0;
  JSON_START_RE.lastIndex = 0;
  for (let start = JSON_START_RE.exec(text); start !== null; start = JSON_START_RE.exec(text)) {
    const { text: found, end } = maskedJson(text, start.index, take);
    JSON_START_RE.lastIndex = Math.max(end, start.index + 1);
    if (found === null) continue;
    out += text.slice(at, start.index) + found;
    at = end;
  }
  return (out + text.slice(at))
    // A part of an object without its bracket, such as the unchanged line of a diff.
    .replace(/("(?:[^"\\\n]|\\.){1,200}")(\s*:\s*)("(?:[^"\\\n]|\\.)*"?|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true\b|false\b|null\b)/gi, (whole, name: string, colon: string, value: string) => {
      if (isKeptCode(name.slice(1, -1), value)) return whole;
      take(value);
      return `${shownName(name, take)}${colon}${masked(value)}`;
    });
}

/** The added line of a diff: brackets and names stay, values go. */
function maskedDiffLine(line: string, take: Take): string {
  const [, lead, key = '', rest] = /^(\s*\+\s*)("(?:[^"\\]|\\.){1,200}":\s*)?(.*)$/s.exec(line)!;
  if (/^Received\b\s*(?:\+ \d+)?$/.test(rest) || rest.trim() === '') return line;
  const name = key === '' ? '' : `${shownName(key.replace(/:\s*$/, ''), take)}: `;
  if (/^(?:(?:[A-Z]\w* )?[[{]|[\]}],?|(?:[A-Z]\w* )?(?:\[\]|\{\}),?)$/.test(rest.trim())) return `${lead}${name}${rest}`;
  take(rest);
  return `${lead}${name}${masked(rest)}${rest.trimEnd().endsWith(',') ? ',' : ''}`;
}

/** Whether a printed text is not finished on its own line. */
const isOpen = (value: string): boolean => {
  const text = value.trim();
  if (text.startsWith('"')) return !/^"(?:[^"\\]|\\.)*"[,.]?$/.test(text);
  return /(?:^|\s)[[{]$/.test(text);
};

/** The expected side stays, but not an answer that a sentence adds to it: `Expected: 201, got {"title":"..."}`. */
function maskedExpectedLine(line: string, take: Take): string {
  const label = EXPECTED_RE.exec(line)![0];
  const value = line.slice(label.length);
  const list = /^\s*(?:[A-Z]\w* )?(?=[[{])/.exec(value)?.[0].length;
  const end = list !== undefined ? maskedJson(value, list, () => undefined).end : /^\s*(?:"(?:[^"\\]|\\.)*"|\/(?:[^/\\]|\\.)+\/[a-z]*|[^\s"[{]+)/.exec(value)?.[0].length ?? 0;
  return `${label}${value.slice(0, end)}${withoutJsonValues(value.slice(end), take)}`;
}

/** The text of an error without what the application answered. `take` hears of each value that went. */
function withoutReceived(errorText: string, secrets: readonly string[], take: Take): string {
  const lines = scrubbed(errorText, secrets).split('\n');
  const isAssertion = lines.some((line) => /\bExpected\b.{0,60}:|\bexpect\(|^- Expected\b/.test(line));
  const isDiff = lines.some((line) => DIFF_HEAD_RE.test(line));
  const out: string[] = [];
  /** Lines without a form of their own. A body that a helper printed can go over several of them. */
  let plain: string[] = [];
  const flush = (): void => {
    if (plain.length === 0) return;
    const text = withoutJsonValues(plain.join('\n'), take);
    plain = [];
    out.push(...text.split('\n').map((line) => line
      // `- set-cookie: ...` in the call log of a request.
      .replace(/^(\s*-?\s*(?:set-cookie|cookie|authorization|proxy-authorization|x-[\w-]*(?:token|key|auth)[\w-]*):\s*).*$/i, '$1[masked value]')
      // What an assertion found is a value. What an action found is how a locator is repaired.
      .replace(/(\blocator resolved to <[^>]*>)([^<]*)(?=<|$)/, (whole, tag: string, value: string) => {
        if (!isAssertion || value.trim() === '') return whole;
        take(value);
        return `${tag}[masked string]`;
      })
      .replace(/(\blocator resolved to <[^>]*\bvalue=)("[^"]*")/, (whole, tag: string, value: string) => {
        if (!isAssertion) return whole;
        take(value);
        return `${tag}"[masked string]"`;
      })));
  };
  /** Leaves out the lines of a value that goes on, and returns the last of them. */
  const lastLineOf = (from: number, value: string): number => {
    let at = from;
    if (isOpen(value)) {
      const quoted = value.trim().startsWith('"');
      const ends = quoted ? /(?:^|[^\\])"[,.]?\s*$/ : /^\s{0,4}[\]}],?\s*$/;
      let end = at + 1;
      while (end < lines.length && !ends.test(lines[end])) end += 1;
      if (end < lines.length) at = end;
      else {
        // No end in sight: better too little text than a value.
        while (at + 1 < lines.length && !/^\s*Call log:/.test(lines[at + 1])) at += 1;
        return at;
      }
    }
    while (at + 1 < lines.length && lines[at + 1].trim() !== '' && !NEXT_PART_RE.test(lines[at + 1])) at += 1;
    return at;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const add = (text: string): void => {
      flush();
      out.push(text);
    };
    /** Takes a value out with every further line of it. */
    const skipRest = (value: string): void => {
      const last = lastLineOf(i, value);
      take([value, ...lines.slice(i + 1, last + 1)].join('\n'));
      i = last;
    };
    // The code of the spec around the failing line.
    if (/^\s*>?\s*\d+\s*\|/.test(line)) {
      add(line);
      continue;
    }
    if (/^\s*\+(?:\s|$)/.test(line)) {
      add(maskedDiffLine(line, take));
      continue;
    }
    const received = RECEIVED_RE.exec(line);
    if (received !== null) {
      const start = received.index + received[0].length;
      const inline = /\s+(?:Expected\b[^:]{0,40}:|Timeout:|Call log:)/.exec(line.slice(start));
      const value = inline === null ? line.slice(start) : line.slice(start, start + inline.index);
      const rest = inline === null ? '' : line.slice(start + inline.index);
      if (STATE_RE.test(value.trim())) {
        add(line);
        continue;
      }
      add(`${line.slice(0, start)}${value.trim() === '' ? '[masked value]' : masked(value)}${rest}`);
      if (inline === null) skipRest(value);
      else take(value);
      continue;
    }
    const unexpected = /^(.*\bunexpected value )(.*)$/.exec(line);
    if (unexpected !== null) {
      const state = STATE_RE.test(unexpected[2].replace(/^"|"$/g, ''));
      add(state ? line : `${unexpected[1]}${masked(unexpected[2])}`);
      if (!state && isOpen(unexpected[2])) skipRest(unexpected[2]);
      else if (!state) take(unexpected[2]);
      continue;
    }
    if (EXPECTED_RE.test(line)) add(maskedExpectedLine(line, take));
    else if (isDiff && /^\s*-\s+(?:Expected\b\s*(?:-\s*\d+)?\s*$|"|[[\]{}])/.test(line)) add(line);
    else plain.push(line);
  }
  flush();
  return out.join('\n');
}

/**
 * The text of an error without what the application answered: the `Received`
 * values of an assertion, the added lines of a diff, the values in the call log
 * and those of a JSON body that a helper put into its message. Names, types, the
 * expected side and locators stay, because a fix needs them and the case or the
 * spec states them already.
 */
export const maskReceivedValues = (errorText: string, secrets: readonly string[] = []): string => withoutReceived(errorText, secrets, () => undefined);

const unescaped = (quoted: string): string => {
  try {
    return String(JSON.parse(quoted));
  } catch {
    return quoted.replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1');
  }
};

/**
 * The texts, numbers and booleans that an error shows as an answer of the application,
 * without their quotes: the very values that `maskReceivedValues` takes out. They may
 * stand on the page, too.
 */
export function receivedTexts(errorText: string, secrets: readonly string[] = []): string[] {
  const found: string[] = [];
  const add = (text: string): void => {
    // A page shows the lines of a text one by one.
    found.push(text, ...(text.includes('\n') ? text.split('\n') : []));
    if (/^\s*[[{]/.test(text)) structure(text);
  };
  /** Every value of a printed object or list. A text before a colon is a name. */
  const structure = (text: string): void => {
    for (const [raw, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*(?:"|$))(\s*:)?|(?<![\w.-])-?\d+(?:\.\d+)?(?![\w.])|\b(?:true|false)\b/g)) {
      if (colon === undefined) add(quoted === undefined ? raw : unescaped(quoted));
    }
  };
  withoutReceived(errorText, secrets, (raw) => {
    const value = raw.trim().replace(/,$/, '');
    if (STATE_RE.test(value) || /^(?:null|\[masked [a-z]+\])$/.test(value)) return;
    if (/^(?:[A-Z]\w* )?[[{]/.test(value)) return structure(value);
    // The lines after a quoted text belong to the value, but not to the text.
    const quoted = /^"(?:[^"\\]|\\[^])*"/.exec(value)?.[0];
    if (quoted !== undefined) add(unescaped(quoted));
    add(quoted === undefined ? value.replace(/^["'`]/, '') : value.slice(quoted.length));
  });
  return [...new Set(found.map((text) => text.replace(/\s+/g, ' ').trim()).filter((text) => /[\p{L}\p{N}]/u.test(text) && !/^\[masked [a-z]+\]$/.test(text)))];
}

/** A page without these texts. The attributes of an element, such as `[level=1]`, are none of its values. */
export function maskTexts(page: string, texts: readonly string[]): string {
  const escaped = [...texts].sort((a, b) => b.length - a.length).map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'));
  if (escaped.length === 0) return page;
  const pattern = new RegExp(`(\\[[a-z]+(?:=[^\\]\\n]*)?\\])|(?<![\\p{L}\\p{N}])(?:${escaped.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  return page.replace(pattern, (whole, attribute: string | undefined) => (attribute === undefined ? '[masked text]' : whole));
}
