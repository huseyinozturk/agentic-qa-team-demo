// What a function of the spec does with a value that its caller hands it, when that
// function only prepares the test (docs/adr/stage5-packet-decomposition.md, "Setup calls").
//
// `await addFiller(month, 600000)` sends the number as a field of a request that
// stands somewhere else. The guard may judge it like a value in the request itself, but
// only when every use of it is a field of such a request, and when the object that holds
// it goes nowhere else either. A value that also reaches an address, a check, a condition,
// the page, a name outside of the function or an answer that is handed back is input of
// something else, and then nothing here speaks for it.
import ts from 'typescript';
import { walk } from '../audit-rework.ts';
import { memberOf, unwrapped } from '../mapping-ast.ts';
import { addressOf, bodyOf, constantOf, httpCallOf, literalOf, payloadFields, type SpecHttpCall } from './spec-calls.ts';
import { isReference, valuesOf, type SpecFacts } from './spec-compare.ts';
import type { SpecSide } from './spec-events.ts';

type IsSetup = (call: ts.CallExpression) => boolean;

/** One field of a setup request that gets an argument, or a part of one. */
export type HandedTo = {
  /** The part of the argument: `title` of `{ title }`, or nothing for the whole of it. */
  from: string;
  call: SpecHttpCall;
  /** The field of the body; nothing when the part is the body itself. */
  field: string;
  /** Whether the part is spread into the object, where a field that is not given has a value of its own. */
  is_spread: boolean;
};

const MAX_DEPTH = 4;
export const joined = (at: string, key: string): string => (at === '' ? key : key === '' ? at : `${at}.${key}`);

/**
 * Whether a value goes nowhere but into the fields of requests that prepare the test. The
 * words of `expect(answer).toBe(KIND)` stay the same when the constant `KIND` changes, so
 * a name counts by the place where its value is written, and with all of its uses.
 */
export function isSentBySetupAlone(value: ts.Expression, side: SpecSide, isSetup: IsSetup): boolean {
  let e = unwrapped(value);
  for (let depth = 0; ts.isIdentifier(e); depth += 1) {
    const [written, ...more] = valuesOf(e, side.facts);
    if (depth > 8 || !written || more.length > 0 || !ts.isExpression(written)) return false;
    e = unwrapped(written);
  }
  return goesToSetupAlone(e, side, isSetup, null, 0);
}

/** The same for a value where it is written. `field` is the property that it stands in. */
function goesToSetupAlone(value: ts.Expression, side: SpecSide, isSetup: IsSetup, field: ts.Node | null, depth: number): boolean {
  const { facts } = side;
  const e = outermost(value);
  const { parent } = e;
  const goesOn = (next: ts.Expression, at = field): boolean => goesToSetupAlone(next, side, isSetup, at, depth + 1);
  if (depth > 12) return false;
  if ((ts.isPropertyAssignment(parent) && parent.initializer === e) || (ts.isShorthandPropertyAssignment(parent) && parent.name === e)) return goesOn(parent.parent, field ?? parent);
  if (ts.isArrayLiteralExpression(parent)) return goesOn(parent);
  if (ts.isVariableDeclaration(parent) && parent.initializer === e && ts.isIdentifier(parent.name)) {
    const { text } = parent.name;
    const uses: ts.Identifier[] = [];
    walk(facts.sf, (node) => {
      if (ts.isIdentifier(node) && node.text === text && isReference(node) && valuesOf(node, facts).includes(e)) uses.push(node);
    });
    return uses.length > 0 && uses.every((use) => valuesOf(use, facts).length === 1 && goesOn(use));
  }
  if (!ts.isCallExpression(parent) || !parent.arguments.includes(e)) return false;
  if (memberOf(parent.expression)?.key === 'stringify') return goesOn(parent);
  const request = httpCallOf(parent, facts);
  if (request !== null) return isSetup(parent) && payloadFields(request, facts).some(({ property }) => property === field);
  const places = handedTo(parent, parent.arguments.indexOf(e), side, isSetup) ?? [];
  return places.length > 0 && (field !== null || places.every((place) => place.field !== ''));
}

type LocalFunction = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

/** The function of the file that a call runs; null when it is another one, or when only a run would tell. */
export function localFunctionOf(call: ts.CallExpression, facts: SpecFacts): LocalFunction | null {
  const callee = unwrapped(call.expression);
  const feeds = ts.isIdentifier(callee) ? valuesOf(callee, facts) : [];
  const [fn] = feeds.map((feed) => (ts.isExpression(feed) ? unwrapped(feed) : feed));
  return feeds.length === 1 && ts.isFunctionLike(fn) && 'body' in fn && fn.body !== undefined ? fn as LocalFunction : null;
}

const isInside = (node: ts.Node, outer: ts.Node): boolean => outer.pos <= node.pos && node.end <= outer.end;

/** The whole of `(payload as Claim)` for the `payload` in it. */
function outermost(node: ts.Expression): ts.Expression {
  let e = node;
  while (ts.isExpression(e.parent) && unwrapped(e.parent) === unwrapped(node)) e = e.parent;
  return e;
}

/** Whether an argument has a value of its own in every run. In the place of `undefined` the function takes its default, and that one stands somewhere else. */
const isGiven = (arg: ts.Expression | undefined, facts: SpecFacts): boolean =>
  arg !== undefined && (constantOf(arg, facts) !== undefined || literalOf(arg, facts) !== null || ts.isTemplateExpression(unwrapped(arg)));

/** The requests of a function that does nothing but prepare the test; null when it does more than that. */
function setupRequestsOf(fn: LocalFunction, side: SpecSide, isSetup: IsSetup, level = 0): SpecHttpCall[] | null {
  if (level > MAX_DEPTH) return null;
  const out: SpecHttpCall[] = [];
  for (const event of side.events) {
    if (!isInside(event.node, fn.body) || event.type === 'assertion') continue;
    if (!ts.isCallExpression(event.node)) return null;
    const request = httpCallOf(event.node, side.facts);
    if (request !== null) {
      if (!isSetup(event.node)) return null;
      out.push(request);
      continue;
    }
    // A helper of another file, such as one that signs somebody in, gets nothing of the argument: `handedTo` sees to that.
    if (event.type === 'import') continue;
    const inner = event.type === 'local' || event.type === 'helper' ? localFunctionOf(event.node, side.facts) : null;
    const requests = inner === null ? null : setupRequestsOf(inner, side, isSetup, level + 1);
    if (requests === null) return null;
    out.push(...requests);
  }
  return out;
}

/**
 * Every field that the argument at one place of a call reaches. Null when the function is
 * not one that only prepares the test, or when any use of the argument is something else.
 */
export function handedTo(call: ts.CallExpression, at: number, side: SpecSide, isSetup: IsSetup, level = 0): HandedTo[] | null {
  const { facts } = side;
  const fn = localFunctionOf(call, facts);
  const parameter = fn?.parameters[at];
  if (fn === null || parameter === undefined || parameter.dotDotDotToken || call.arguments.slice(0, at + 1).some(ts.isSpreadElement)) return null;
  // With a default behind it, a caller that says nothing sends a value, too, and nobody would ask what the documents say about that one.
  if (parameter.initializer !== undefined && !isGiven(call.arguments[at], facts)) return null;
  // `arguments[1]` is a use of the value that no name shows.
  let isHidden = false;
  walk(fn, (node) => {
    if (ts.isIdentifier(node) && node.text === 'arguments') isHidden = true;
  });
  const requests = isHidden ? null : setupRequestsOf(fn, side, isSetup, level);
  if (requests === null || requests.length === 0) return null;

  /** The fields that a property of a payload gives, and the objects that are a body or a part of one. */
  const fields = new Map<ts.Node, Array<{ call: SpecHttpCall; field: string }>>();
  const add = (node: ts.Node, sent: { call: SpecHttpCall; field: string }): unknown => fields.set(node, [...(fields.get(node) ?? []), sent]);
  for (const request of requests) {
    const body = bodyOf(request, facts);
    if (body?.holder) add(body.holder, { call: request, field: '' });
    const root = body && literalOf(body.value, facts);
    if (root) add(root, { call: request, field: '' });
    for (const { field, property, value } of payloadFields(request, facts)) {
      add(property, { call: request, field });
      const inner = literalOf(value, facts);
      if (inner) add(inner, { call: request, field });
    }
  }

  const reached = (sent: ReadonlyArray<{ call: SpecHttpCall; field: string }> | undefined, from: string, isSpread = false): HandedTo[] | null =>
    sent === undefined ? null : sent.map((entry) => ({ ...entry, from, is_spread: isSpread }));
  /** Every use in the function of a name that has this one value; null when the name gets another value, too. */
  const readsOf = (name: string, feed: ts.Node): ts.Identifier[] | null => {
    const binding = (facts.bindings.get(name) ?? []).find(({ feeds }) => feeds.includes(feed));
    if (binding === undefined || binding.feeds.some((other) => other !== feed && other !== parameter.initializer)) return null;
    const uses: ts.Identifier[] = [];
    walk(fn, (node) => {
      if (ts.isIdentifier(node) && node.text === name && isReference(node) && valuesOf(node, facts)[0] === feed) uses.push(node);
    });
    return uses;
  };
  /**
   * Whether an object is sent and does nothing else, up to the request itself. After
   * `sentPayload = payload` a check could compare with the very value that was repaired.
   */
  const isOnlySent = (object: ts.Expression, depth = 0): boolean => {
    const e = outermost(object);
    const { parent } = e;
    if (depth > 12) return false;
    if ((ts.isPropertyAssignment(parent) && parent.initializer === e) || (ts.isShorthandPropertyAssignment(parent) && parent.name === e)) return fields.has(parent) && isOnlySent(parent.parent, depth + 1);
    if (ts.isArrayLiteralExpression(parent)) return isOnlySent(parent, depth + 1);
    if (ts.isVariableDeclaration(parent) && parent.initializer === e && ts.isIdentifier(parent.name)) return readsOf(parent.name.text, e)?.every((use) => isOnlySent(use, depth + 1)) ?? false;
    if (!ts.isCallExpression(parent) || !parent.arguments.includes(e)) return false;
    return memberOf(parent.expression)?.key === 'stringify' ? isOnlySent(parent, depth + 1) : requests.some(({ node }) => node === parent);
  };
  /** Where one use of the value goes. */
  const follow = (node: ts.Expression, from: string, depth: number): HandedTo[] | null => {
    const e = outermost(node);
    const { parent } = e;
    if (depth > 8) return null;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === e) return ts.isCallExpression(parent.parent) && parent.parent.expression === parent ? null : follow(parent, joined(from, parent.name.text), depth + 1);
    if ((ts.isPropertyAssignment(parent) && parent.initializer === e) || (ts.isShorthandPropertyAssignment(parent) && parent.name === e)) return isOnlySent(parent.parent) ? reached(fields.get(parent), from) : null;
    if (ts.isSpreadAssignment(parent)) return isOnlySent(parent.parent) ? reached(fields.get(parent.parent), from, true) : null;
    if (ts.isVariableDeclaration(parent) && parent.initializer === e && ts.isIdentifier(parent.name)) return usesOf(parent.name.text, e, from, depth + 1);
    if (!ts.isCallExpression(parent)) return null;
    const place = parent.arguments.indexOf(e);
    if (place < 0) return null;
    if (memberOf(parent.expression)?.key === 'stringify') return follow(parent, from, depth + 1);
    const request = requests.find((entry) => entry.node === parent);
    if (request === undefined) return handedTo(parent, place, side, isSetup, level + 1)?.map((inner) => ({ ...inner, from: joined(from, inner.from) })) ?? null;
    // A helper that is given the body itself, next to nothing but the method and the address.
    const others = parent.arguments.filter((arg, i) => i !== place && constantOf(arg, facts) === undefined && addressOf(arg, facts) === null);
    return request.by_helper && others.length === 0 && addressOf(e, facts) === null ? [{ call: request, field: '', from, is_spread: false }] : null;
  };
  /** Every use of a name that has this one value; null when one of them is no field, or when the name gets another value. */
  const usesOf = (name: string, feed: ts.Node, from: string, depth: number): HandedTo[] | null => {
    const found = readsOf(name, feed)?.map((use) => follow(use, from, depth));
    return found === undefined || found.includes(null) ? null : found.flatMap((entry) => entry!);
  };

  if (ts.isIdentifier(parameter.name)) return usesOf(parameter.name.text, parameter, '', 0);
  if (!ts.isObjectBindingPattern(parameter.name)) return null;
  const parts = parameter.name.elements.map((element): HandedTo[] | null => {
    const key = element.propertyName ?? element.name;
    // A default of its own is a value that no caller shows.
    return element.dotDotDotToken || element.initializer !== undefined || !ts.isIdentifier(element.name) || !ts.isIdentifier(key) ? null : usesOf(element.name.text, element, key.text, 0);
  });
  return parts.includes(null) ? null : parts.flatMap((entry) => entry!);
}
