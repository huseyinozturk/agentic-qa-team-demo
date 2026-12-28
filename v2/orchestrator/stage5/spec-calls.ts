// Which HTTP calls a spec makes, and which name of the spec holds which answer.
//
// The classifier and the draft guard both compare a spec with a trace and with
// the documents of the customer. Both need the same three facts: the method and
// address of a call, the value it sends for a field, and the place in an answer
// that an expression reads. Everything is read from the syntax tree. What only a
// run would tell is `null`, and a caller treats that as "not known".
import ts from 'typescript';
import { memberOf, propertyKey, unwrapped } from '../mapping-ast.ts';
import { normalizedPath } from './contract-slice.ts';
import type { DiagnosticCall, ValueShape } from './diagnostic-recorder.ts';
import { isPlainObject } from './shared.ts';
import { valuesOf, type SpecFacts } from './spec-compare.ts';

const METHOD_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
/** Methods of Playwright's HTTP client that name their HTTP method. */
const CLIENT_METHODS: ReadonlySet<string> = new Set(['delete', 'get', 'head', 'patch', 'post', 'put']);
/** Calls that change something, as far as HTTP says so. */
export const isMutating = (method: string): boolean => !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());

/** What an identifier stands for when it has exactly one value. */
function onlyValue(name: ts.Identifier, facts: SpecFacts): ts.Expression | null {
  const feeds = valuesOf(name, facts);
  return feeds.length === 1 && ts.isExpression(feeds[0]) ? feeds[0] : null;
}

export type Constant = string | number | boolean;

/** The value of an expression that no run could change; undefined for every other one. */
export function constantOf(expr: ts.Expression | undefined, facts: SpecFacts, level = 0): Constant | undefined {
  const e = expr && unwrapped(expr);
  if (!e || level > 8) return undefined;
  if (ts.isStringLiteralLike(e)) return e.text;
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return e.kind === ts.SyntaxKind.TrueKeyword;
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return -Number(e.operand.text);
  if (ts.isIdentifier(e)) {
    const value = onlyValue(e, facts);
    return value === null ? undefined : constantOf(value, facts, level + 1);
  }
  if (ts.isTemplateExpression(e)) {
    const parts = e.templateSpans.map((span) => constantOf(span.expression, facts, level + 1));
    return parts.includes(undefined) ? undefined : e.head.text + e.templateSpans.map((span, i) => `${parts[i]}${span.literal.text}`).join('');
  }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const [left, right] = [constantOf(e.left, facts, level + 1), constantOf(e.right, facts, level + 1)];
    // Only a text is put together here. A sum of numbers is no address and no literal of a case.
    return left === undefined || right === undefined || (typeof left !== 'string' && typeof right !== 'string') ? undefined : `${left}${right}`;
  }
  return undefined;
}

/** A text in which every part that only a run would tell is `{}`. */
function textWithHoles(expr: ts.Expression, facts: SpecFacts, level = 0): string {
  const e = unwrapped(expr);
  const known = constantOf(e, facts);
  if (known !== undefined) return String(known);
  if (level > 8) return '{}';
  if (ts.isTemplateExpression(e)) return e.head.text + e.templateSpans.map((span) => textWithHoles(span.expression, facts, level + 1) + span.literal.text).join('');
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return textWithHoles(e.left, facts, level + 1) + textWithHoles(e.right, facts, level + 1);
  if (ts.isIdentifier(e)) {
    const value = onlyValue(e, facts);
    return value === null || ts.isAwaitExpression(unwrapped(value)) ? '{}' : textWithHoles(value, facts, level + 1);
  }
  return '{}';
}

/** The address an argument names, or null when it is no address. A base URL that only a run knows stands before the first slash. */
function addressOf(expr: ts.Expression | undefined, facts: SpecFacts): string | null {
  if (!expr || ts.isObjectLiteralExpression(unwrapped(expr))) return null;
  const text = textWithHoles(expr, facts).replace(/^(?:\{\})+(?=\/)/, '');
  return /^(?:https?:\/\/[^/]+)?\/(?!\/)/.test(text) ? normalizedPath(text) : null;
}

export type SpecHttpCall = {
  node: ts.CallExpression;
  method: string;
  /** Every parameter is `{}`, as `normalizedPath` writes it. */
  path: string;
  /** Whether a helper sends it. Then only the convention of the helper says where the answer keeps its JSON. */
  by_helper: boolean;
};

const optionOf = (object: ts.Expression | undefined, key: string): ts.Expression | undefined => {
  const e = object && unwrapped(object);
  if (!e || !ts.isObjectLiteralExpression(e)) return undefined;
  const found = e.properties.find((entry): entry is ts.PropertyAssignment => ts.isPropertyAssignment(entry) && propertyKey(entry.name) === key);
  return found?.initializer;
};

/**
 * The method and the address of a call that sends a request in plain sight:
 * `request.post('/jobs')`, `fetch(url, { method })`, or a helper that is given both,
 * such as `api('POST', '/jobs')`. Null for every other call.
 */
export function httpCallOf(node: ts.Node, facts: SpecFacts): SpecHttpCall | null {
  if (!ts.isCallExpression(node)) return null;
  const member = memberOf(node.expression);
  const callee = unwrapped(node.expression);
  const [first, second] = node.arguments;
  const isFetch = member?.key === 'fetch' || (ts.isIdentifier(callee) && callee.text === 'fetch');
  if (isFetch || (member && CLIENT_METHODS.has(member.key))) {
    const path = addressOf(first, facts);
    if (path === null) return null;
    if (!isFetch) return { node, method: member!.key.toUpperCase(), path, by_helper: false };
    const given = optionOf(second, 'method');
    const method = given === undefined ? 'GET' : constantOf(given, facts);
    return typeof method === 'string' && METHOD_RE.test(method.toUpperCase()) ? { node, method: method.toUpperCase(), path, by_helper: false } : null;
  }
  const methods = node.arguments.flatMap((arg, i) => {
    const value = constantOf(arg, facts);
    return typeof value === 'string' && METHOD_RE.test(value) ? [{ i, method: value }] : [];
  });
  if (methods.length !== 1) return null;
  const [{ i, method }] = methods;
  const path = addressOf(node.arguments[i + 1], facts) ?? (i > 0 ? addressOf(node.arguments[i - 1], facts) : null);
  return path === null ? null : { node, method, path, by_helper: true };
}

/** Every such call of a file, in its order. */
export function httpCallsIn(root: ts.Node, facts: SpecFacts): SpecHttpCall[] {
  const out: SpecHttpCall[] = [];
  const visit = (node: ts.Node): void => {
    const call = httpCallOf(node, facts);
    if (call) out.push(call);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return out;
}

const BASE_SEGMENT_RE = /^(?:api|rest|v\d{1,3}(?:\.\d{1,3})?)$/i;

/**
 * Whether a recorded address is the one a spec names. The recorder writes `{id}` for
 * a value, so a literal id of the spec stands behind it. A base path that the spec
 * keeps in its base URL may stand before the address.
 */
export function isSameAddress(recorded: string, ofSpec: string): boolean {
  const [there, here] = [normalizedPath(recorded), normalizedPath(ofSpec)].map((path) => path.split('/').filter(Boolean));
  const extra = there.length - here.length;
  if (extra < 0 || !there.slice(0, extra).every((segment) => BASE_SEGMENT_RE.test(segment))) return false;
  return here.every((segment, i) => segment === there[extra + i] || there[extra + i] === '{}');
}

export const recordedCallsOf = (calls: readonly DiagnosticCall[], call: Pick<SpecHttpCall, 'method' | 'path'>): DiagnosticCall[] =>
  calls.filter((entry) => entry.method.toUpperCase() === call.method && isSameAddress(entry.path, call.path));

// ---------------------------------------------------------------- what an expression reads from an answer

export type AnswerRead = {
  call: SpecHttpCall;
  /** Whether `path` starts at the JSON itself, after `.json()`. */
  is_json: boolean;
  path: string[];
  /** The path uses a place in a list, or a key that only a run would tell. */
  indexed: boolean;
};

/** Names under which a helper commonly hands over the JSON of an answer. */
const JSON_HOLDERS: ReadonlySet<string> = new Set(['body', 'data', 'json', 'payload']);

/** The call whose answer an expression reads, and the place in it. Null when more than one value could stand behind a name. */
export function answerRead(expr: ts.Expression, facts: SpecFacts, level = 0): AnswerRead | null {
  let e = unwrapped(expr);
  while (ts.isAwaitExpression(e)) e = unwrapped(e.expression);
  if (level > 12) return null;
  if (ts.isPropertyAccessExpression(e)) {
    const inner = answerRead(e.expression, facts, level + 1);
    return inner && { ...inner, path: [...inner.path, e.name.text] };
  }
  if (ts.isElementAccessExpression(e)) {
    const inner = answerRead(e.expression, facts, level + 1);
    const key = unwrapped(e.argumentExpression);
    return inner && (ts.isStringLiteralLike(key) && !/^\d+$/.test(key.text) ? { ...inner, path: [...inner.path, key.text] } : { ...inner, path: [...inner.path, '[]'], indexed: true });
  }
  if (ts.isCallExpression(e)) {
    const call = httpCallOf(e, facts);
    if (call) return { call, is_json: false, path: [], indexed: false };
    const member = memberOf(e.expression);
    if (member?.key !== 'json' || e.arguments.length > 0) return null;
    const inner = answerRead(member.object, facts, level + 1);
    return inner && inner.path.length === 0 && !inner.is_json ? { ...inner, is_json: true } : null;
  }
  if (!ts.isIdentifier(e)) return null;
  const feeds = valuesOf(e, facts);
  const [pattern, source] = feeds;
  if (feeds.length === 1 && ts.isExpression(pattern)) return answerRead(pattern, facts, level + 1);
  // `const { body } = await api(...)`: the name is one step into the answer.
  if (feeds.length !== 2 || !ts.isBindingElement(pattern) || !ts.isExpression(source) || pattern.initializer || pattern.dotDotDotToken || !ts.isIdentifier(pattern.name)
    || !ts.isObjectBindingPattern(pattern.parent) || !ts.isVariableDeclaration(pattern.parent.parent)) return null;
  const key = pattern.propertyName === undefined ? pattern.name.text : ts.isBindingName(pattern.propertyName) ? pattern.propertyName.text : propertyKey(pattern.propertyName);
  const inner = key === undefined ? null : answerRead(source, facts, level + 1);
  return inner && { ...inner, path: [...inner.path, key!] };
}

/**
 * The places in the JSON of the answer that a read can mean. After `.json()` that is
 * the path itself. A helper hands the JSON over under a name of its own, so its first
 * step may be that name or a part of the JSON. A status or a header is no place in it.
 */
export function jsonPathsOf(read: AnswerRead): string[][] {
  if (read.is_json) return read.path.length === 0 ? [] : [read.path];
  if (!read.call.by_helper) return [];
  const [holder, ...rest] = read.path;
  if (holder === undefined || !JSON_HOLDERS.has(holder)) return [];
  return [...(rest.length > 0 ? [rest] : []), ...(holder === 'data' ? [read.path] : [])];
}

// ---------------------------------------------------------------- a recorded shape

const MORE_KEY = '...';

/** What a shape says about a path. `unknown` when the recorder left something out there, or a list stands in the way. */
export function shapeAt(shape: ValueShape, path: readonly string[]): 'absent' | 'unknown' | { shape: ValueShape } {
  let at: ValueShape = shape;
  for (const key of path) {
    // A step into a text or a number may be a method of it, such as `length`.
    if (!isPlainObject(at)) return 'unknown';
    const next = (at as Record<string, ValueShape>)[key];
    if (next === undefined) return Object.hasOwn(at, MORE_KEY) || Object.hasOwn(at, '*') ? 'unknown' : 'absent';
    at = next;
  }
  return { shape: at };
}

/** Every place of a shape that holds a value, and whether the shape is whole. A step into a list is `[]`. */
export function leavesOfShape(shape: ValueShape): { leaves: Array<{ path: string[]; type: string }>; whole: boolean } {
  const leaves: Array<{ path: string[]; type: string }> = [];
  let whole = true;
  const visit = (node: ValueShape, path: string[]): void => {
    if (typeof node === 'string') {
      // The recorder writes these two only where it stopped looking.
      if (/^(?:array|object)$/.test(node)) whole = false;
      leaves.push({ path, type: node });
    } else if (Array.isArray(node)) node.forEach((item) => visit(item, [...path, '[]']));
    else for (const [key, value] of Object.entries(node)) {
      if (key === MORE_KEY || key === '*') whole = false;
      else visit(value, [...path, key]);
    }
  };
  visit(shape, []);
  return { leaves, whole };
}

// ---------------------------------------------------------------- what a call sends

/** Options of an HTTP client under which the body stands. */
const BODY_OPTIONS: ReadonlySet<string> = new Set(['body', 'data', 'form', 'json', 'multipart']);

/** The fields that an object literal of a payload gives, by their dot path, with the node of each. Lists count as `[]`. */
export type PayloadField = { field: string; property: ts.PropertyAssignment | ts.ShorthandPropertyAssignment; value: ts.Expression };

function fieldsOf(expr: ts.Expression, facts: SpecFacts, at: string, out: PayloadField[], level = 0): void {
  const e = unwrapped(expr);
  if (level > 8) return;
  if (ts.isIdentifier(e)) {
    const value = onlyValue(e, facts);
    if (value !== null) fieldsOf(value, facts, at, out, level + 1);
  } else if (ts.isArrayLiteralExpression(e)) for (const item of e.elements) fieldsOf(item, facts, `${at}[]`, out, level + 1);
  else if (ts.isCallExpression(e) && memberOf(e.expression)?.key === 'stringify' && e.arguments[0]) fieldsOf(e.arguments[0], facts, at, out, level + 1);
  else if (ts.isObjectLiteralExpression(e)) for (const property of e.properties) {
    const key = ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) ? propertyKey(property.name) : undefined;
    if (key === undefined) continue;
    const entry = property as PayloadField['property'];
    const value = ts.isPropertyAssignment(entry) ? entry.initializer : entry.name;
    const field = at === '' || at.endsWith('.') ? `${at}${key}` : `${at}.${key}`;
    out.push({ field, property: entry, value });
    fieldsOf(value, facts, field, out, level + 1);
  }
}

/**
 * The fields of the body that a call sends. Of a client's options only the body counts,
 * also when a helper hands them on: `api('POST', path, { data: { title } }, { retries: 2 })`
 * sends `title` and no `retries`. A helper without such an option is given the body itself.
 */
export function payloadFields(call: SpecHttpCall, facts: SpecFacts): PayloadField[] {
  const own: PayloadField[] = [];
  for (const arg of call.node.arguments) fieldsOf(arg, facts, '', own);
  const holders = own.filter(({ field }) => BODY_OPTIONS.has(field));
  if (call.by_helper && holders.length === 0) return own;
  const out: PayloadField[] = [];
  for (const { value } of holders) fieldsOf(value, facts, '', out);
  return out;
}
