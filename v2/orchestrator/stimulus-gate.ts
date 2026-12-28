// Does the spec perform the event its case is about? (real)
//
// A case can declare a stimulus contract (schemas.ts): the event that causes
// the outcome, the items asserted after it, and the input that tells a correct
// application from one that ignores the rule. This module reads the spec's
// syntax tree and checks that the event is there, that it runs, that the checks
// stand on the right side of it, and that it is of the declared kind. It runs
// nothing: stimulus-deletion.ts runs the spec without the event.
//
// What it cannot see: whether the chosen data really discriminates. An update
// that writes the value already stored is an event here; deletion finds it.
//
// Everything is general: no name, route or value of an application under test.
// What surely runs, and what it does, is worked out in stimulus-trace.ts.
import ts from 'typescript';
import type { AtomicRule, TestCase } from '../schemas.ts';
import { cuePack, LANGUAGE_PACK_IDS, REFUSAL_CONTRACT_KINDS, refusalCues, type RefusalCueKind } from './cue-packs.ts';
import {
  ancestors, ASYNC_MATCHERS, callbackCall, conditionalReason, containsNode, droppedReason, DROPPING_METHODS, enclosingFunction, expressionKey,
  HOOK_NAMES, isHttpClient, isNegativeMatcher, isPromiseCombinator, lineAt, memberOf, oneLine, outerExpression, propertyKey,
  STATIC_OUTCOME_MATCHERS, testCallFor, unwrapped, type AssertionRef, type AstAnalysis, type AstAssertion,
} from './mapping-ast.ts';
import {
  assignedNames, bindArguments, canonical, declarationOf, functionBehind, GROWS_OR_SHRINKS, HANDLER_METHODS, helperOf, inPageFunction, isAssignment,
  isAwaited, isFetch, isLocalData, isStep, isUndefined, listLength, locatorKey, NOWHERE, objectValue, outer, resolve, scopeOf, staticNumber, staticText,
  trace, WAITS, type Action, type Place, type Scope, type Trace,
} from './stimulus-trace.ts';

export type StimulusRuleId =
  | 'missing-stimulus'
  | 'duplicate-stimulus'
  | 'stimulus-not-executed'
  | 'stimulus-no-event'
  | 'stimulus-order'
  | 'stimulus-not-concurrent'
  | 'stimulus-single-filter'
  | 'stimulus-no-receipt'
  | 'stimulus-returns-value';

export type StimulusFinding = {
  rule: StimulusRuleId;
  severity: 'error';
  file: string;
  line: number;
  message: string;
  item_id?: string;
  code?: string;
};

/** The statement of the spec that performs the stimulus, as offsets into the source text. */
export type StimulusSpan = {
  marker: string;
  form: 'step' | 'comment';
  /** The statement without its leading comments. */
  start: number;
  end: number;
  line: number;
  /** What the spec calls the Playwright test object (`test`, or an alias). */
  testRoot: string;
};

export const STIMULUS_LABEL = 'stimulus: ';

// ---------------------------------------------------------------- finding the span

const MARKER_TEXT = /^stimulus:\s*([a-z][a-z0-9-]*)$/;
type Located = { marker: string; form: StimulusSpan['form']; node: ts.Node; statement: ts.Statement | null; call?: ts.CallExpression };

function stepLabel(call: ts.CallExpression, roots: Set<string>): string | null {
  const callee = memberOf(call.expression);
  if (callee?.key !== 'step' || !ts.isIdentifier(callee.object) || !roots.has(callee.object.text)) return null;
  const label = call.arguments[0];
  return label && ts.isStringLiteralLike(label) ? label.text.trim() : null;
}

/** The statement a step call stands in when it is awaited there and nothing else happens in it. */
function ownStatement(call: ts.CallExpression): ts.Statement | null {
  const awaited = outerExpression(call).parent;
  if (!awaited || !ts.isAwaitExpression(awaited)) return null;
  const value = outerExpression(awaited);
  const parent = value.parent;
  if (ts.isExpressionStatement(parent)) return parent;
  if (ts.isBinaryExpression(parent) && parent.right === value && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isExpressionStatement(parent.parent)) {
    return parent.parent;
  }
  if (ts.isVariableDeclaration(parent) && ts.isVariableDeclarationList(parent.parent) && parent.parent.declarations.length === 1 && ts.isVariableStatement(parent.parent.parent)) {
    return parent.parent.parent;
  }
  return null;
}

/** Every stimulus the spec marks, by step label or by comment; one statement marked both ways counts once. */
function locateStimuli(sf: ts.SourceFile, roots: Set<string>): Located[] {
  const steps: Located[] = [];
  const comments: Located[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const marker = MARKER_TEXT.exec(stepLabel(node, roots) ?? '')?.[1];
      if (marker) steps.push({ marker, form: 'step', node, statement: ownStatement(node), call: node });
    }
    if (ts.isStatement(node)) {
      const start = node.getStart(sf);
      for (const range of ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? []) {
        const text = sf.text.slice(range.pos, range.end).replace(/^\/[/*]+|\*\/$/g, '').trim();
        const marker = MARKER_TEXT.exec(text)?.[1];
        // "Immediately before": a blank line in between leaves the comment on its own.
        if (marker && !/\n[^\S\n]*\r?\n/.test(sf.text.slice(range.end, start))) comments.push({ marker, form: 'comment', node, statement: node });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [
    ...steps,
    ...comments.filter((c) => !steps.some((step) => step.statement === c.statement && step.marker === c.marker)),
  ].sort((a, b) => a.node.getStart(sf) - b.node.getStart(sf));
}

// ---------------------------------------------------------------- concurrency

/** The largest number of events that are surely in flight at the same time in what the stimulus runs. */
function concurrentEvents(part: Trace, scope: Scope): number {
  const sends = (node: ts.Node, place: Place): boolean => trace(node, scope, place).actions.some((a) => a.kind === 'event');
  const awaitWithin = (root: ts.Node, from: number, to: number): boolean => ts.forEachChild(root, (n) =>
    (!ts.isFunctionLike(n) && ((ts.isAwaitExpression(n) && n.getStart() >= from && n.getEnd() <= to) || awaitWithin(n, from, to))) || undefined) ?? false;
  type Start = { node: ts.Node; count: number };
  /** Starts with no await between them overlap; one await lets the earlier ones finish. */
  const together = (starts: Start[]): number => {
    let most = 0;
    let running = 0;
    let previous: ts.Node | undefined;
    for (const start of [...starts].sort((a, b) => a.node.getStart() - b.node.getStart())) {
      const root = enclosingFunction(start.node) ?? start.node.getSourceFile();
      if (previous && awaitWithin(root, previous.getEnd(), start.node.getStart())) running = 0;
      const loop = ancestors(start.node).find((n) => ts.isIterationStatement(n, false) || ts.isFunctionLike(n));
      const waits = loop && ts.isIterationStatement(loop, false) && awaitWithin(loop.statement, loop.statement.getStart(), loop.statement.getEnd());
      running += waits ? Math.min(start.count, 1) : start.count;
      most = Math.max(most, running);
      previous = start.node;
    }
    return most;
  };
  // `isAwaited` looks at the whole statement, so a call that is only started here still counts.
  const started = (expr: ts.Expression, place: Place, seen = new Set<ts.Node>()): number => {
    const node = unwrapped(expr);
    if (seen.has(node) || ts.isAwaitExpression(node)) return 0;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const declared = declarationOf(node);
      if (declared && ts.isParameter(declared)) {
        const bound = place.env.get(node.text);
        return bound ? started(bound.expr, bound.place, seen) : 0;
      }
      if (!declared?.initializer || !part.ran.has(declared)) return 0;
      const starts: Start[] = [{ node: declared, count: started(declared.initializer, place, seen) }];
      for (const { node: n, place: at, times } of part.reached) {
        const callee = ts.isCallExpression(n) ? memberOf(n.expression) : null;
        if (ts.isCallExpression(n) && callee?.key === 'push' && ts.isIdentifier(callee.object) && declarationOf(callee.object) === declared) {
          starts.push({ node: n, count: n.arguments.reduce((sum, arg) => sum + started(arg, at, seen), 0) * times });
        }
      }
      return together(starts);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.reduce((sum, el) => sum + started(ts.isSpreadElement(el) ? el.expression : el, place, seen), 0);
    }
    if (ts.isCallExpression(node)) {
      const callee = memberOf(node.expression);
      if (callee && (callee.key === 'map' || callee.key === 'from')) {
        const callback = node.arguments.map((arg) => functionBehind(arg, scope, place)).find((fn) => fn !== undefined);
        if (callback) return sends(callback.fn.body, callback.place) ? listLength(callee.key === 'from' ? node : callee.object, place).min : 0;
      }
    }
    return sends(node, place) ? 1 : 0;
  };

  let most = 0;
  const kept = new Map<ts.Node, Start>();
  for (const { node: n, place } of part.reached) {
    if (ts.isCallExpression(n) && isPromiseCombinator(n) && ['all', 'allSettled'].includes(memberOf(n.expression)?.key ?? '') && n.arguments[0]) {
      most = Math.max(most, started(n.arguments[0], place));
    }
    const value = ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer ? unwrapped(n.initializer) : undefined;
    if (value && ts.isCallExpression(value) && sends(value, place)) kept.set(n, { node: n, count: 1 });
  }
  // `const a = send(); const b = send(); await a; await b;`: both run until the first await.
  const byFunction = Map.groupBy(kept.values(), ({ node }) => enclosingFunction(node));
  for (const starts of byFunction.values()) most = Math.max(most, together(starts));

  const events = part.actions.filter((a) => a.kind === 'event');
  const clicksTwice = ({ method, call, place }: Action): boolean => method === 'dblclick' || call.arguments.some((arg) => {
    const count = objectValue(arg, 'clickCount', place);
    return count !== undefined && (staticNumber(count.expr, count.place) ?? 0) >= 2;
  });
  if (events.some(clicksTwice)) most = Math.max(most, 2);
  // Two synchronous clicks in one page function leave the application no time in between.
  const inPage = Map.groupBy(events.filter((a) => !ts.isAwaitExpression(outer(a.call).parent)), (a) => inPageFunction(a.call));
  for (const [page, clicks] of inPage) if (page) most = Math.max(most, together(clicks.map((a) => ({ node: a.call, count: a.times }))));
  return most;
}

// ---------------------------------------------------------------- filters

const NOT_A_FILTER = /^(?:page|per_?page|page_?size|page_?number|limit|size|offset|skip|take|cursor|sort|sort_?by|order|order_?by|direction|dir|_|_?t|ts|timestamp)$/i;
const FILTER_CONTAINERS = new Set(['params', 'query', 'searchParams', 'data', 'body', 'json', 'form', 'filters', 'filter', 'where', 'criteria']);
const REQUEST_OPTIONS = new Set([
  'headers', 'timeout', 'method', 'failOnStatusCode', 'ignoreHTTPSErrors', 'maxRedirects', 'maxRetries', 'multipart', 'signal', 'token', 'waitUntil', 'referer',
  'credentials', 'cache', 'mode', 'redirect', 'integrity', 'keepalive', 'referrer', 'referrerPolicy',
]);
const NOT_A_FILTER_CONTROL = /apply|search(?!box)|submit|filters?\b|clear|reset|close|uygula|\bara\b|temizle|gönder|sıfırla|kapat/i;

const isEmptyValue = (value: ts.Expression, place: Place): boolean => {
  const { expr: node } = resolve(value, place);
  return (ts.isStringLiteralLike(node) && node.text.trim() === '') || node.kind === ts.SyntaxKind.NullKeyword || isUndefined(node);
};

/** One name for a query key however it is written: `GENRE`, `genre[]` and `%67enre` are `genre`. */
function filterName(key: string): string {
  let name = key.replaceAll('+', ' ');
  try {
    name = decodeURIComponent(name);
  } catch {
    // Not a valid escape: the key as it stands.
  }
  return name.trim().toLowerCase().replace(/\[\d*\]$/, '');
}

/** The names of the filters one request carries, in its address, its parameters or its body. */
function requestFilters(call: ts.CallExpression, plainObjects: boolean, start: Place): Set<string> {
  const keys = new Set<string>();
  const seen = new Set<ts.Node>();
  const add = (key: string): void => {
    const name = filterName(key);
    if (name && !name.includes('§') && !NOT_A_FILTER.test(name)) keys.add(name);
  };
  const addQuery = (text: string): void => {
    for (const pair of text.split('#')[0].split('&')) {
      const at = pair.indexOf('=');
      if (at > 0 && pair.slice(at + 1).trim() !== '') add(pair.slice(0, at));
    }
  };
  const read = (expr: ts.Expression, place: Place, depth: 'argument' | 'container'): void => {
    const node = unwrapped(expr);
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const declared = declarationOf(node);
      const bound = declared && ts.isParameter(declared) ? place.env.get(node.text) : declared?.initializer && ts.isIdentifier(declared.name) ? { expr: declared.initializer, place } : undefined;
      if (bound) read(bound.expr, bound.place, depth);
      // `params.set('genre', ...)` between the declaration and the call.
      containsNode(enclosingFunction(node) ?? node.getSourceFile(), (n) => {
        if (!ts.isCallExpression(n) || n.getEnd() > node.getStart()) return false;
        const callee = memberOf(n.expression);
        const target = callee && (memberOf(callee.object)?.key === 'searchParams' ? memberOf(callee.object)!.object : callee.object);
        if (callee && ['set', 'append'].includes(callee.key) && target && ts.isIdentifier(target) && target.text === node.text && n.arguments[1] && !isEmptyValue(n.arguments[1], place)) {
          add(staticText(n.arguments[0], place));
        }
        return false;
      });
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isBinaryExpression(node)) {
      const text = staticText(node, place);
      if (text.includes('?')) addQuery(text.slice(text.indexOf('?') + 1));
      else if (depth === 'container') addQuery(text);
      containsNode(node, (n) => {
        if (n !== node && ts.isExpression(n) && (ts.isIdentifier(n) || ts.isNewExpression(n))) read(n, place, 'argument');
        return false;
      });
    } else if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
      const inContainer = ts.isNewExpression(node) && node.expression.getText() === 'URLSearchParams';
      for (const arg of node.arguments ?? []) read(arg, place, inContainer || /stringify$/.test(node.expression.getText()) ? 'container' : 'argument');
      const object = ts.isCallExpression(node) ? memberOf(node.expression)?.object : undefined;
      if (object) read(object, place, depth);
    } else if (ts.isPropertyAccessExpression(node)) {
      const value = resolve(node, place);
      if (value.expr === node) read(node.expression, place, depth);
      else read(value.expr, value.place, depth);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const p of node.properties) {
        if (ts.isSpreadAssignment(p)) read(p.expression, place, depth);
        const key = p.name && propertyKey(p.name);
        const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
        if (!key || !value) continue;
        const { expr: inner } = resolve(value, place);
        if (FILTER_CONTAINERS.has(key) && !ts.isStringLiteralLike(inner) && !ts.isNumericLiteral(inner)) read(value, place, 'container');
        else if ((depth === 'container' || (plainObjects && !REQUEST_OPTIONS.has(key))) && !isEmptyValue(value, place)) add(key);
      }
    }
  };
  for (const arg of call.arguments) read(arg, start, 'argument');
  return keys;
}

/** The most filters the stimulus combines: in one request, or as separate controls of one page. */
function combinedFilters(actions: readonly Action[], scope: Scope): number {
  let inRequest = 0;
  let inAddress = 0;
  const count = (call: ts.CallExpression, place: Place): void => {
    const callee = memberOf(call.expression);
    const plain = !(isFetch(call) || (callee && isHttpClient(callee.object, call)));
    inRequest = Math.max(inRequest, requestFilters(call, plain, place).size);
  };
  for (const action of actions) {
    if (action.kind === 'navigate') inAddress = Math.max(inAddress, requestFilters(action.call, false, action.place).size);
    else if (!action.ui) count(action.call, action.place);
  }
  // The caller of a helper names the filters: `listItems({ genre, year })`.
  for (const at of new Set(actions.filter((a) => !a.ui).map((a) => a.at))) {
    if (ts.isCallExpression(at) && helperOf(at, scope) && !actions.some((a) => a.call === at)) count(at, NOWHERE);
  }
  const controls: string[] = [];
  let opener: string | null = null;
  for (const { receiver, method, call, place } of actions.filter((a) => a.ui && a.kind === 'event')) {
    const clicked = ['click', 'tap', 'dblclick', 'press', 'dispatchEvent'].includes(method);
    const value = call.arguments[0];
    const option = clicked && /getByRole\("(?:option|menuitem\w*)"/.test(receiver);
    if (method === 'clear' || (value && ['fill', 'type', 'pressSequentially', 'selectOption'].includes(method) && isEmptyValue(value, place))) continue;
    if (clicked && (method === 'press' || NOT_A_FILTER_CONTROL.test(receiver))) {
      opener = null;
      continue;
    }
    // The click that opened a list and the click on its option set one filter.
    if (option && opener) controls.splice(controls.indexOf(opener), 1);
    controls.push(option ? `${opener ?? ''}>${receiver}` : receiver);
    opener = clicked && !option ? receiver : null;
  }
  return Math.max(inRequest, inAddress + new Set(controls).size);
}

// ---------------------------------------------------------------- where code runs

type Site = { at: 'test'; node: ts.Node } | { at: 'before' } | { at: 'elsewhere' };

const isAsyncFunction = (fn: ts.Node): boolean => ts.canHaveModifiers(fn) && Boolean(ts.getModifiers(fn)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));

/** What declares a function that is called by name or as a method; null for an inline callback. */
function declarationOfFunction(fn: ts.Node): ts.Node | null {
  if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) return fn;
  const holder = outer(fn).parent;
  if (ts.isVariableDeclaration(holder)) return holder;
  return ts.isPropertyDeclaration(holder) || ts.isPropertyAssignment(holder) ? fn : null;
}

/** Where in `test` a node runs: at its own place, or at the calls of the helper that holds it. */
function sitesOf(node: ts.Node, test: ts.CallExpression, ast: AstAnalysis, scope: Scope, seen: readonly ts.Node[] = []): Site[] {
  const { spec, sources } = ast;
  for (let current: ts.Node = node; ;) {
    const fn = enclosingFunction(current);
    if (!fn) return [{ at: 'elsewhere' }];
    const declared = declarationOfFunction(fn);
    if (declared) {
      if (seen.includes(fn)) return [];
      const sites: Site[] = [];
      for (const { sourceFile } of sources) {
        containsNode(sourceFile, (n) => {
          if (ts.isCallExpression(n) && helperOf(n, scope)?.fn.declaration === declared) sites.push(...sitesOf(n, test, ast, scope, [...seen, fn]));
          return false;
        });
      }
      return sites;
    }
    const call = callbackCall(fn);
    if (!call) {
      // `await (async () => { ... })()` runs where it stands.
      const called = outer(fn).parent;
      if (!ts.isCallExpression(called)) return [{ at: 'elsewhere' }];
      current = called;
      continue;
    }
    if (call === test) return [{ at: 'test', node }];
    const name = memberOf(call.expression)?.key ?? (ts.isIdentifier(call.expression) ? call.expression.text : '');
    if (HOOK_NAMES.has(name)) return [{ at: name.startsWith('before') ? 'before' : 'elsewhere' }];
    // A handler runs when something else happens. These list methods drop the promise of an async callback; a synchronous check in `forEach` still counts.
    if (HANDLER_METHODS.has(name) || (DROPPING_METHODS.has(name) && (isAsyncFunction(fn) || name !== 'forEach'))) return [{ at: 'elsewhere' }];
    if (ts.isIdentifier(call.expression) && spec.testRoots.has(call.expression.text)) return [{ at: 'elsewhere' }];
    current = call;
  }
}

const refSites = (ref: AssertionRef, test: ts.CallExpression, ast: AstAnalysis, scope: Scope): Site[] => sitesOf(ref.call ?? ref.assertion.matcherCall, test, ast, scope);

/**
 * Whether every function around a statement is waited for: an async callback of
 * an awaited `test.step`, an awaited function called in place, or an async
 * callback that a helper of this workspace is shown to call.
 */
function stepsAreAwaited(statement: ts.Statement, test: ts.CallExpression, scope: Scope): boolean {
  for (let fn = enclosingFunction(statement); fn; fn = enclosingFunction(fn)) {
    const call = callbackCall(fn);
    if (call === test) return true;
    const called = call ?? outer(fn).parent;
    if (!isAsyncFunction(fn) || !ts.isCallExpression(called) || !isAwaited(called, scope.roots)) return false;
    const step = memberOf(called.expression);
    const isTestStep = step?.key === 'step' && ts.isIdentifier(step.object) && scope.roots.has(step.object.text);
    if (call && !isTestStep && !helperOf(called, scope)) return false;
  }
  return false;
}

// ---------------------------------------------------------------- receipt

/** Whether the value of `root` comes from a node: `409 || answer`, `typeof answer` and `!!answer` say nothing about the answer. */
function comesFrom(root: ts.Node, wanted: (node: ts.Node) => boolean): boolean {
  const bare = (expr: ts.Expression): boolean => {
    const node = unwrapped(expr);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return bare(node.operand);
    return ts.isIdentifier(node) || ts.isAwaitExpression(node);
  };
  const isNothing = (expr: ts.Expression): boolean => isUndefined(expr) || unwrapped(expr).kind === ts.SyntaxKind.NullKeyword;
  const visit = (node: ts.Node): boolean => {
    if (wanted(node)) return true;
    if (ts.isTypeOfExpression(node) || ts.isVoidExpression(node)) return false;
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken && bare(node.operand)) return false;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Boolean' && node.arguments[0] && bare(node.arguments[0])) return false;
    if (ts.isConditionalExpression(node)) return visit(node.condition);
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if ([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(operator)) return visit(node.left);
      if (operator === ts.SyntaxKind.CommaToken) return visit(node.right);
      if (isNothing(node.left) || isNothing(node.right)) return false;
    }
    return ts.forEachChild(node, (child) => visit(child) || undefined) ?? false;
  };
  return visit(root);
}

const isNameUse = (n: ts.Node): n is ts.Identifier => ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n);
const usesName = (root: ts.Node, names: ReadonlySet<string>): boolean => comesFrom(root, (n) => isNameUse(n) && names.has(n.text));

const isEmptyList = (node: ts.Expression): boolean => ts.isArrayLiteralExpression(node) && node.elements.length === 0;

/** An expected value every answer has: `expect.anything()`, `{}`, an empty text, or an object of such values. */
function matchesEverything(expr: ts.Expression): boolean {
  const { expr: node } = resolve(expr);
  if (isUndefined(node) || node.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isStringLiteralLike(node)) return node.text === '';
  if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) return /^\/\^?(?:\.[*+]|\[\\s\\S\][*+])?\$?\/\w*$/.test(node.getText());
  if (ts.isObjectLiteralExpression(node)) return node.properties.every((p) => ts.isPropertyAssignment(p) && matchesEverything(p.initializer));
  if (ts.isArrayLiteralExpression(node)) return node.elements.length > 0 && node.elements.every((el) => !ts.isSpreadElement(el) && matchesEverything(el));
  const callee = ts.isCallExpression(node) ? memberOf(node.expression) : null;
  if (!ts.isCallExpression(node) || !callee) return false;
  if (['anything', 'any'].includes(callee.key)) return true;
  return ['objectContaining', 'arrayContaining', 'stringContaining', 'stringMatching'].includes(callee.key) && (!node.arguments[0] || isEmptyList(resolve(node.arguments[0]).expr) || matchesEverything(node.arguments[0]));
}

const RESPONSE_FIELDS = /^(?:status|statusCode|statusText|ok|headers?|body|data|url|text|json|length)$/i;

/** Whether an assertion on an answer also holds for an answer that says something else, or for none. */
function saysNothing(assertion: AstAssertion, actual: ts.Expression): boolean {
  const { matcher, not } = assertion;
  const [first, second] = assertion.matcherArgs;
  const text = expressionKey(actual, assertion.sourceFile);
  if (matcher === 'toBeOK') return false;
  // `expect(answer.ok()).toBeFalsy()` is a verdict on the answer, `expect(answer).toBeTruthy()` is none.
  if (/\.ok(?:\(\))?$/.test(text) && (['toBeTruthy', 'toBeFalsy'].includes(matcher) || (matcher === 'toBe' && first && [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(unwrapped(first).kind)))) return false;
  if (not || STATIC_OUTCOME_MATCHERS.has(matcher) || matcher === 'toBeInstanceOf') return true;
  if (matcher === 'toHaveProperty') {
    if (second) return matchesEverything(second);
    return !first || RESPONSE_FIELDS.test(staticText(first));
  }
  const bound = first && staticNumber(first);
  const status = /\.status(?:Code)?(?:\(\))?$/.test(text);
  if (/^toBeGreaterThan(?:OrEqual)?$/.test(matcher)) {
    const least = bound === undefined ? undefined : matcher === 'toBeGreaterThan' ? bound + 1 : bound;
    return least !== undefined && least <= (status ? 200 : 0);
  }
  if (/^toBeLessThan(?:OrEqual)?$/.test(matcher)) return bound !== undefined && status && bound >= 599;
  if (assertion.matcherArgs.length > 0 && assertion.matcherArgs.every((arg) => matchesEverything(arg))) return true;
  return assertion.matcherArgs.some((arg) => expressionKey(arg, assertion.sourceFile) === text);
}

/** Whether an assertion on recorded traffic fails when nothing was recorded. */
function needsTraffic(assertion: AstAssertion, recorded: ReadonlySet<string>): boolean {
  if (assertion.not) return false;
  const [first] = assertion.matcherArgs;
  if (!first || usesName(first, recorded)) return false;
  const { expr } = resolve(first);
  const bound = staticNumber(first);
  switch (assertion.matcher) {
    case 'toBe': case 'toEqual': case 'toStrictEqual': case 'toHaveLength': case 'toHaveCount':
      return bound !== 0 && !Object.is(bound, -0) && !isEmptyList(expr) && !matchesEverything(first);
    case 'toBeGreaterThan': return bound === undefined || bound >= 0;
    case 'toBeGreaterThanOrEqual': return bound === undefined || bound >= 1;
    case 'toContain': case 'toContainEqual': case 'toMatchObject': return !isEmptyList(expr) && !matchesEverything(first);
    default: return false;
  }
}

/** What the test itself typed, ticked or clicked stays there; that is no reaction of the application. */
const OWN_STATE = new Set([
  'toHaveValue', 'toHaveValues', 'toBeChecked', 'toBeFocused', 'toHaveAttribute', 'toHaveJSProperty', 'toBeVisible', 'toBeEnabled', 'toBeAttached', 'toBeEditable', 'toBeInViewport',
]);

/** Whether the test shows that the event reached the application: its answer, its traffic, or a visible reaction. */
function hasReceipt(testCase: TestCase, ast: AstAnalysis, scope: Scope, test: ts.CallExpression, span: ts.Node, events: readonly Action[], whole: Trace): boolean {
  const sf = ast.spec.sourceFile;
  const start = span.getStart(sf);
  const end = span.getEnd();
  const sending = Math.min(...events.map((e) => e.at.getStart(sf)));
  const sent = Math.min(...events.map((e) => e.at.getEnd()));
  const all = whole.actions;
  const others = all.filter((a) => a.kind !== 'navigate' && !events.includes(a) && (a.kind === 'read' || a.at.getStart(sf) >= end)).map((a) => a.at);
  const holds = (root: ts.Node, nodes: readonly ts.Node[]): boolean => containsNode(root, (n) => nodes.includes(n));
  const eventNodes = events.map((e) => e.at);
  const gives = (root: ts.Node, names: ReadonlySet<string>): boolean => comesFrom(root, (n) => eventNodes.includes(n)) || usesName(root, names);

  // Names that hold the event's answer, a wait for its traffic, or what a listener recorded.
  const answers = new Set<string>();
  const waits = new Set<string>();
  const recorded = new Set<string>();
  const bindings: Array<{ target: ts.Node; value: ts.Expression; node: ts.Node }> = [];
  containsNode(test, (n) => {
    if (ts.isVariableDeclaration(n) && n.initializer) bindings.push({ target: n.name, value: n.initializer, node: n });
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) bindings.push({ target: n.left, value: n.right, node: n });
    const callee = ts.isCallExpression(n) ? memberOf(n.expression) : null;
    if (ts.isCallExpression(n) && callee && ['on', 'once', 'route'].includes(callee.key)) {
      const topic = n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) ? n.arguments[0].text : '';
      if (callee.key === 'route' || ['request', 'response', 'requestfinished'].includes(topic)) {
        for (const handler of n.arguments.slice(1)) containsNode(handler, (inner) => {
          const push = ts.isCallExpression(inner) ? memberOf(inner.expression) : null;
          if (push?.key === 'push' && ts.isIdentifier(push.object)) recorded.add(push.object.text);
          if (isAssignment(inner) && ts.isIdentifier(inner.left)) recorded.add(inner.left.text);
          if (isStep(inner) && ts.isIdentifier(inner.operand)) recorded.add(inner.operand.text);
          return false;
        });
      }
    }
    return false;
  });
  const isWait = (n: ts.Node): boolean => ts.isCallExpression(n) && WAITS.has(memberOf(n.expression)?.key ?? '');
  const awaits = whole.reached.map(({ node }) => node).filter((n): n is ts.AwaitExpression => ts.isAwaitExpression(n) && n.getSourceFile() === sf);
  for (const b of bindings) {
    if (!isWait(unwrapped(b.value)) || b.node.getStart(sf) >= end) continue;
    // A wait that was over before the event saw something else.
    for (const name of assignedNames(b.target)) {
      if (!awaits.some((n) => n.getEnd() <= sending && n.getStart(sf) >= b.node.getEnd() && usesName(n.expression, new Set([name])))) waits.add(name);
    }
  }
  for (let size = -1; size !== answers.size;) {
    size = answers.size;
    for (const b of bindings) {
      // A later read that merely uses an id of the answer is not the answer.
      const fromEvent = b.node.getEnd() > start && !holds(b.value, others) && gives(b.value, answers);
      if (fromEvent && !waits.has(assignedNames(b.target)[0])) for (const name of assignedNames(b.target)) answers.add(name);
    }
  }

  // The request was seen: `await Promise.all([page.waitForResponse(...), button.click()])`, or a wait started before the event was over and awaited after it.
  const limit = Math.min(...all.filter((a) => a.kind !== 'read' && a.at.getStart(sf) >= end).map((a) => a.at.getStart(sf)), Infinity);
  const proves = (expr: ts.Expression): boolean => {
    const node = unwrapped(expr);
    return isWait(node) ? node.getStart(sf) >= start && node.getStart(sf) < end : ts.isIdentifier(node) && waits.has(node.text);
  };
  const waited = awaits.some((n) => {
    if (n.getEnd() < sent || n.getStart(sf) >= limit) return false;
    const value = unwrapped(n.expression);
    if (!isPromiseCombinator(value)) return proves(value);
    // In `Promise.all([wait, reload])` the reload may be what was seen.
    const list = value.arguments[0] && unwrapped(value.arguments[0]);
    const foreign = all.some((a) => !events.includes(a) && a.at.getStart(sf) >= value.getStart(sf) && a.at.getEnd() <= value.getEnd());
    return memberOf(value.expression)?.key === 'all' && !foreign && list !== undefined && ts.isArrayLiteralExpression(list) && list.elements.some(proves);
  });
  if (waited) return true;

  const checkKey = (a: AstAssertion): string => `${canonical(a.expectCall.arguments[0] ?? a.expectCall)}|${a.not}|${a.matcher}|${a.matcherArgs.map((arg) => canonical(arg)).join(',')}`;
  const placed = ast.assertions.flatMap((assertion) => sitesOf(assertion.matcherCall, test, ast, scope)
    .flatMap((site) => (site.at === 'test' ? [{ assertion, node: site.node, pos: site.node.getStart(sf), end: site.node.getEnd() }] : [])));
  const earlier = new Set(placed.filter((p) => p.pos < start).map((p) => checkKey(p.assertion)));
  // A visible reaction has to be an outcome of the case. "Unchanged" also holds when nothing arrived.
  const unchanged = new Set(testCase.steps.flatMap((s) => s.items).filter((item) => (item as { role?: unknown }).role === 'unchanged').map((item) => item.id));
  const outcomes = testCase.stimulus_contract!.outcome_item_ids.filter((id) => !unchanged.has(id)).flatMap((id) => (ast.itemAssertionRefs.get(id) ?? [])
    .flatMap((ref) => refSites(ref, test, ast, scope).flatMap((site) => (site.at === 'test' ? [{ assertion: ref.assertion, node: site.node }] : []))));

  return placed.some(({ assertion, node, pos, end: siteEnd }) => {
    const actual = assertion.expectCall.arguments[0];
    const inHelper = node !== assertion.matcherCall;
    // The check itself has to run, at its place in the test and inside its helper.
    if (!actual || siteEnd < sent || pos < start || !whole.ran.has(node) || !whole.ran.has(assertion.matcherCall)) return false;
    if (!saysNothing(assertion, actual)) {
      if (!inHelper && !holds(actual, others) && gives(actual, answers)) return true;
      // The answer goes through a checking helper: `expectRefused(response)`.
      const params = new Set((enclosingFunction(assertion.matcherCall) as ts.SignatureDeclaration | null)?.parameters.flatMap((p) => assignedNames(p.name)) ?? []);
      if (inHelper && ts.isCallExpression(node) && !holds(node, others) && usesName(actual, params) && node.arguments.some((arg) => gives(arg, answers))) return true;
    }
    // The rest reads the application's state.
    if (pos >= limit) return false;
    if (!inHelper && usesName(actual, recorded) && needsTraffic(assertion, recorded)) return true;
    const visible = ASYNC_MATCHERS.has(assertion.matcher) && !assertion.not && !assertion.poll && !['toPass', 'toBeOK'].includes(assertion.matcher) && !isNegativeMatcher(assertion, assertion.sourceFile);
    const isOutcome = outcomes.some((o) => o.assertion === assertion && o.node === node);
    if (!visible || !isOutcome || !events.some((e) => e.ui) || earlier.has(checkKey(assertion))) return false;
    const typed = events.flatMap((e) => e.call.arguments.map((arg) => staticText(arg, e.place))).filter((text) => text !== '§');
    const own = OWN_STATE.has(assertion.matcher) && (events.some((e) => e.receiver === locatorKey(actual)) ||
      (/^toHaveValues?$/.test(assertion.matcher) && assertion.matcherArgs.some((arg) => typed.includes(staticText(arg)))));
    return !own;
  });
}

// ---------------------------------------------------------------- values that leave the stimulus

type Target = { expr: ts.Expression; place: Place; /** The name itself gets a new value; otherwise the object behind it changes. */ plain: boolean; value?: ts.Expression };

/** Everything an assignment writes to; patterns are taken apart. */
function assignmentTargets(left: ts.Expression, place: Place, value: ts.Expression | undefined): Target[] {
  const node = unwrapped(left);
  const inner = (expr: ts.Expression): Target[] => assignmentTargets(expr, place, value);
  if (ts.isBinaryExpression(node)) return inner(node.left); // `[a = 1] = ...`
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((el) => (ts.isOmittedExpression(el) ? [] : inner(ts.isSpreadElement(el) ? el.expression : el)));
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? inner(p.initializer) : ts.isShorthandPropertyAssignment(p) ? inner(p.name) : ts.isSpreadAssignment(p) ? inner(p.expression) : []));
  }
  return [{ expr: node, place, plain: ts.isIdentifier(node), value }];
}

/** Everything the code under `root` writes to, also in the helpers it calls. */
function writesIn(root: ts.Node, scope: Scope, place: Place, stack: readonly ts.Node[] = []): Target[] {
  const out: Target[] = [];
  const changes = (expr: ts.Expression): void => { out.push({ expr: unwrapped(expr), place, plain: false }); };
  containsNode(root, (n) => {
    if (isAssignment(n)) out.push(...assignmentTargets(n.left, place, n.right));
    if (isStep(n)) out.push(...assignmentTargets(n.operand, place, undefined));
    if (ts.isDeleteExpression(n)) changes(n.expression);
    if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) out.push(...assignmentTargets(n.initializer, place, undefined));
    if (!ts.isCallExpression(n)) return false;
    const callee = memberOf(n.expression);
    const helper = helperOf(n, scope, place);
    if (callee && ts.isIdentifier(callee.object) && ['Object', 'Reflect'].includes(callee.object.text)) {
      if (/^(?:assign|define\w+|set\w*)$/.test(callee.key) && n.arguments[0]) changes(n.arguments[0]);
    } else if (callee && !helper && GROWS_OR_SHRINKS.has(callee.key)) {
      // `field.fill()` acts on the page and `shelf.add()` on the application; a list or a map of the test is changed.
      const owner = ownerOf(callee.object, place);
      if (['push', 'unshift', 'splice'].includes(callee.key) || isLocalData(callee.object, place) || (owner && isLocalData(owner.name, owner.place))) changes(callee.object);
    }
    if (helper && !stack.includes(helper.fn.declaration)) {
      const env = bindArguments(helper.fn.params, n.arguments, place, helper.place.env);
      out.push(...writesIn(helper.fn.body, scope, { ...helper.place, env }, [...stack, helper.fn.declaration]));
    }
    return false;
  });
  return out;
}

/** The variable that holds the object an expression reaches into; aliases and parameters are followed. */
function ownerOf(expr: ts.Expression, place: Place, depth = 0): { name: ts.Identifier; place: Place } | null {
  let node = unwrapped(expr);
  while (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) node = unwrapped(node.expression);
  if (!ts.isIdentifier(node)) return null;
  const declared = declarationOf(node);
  const bound = declared && (ts.isParameter(declared) ? place.env.get(node.text) : declared.initializer && { expr: declared.initializer, place });
  const behind = bound && depth < 25 ? ownerOf(bound.expr, bound.place, depth + 1) : null;
  // `const box = globalThis`: nothing declares what is behind it, so the reads of `box` are the ones to look for.
  return behind && declarationOf(behind.name) ? behind : { name: node, place };
}

/** `globalThis.saved`, for a name that nothing in the source declares. */
const pathOf = (expr: ts.Expression): string => canonical(expr).replace(/[()]|as(?:any|unknown)|!/g, '');

/**
 * A name that gets its value in the span and is read after it, so the spec
 * cannot run, or runs on a stale value, without the span. `filter-combination`
 * may fill a variable that had a starting value with the answer of its query.
 */
function valueLeaving(statement: ts.Statement, test: ts.CallExpression, sf: ts.SourceFile, scope: Scope, kind: string): string | null {
  const end = statement.getEnd();
  const within = (n: ts.Node, root: ts.Node): boolean => n.getSourceFile() === root.getSourceFile() && n.getStart() >= root.getStart() && n.getEnd() <= root.getEnd();
  const functions: ts.Node[] = ancestors(statement).filter((n) => ts.isFunctionLike(n));
  const readLater = (n: ts.Node): boolean => {
    if (within(n, statement)) return false;
    if (within(n, test) && n.getStart(sf) >= end) return true;
    // A function that is only written down before the span, or a hook, may read the value after it.
    const fn = enclosingFunction(n);
    return fn !== null && !functions.includes(fn);
  };
  const isRead = (n: ts.Node): n is ts.Identifier => isNameUse(n) && !(ts.isVariableDeclaration(n.parent) && n.parent.name === n) && !ts.isParameter(n.parent) &&
    !(ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.parent.left === n);

  if (ts.isVariableStatement(statement)) {
    const declared = new Set(statement.declarationList.declarations.flatMap((d) => assignedNames(d.name)));
    let used: string | null = null;
    containsNode(test, (n) => {
      if (isRead(n) && declared.has(n.text) && readLater(n)) used ??= n.text;
      return used !== null;
    });
    if (used) return used;
  }
  const isResponse = (value: ts.Expression): boolean => containsNode(value, (n) => {
    if (ts.isAwaitExpression(n)) return true;
    const declared = isNameUse(n) ? declarationOf(n) : null;
    return declared !== null && within(declared, statement) && declared.initializer !== undefined && isResponse(declared.initializer);
  });
  for (const write of writesIn(statement, scope, NOWHERE)) {
    const target = write.plain ? { name: write.expr as ts.Identifier } : ownerOf(write.expr, write.place);
    if (!target) continue;
    const declared = declarationOf(target.name);
    // Its own variables, and those of the helpers it calls, end with the span.
    if (declared && (ts.isParameter(declared) || within(declared, statement) || (enclosingFunction(declared) !== null && !functions.includes(enclosingFunction(declared)!)))) continue;
    const start = declared?.initializer;
    if (kind === 'filter-combination' && write.plain && write.value && start && !isUndefined(start) && isResponse(write.value)) continue;
    const same = (n: ts.Identifier): boolean => {
      if (!declared) return write.plain ? n.text === target.name.text && !declarationOf(n) : n.text === target.name.text && ancestors(n).some((p) => ts.isExpression(p) && pathOf(p) === pathOf(write.expr));
      return write.plain ? declarationOf(n) === declared : declarationOf(ownerOf(n, NOWHERE)?.name ?? n) === declared;
    };
    if (containsNode(sf, (n) => isRead(n) && readLater(n) && same(n))) return target.name.text;
  }
  return null;
}

// ---------------------------------------------------------------- the check

export const RETURN_VALUE_MESSAGE =
  'Do not carry values out of the stimulus step; read the state again after it so stimulus deletion stays independent';

/** Kinds whose spec must fail when the stimulus is taken out. */
export const DELETION_KINDS: ReadonlySet<string> = new Set(['state-change', 'filter-combination']);

/** The stimulus of a case in its spec, with every way the spec breaks the case's contract. */
export function analyzeStimulus(ast: AstAnalysis, testCase: TestCase): { span: StimulusSpan | null; findings: StimulusFinding[] } {
  const contract = testCase.stimulus_contract;
  if (!contract) return { span: null, findings: [] };
  const { spec } = ast;
  const sf = spec.sourceFile;
  const marker = contract.stimulus_marker;
  const findings: StimulusFinding[] = [];
  const add = (rule: StimulusRuleId, node: ts.Node | null, message: string, itemId?: string): void => {
    findings.push({
      rule, severity: 'error', file: spec.relPath, line: node ? lineAt(sf, node.getStart(sf)) : 1, message,
      ...(itemId ? { item_id: itemId } : {}),
      ...(node ? { code: oneLine(sf.text.slice(node.getStart(sf), node.getEnd())).slice(0, 200) } : {}),
    });
  };

  const stimuli = locateStimuli(sf, spec.testRoots);
  const own = stimuli.filter((s) => s.marker === marker);
  if (own.length === 0) {
    const others = [...new Set(stimuli.map((s) => s.marker))];
    add('missing-stimulus', null,
      `no stimulus "${marker}": wrap the triggering action in \`await test.step('${STIMULUS_LABEL}${marker}', async () => { ... })\`${others.length ? ` (the spec marks ${others.join(', ')})` : ''}`);
    return { span: null, findings };
  }
  if (own.length > 1) {
    add('duplicate-stimulus', own[1].node, `stimulus "${marker}" is marked ${own.length} times (lines ${own.map((s) => lineAt(sf, s.node.getStart(sf))).join(', ')}); mark the one triggering action`);
    return { span: null, findings };
  }
  const [{ statement, form, node, call }] = own;
  const test = testCallFor(node, spec.testRoots);
  if (!statement || !test) {
    add('stimulus-not-executed', node, test
      ? 'the stimulus step must be a statement of its own that is awaited: `await test.step(...)`'
      : 'the stimulus must stand inside the test itself, not above it, in a hook or in a helper');
    return { span: null, findings };
  }
  const scope = scopeOf(ast);
  const placed = sitesOf(statement, test, ast, scope);
  const condition = ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) ? 'only declares something and runs nothing' : conditionalReason(statement);
  const whole = trace(test.arguments.find((arg) => ts.isFunctionLike(arg))!, scope);
  const runsHere = placed.length === 1 && placed[0].at === 'test' && placed[0].node === statement && whole.ran.has(statement);
  if (condition || !runsHere || !stepsAreAwaited(statement, test, scope) || droppedReason(statement, false, spec.testRoots)) {
    add('stimulus-not-executed', statement, `the stimulus ${condition ?? 'does not surely run in the test'}`);
    return { span: null, findings };
  }
  const callee = call && memberOf(call.expression);
  const root = callee && ts.isIdentifier(callee.object) ? callee.object.text : ts.isIdentifier(test.expression) ? test.expression.text : 'test';
  const span: StimulusSpan = { marker, form, start: statement.getStart(sf), end: statement.getEnd(), line: lineAt(sf, statement.getStart(sf)), testRoot: root };

  const content = stepCallback(statement, call, scope);
  const part = trace(content, scope);
  const { actions } = part;
  const events = actions.filter((a) => a.kind === 'event');
  const filtering = contract.kind === 'filter-combination';
  const allowsRead = filtering || contract.kind === 'refusal-receipt';
  const triggering = allowsRead ? actions : events;
  const performs = triggering.length > 0;
  if (!performs) {
    add('stimulus-no-event', statement,
      `stimulus "${marker}" sends nothing to the application: ${actions.length ? 'it only reads or navigates' : 'it holds no awaited request or user action'}. Perform the declared action in it; setting a mock or fault mode alone is no event, and a read cannot change anything`);
  }

  // Order: the baseline before the event, every outcome after it.
  const orderOf = (itemId: string): Array<{ site: Site; node: ts.Node }> =>
    (ast.itemAssertionRefs.get(itemId) ?? []).flatMap((ref) => refSites(ref, test, ast, scope).map((site) => ({ site, node: ref.call ?? ref.assertion.matcherCall })));
  const inSpec = (n: ts.Node): ts.Node => (n.getSourceFile() === sf ? n : statement);
  const lastEvent = Math.max(-1, ...triggering.map((e) => e.at.getEnd()));
  for (const id of contract.outcome_item_ids) {
    const sites = orderOf(id);
    // A refusal or a race is often read from the answer itself, inside the step. Such a stimulus is never deleted.
    const after = (site: Site): boolean => site.at === 'test' && (site.node.getStart(sf) >= span.end ||
      (!DELETION_KINDS.has(contract.kind) && site.node.getStart(sf) >= span.start && lastEvent >= 0 && site.node.getEnd() >= lastEvent));
    const wrong = sites.find(({ site }) => !after(site));
    if (sites.length === 0) add('stimulus-order', statement, `outcome ${id} is not asserted after stimulus "${marker}"`, id);
    else if (wrong) {
      const inside = wrong.site.at === 'test' && wrong.site.node.getStart(sf) >= span.start;
      add('stimulus-order', inSpec(wrong.node), `outcome ${id} is asserted ${inside ? 'inside' : wrong.site.at === 'elsewhere' ? 'outside the test of' : 'before'} stimulus "${marker}"; assert it after the stimulus in the same test, and give a check made before it the baseline item id`, id);
    }
  }
  if (contract.baseline_item_id) {
    const id = contract.baseline_item_id;
    const sites = orderOf(id);
    const wrong = sites.find(({ site }) => !(site.at === 'before' || (site.at === 'test' && site.node.getEnd() <= span.start)));
    if (sites.length === 0) add('stimulus-order', statement, `baseline ${id} is not asserted before stimulus "${marker}"`, id);
    else if (wrong) add('stimulus-order', inSpec(wrong.node), `baseline ${id} must be asserted before stimulus "${marker}"`, id);
  }

  if (performs && contract.kind === 'concurrency' && concurrentEvents(part, scope) < 2) {
    add('stimulus-not-concurrent', statement, `stimulus "${marker}" never has two actions in flight at once: start them together, for example \`await Promise.all([send(), send()])\`, with no await on the single calls and a count the source shows`);
  }
  if (performs && filtering) {
    const filters = combinedFilters(actions, scope);
    if (filters < 2) add('stimulus-single-filter', statement, `stimulus "${marker}" sets ${filters === 0 ? 'no filter' : 'one filter'}; combine at least two different filters with values, in one request or on one page (paging and sorting do not count)`);
  }
  if (performs && contract.kind === 'refusal-receipt') {
    // The same calls, seen from the whole test (including refused GET/read endpoints).
    const sent = whole.actions.filter((a) => a.at.getStart(sf) >= span.start && a.at.getEnd() <= span.end);
    if (!hasReceipt(testCase, ast, scope, test, statement, sent.length ? sent : triggering, whole)) {
      add('stimulus-no-receipt', statement, `nothing shows that stimulus "${marker}" reached the application: assert the answer of the event itself (its status or error), await its response or request, or assert a visible reaction to a user action, as an outcome of the case, right after it. "Nothing changed" also holds when nothing was sent`);
    }
  }
  if (DELETION_KINDS.has(contract.kind)) {
    const name = valueLeaving(statement, test, sf, scope, contract.kind);
    if (name) add('stimulus-returns-value', statement, `${RETURN_VALUE_MESSAGE} ("${name}" gets its value in the stimulus and is used after it)`);
  }
  return { span, findings };
}

/** The code that is the event: the step's callback, inline or by name, or the marked statement. */
function stepCallback(statement: ts.Statement, call: ts.CallExpression | undefined, scope: Scope): ts.Node {
  const callback = call?.arguments[1] && unwrapped(call.arguments[1]);
  if (!callback) return statement;
  if (ts.isIdentifier(callback)) return functionBehind(callback, scope)?.fn.body ?? statement;
  return callback;
}

/** Every way the spec breaks the stimulus contract of its case; none when the case declares no contract. */
export function checkStimulusContracts(ast: AstAnalysis, testCase: TestCase): StimulusFinding[] {
  return analyzeStimulus(ast, testCase).findings;
}

/** A finding as one line of a gate, `spec_lint` or the mapping. */
export const stimulusFindingText = (f: StimulusFinding): string => `error:${f.rule} ${f.file}:${f.line} ${f.message}`;

// ---------------------------------------------------------------- which cases need a contract

type Cue = { kinds: readonly string[]; label: string; pattern: RegExp };

const CHANGED = '(?:chang|updat|edit|modif|renam|replac|delet|remov|cancel|rais|lower|increas|decreas|deactivat|activat)\\w*';
// Turkish text is matched with a dotless "ı" written as "i"; see `cueText`.
const FIGURE = '(?:totals?|subtotals?|balances?|sums?|counts?|averages?|remaining\\s+\\w+)';
const NOTICE = '(?:errors?|banners?|warnings?|alerts?|notices?|(?:error|validation|failure|warning)\\s+(?:message|state)s?)';
const TR_CHANGED = '(?:değiş|güncelle|düzenle|sil|iptal|kaldir|yenile|arttir|azalt)\\p{L}*';
const CUES: readonly Cue[] = [
  {
    kinds: ['state-change'], label: 'a state change',
    pattern: new RegExp(
      `\\b(?:after|once|when|whenever|even if|even when|even though)\\b[^.;\\n]{0,80}\\b(?:is|are|was|were|has been|have been|gets?)\\s+(?:\\w+\\s+)?(?:changed|updated|edited|modified|renamed|replaced|deleted|removed|raised|lowered|deactivated|activated)\\b` +
      `|\\bafter\\s+(?:an?|the|any|each|every)\\s+(?:\\w+\\s+){0,3}(?:update|change|edit|modification|deletion)\\b` +
      `|\\bpost-(?:update|change|edit)\\b` +
      `|\\b(?:later|subsequent|future)\\s+(?:\\w+\\s+){0,3}(?:changes?|updates?|edits?|modifications?)\\b` +
      `|\\b(?:status|state)\\s+(?:changes?|moves?|transitions?|switches)\\s+(?:from|to)\\b|\\btransitions?\\s+(?:from|to)\\b` +
      `|\\b(?:remains?|stays?|keeps?)\\b[^.;\\n]{0,60}\\bafter\\b[^.;\\n]{0,60}\\b${CHANGED}` +
      `|(?<!\\p{L})${TR_CHANGED}(?:dikten|diktan|tikten|tiktan|duktan|dükten|tuktan|tükten)\\s+sonra(?!\\p{L})` +
      `|(?<!\\p{L})(?:sonraki|sonradan(?:\\s+yapilan)?)\\s+(?:\\p{L}+\\s+){0,2}(?:değişiklik|güncelleme|düzenleme)\\p{L}*` +
      `|(?<!\\p{L})(?:güncelleme|değişiklik|düzenleme)\\p{L}*\\s+sonra(?:si)?\\p{L}*` +
      `|(?<!\\p{L})durum\\p{L}*\\s+[^.;\\n]{0,40}(?:geçer|geçiş|değişir)` +
      // A figure that must follow the data, and a failure that must go away or stay when somebody tries again.
      `|\\bre-?(?:calculat|comput)\\w*` +
      `|\\b${FIGURE}\\b[^.;\\n]{0,40}\\b(?:updates?|updated|refresh(?:es|ed)?|changes?|increases?|decreases?|drops?|grows?)\\b[^.;\\n]{0,40}\\b(?:after|when|whenever|once|as soon as|immediately)\\b` +
      `|\\b(?:after|when|whenever|once|as soon as)\\b[^.;\\n]{0,80}\\b${FIGURE}\\b[^.;\\n]{0,40}\\b(?:updates?|updated|refresh(?:es|ed)?|changes?|increases?|decreases?|drops?|grows?|includes?|excludes?|reflects?)\\b` +
      `|\\b${NOTICE}\\b[^.;\\n]{0,40}\\b(?:clears?|cleared|disappears?|goes away|removed|persists?|remains?|stays?|reset)\\b[^.;\\n]{0,60}\\b(?:next|new|another|later|subsequent|successful|retry|retries|again|until|once|when|after)\\b` +
      `|\\b(?:next|new|another|later|subsequent|successful|retry|retries|again|once|when|after)\\b[^.;\\n]{0,60}\\b(?:clears?|removes?|resets?|dismisses)\\b[^.;\\n]{0,40}\\b${NOTICE}\\b` +
      `|(?<!\\p{L})yeniden\\s+hesapla\\p{L}*` +
      `|(?<!\\p{L})(?:toplam|bakiye|kalan)\\p{L}*,?\\s+[^.;\\n]{0,40}(?:sonra|hemen|aninda|anda)\\s+[^.;\\n]{0,30}(?:güncellen|değiş|azal|art|yansi)\\p{L}*` +
      `|(?<!\\p{L})(?:hata|uyari)\\p{L}*,?\\s+[^.;\\n]{0,60}(?:sonraki|yeni|tekrar|yeniden|kadar|başarili)\\s+[^.;\\n]{0,60}(?:temizlen|kaybol|silin|kaldiril|kalir|kalkar|görün)\\p{L}*` +
      `|(?<!\\p{L})(?:sonraki|yeni|tekrar|yeniden|başarili)\\s+[^.;\\n]{0,60}(?<!\\p{L})(?:hata|uyari)\\p{L}*,?\\s+[^.;\\n]{0,30}(?:temizle|kaybol|silin|kaldir|kalkar|kalmaz)\\p{L}*`, 'u'),
  },
  {
    kinds: ['concurrency'], label: 'concurrent submissions',
    pattern: new RegExp(
      '\\b(?:concurrent(?:ly)?|simultaneous(?:ly)?|in parallel)\\b[^.;\\n]{0,60}\\b(?:request|submi|send|sent|call|update|click|write|attempt|operation|transaction|sav)\\w*' +
      '|\\b(?:request|submi|send|sent|call|update|click|write|attempt|operation|transaction|sav)\\w*\\b[^.;\\n]{0,60}\\b(?:concurrently|simultaneously|in parallel)\\b' +
      '|\\bdouble[- ](?:submi|click|tap)\\w*|\\brace condition' +
      '|(?<!\\p{L})(?:eş\\s?zamanli|ayni anda)\\s+[^.;\\n]{0,60}(?:istek|gönder|tikla|çağri|işlem|kaydet)\\p{L}*' +
      '|(?<!\\p{L})çift\\s+(?:tikla|gönder)\\p{L}*', 'u'),
  },
  {
    kinds: ['filter-combination'], label: 'combined filters',
    pattern: new RegExp(
      '\\b(?:combin\\w*|multiple|several|two or more|more than one)\\b[^.;\\n]{0,40}\\bfilters?\\b|\\bfilters?\\b[^.;\\n]{0,60}\\b(?:combin\\w*|together|at the same time|at once)\\b' +
      // "Status, category and region filters", "filtered by status and category"; sorting and paging are no filters.
      '|\\b(?!(?:the|text)\\b)\\w+(?:,\\s*(?:and\\s+)?|\\s+and\\s+)(?!(?:the|its|all|any|no|active)\\b)\\w+(?:-\\w+)?(?:\\s+(?:exact-match|dropdown|select))?\\s+filters\\b' +
      '|\\bfilter(?:s|ed|ing)?\\s+(?:\\w+\\s+){0,3}?by\\s+\\w+(?:,\\s*\\w+){0,8},?\\s+and\\s+(?!(?:sort|order|pag|group|limit|then)\\w*)\\w+(?:\\s+\\w+)?\\s*(?:$|[.,;:)])' +
      '|(?<!\\p{L})(?:birden (?:fazla|çok)|çoklu|iki)\\s+(?:\\p{L}+\\s+)?filtre\\p{L}*|(?<!\\p{L})filtre\\p{L}*[^.;\\n]{0,60}(?:birlikte|birleş|kombin|ayni anda)\\p{L}*', 'u'),
  },
];

const cueText = (text: string): string => text.normalize('NFC').replace(/[`*]/g, '').replace(/İ/g, 'i').toLowerCase().replace(/ı/g, 'i');

/** Input that is ignored, comes twice or is rejected; the kinds that fit are those the design gate asks for. */
const REFUSAL_LABELS: Readonly<Record<RefusalCueKind, string>> = {
  ignored: 'ignored input',
  repeated: 'repeated input',
  rejected: 'rejected input',
};
const REFUSAL_KINDS = [...new Set(Object.values(REFUSAL_CONTRACT_KINDS).flat())];
const ALL_PACKS = LANGUAGE_PACK_IDS.map(cuePack);

export type StimulusCue = { kinds: readonly string[]; label: string; refusal?: RefusalCueKind };

/** What a text declares that only an event can test. */
export function stimulusCues(text: string): StimulusCue[] {
  const out: StimulusCue[] = [];
  const sentences = cueText(text).split(/(?<=[.;!?])\s+|\n+/);
  for (const { kinds, label, pattern } of CUES) {
    if (sentences.some((s) => pattern.test(s))) out.push({ kinds, label });
  }
  const refusals = new Set(refusalCues(text, ALL_PACKS).map((cue) => cue.kind));
  for (const refusal of ['ignored', 'repeated', 'rejected'] as const) {
    if (refusals.has(refusal)) out.push({ kinds: REFUSAL_CONTRACT_KINDS[refusal], label: REFUSAL_LABELS[refusal], refusal });
  }
  return out;
}

/** Every check of the case is a refusal: nothing changes, with or without the event. */
function onlyRefuses(testCase: TestCase): boolean {
  const checks = testCase.steps.filter((step) => step.kind === 'check');
  return checks.length > 0 && checks.every((step) => step.is_refusal === true);
}

/**
 * The contract kinds one case may use for what its text declares.
 *
 * A case that refuses may always prove that its input arrived: the design gate
 * asks for exactly that contract, whatever words the rule uses. When the case
 * only refuses, a kind that is checked by taking the event out is no choice:
 * the spec would pass without the event and be sent back every time. A case
 * without a refusal may show ignored input by a change that still happens.
 */
function fittingKinds(testCase: TestCase, cues: readonly StimulusCue[]): string[] {
  const kinds = new Set(cues.flatMap((cue) => cue.kinds));
  if (testCase.steps.some((step) => step.is_refusal === true)) {
    if (onlyRefuses(testCase)) for (const kind of DELETION_KINDS) kinds.delete(kind);
    for (const kind of REFUSAL_KINDS) kinds.add(kind);
  } else if (cues.some((cue) => cue.refusal !== undefined)) {
    kinds.add('state-change');
  }
  return [...kinds];
}

/**
 * Ready cases that need a stimulus contract and have none, or one of another
 * kind. Only for profiles that enforce test design. `design_exempt` waives the
 * typed design of a plain rule, never the event its text speaks of.
 */
export function stimulusContractObligations(cases: readonly TestCase[], rules: readonly AtomicRule[]): string[] {
  const errors: string[] = [];
  const byId = new Map(rules.map((rule) => [rule.rule_id, rule]));
  const cuesOf = (texts: readonly unknown[]): StimulusCue[] => stimulusCues(texts.filter((text) => typeof text === 'string').join('\n'));
  for (const testCase of cases) {
    if (testCase.status !== 'ready') continue;
    const covered = testCase.covers_rules.map((id) => byId.get(id)).filter((rule) => rule !== undefined);
    const transition = covered.find((rule) => rule.rule_kind === 'state_transition');
    const refuses = testCase.steps.some((step) => step.is_refusal === true);
    const own = cuesOf(testCase.steps.flatMap((step) => [step.action, step.expected]));
    // "Larger amounts are rejected" says nothing about the case that sends an accepted amount.
    const ofRules = cuesOf(covered.flatMap((rule) => [rule.condition, rule.expected, ...(rule.values_or_states ?? [])]))
      .filter((cue) => cue.refusal !== 'rejected' || refuses);
    const cues = [...new Map([...ofRules, ...own].map((cue) => [cue.label, cue])).values()];
    if (!transition && cues.length === 0) continue;
    const reason = [...(transition ? [`rule ${transition.rule_id} is a state_transition`] : []), ...cues.map((c) => `its text declares ${c.label}`)].join(' and ');
    const contract = testCase.stimulus_contract;
    const kinds = cues.length > 0 ? fittingKinds(testCase, cues) : [];
    if (!contract) {
      errors.push(`${testCase.id}: needs a stimulus_contract, because ${reason}${kinds.length ? ` (kind ${kinds.join(' or ')})` : ''}`);
    } else if (transition ? DELETION_KINDS.has(contract.kind) && onlyRefuses(testCase) : !kinds.includes(contract.kind)) {
      const why = transition ? 'every check of the case is a refusal, which leaves everything as it was' : reason;
      errors.push(`${testCase.id}: stimulus_contract.kind "${contract.kind}" does not fit, because ${why}; use ${(transition ? REFUSAL_KINDS : kinds).join(' or ')}`);
    }
  }
  return errors;
}
