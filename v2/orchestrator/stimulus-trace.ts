// What a piece of spec code surely does to the application. (real)
//
// stimulus-gate.ts asks one question again and again: does this really happen?
// This module answers it by walking the source the way it would run. Helpers and
// callbacks are followed to where they are called, with the values the caller
// passed. Code that may not run is left out: a branch, a loop the source does
// not show to run, code behind a return, a handler, a function nobody calls and
// a promise nobody waits for.
//
// Everything is general: no name, route or value of an application under test.
import ts from 'typescript';
import {
  ancestors, callbackCall, chainRoot, containsNode, droppedReason, enclosingFunction, isHttpClient, isPromiseCombinator, literalNumber,
  memberOf, propertyKey, rootExpectFromExpression, unwrapped, type AstAnalysis, type HelperInfo,
} from './mapping-ast.ts';

// ---------------------------------------------------------------- names and values

export type Callable = Pick<HelperInfo, 'name' | 'declaration' | 'body' | 'params'>;
/** Where a walk stands. */
export type Place = {
  env: Env;
  /** The call in the walked source that led into a helper, or null outside of helpers. */
  at: ts.Node | null;
  /** Inside a helper that only sets a mode: what it sends itself is no event, what its callback sends is. */
  muted: boolean;
  /** The verb the caller of a helper named, for a helper whose own source leaves it open. */
  verb?: string;
};
/** An expression together with what the parameters in it stand for. */
export type Bound = { expr: ts.Expression; place: Place };
export type Env = ReadonlyMap<string, Bound>;
export const NOWHERE: Place = { env: new Map(), at: null, muted: false };

const MISSING = (ts.createSourceFile('missing.ts', 'undefined', ts.ScriptTarget.Latest, true).statements[0] as ts.ExpressionStatement).expression;
export const isUndefined = (expr: ts.Expression): boolean => {
  const node = unwrapped(expr);
  return ts.isVoidExpression(node) || (ts.isIdentifier(node) && node.text === 'undefined');
};

/** The names a declaration or assignment gives a value to. */
export function assignedNames(target: ts.Node): string[] {
  const names: string[] = [];
  containsNode(target, (n) => {
    if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isBindingElement(n.parent) && n.parent.propertyName === n)) names.push(n.text);
    return false;
  });
  return names;
}

export const isAssignment = (n: ts.Node): n is ts.BinaryExpression =>
  ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
export const isStep = (n: ts.Node): n is ts.PrefixUnaryExpression | ts.PostfixUnaryExpression =>
  (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken);

/** Whether a plain name gets a new value under `root`. */
const reassigned = (root: ts.Node, name: string): boolean => containsNode(root, (n) => {
  const target = isAssignment(n) ? unwrapped(n.left) : isStep(n) ? unwrapped(n.operand) : undefined;
  if (!target || memberOf(target) || ts.isElementAccessExpression(target)) return false;
  return assignedNames(target).includes(name);
});

/** Methods that change a list, a map or a set in place. */
export const GROWS_OR_SHRINKS = new Set(['push', 'unshift', 'splice', 'pop', 'shift', 'fill', 'copyWithin', 'sort', 'reverse', 'set', 'add', 'append', 'delete', 'clear']);

/** Where a name is declared: a variable, a parameter, or null for anything else (an import, a function, a global). */
export function declarationOf(name: ts.Identifier): ts.VariableDeclaration | ts.ParameterDeclaration | null {
  const sf = name.getSourceFile();
  for (let fn = enclosingFunction(name); ; fn = fn && enclosingFunction(fn)) {
    let found: ts.VariableDeclaration | undefined;
    containsNode(fn ?? sf, (n) => {
      if (ts.isVariableDeclaration(n) && n.getStart(sf) < name.getStart(sf) && enclosingFunction(n) === fn && assignedNames(n.name).includes(name.text)) found = n;
      return false;
    });
    if (found) return found;
    const param = fn && (fn as ts.SignatureDeclaration).parameters.find((p) => assignedNames(p.name).includes(name.text));
    if (param) return param;
    if (!fn) return null;
  }
}

/** What an expression stands for: names, parameters and keys of object literals are followed as far as the source shows them. */
export function resolve(expr: ts.Expression, place: Place = NOWHERE, depth = 0): Bound {
  const node = unwrapped(expr);
  const self: Bound = { expr: node, place };
  if (depth > 25) return self;
  if (ts.isIdentifier(node)) {
    const declared = declarationOf(node);
    if (!declared) return self;
    if (ts.isParameter(declared)) {
      const bound = place.env.get(node.text);
      return bound ? resolve(bound.expr, bound.place, depth + 1) : self;
    }
    if (!declared.initializer || !ts.isIdentifier(declared.name) || ts.isForOfStatement(declared.parent.parent) || ts.isForInStatement(declared.parent.parent)) return self;
    if (!(declared.parent.flags & ts.NodeFlags.Const) && reassigned(enclosingFunction(declared) ?? node.getSourceFile(), node.text)) return self;
    return resolve(declared.initializer, place, depth + 1);
  }
  const member = memberOf(node);
  if (member) {
    const object = resolve(member.object, place, depth + 1);
    if (!ts.isObjectLiteralExpression(object.expr)) return self;
    const value = objectValue(object.expr, member.key, object.place, depth + 1);
    if (value) return resolve(value.expr, value.place, depth + 1);
    return object.expr.properties.some(ts.isSpreadAssignment) ? self : { expr: MISSING, place: NOWHERE };
  }
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
    const left = resolve(node.left, place, depth + 1);
    if (isUndefined(left.expr) || left.expr.kind === ts.SyntaxKind.NullKeyword) return resolve(node.right, place, depth + 1);
    if (ts.isObjectLiteralExpression(left.expr) || (ts.isStringLiteralLike(left.expr) && left.expr.text !== '')) return left;
  }
  return self;
}

/** The value of a key of an object literal; undefined when the object is unknown or has no such key. */
export function objectValue(expr: ts.Expression | undefined, key: string, place: Place = NOWHERE, depth = 0): Bound | undefined {
  const object = expr && resolve(expr, place, depth);
  if (!object || !ts.isObjectLiteralExpression(object.expr)) return undefined;
  for (const p of [...object.expr.properties].reverse()) {
    if (ts.isSpreadAssignment(p)) {
      const spread = objectValue(p.expression, key, object.place, depth + 1);
      if (spread) return spread;
    }
    if (ts.isPropertyAssignment(p) && propertyKey(p.name) === key) return { expr: p.initializer, place: object.place };
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) return { expr: p.name, place: object.place };
  }
  return undefined;
}

/** The text of a string expression; an unknown part reads as `§`. */
export function staticText(expr: ts.Expression, place: Place = NOWHERE, depth = 0): string {
  if (depth > 25) return '§';
  const { expr: node, place: here } = resolve(expr, place);
  const text = (part: ts.Expression): string => staticText(part, here, depth + 1);
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => text(s.expression) + s.literal.text).join('');
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return text(node.left) + text(node.right);
  if (ts.isCallExpression(node)) {
    const callee = memberOf(node.expression);
    if (callee?.key === 'toUpperCase') return text(callee.object).toUpperCase();
    if (callee?.key === 'toLowerCase') return text(callee.object).toLowerCase();
    if (node.arguments.length === 1 && ts.isIdentifier(node.expression) && node.expression.text === 'String') return text(node.arguments[0]);
  }
  return '§';
}

export function staticNumber(expr: ts.Expression | undefined, place: Place = NOWHERE): number | undefined {
  if (!expr) return undefined;
  const { expr: node, place: here } = resolve(expr, place);
  const member = memberOf(node);
  if (member?.key === 'length') {
    const list = listLength(member.object, here);
    return list.exact ? list.min : undefined;
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const value = staticNumber(node.operand, here);
    return value === undefined ? undefined : -value;
  }
  return literalNumber(node, node.getSourceFile());
}

/** Text to compare two expressions by: names are replaced by what they stand for, and quotes and spaces do not count. */
export function canonical(expr: ts.Node, place: Place = NOWHERE, depth = 0): string {
  const sf = expr.getSourceFile();
  let out = '';
  let from = expr.getStart(sf);
  const replace = (node: ts.Node, text: string): void => {
    out += sf.text.slice(from, node.getStart(sf)) + text;
    from = node.getEnd();
  };
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteralLike(n)) return replace(n, JSON.stringify(n.text));
    if (ts.isIdentifier(n) && depth < 25 && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) && !ts.isShorthandPropertyAssignment(n.parent)) {
      const value = resolve(n, place);
      const simple = ts.isCallExpression(value.expr) || memberOf(value.expr) || ts.isStringLiteralLike(value.expr) || ts.isNumericLiteral(value.expr) || ts.isTemplateExpression(value.expr) || ts.isIdentifier(value.expr);
      if (value.expr !== n && simple) return replace(n, canonical(value.expr, value.place, depth + 1));
    }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return (out + sf.text.slice(from, expr.getEnd())).replace(/\s+/g, '');
}

/** The same locator with and without `.first()` acts on one element. */
export const locatorKey = (expr: ts.Node, place: Place = NOWHERE): string => canonical(expr, place).replace(/(?:\.first\(\)|\.nth\(0\))+$/, '');

// ---------------------------------------------------------------- lists and loops

/** How many elements a list has at least, and whether that is the whole truth. */
export type ListLength = { min: number; exact: boolean };
const UNKNOWN: ListLength = { min: 0, exact: false };

const changesList = (expr: ts.Expression): boolean => {
  const name = unwrapped(expr);
  return ts.isIdentifier(name) && containsNode(name.getSourceFile(), (n) => {
    const target = ts.isCallExpression(n) ? memberOf(n.expression) : isAssignment(n) ? memberOf(n.left) : null;
    return target !== null && ts.isIdentifier(target.object) && target.object.text === name.text && (isAssignment(n) || GROWS_OR_SHRINKS.has(target.key));
  });
};

export function listLength(expr: ts.Expression, place: Place = NOWHERE, depth = 0): ListLength {
  if (depth > 25 || changesList(expr)) return UNKNOWN;
  const { expr: node, place: here } = resolve(expr, place);
  const inner = (list: ts.Expression): ListLength => listLength(list, here, depth + 1);
  const sized = (size: number | undefined): ListLength => (size === undefined ? UNKNOWN : { min: Math.max(0, size), exact: true });
  if (ts.isAwaitExpression(node)) {
    const all = unwrapped(node.expression);
    return isPromiseCombinator(all) && ['all', 'allSettled'].includes(memberOf(all.expression)?.key ?? '') && all.arguments[0] ? inner(all.arguments[0]) : UNKNOWN;
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.reduce<ListLength>((sum, el) => {
      const part = ts.isSpreadElement(el) ? inner(el.expression) : { min: 1, exact: true };
      return { min: sum.min + part.min, exact: sum.exact && part.exact };
    }, { min: 0, exact: true });
  }
  if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return UNKNOWN;
  const args = node.arguments ?? [];
  if (ts.isIdentifier(node.expression)) {
    if (node.expression.text === 'Array') return args.length === 1 ? sized(staticNumber(args[0], here)) : { min: args.length, exact: !args.some(ts.isSpreadElement) };
    if (['Set', 'Map'].includes(node.expression.text) && args[0]) {
      const list = inner(args[0]);
      return { min: Math.min(1, list.min), exact: list.exact && list.min === 0 };
    }
    return UNKNOWN;
  }
  const callee = memberOf(node.expression);
  if (!callee) return UNKNOWN;
  const owner = ts.isIdentifier(callee.object) ? callee.object.text : '';
  if (owner === 'Object' && ['keys', 'values', 'entries'].includes(callee.key) && args[0]) {
    const object = resolve(args[0], here).expr;
    return ts.isObjectLiteralExpression(object) ? { min: object.properties.filter((p) => !ts.isSpreadAssignment(p)).length, exact: !object.properties.some(ts.isSpreadAssignment) } : UNKNOWN;
  }
  if (owner === 'Array' && callee.key === 'of') return { min: args.length, exact: !args.some(ts.isSpreadElement) };
  if (owner === 'Array' && callee.key === 'from' && args[0]) {
    const length = objectValue(args[0], 'length', here);
    return length ? sized(staticNumber(length.expr, length.place)) : inner(args[0]);
  }
  return ['fill', 'keys', 'map', 'entries', 'values', 'reverse', 'sort'].includes(callee.key) ? inner(callee.object) : UNKNOWN;
}

/** Whether a statement may leave the block or the loop it stands in. Nested functions leave only themselves. */
function leaves(statement: ts.Node, what: 'any' | 'loop' = 'any'): boolean {
  const visit = (node: ts.Node, loop: boolean, inSwitch: boolean): boolean => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
    if (ts.isReturnStatement(node)) return true;
    if (ts.isBreakStatement(node)) return node.label !== undefined || !(loop || inSwitch);
    if (ts.isContinueStatement(node)) return what === 'any' && (node.label !== undefined || !loop);
    const nested = loop || ts.isIterationStatement(node, false);
    return ts.forEachChild(node, (child) => visit(child, nested, inSwitch || ts.isSwitchStatement(node)) || undefined) ?? false;
  };
  return visit(statement, false, false);
}

/** How often a loop surely runs; 0 when the source does not show it. */
function loopRuns(loop: ts.IterationStatement, place: Place): number {
  let runs = 0;
  if (ts.isForOfStatement(loop)) runs = listLength(loop.expression, place).min;
  if (ts.isForStatement(loop) && loop.initializer && ts.isVariableDeclarationList(loop.initializer) && loop.condition && loop.incrementor) {
    const test = unwrapped(loop.condition);
    const next = unwrapped(loop.incrementor);
    const counter = ts.isBinaryExpression(test) ? unwrapped(test.left) : undefined;
    const start = loop.initializer.declarations.find((d) => counter && ts.isIdentifier(counter) && ts.isIdentifier(d.name) && d.name.text === counter.text);
    const stepped = isStep(next) ? unwrapped(next.operand) : isAssignment(next) ? unwrapped(next.left) : undefined;
    if (ts.isBinaryExpression(test) && counter && ts.isIdentifier(counter) && start && stepped && ts.isIdentifier(stepped) && stepped.text === counter.text && !reassigned(loop.statement, counter.text)) {
      const down = isStep(next) ? next.operator === ts.SyntaxKind.MinusMinusToken : isAssignment(next) && next.operatorToken.kind === ts.SyntaxKind.MinusEqualsToken;
      const up = isStep(next) ? !down : isAssignment(next) && next.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken;
      const size = isStep(next) ? 1 : isAssignment(next) ? staticNumber(next.right, place) : undefined;
      const from = staticNumber(start.initializer, place);
      const to = staticNumber(test.right, place);
      const operator = test.operatorToken.kind;
      const strict = operator === (down ? ts.SyntaxKind.GreaterThanToken : ts.SyntaxKind.LessThanToken);
      const inclusive = operator === (down ? ts.SyntaxKind.GreaterThanEqualsToken : ts.SyntaxKind.LessThanEqualsToken);
      if ((up || down) && size !== undefined && size > 0 && from !== undefined && to !== undefined && (strict || inclusive)) {
        const distance = down ? from - to : to - from;
        runs = Math.max(0, strict ? Math.ceil(distance / size) : Math.floor(distance / size) + 1);
      }
    }
  }
  return leaves(loop.statement, 'loop') ? Math.min(runs, 1) : runs;
}

// ---------------------------------------------------------------- what a call is

const UI_METHODS = new Set([
  'click', 'dblclick', 'fill', 'type', 'press', 'pressSequentially', 'insertText', 'selectOption', 'check', 'uncheck', 'setChecked',
  'setInputFiles', 'clear', 'dispatchEvent', 'tap', 'dragTo', 'dragAndDrop',
]);
const CLOCK_METHODS = new Set(['fastForward', 'runFor']);
const NAVIGATIONS = new Set(['goto', 'reload', 'goBack', 'goForward']);
const WRITE_VERBS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const HTTP_VERBS = new Set([...WRITE_VERBS, 'GET', 'HEAD', 'OPTIONS']);
const WRITE_METHODS = new Set(['post', 'put', 'patch', 'delete']);
const READ_METHODS = new Set(['get', 'head']);
export const WAITS = new Set(['waitForResponse', 'waitForRequest']);
/** Their callback runs when something else happens, or never. */
export const HANDLER_METHODS = new Set([
  'route', 'routeFromHAR', 'routeWebSocket', 'on', 'once', 'addListener', 'addInitScript', 'addLocatorHandler', 'exposeFunction', 'exposeBinding',
  'addEventListener', 'waitForResponse', 'waitForRequest', 'waitForEvent', 'waitForURL', 'waitForFunction', 'setTimeout', 'setInterval',
  'setImmediate', 'queueMicrotask', 'nextTick', 'unroute', 'removeListener', 'off',
]);
/** They keep or drop a function they get and never call it. */
const KEEPING_CALLS = new Set([
  'push', 'unshift', 'splice', 'add', 'set', 'append', 'fill', 'concat', 'includes', 'indexOf', 'assign', 'freeze', 'keys', 'values', 'entries', 'bind', 'resolve', 'reject',
  'all', 'allSettled', 'race', 'any', 'log', 'info', 'warn', 'error', 'debug', 'stringify', 'Boolean', 'String', 'Number', 'Object', 'Array', 'Symbol', 'isArray', 'of',
]);
const ITERATORS = new Set(['map', 'flatMap', 'forEach', 'filter', 'some', 'every', 'find', 'findIndex', 'findLast', 'reduce', 'reduceRight', 'sort']);
export const PAGE_FUNCTIONS = new Set(['evaluate', 'evaluateAll', 'evaluateHandle', '$eval', '$$eval']);
const LOCATOR_BUILDERS = /^(?:getBy\w+|locator|frameLocator|contentFrame|first|last|nth|and|or|describe)$/;
const MUTATING_NAME =
  /^(?:create|update|delete|mutate|submit|apply|set|trigger|send|post|patch|put|remove|cancel|approve|reject|transition|toggle|switch|reset|change|add|save|edit|rename|upload|archive|restore|revoke|publish|confirm)(?=[A-Z_\d]|$)/;
/** Names like the ones above that change the test, the browser or a local value, not the application. */
const LOCAL_NAMES = new Set([
  'set', 'add', 'apply', 'delete', 'send', 'reset', 'setTimeout', 'setInterval', 'setImmediate', 'setDefaultTimeout', 'setDefaultNavigationTimeout',
  'setViewportSize', 'setExtraHTTPHeaders', 'setContent', 'setOffline', 'setGeolocation', 'setHTTPCredentials', 'setItem', 'setAttribute',
  'setProperty', 'addInitScript', 'addScriptTag', 'addStyleTag', 'addCookies', 'addListener', 'addEventListener', 'addLocatorHandler',
  'setPrototypeOf', 'setSystemTime', 'setFixedTime', 'setTestIdAttribute', 'removeListener', 'removeAllListeners', 'removeItem', 'removeAttribute',
]);
const LOCAL_SETTER = /^set(?:UTC)?(?:Date|Day|FullYear|Hours|Milliseconds|Minutes|Month|Seconds|Time|U?Int\d+|Float\d+)$/;
/** Puts a double, a fault or a mode in place. The application does nothing until something is sent to it. */
const CONTROL_NAME =
  /^(?:(?:mock|stub|fake|simulate|inject)(?=[A-Z_\d]|$)|(?:with|set|use|enable|disable|force|activate|switchTo|start|clear|reset|apply)\w*(?:Mode|Mock|Stub|Fault|Outage|Chaos|Latency|Failure)s?(?=[A-Z_\d]|$))/;
const CONTROL_OBJECT = /^(?:mock|stub|fault|chaos)/i;
const CONTROL_PATH = /(?:^|[/_-])(?:faults?|chaos|outages?|simulat\w+)(?:[/_?#-]|$)|(?:^|[/_-])(?:mocks?|stubs?|fakes?|doubles?)[/_-](?:.*[/_-])?(?:mode|scenario|config|behaviou?r|control|settings?|state|reset|delay|failures?)(?:[/_?#-]|$)/i;

/** `fetch(...)`, `window.fetch(...)` and `fetch` of Playwright's client. */
export function isFetch(call: ts.CallExpression): boolean {
  if (ts.isIdentifier(call.expression)) return call.expression.text === 'fetch';
  return memberOf(call.expression)?.key === 'fetch';
}

/** An array, Map, Set, URLSearchParams or the like of the test itself: `.fill()` and `.delete()` on it reach no application. */
export function isLocalData(expr: ts.Expression, place: Place = NOWHERE): boolean {
  const { expr: node } = resolve(expr, place);
  if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) || ts.isStringLiteralLike(node)) return true;
  if (ts.isNewExpression(node)) return ts.isIdentifier(node.expression) && /^(?:Array|Map|Set|WeakMap|WeakSet|Date|Headers|URL|URLSearchParams|FormData)$/.test(node.expression.text);
  if (ts.isCallExpression(node)) {
    const root = chainRoot(node);
    return ts.isIdentifier(root) && /^(?:Array|Object|Number|String|JSON|Math)$/.test(root.text);
  }
  return ['searchParams', 'headers', 'localStorage', 'sessionStorage'].includes(memberOf(node)?.key ?? '');
}

/** The HTTP verb a call names: `apiCall('POST', ...)`, `fetch(url, { method: 'PUT' })`. An open one reads as `§`. */
function namedVerb(call: ts.CallExpression, place: Place): string | undefined {
  for (const arg of call.arguments.slice(0, 3)) {
    const text = staticText(arg, place);
    // `find('delete')` names no request; `apiCall('delete', route)` does.
    if (HTTP_VERBS.has(text) || (call.arguments.length > 1 && HTTP_VERBS.has(text.toUpperCase()))) return text.toUpperCase();
    const method = objectValue(arg, 'method', place);
    if (method) return staticText(method.expr, method.place).toUpperCase();
  }
  const options = isFetch(call) && call.arguments[1] ? resolve(call.arguments[1], place).expr : undefined;
  return options && !isUndefined(options) && !(ts.isObjectLiteralExpression(options) && !options.properties.some(ts.isSpreadAssignment)) ? '§' : undefined;
}

export type ActionKind = 'event' | 'read' | 'navigate';
export type Action = {
  kind: ActionKind;
  ui: boolean;
  method: string;
  /** The call itself, possibly inside a helper. */
  call: ts.CallExpression;
  /** Where the spec makes it happen: the call, or the outermost helper call that leads to it. */
  at: ts.Node;
  /** The object it acts on, with names and a helper's parameters replaced by what they stand for. */
  receiver: string;
  place: Place;
  /** How often it surely happens; 0 when it happens and the source does not say how often. */
  times: number;
};

function classify(call: ts.CallExpression, scope: Scope, place: Place, resolved: boolean): { kind: ActionKind | 'control' | null; ui: boolean; method: string } {
  const callee = memberOf(call.expression);
  const dynamic = !callee && ts.isElementAccessExpression(call.expression) && isHttpClient(call.expression.expression, call) ? staticText(call.expression.argumentExpression, place) : '';
  const name = callee?.key ?? (ts.isIdentifier(call.expression) ? call.expression.text : dynamic);
  const result = (kind: ActionKind | 'control' | null, ui = false) => ({ kind, ui, method: name });
  if (!name || rootExpectFromExpression(call) || name === 'expect' || HANDLER_METHODS.has(name)) return result(null);
  if (callee && isLocalData(callee.object, place)) return result(null);
  const root = chainRoot(call);
  if (ts.isIdentifier(root) && (scope.roots.has(root.text) || root.text === 'Promise')) return result(null);
  if (CONTROL_NAME.test(name) || (callee && ts.isIdentifier(root) && CONTROL_OBJECT.test(root.text))) return result('control');
  // A helper whose source is at hand is judged by what it does, not by its name or its arguments.
  if (resolved) return result(null);
  if (callee && NAVIGATIONS.has(name)) return result('navigate', true);
  if (callee && UI_METHODS.has(name)) {
    // `{ trial: true }` only checks that the action would be possible.
    const trial = call.arguments.some((arg) => {
      const value = objectValue(arg, 'trial', place);
      return value !== undefined && resolve(value.expr, value.place).expr.kind !== ts.SyntaxKind.FalseKeyword;
    });
    return result(trial ? null : 'event', true);
  }
  if (CLOCK_METHODS.has(name) && callee && (memberOf(callee.object)?.key ?? callee.object.getText()) === 'clock') return result('event', true);

  const http = dynamic !== '' || (callee !== null && isHttpClient(callee.object, call));
  let verb: string | undefined;
  if ((callee || dynamic) && (WRITE_METHODS.has(name) || (READ_METHODS.has(name) && (http || call.arguments.length > 0)))) verb = name.toUpperCase();
  // A list or a comparison may hold a verb and send nothing.
  else if (!LOCATOR_BUILDERS.test(name) && !KEEPING_CALLS.has(name) && !/^(?:startsWith|endsWith|to(?:Upper|Lower)Case|equals?|filter|some|every|find)$/.test(name)) verb = namedVerb(call, place);
  if (isFetch(call)) verb ??= 'GET';
  if (verb === '§') verb = place.verb;
  if (verb && WRITE_VERBS.has(verb)) return result(call.arguments.some((arg) => CONTROL_PATH.test(staticText(arg, place))) ? 'control' : 'event');
  if (verb && HTTP_VERBS.has(verb)) return result('read');
  if (MUTATING_NAME.test(name) && !LOCAL_NAMES.has(name) && !LOCAL_SETTER.test(name)) return result('event');
  return result(null);
}

// ---------------------------------------------------------------- helpers

export type Scope = {
  ast: AstAnalysis;
  /** Methods of the classes and objects the spec and its helpers declare (page objects), by name. */
  methods: ReadonlyMap<string, Array<Callable & { owner?: string }>>;
  roots: Set<string>;
};

const isFunctionValue = (node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

export function scopeOf(ast: AstAnalysis): Scope {
  const methods = new Map<string, Array<Callable & { owner?: string }>>();
  for (const { sourceFile } of ast.sources) {
    containsNode(sourceFile, (n) => {
      if (!ts.isMethodDeclaration(n) && !ts.isPropertyDeclaration(n) && !ts.isPropertyAssignment(n)) return false;
      const value = ts.isMethodDeclaration(n) ? n : n.initializer && unwrapped(n.initializer);
      const name = propertyKey(n.name);
      if (!name || !value || !(ts.isMethodDeclaration(value) || isFunctionValue(value)) || !value.body) return false;
      const owner = ts.isClassLike(n.parent) ? n.parent.name?.text : undefined;
      methods.set(name, [...(methods.get(name) ?? []), { name, declaration: value, body: value.body, params: value.parameters, ...(owner ? { owner } : {}) }]);
      return false;
    });
  }
  return { ast, methods, roots: ast.spec.testRoots };
}

/** The function a name means in a file: its own, or one it imports, also under another name. */
function namedFunction(name: string, sf: ts.SourceFile, scope: Scope): Callable | undefined {
  const own = scope.ast.sources.find((s) => s.sourceFile === sf)?.helpers.get(name);
  if (own) return own;
  let imported = name;
  containsNode(sf, (n) => {
    if (ts.isImportSpecifier(n) && n.name.text === name && n.propertyName) imported = n.propertyName.text;
    return false;
  });
  return scope.ast.helpers.get(imported);
}

const importsAll = (name: ts.Identifier): boolean =>
  containsNode(name.getSourceFile(), (n) => ts.isNamespaceImport(n) && n.name.text === name.text);

/** The function behind an expression, with the place its own names belong to. */
export function functionBehind(expr: ts.Expression, scope: Scope, place: Place = NOWHERE): { fn: Callable; place: Place } | undefined {
  const { expr: node, place: here } = resolve(expr, place);
  if (isFunctionValue(node)) {
    const holder = outer(node).parent;
    const declaration = ts.isVariableDeclaration(holder) ? holder : node;
    return { fn: { name: ts.isVariableDeclaration(holder) ? holder.name.getText() : '', declaration, body: node.body, params: node.parameters }, place: here };
  }
  if (!ts.isIdentifier(node) || declarationOf(node)) return undefined;
  const fn = namedFunction(node.text, node.getSourceFile(), scope);
  return fn && { fn, place: { ...NOWHERE, at: here.at, muted: here.muted } };
}

/** The function of the workspace a call runs, when its source is at hand. */
export function helperOf(call: ts.CallExpression, scope: Scope, place: Place = NOWHERE): { fn: Callable; place: Place } | undefined {
  const target = unwrapped(call.expression);
  if (ts.isIdentifier(target)) return functionBehind(target, scope, place);
  const callee = memberOf(target);
  if (!callee) return undefined;
  if (ts.isIdentifier(callee.object) && importsAll(callee.object)) {
    const fn = scope.ast.helpers.get(callee.key);
    return fn && { fn, place: { ...place, env: new Map() } };
  }
  // `row.click()` is the browser's click, even when a class here has a `click` of its own.
  if (UI_METHODS.has(callee.key) || NAVIGATIONS.has(callee.key) || isHttpClient(callee.object, call)) return undefined;
  const all = scope.methods.get(callee.key) ?? [];
  const made = resolve(callee.object, place).expr;
  const owner = ts.isNewExpression(made) && ts.isIdentifier(made.expression) ? made.expression.text : undefined;
  const fn = all.length === 1 ? all[0] : all.find((m) => m.owner !== undefined && m.owner === owner);
  return fn && { fn, place: { ...place, env: new Map() } };
}

/** What a function's parameters stand for in one call; `null` when somebody else passes the arguments. */
export function bindArguments(params: readonly ts.ParameterDeclaration[], args: readonly ts.Expression[] | null, from: Place, base: Env): Env {
  const env = new Map(base);
  const inner: Place = { ...from, env };
  params.forEach((param, i) => {
    for (const name of assignedNames(param.name)) env.delete(name);
    if (!args || param.dotDotDotToken || args.slice(0, i + 1).some(ts.isSpreadElement)) return;
    const given = args[i] && !isUndefined(args[i]) ? { expr: args[i], place: from } : param.initializer ? { expr: param.initializer, place: inner } : { expr: MISSING, place: NOWHERE };
    if (ts.isIdentifier(param.name)) env.set(param.name.text, given);
    else if (ts.isObjectBindingPattern(param.name)) {
      for (const el of param.name.elements) {
        const key = el.propertyName ? propertyKey(el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : undefined;
        const value = key === undefined || el.dotDotDotToken ? undefined : objectValue(given.expr, key, given.place) ?? (el.initializer && { expr: el.initializer, place: inner });
        if (value && ts.isIdentifier(el.name)) env.set(el.name.text, value);
      }
    }
  });
  return env;
}

// ---------------------------------------------------------------- whether anybody waits

/** The expression without what only wraps it: parentheses, type assertions and `!`. */
export function outer(node: ts.Node): ts.Node {
  let current = node;
  while (current.parent && (ts.isParenthesizedExpression(current.parent) || ts.isAsExpression(current.parent) || ts.isSatisfiesExpression(current.parent) || ts.isNonNullExpression(current.parent) || ts.isTypeAssertionExpression(current.parent))) current = current.parent;
  return current;
}

/** They turn a promise into something else; the promise itself is lost. */
const CONVERSIONS = /^(?:Boolean|String|Number|BigInt|Symbol|isNaN|isFinite|parseInt|parseFloat|isArray|stringify|log|info|warn|error|debug|is|freeze|keys)$/;

/** Whether the test waits for the promise an expression gives: awaited, returned to somebody who waits, or kept in a name or list that is awaited later. */
export function isAwaited(start: ts.Node, roots: Set<string>, seen = new Set<ts.Node>()): boolean {
  let node = start;
  const later = (name: string, after: ts.Node): boolean => containsNode(enclosingFunction(after) ?? after.getSourceFile(), (n) =>
    ts.isIdentifier(n) && n.text === name && n.getStart() >= after.getEnd() && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
    !(ts.isPropertyAssignment(n.parent) && n.parent.name === n) && isAwaited(n, roots, seen));
  for (;;) {
    node = outer(node);
    if (seen.has(node)) return false;
    seen.add(node);
    const parent: ts.Node | undefined = node.parent;
    if (!parent) return false;
    if (ts.isAwaitExpression(parent) || ts.isYieldExpression(parent)) return true;
    if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === node)) {
      const fn = ts.isArrowFunction(parent) ? parent : enclosingFunction(parent);
      const call = fn && callbackCall(fn);
      const made = fn ? outer(fn).parent : undefined;
      if (call) {
        if (ts.isIdentifier(call.expression) && roots.has(call.expression.text)) return true;
        node = call;
      } else if (made && ts.isCallExpression(made) && outer(fn!) === made.expression) node = made;
      // A named function: its call is judged where it stands.
      else return true;
    } else if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      if (ts.isCallExpression(parent.parent) && parent.parent.expression === parent) node = parent.parent;
      else if (['not', 'resolves', 'rejects'].includes(parent.name.text)) node = parent;
      else return false;
    } else if (
      (ts.isElementAccessExpression(parent) && parent.expression === node) || ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent) ||
      ts.isObjectLiteralExpression(parent) || ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)
    ) node = parent;
    else if (ts.isConditionalExpression(parent) && parent.condition !== node) node = parent;
    else if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      if (operator === ts.SyntaxKind.EqualsToken && parent.right === node) {
        const target = unwrapped(parent.left);
        const name = ts.isIdentifier(target) ? target.text : undefined;
        if (name && later(name, parent)) return true;
        node = parent;
      } else if ([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken].includes(operator) || (operator === ts.SyntaxKind.CommaToken && parent.right === node)) node = parent;
      else return false;
    } else if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return later(parent.name.text, parent);
    else if (ts.isForOfStatement(parent) && parent.expression === node) {
      const item = ts.isVariableDeclarationList(parent.initializer) ? parent.initializer.declarations[0].name : undefined;
      return parent.awaitModifier !== undefined || (item !== undefined && ts.isIdentifier(item) && later(item.text, parent.expression));
    } else if (ts.isCallExpression(parent) && parent.expression !== node) {
      const callee = memberOf(parent.expression);
      const name = callee?.key ?? (ts.isIdentifier(parent.expression) ? parent.expression.text : '');
      if (callee && ['push', 'unshift'].includes(name) && ts.isIdentifier(callee.object)) return later(callee.object.text, parent);
      if (CONVERSIONS.test(name)) return false;
      node = parent;
    } else return false;
  }
}

/** The call that runs a function in the page, when `node` stands in one. */
export function inPageFunction(node: ts.Node): ts.CallExpression | null {
  for (const parent of ancestors(node)) {
    const call = ts.isFunctionLike(parent) ? callbackCall(parent) : null;
    if (call && PAGE_FUNCTIONS.has(memberOf(call.expression)?.key ?? '')) return call;
  }
  return null;
}

// `el.click()` inside `page.evaluate` is synchronous; the evaluate call counts.
const isPerformed = (call: ts.CallExpression, roots: Set<string>): boolean =>
  droppedReason(call, false, roots) === null && isAwaited(inPageFunction(call) ?? call, roots);

// ---------------------------------------------------------------- the walk

/** A call, an await, a declaration or a statement the walk reached. */
export type Reached = { node: ts.Node; place: Place; times: number };
export type Trace = { actions: Action[]; reached: Reached[]; ran: Set<ts.Node> };
type Walk = Place & { times: number; stack: readonly ts.Node[] };

const SHORT_CIRCUIT = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);
const isAsync = (fn: ts.Node): boolean => ts.canHaveModifiers(fn) && Boolean(ts.getModifiers(fn)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
const rethrows = (clause: ts.CatchClause): boolean => containsNode(clause.block, ts.isThrowStatement);

/** `expect(fn)` calls its function only for `toPass` and `toThrow`; `expect.poll(fn)` always does. */
function expectCalls(call: ts.CallExpression): boolean {
  let node: ts.Node = call;
  while (ts.isPropertyAccessExpression(node.parent)) node = node.parent;
  return ts.isPropertyAccessExpression(node) && /^to(?:Pass|Throw\w*)$/.test(node.name.text);
}

/** Everything that surely happens when the code under `root` runs, in source order. */
export function trace(root: ts.Node, scope: Scope, start: Place = NOWHERE): Trace {
  const { roots } = scope;
  const walk = (node: ts.Node, at: Walk, out: Trace): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return; // Followed from its calls.
    if (ts.isStatement(node) || ts.isAwaitExpression(node) || ts.isVariableDeclaration(node) || ts.isCallExpression(node)) {
      out.reached.push({ node, place: at, times: at.times });
      out.ran.add(node);
    }
    const next = (child: ts.Node | undefined): void => { if (child) walk(child, at, out); };
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      for (const statement of node.statements) {
        next(statement);
        if (ts.isThrowStatement(statement) || leaves(statement)) break;
      }
    } else if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      next(ts.isIfStatement(node) ? node.expression : node.condition);
      // One of the two runs, so what both of them do is sure.
      const [yes, no] = (ts.isIfStatement(node) ? [node.thenStatement, node.elseStatement] : [node.whenTrue, node.whenFalse]).map((branch) => {
        const part: Trace = { actions: [], reached: [], ran: new Set() };
        if (branch) walk(branch, at, part);
        return part;
      });
      const events = (part: Trace): number => part.actions.filter((a) => a.kind === 'event').length;
      if (events(yes) > 0 && events(no) > 0) append(out, events(no) < events(yes) ? no : yes);
    } else if (ts.isBinaryExpression(node) && SHORT_CIRCUIT.has(node.operatorToken.kind)) next(node.left);
    else if (ts.isSwitchStatement(node)) next(node.expression);
    else if (ts.isTryStatement(node)) {
      // A catch that swallows the failure hides whether the block did anything.
      if (!node.catchClause || rethrows(node.catchClause)) next(node.tryBlock);
      next(node.finallyBlock);
    } else if (ts.isIterationStatement(node, false)) {
      if (ts.isForOfStatement(node)) next(node.expression);
      if (ts.isForStatement(node)) next(node.initializer);
      const runs = loopRuns(node, at);
      if (runs > 0) walk(node.statement, { ...at, times: at.times * runs }, out);
    } else if (ts.isCallExpression(node)) callOf(node, at, out);
    else ts.forEachChild(node, next);
  };

  const append = (out: Trace, part: Trace): void => {
    out.actions.push(...part.actions);
    out.reached.push(...part.reached);
    for (const node of part.ran) out.ran.add(node);
  };

  const run = (fn: Callable, args: readonly ts.Expression[] | null, from: Walk, inside: Place, out: Trace): void => {
    if (from.stack.includes(fn.declaration)) return;
    const env = bindArguments(fn.params, args, from, inside.env);
    walk(fn.body, { ...inside, env, times: from.times, stack: [...from.stack, fn.declaration] }, out);
  };

  // A function written as an argument belongs to the code around it, wherever it is called.
  const writtenHere = (fn: ts.Expression): boolean => isFunctionValue(fn) && callbackCall(fn) !== null;

  /** Runs the functions a call gets, when it surely calls them. */
  const callbacks = (node: ts.CallExpression, name: string, performed: boolean, at: Walk, out: Trace): void => {
    for (const arg of node.arguments) {
      const behind = functionBehind(arg, scope, at);
      if (!behind || HANDLER_METHODS.has(name) || KEEPING_CALLS.has(name) || (name === 'expect' && !expectCalls(node))) continue;
      const literal = resolve(arg, at).expr;
      if (!performed && (isAsync(literal) || !isFunctionValue(literal))) continue;
      const callee = memberOf(node.expression);
      let times = at.times;
      if (callee && (ITERATORS.has(name) || name === 'from')) {
        const list = name === 'from' ? listLength(node, at) : listLength(callee.object, at);
        if (list.exact && list.min === 0) continue;
        times *= list.min;
      }
      run(behind.fn, null, { ...at, times }, writtenHere(literal) ? behind.place : { ...behind.place, at: at.at ?? node }, out);
    }
  };

  const callOf = (node: ts.CallExpression, at: Walk, out: Trace): void => {
    const target = unwrapped(node.expression);
    const performed = isPerformed(node, roots);
    if (isFunctionValue(target)) {
      for (const arg of node.arguments) walk(arg, at, out);
      if (performed || !isAsync(target)) run({ name: '', declaration: target, body: target.body, params: target.parameters }, node.arguments, at, at, out);
      return;
    }
    const helper = helperOf(node, scope, at);
    const { kind, ui, method } = classify(node, scope, at, helper !== undefined);
    if (kind && kind !== 'control' && performed && !at.muted) {
      const object = memberOf(node.expression)?.object;
      out.actions.push({ kind, ui, method, call: node, at: at.at ?? node, receiver: object ? locatorKey(object, at) : '', place: at, times: at.times });
    }
    walk(node.expression, at, out);
    for (const arg of node.arguments) walk(arg, at, out);
    if (helper) {
      const declared = helper.fn.declaration;
      const body = ts.isVariableDeclaration(declared) && declared.initializer ? unwrapped(declared.initializer) : declared;
      // Nobody waits for it: a synchronous helper still runs its checks, but nothing it sends is waited for.
      if (!performed && (isAsync(body) || !ts.isBlock(helper.fn.body))) return;
      const inside: Place = { ...helper.place, at: helper.place.at ?? at.at ?? node, muted: helper.place.muted || at.muted || kind === 'control' || !performed, verb: namedVerb(node, at) ?? at.verb };
      run(helper.fn, node.arguments, at, writtenHere(resolve(target, at).expr) ? helper.place : inside, out);
      return;
    }
    if (kind === 'control' && !performed) return;
    callbacks(node, memberOf(node.expression)?.key ?? (ts.isIdentifier(node.expression) ? node.expression.text : ''), performed, at, out);
  };

  const out: Trace = { actions: [], reached: [], ran: new Set() };
  const body = ts.isFunctionLike(root) && 'body' in root && root.body ? (root.body as ts.Node) : root;
  walk(body, { ...start, times: 1, stack: [] }, out);
  return out;
}
