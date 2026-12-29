// What a spec does, in order: its assertions, its actions, the requests it sends,
// and the calls that do one of these out of sight, in a helper or in a function
// of the file. The draft guard compares two such lists.
import ts from 'typescript';
import { helperCallNodes, placement, rootName, walk } from '../audit-rework.ts';
import { ancestors, containsNode, memberOf, testRootsOf, unwrapped } from '../mapping-ast.ts';
import { expectCallNodes, tokenText } from '../repair.ts';
import { STIMULUS_LABEL } from '../stimulus-gate.ts';
import { specFacts, type SpecFacts } from './spec-compare.ts';

/** Calls that act on the page. A fix may add one; one that is gone means that the test does less. */
export const ACTION_METHODS: ReadonlySet<string> = new Set([
  'check', 'clear', 'click', 'close', 'dblclick', 'dragAndDrop', 'dragTo', 'fill', 'goBack', 'goForward', 'goto', 'hover', 'press', 'pressSequentially', 'reload',
  'selectOption', 'selectText', 'setChecked', 'setInputFiles', 'setOffline', 'setViewportSize', 'tap', 'type', 'uncheck',
]);
/** Calls of Playwright's HTTP client. They reach the application past the page. */
export const HTTP_METHODS: ReadonlySet<string> = new Set(['delete', 'fetch', 'get', 'head', 'patch', 'post', 'put']);
/** Some of them are also calls of these. */
const COLLECTIONS: ReadonlySet<string> = new Set(['FormData', 'Headers', 'Map', 'Set', 'URLSearchParams', 'WeakMap', 'WeakSet']);
/** Calls on a text or a list, also on an imported one. They do nothing outside the test. */
export const PURE_METHODS: ReadonlySet<string> = new Set([
  'at', 'concat', 'endsWith', 'entries', 'every', 'filter', 'find', 'findIndex', 'flat', 'flatMap', 'forEach', 'includes', 'indexOf', 'join', 'keys', 'map', 'match', 'padEnd', 'padStart',
  'reduce', 'repeat', 'replace', 'replaceAll', 'slice', 'some', 'split', 'startsWith', 'substring', 'test', 'toFixed', 'toLocaleString', 'toLowerCase', 'toString', 'toUpperCase', 'trim', 'values',
]);
/** Calls that run a function they are given. */
const CALLBACK_METHODS: ReadonlySet<string> = new Set([
  'catch', 'every', 'filter', 'finally', 'find', 'findIndex', 'flatMap', 'forEach', 'from', 'map', 'on', 'once', 'poll', 'reduce', 'some', 'step', 'then', 'toPass',
]);

export type SpecCall = ts.CallExpression | ts.NewExpression;

type EventCall =
  | { type: 'assertion'; node: ts.CallExpression; acts: false }
  /** A call whose assertions stand elsewhere. It `acts` when an action, a request or an imported function may be behind it. */
  | { type: 'helper'; node: ts.CallExpression; acts: boolean }
  /** `import` calls something of another file; the name is the callee as it is written. */
  | { type: 'action' | 'request' | 'import'; node: ts.CallExpression; acts: true; name: string }
  /** A call that reaches one of these through a function, a class or another name of the file itself. */
  | { type: 'local'; node: SpecCall; acts: true; name: string };

export type SpecEvent = EventCall & {
  /** The conditions, loops, callbacks and functions it runs in. */
  place: string;
  /** Where it stands to each stimulus of the file. */
  phases: ReadonlyArray<'before' | 'in' | 'after'>;
};

export type SpecSide = {
  facts: SpecFacts;
  /** Names of the test object. */
  roots: ReadonlySet<string>;
  imported: ReadonlySet<string>;
  /** Names of functions, classes and values of this file that act when they are called. */
  acting: ReadonlySet<string>;
  events: readonly SpecEvent[];
};

/** The `test.step('stimulus: <marker>', ...)` calls of a spec by their label. */
export function stimulusSteps(sf: ts.SourceFile): Map<string, ts.CallExpression> {
  const out = new Map<string, ts.CallExpression>();
  walk(sf, (node) => {
    const label = ts.isCallExpression(node) && memberOf(node.expression)?.key === 'step' ? node.arguments[0] : undefined;
    if (label && ts.isStringLiteralLike(label) && label.text.startsWith(STIMULUS_LABEL)) out.set(label.text, node as ts.CallExpression);
  });
  return out;
}

/** The places of a spec from which a named function is called. Null when it is handed around, so nobody can say when it runs. */
export function callsOf(sf: ts.SourceFile, fn: ts.SignatureDeclaration): ts.CallExpression[] | null {
  const name = fn.name ?? (ts.isVariableDeclaration(fn.parent) ? fn.parent.name : undefined);
  if (!name || !ts.isIdentifier(name)) return null;
  const uses: ts.CallExpression[] = [];
  let isHandedOn = false;
  walk(sf, (node) => {
    if (!ts.isIdentifier(node) || node === name || node.text !== name.text) return;
    if (ts.isCallExpression(node.parent) && node.parent.expression === node) uses.push(node.parent);
    else isHandedOn = true;
  });
  return isHandedOn || uses.length === 0 ? null : uses;
}

const importedNames = (sf: ts.SourceFile, roots: ReadonlySet<string>): Set<string> => {
  const names = new Set<string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    walk(statement, (node) => {
      if ((ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node)) && node.name && node.name.text !== 'expect' && !roots.has(node.name.text)) names.add(node.name.text);
    });
  }
  return names;
};

/** Where each imported name comes from: `./support.ts#signIn`. */
export function importOrigins(sf: ts.SourceFile): Map<string, { specifier: string; imported: string; origin: string }> {
  const out = new Map<string, { specifier: string; imported: string; origin: string }>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    walk(statement, (node) => {
      if ((ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node)) && node.name) {
        const imported = ts.isImportSpecifier(node) ? (node.propertyName ?? node.name).text : ts.isNamespaceImport(node) ? '*' : 'default';
        out.set(node.name.text, { specifier, imported, origin: `${specifier}#${imported}` });
      }
    });
  }
  return out;
}

/** `new Map()`, a name for one, or the `searchParams` and `headers()` of something: `get` reads there and sends nothing. */
function isCollection(object: ts.Expression, facts: SpecFacts): boolean {
  const e = unwrapped(object);
  if (ts.isNewExpression(e)) return ts.isIdentifier(e.expression) && COLLECTIONS.has(e.expression.text);
  if (ts.isIdentifier(e)) return (facts.feeds.get(e.text) ?? []).some((feed) => ts.isNewExpression(feed) && isCollection(feed, facts));
  return ['headers', 'searchParams'].includes(memberOf(ts.isCallExpression(e) ? e.expression : e)?.key ?? '');
}

/** `run(page)` where `run` is a parameter: only the caller knows what that does. The `resolve` of a promise is no such call. */
const callsParameter = (node: ts.Node): boolean => {
  const callee = ts.isCallExpression(node) ? unwrapped(node.expression) : null;
  if (!callee || !ts.isIdentifier(callee)) return false;
  return ancestors(node).some((fn) => ts.isFunctionLike(fn) && !(ts.isNewExpression(fn.parent) && rootName(fn.parent.expression) === 'Promise')
    && fn.parameters.some((parameter) => containsNode(parameter.name, (part) => ts.isIdentifier(part) && part.text === callee.text)));
};

/**
 * `helpers` are the names whose call asserts something; both sides are read with those
 * of the draft. `found` are names that stand for an import although this file has none.
 */
export function sideOf(sf: ts.SourceFile, helpers: ReadonlySet<string>, found: ReadonlySet<string> = new Set()): SpecSide {
  const facts = specFacts(sf);
  const roots = testRootsOf(sf);
  const imported = new Set([...importedNames(sf, roots), ...found]);
  const assertions = new Set<ts.Node>(expectCallNodes(sf));
  const helperCalls = new Set<ts.Node>(helperCallNodes(sf, helpers));
  const calls: SpecCall[] = [];
  walk(sf, (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) calls.push(node);
  });

  /** An action, a request or a call of another file that stands there in plain sight. */
  const direct = (node: SpecCall): { type: 'action' | 'request' | 'import'; name: string } | null => {
    if (!ts.isCallExpression(node)) return null;
    const callee = unwrapped(node.expression);
    const member = memberOf(callee);
    if (member && ACTION_METHODS.has(member.key)) return { type: 'action', name: member.key };
    if (reaches(callee, imported) && !(member && PURE_METHODS.has(member.key))) return { type: 'import', name: tokenText(callee, sf) };
    if (member && HTTP_METHODS.has(member.key) && !isCollection(member.object, facts)) return { type: 'request', name: member.key };
    return ts.isIdentifier(callee) && callee.text === 'fetch' && !facts.feeds.has('fetch') ? { type: 'request', name: 'fetch' } : null;
  };

  const doing = new Set<ts.Node>();
  const acting = new Set<string>();
  /** Imported names, and names of this file for one. A constant can be among them, so only calling one counts. */
  const outside = new Set(imported);
  /** Whether a value is, or holds, what one of `names` stands for. An awaited answer is a value of its own. */
  function reaches(value: ts.Node, names: ReadonlySet<string>): boolean {
    const e = ts.isExpression(value) ? unwrapped(value) : value;
    const any = (parts: readonly ts.Node[]): boolean => parts.some((part) => reaches(part, names));
    if (ts.isIdentifier(e)) return names.has(e.text);
    if (ts.isFunctionLike(e) || ts.isClassLike(e)) return names === acting && containsNode(e, (part) => doing.has(part) || callsParameter(part));
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isSpreadElement(e)) return reaches(e.expression, names);
    if (ts.isCallExpression(e) || ts.isNewExpression(e)) return names === acting && any([e.expression, ...(e.arguments ?? [])]);
    if (ts.isArrayLiteralExpression(e)) return any(e.elements);
    if (ts.isObjectLiteralExpression(e)) return any(e.properties.map((part) => (ts.isPropertyAssignment(part) ? part.initializer : ts.isShorthandPropertyAssignment(part) ? part.name : ts.isSpreadAssignment(part) ? part.expression : part)));
    if (ts.isConditionalExpression(e)) return any([e.whenTrue, e.whenFalse]);
    return ts.isBinaryExpression(e) && ['=', ',', '||', '&&', '??', '||=', '&&=', '??='].includes(e.operatorToken.getText(sf)) && any([e.left, e.right]);
  }
  const reachesAny = (value: ts.Node): boolean => reaches(value, acting) || reaches(value, outside);
  /** Whether a call does something through another name or a function it is given. */
  const isIndirect = (node: SpecCall): boolean => {
    let callee = unwrapped(node.expression);
    const key = memberOf(callee)?.key;
    // `test('jobs-001', run)` only registers the test.
    if (roots.has(rootName(callee) ?? '') && key !== 'step') return false;
    if (key === undefined || !PURE_METHODS.has(key)) {
      // `make()()` calls what `make` gave back.
      while (ts.isCallExpression(callee)) callee = unwrapped(callee.expression);
      if (reachesAny(callee)) return true;
    }
    const args = (node.arguments ?? []).map(unwrapped);
    if (ts.isNewExpression(node)) return false;
    const isCallback = CALLBACK_METHODS.has(key ?? '') || (ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'toPass');
    return args.some((arg) => (ts.isFunctionLike(arg) ? containsNode(arg, callsParameter) : isCallback && reachesAny(arg)));
  };
  for (const node of calls) if (!assertions.has(node) && direct(node)) doing.add(node);
  for (let size = -1; size !== doing.size + acting.size + outside.size;) {
    size = doing.size + acting.size + outside.size;
    for (const [name, feeds] of facts.feeds) {
      if (name === 'expect' || roots.has(name)) continue;
      if (feeds.some((feed) => reaches(feed, acting))) acting.add(name);
      if (feeds.some((feed) => reaches(feed, outside))) outside.add(name);
    }
    for (const node of calls) if (!doing.has(node) && !assertions.has(node) && isIndirect(node)) doing.add(node);
  }

  const steps = [...stimulusSteps(sf).values()];
  const eventOf = (node: SpecCall): EventCall | null => {
    if (ts.isCallExpression(node)) {
      if (assertions.has(node)) return { type: 'assertion', node, acts: false };
      if (helperCalls.has(node)) return { type: 'helper', node, acts: doing.has(node) };
      const found = direct(node);
      if (found) return { ...found, node, acts: true };
    }
    return doing.has(node) ? { type: 'local', node, acts: true, name: tokenText(node.expression, sf) } : null;
  };
  const events = calls.flatMap((node): SpecEvent[] => {
    const event = eventOf(node);
    const at = node.getStart(sf);
    return event ? [{ ...event, place: placement(node, sf, roots), phases: steps.map((step) => (at >= step.getEnd() ? 'after' : at >= step.getStart(sf) ? 'in' : 'before')) }] : [];
  });
  return { facts, roots, imported, acting, events };
}
