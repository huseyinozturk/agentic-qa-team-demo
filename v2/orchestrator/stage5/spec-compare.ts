// Compares two versions of a piece of a spec by its syntax tree. Two pieces are
// the same when their tokens are, where a name stands for everything the file
// gives it. The one tolerated difference is a locator that finds the same element
// in a narrower scope, and only where the caller allows it.
import ts from 'typescript';
import type { AutomationDriftFinding } from '../../schemas.ts';
import { rootName, shortCode, walk } from '../audit-rework.ts';
import { memberOf, propertyKey, testRootsOf, unwrapped } from '../mapping-ast.ts';
import { tokenText } from '../repair.ts';

// ---------------------------------------------------------------- what a file gives its names

/** A name as one block, function or file (its `scope`) declares it, with every value it gets. */
type Binding = { name: string; scope: ts.Node; feeds: ts.Node[] };
type Bindings = ReadonlyMap<string, readonly Binding[]>;

export type SpecFacts = {
  sf: ts.SourceFile;
  /** Every value a name gets anywhere in this file: its declarations, parameters, later assignments, and changes to what it holds. `valuesOf` says which of them count in one place. */
  feeds: ReadonlyMap<string, readonly ts.Node[]>;
  bindings: Bindings;
  /** Calls that change a value in place, and whether a parameter may hold that value. */
  mutations: ReadonlyArray<{ node: ts.CallExpression; changes_parameter: boolean }>;
};

const isBlockScope = (node: ts.Node): boolean => ts.isSourceFile(node) || ts.isBlock(node) || ts.isCaseBlock(node) || ts.isModuleBlock(node) || ts.isCatchClause(node)
  || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isFunctionLike(node);
/** Where a `var` lives: in the body of its function, or in the file. */
const isVarScope = (node: ts.Node): boolean => ts.isSourceFile(node) || ts.isModuleBlock(node) || (ts.isBlock(node) && (ts.isFunctionLike(node.parent) || ts.isClassStaticBlockDeclaration(node.parent)));

/** The part of the file in which a declaration gives its name a meaning. */
function scopeOf(node: ts.Node): ts.Node {
  if (ts.isParameter(node)) return node.parent;
  const isVar = ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.BlockScoped) === 0;
  return ts.findAncestor(node.parent, isVar ? isVarScope : isBlockScope) ?? node.getSourceFile();
}

const isWithin = (node: ts.Node, outer: ts.Node): boolean => outer.pos <= node.pos && node.end <= outer.end;

/** The declarations of a name around the place where it stands, the innermost first. */
const bindingsOf = (name: ts.Identifier, bindings: Bindings): Binding[] =>
  (bindings.get(name.text) ?? []).filter(({ scope }) => isWithin(name, scope)).sort((a, b) => (a.scope.end - a.scope.pos) - (b.scope.end - b.scope.pos));

/**
 * What a name can stand for where it is used. A declaration in another block or
 * function gives nothing, also when it is spelled the same. The meaning the name has
 * when the spec runs comes first, and what that one hides comes after it: a name that
 * is newly hidden, such as `page` by a parameter, has more values than before.
 */
export const valuesOf = (name: ts.Identifier, facts: Pick<SpecFacts, 'bindings'>): readonly ts.Node[] => bindingsOf(name, facts.bindings).flatMap((binding) => binding.feeds);

/** Array, Map and Set methods that change the value they are called on. */
const MUTATORS: ReadonlySet<string> = new Set(['add', 'clear', 'copyWithin', 'delete', 'fill', 'pop', 'push', 'reverse', 'set', 'shift', 'sort', 'splice', 'unshift']);

/** Whether a name gets this value from the test runner: `page` in `async ({ page }) => ...`. */
export const isFixture = (feed: ts.Node): boolean =>
  ts.isBindingElement(feed) && feed.initializer === undefined && ts.isParameter(feed.parent.parent) && feed.parent.parent.initializer === undefined;

/** The name at the start of `a.b[0].c()`, or null. */
function rootOf(expr: ts.Expression): ts.Identifier | null {
  let e = unwrapped(expr);
  while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isCallExpression(e) || ts.isAwaitExpression(e)) e = unwrapped(e.expression);
  return ts.isIdentifier(e) ? e : null;
}

export function specFacts(sf: ts.SourceFile): SpecFacts {
  const feeds = new Map<string, ts.Node[]>();
  const bindings = new Map<string, Binding[]>();
  const declare = (scope: ts.Node, name: string): Binding => {
    const known = bindings.get(name) ?? [];
    const found = known.find((binding) => binding.scope === scope);
    if (found) return found;
    const binding: Binding = { name, scope, feeds: [] };
    bindings.set(name, [...known, binding]);
    return binding;
  };
  const feed = (binding: Binding, node: ts.Node): void => {
    binding.feeds.push(node);
    feeds.set(binding.name, [...(feeds.get(binding.name) ?? []), node]);
  };
  const bind = (scope: ts.Node, name: ts.BindingName, ...sources: ts.Node[]): void => {
    if (ts.isIdentifier(name)) {
      for (const source of sources) feed(declare(scope, name.text), source);
      return;
    }
    // `const { body } = await ...`: the pattern is part of where the value comes from.
    for (const element of name.elements) if (!ts.isOmittedExpression(element)) {
      const names: string[] = [];
      walk(element.name, (node) => {
        if (ts.isIdentifier(node)) names.push(node.text);
      });
      for (const own of names) for (const source of [element, ...sources]) feed(declare(scope, own), source);
    }
  };
  // A later value belongs to the declaration that the name means there. One that the file does not declare, such as an import, belongs to the file.
  const changes: Array<readonly [ts.Identifier, ts.Node]> = [];
  const change = (target: ts.Expression, node: ts.Node): void => {
    const root = rootOf(target);
    if (root) changes.push([root, node]);
  };
  const calls: ts.CallExpression[] = [];
  walk(sf, (node) => {
    if (ts.isVariableDeclaration(node)) {
      const loop = node.parent.parent;
      bind(scopeOf(node), node.name, node.initializer ?? (ts.isForOfStatement(loop) || ts.isForInStatement(loop) ? loop.expression : node));
    } else if (ts.isParameter(node)) {
      // A type or an overload gives no name a value. The whole parameter stands for what a caller passes, and it is no constant.
      if (!('body' in node.parent) || !node.parent.body) return;
      if (ts.isIdentifier(node.name)) feed(declare(scopeOf(node), node.name.text), node);
      else bind(scopeOf(node), node.name, ...(node.initializer ? [node.initializer] : []));
    } else if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassLike(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
      if (node.name && ts.isIdentifier(node.name)) feed(declare(scopeOf(node), node.name.text), node);
    } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) change(node.initializer, node.expression);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) change(node.left, node);
    else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) change(node.operand, node);
    else if (ts.isCallExpression(node)) {
      calls.push(node);
      const member = memberOf(node.expression);
      if (member?.key === 'assign' && ts.isIdentifier(member.object) && member.object.text === 'Object' && node.arguments[0]) change(node.arguments[0], node);
    }
  });
  for (const [root, node] of changes) feed(bindingsOf(root, bindings)[0] ?? declare(sf, root.text), node);

  // What a call changes is read with the declarations of the whole file, since only they tell a list from a locator.
  const facts: SpecFacts = { sf, feeds, bindings, mutations: [] };
  const mutating = calls.flatMap((node) => {
    const member = memberOf(node.expression);
    return member && MUTATORS.has(member.key) ? [{ node, root: rootOf(member.object)?.text, held: holdersOf(member.object, facts, (name) => declare(sf, name)) }] : [];
  });
  for (const { node, root, held } of mutating) for (const binding of held) {
    // A name that the file only borrows, such as an import, does not get a meaning of its own because another name for it changes.
    if (binding.name === root || feeds.has(binding.name)) feed(binding, node);
    else binding.feeds.push(node);
  }
  const mutations = mutating.flatMap(({ node, held }) => (held.size > 0 ? [{ node, changes_parameter: [...held].some((binding) => binding.feeds.some(ts.isParameter)) }] : []));
  return { ...facts, mutations };
}

/** Operators that hand one of their sides on. Every other one makes a new text, number or boolean. */
const HANDS_ON: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.CommaToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);
/** A text, a number or a boolean. Nobody can change another value through one. */
const isPlainValue = (e: ts.Node): boolean => ts.isLiteralExpression(e) || ts.isTemplateExpression(e) || ts.isPrefixUnaryExpression(e) || ts.isPostfixUnaryExpression(e) || ts.isTypeOfExpression(e)
  || (ts.isBinaryExpression(e) && !HANDS_ON.has(e.operatorToken.kind));

const HTTP_METHOD_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;

/** Whether a call asks the page, a fixture or the application. What that answers is a value of its own, whatever the call was given. */
function isAnswer(call: ts.CallExpression, facts: SpecFacts): boolean {
  const member = memberOf(call.expression);
  if (member && locatorChain(member.object, facts).segments.length > 0) return true;
  const root = rootOf(call.expression);
  if (root === null) return false;
  const [from] = bindingsOf(root, facts.bindings);
  // A function of this file could hand back what it is given. An imported one that sends a request does not.
  return from && from.feeds.length > 0 ? from.feeds.every(isFixture) : root.text === 'fetch' || call.arguments.some((arg) => HTTP_METHOD_RE.test(literalText(arg) ?? ''));
}

/** The names whose value an expression may hand on or hold inside of its own: `wanted` in `wanted ?? []`, `[wanted]` and `pick(wanted)`. */
function sharedNames(root: ts.Node, facts: SpecFacts): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (isPlainValue(node) || (ts.isCallExpression(node) && isAnswer(node, facts))) return;
    if (ts.isIdentifier(node)) {
      if (isReference(node)) out.push(node);
    } else if (ts.isFunctionLike(node)) {
      // A function hands on what it returns.
      const body = 'body' in node ? node.body : undefined;
      if (body && !ts.isBlock(body)) visit(body);
      else if (body) walk(body, (part) => {
        if ((ts.isReturnStatement(part) || ts.isYieldExpression(part)) && part.expression) visit(part.expression);
      });
    } else if (ts.isElementAccessExpression(node)) visit(node.expression);
    else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach(visit);
    else if (ts.isCallExpression(node) && ts.isIdentifier(unwrapped(node.expression)) && valuesOf(unwrapped(node.expression) as ts.Identifier, facts).length === 0) node.arguments.forEach(visit);
    else ts.forEachChild(node, visit);
  };
  visit(root);
  return out;
}

/**
 * The names that hold the value `expr` reaches into: `body` for `body.items`, and
 * `rows` too for a `row` of `for (const row of rows)`, or for `const all = rows ?? []`.
 * None for the page and for what a locator finds there: `fill` and `clear` type into that.
 */
function holdersOf(expr: ts.Expression, facts: SpecFacts, borrowed: (name: string) => Binding): ReadonlySet<Binding> {
  for (let e = unwrapped(expr); ; e = unwrapped(e.expression)) {
    if (locatorChain(e, facts).segments.length > 0) return new Set();
    if (!ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e) && !ts.isCallExpression(e) && !ts.isAwaitExpression(e)) break;
  }
  // A list that is made right here belongs to nobody else: `[...rows].sort()`.
  const made = unwrapped(expr);
  if (ts.isArrayLiteralExpression(made) || ts.isObjectLiteralExpression(made) || ts.isNewExpression(made)) return new Set();
  const holders = new Set<Binding>();
  const met = new Set<Binding>();
  const follow = (from: ts.Node): void => {
    for (const name of sharedNames(from, facts)) {
      const [known] = bindingsOf(name, facts.bindings);
      // `Object` or `undefined`: no value of the spec.
      if (known === undefined && name.text in globalThis) continue;
      const binding = known ?? borrowed(name.text);
      if (met.has(binding) || (binding.feeds.length > 0 && binding.feeds.every(isFixture)) || locatorChain(name, facts).segments.length > 0) continue;
      met.add(binding);
      // The `row` of a callback is a part of what the callback is given, and a function or a text holds no list.
      const holdsNone = binding.feeds.length > 0 && binding.feeds.every((feed) => ts.isFunctionLike(feed) || (ts.isExpression(feed) && isPlainValue(unwrapped(feed))));
      if (!isWithin(binding.scope, from) && !holdsNone) holders.add(binding);
      binding.feeds.forEach(follow);
    }
  };
  follow(expr);
  return holders;
}

// ---------------------------------------------------------------- locators

export type Segment = { method: string; args: readonly ts.Expression[] };
export type LocatorChain = { root: ts.Expression; segments: Segment[] };

const isGetBy = (method: string): boolean => /^getBy[A-Z]/.test(method);
/** Segments that name an element. The last of them is what the locator is about. */
const names = (segment: Segment): boolean => isGetBy(segment.method) || segment.method === 'locator';
/** Segments that only take some of the elements found so far. */
const PICKS: ReadonlySet<string> = new Set(['filter', 'first', 'last', 'nth']);
const LOCATOR_METHODS: ReadonlySet<string> = new Set([...PICKS, 'and', 'contentFrame', 'describe', 'frameLocator', 'or', 'owner']);

/** The locator an expression builds, through the constants it uses; no segments when it builds none. */
export function locatorChain(expr: ts.Expression, facts: SpecFacts): LocatorChain {
  const read = (node: ts.Expression, level: number): LocatorChain => {
    const e = unwrapped(node);
    if (ts.isIdentifier(e) && isReference(e) && level < 8) {
      const feeds = valuesOf(e, facts);
      const [only] = feeds;
      const inner = feeds.length === 1 && ts.isExpression(only) ? read(only, level + 1) : null;
      return inner && inner.segments.length > 0 ? inner : { root: e, segments: [] };
    }
    const member = ts.isCallExpression(e) ? memberOf(e.expression) : null;
    if (!member || !(isGetBy(member.key) || member.key === 'locator' || LOCATOR_METHODS.has(member.key))) return { root: e, segments: [] };
    const inner = read(member.object, level);
    return { root: inner.root, segments: [...inner.segments, { method: member.key, args: (e as ts.CallExpression).arguments }] };
  };
  const chain = read(expr, 0);
  // `rows.filter(...)` on a list is no locator.
  return chain.segments.some(names) ? chain : { root: unwrapped(expr), segments: [] };
}

const flat = (text: string): string => text.replace(/\s+/g, ' ').trim();
export const folded = (text: string): string => flat(text).toLowerCase();

const literalText = (node: ts.Expression | undefined): string | null => {
  const value = node && unwrapped(node);
  return value && ts.isStringLiteralLike(value) ? value.text : null;
};

/** The fields of an options object, or null when only a run would tell them. */
export function optionsOf(node: ts.Expression | undefined): Map<string, ts.Expression> | null {
  if (node === undefined) return new Map();
  const value = unwrapped(node);
  if (!ts.isObjectLiteralExpression(value)) return null;
  const out = new Map<string, ts.Expression>();
  for (const property of value.properties) {
    if (ts.isShorthandPropertyAssignment(property)) out.set(property.name.text, property.name);
    else if (ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name)) out.set(property.name.text, property.initializer);
    else return null;
  }
  return out;
}

// ---------------------------------------------------------------- texts an expression stands for

/** What can be said about the text of some expressions without running them. */
export type KnownText = {
  /** Texts that are certain: literals, and what constants and `+` make of them. */
  whole: string[];
  /** Certain parts of a text whose rest only a run would tell. */
  parts: string[];
  patterns: RegExp[];
  /** Names whose value only a run would tell. */
  names: Set<string>;
};

/** The text that an expression certainly is: a literal, or what constants, templates and `+` make of literals. Null for every other one. */
export function staticText(node: ts.Expression, facts: SpecFacts, seen: ReadonlySet<string> = new Set()): string | null {
  const e = unwrapped(node);
  if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) return e.text;
  if (ts.isIdentifier(e) && isReference(e)) {
    const feeds = valuesOf(e, facts);
    return feeds.length === 1 && ts.isExpression(feeds[0]) && !seen.has(e.text) ? staticText(feeds[0], facts, new Set([...seen, e.text])) : null;
  }
  const pieces = ts.isTemplateExpression(e) ? [e.head.text, ...e.templateSpans.flatMap((span) => [staticText(span.expression, facts, seen), span.literal.text])]
    : ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken ? [staticText(e.left, facts, seen), staticText(e.right, facts, seen)] : [null];
  return pieces.includes(null) ? null : pieces.join('');
}

export function knownText(nodes: readonly ts.Node[], facts: SpecFacts): KnownText {
  const out: KnownText = { whole: [], parts: [], patterns: [], names: new Set() };
  const visit = (node: ts.Node, seen: ReadonlySet<string>): void => {
    if (ts.isExpression(node)) {
      const text = staticText(node, facts);
      if (text !== null) {
        out.whole.push(text);
        return;
      }
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.parts.push(node.text);
    else if (ts.isRegularExpressionLiteral(node)) {
      const end = node.text.lastIndexOf('/');
      try {
        out.patterns.push(new RegExp(node.text.slice(1, end), node.text.slice(end + 1).replace(/[gy]/g, '')));
      } catch {
        out.names.add(node.text);
      }
    } else if (ts.isIdentifier(node)) {
      if (!isReference(node)) return;
      out.names.add(node.text);
      if (!seen.has(node.text)) for (const feed of valuesOf(node, facts)) visit(feed, new Set([...seen, node.text]));
    }
    node.forEachChild((child) => visit(child, seen));
  };
  for (const node of nodes) visit(node, new Set());
  return out;
}

/** Whether looking for `searched` would find what is `expected`, whatever else the page shows. Without an expected value nothing can. */
function findsExpected(searched: KnownText, expected: KnownText): boolean {
  const values = [...expected.whole, ...expected.parts].map(folded).filter(Boolean);
  if (searched.whole.map(folded).filter(Boolean).some((text) => values.some((value) => value.includes(text) || text.includes(value)))) return true;
  return searched.parts.map(folded).some((part) => values.some((value) => part.includes(value)))
    || searched.patterns.some((pattern) => [...expected.whole, ...expected.parts].some((value) => value !== '' && pattern.test(value)))
    || (searched.patterns.length > 0 && expected.patterns.length > 0)
    || [...searched.names].some((name) => expected.names.has(name));
}

// ---------------------------------------------------------------- the comparison

export type CompareOptions = {
  old: SpecFacts;
  now: SpecFacts;
  /** Whether a locator may find its element in a narrower scope. */
  narrow: boolean;
  drift: ReadonlyArray<Pick<AutomationDriftFinding, 'role' | 'designed' | 'observed'>>;
  /** Whether the case states a designed name for this piece. Such a name never gives way to an observed one. */
  stated?: (name: string) => boolean;
  /** Why a new `first()` may not pick one of the elements that this locator finds; null when it may. */
  first?: (locator: LocatorChain) => string | null;
  /** Why a new scope may not stand in front of an element, or a new filter behind it; null when it may. Asked after every other rule about it. */
  scope?: (segment: Segment) => string | null;
  /** Asked for every pair of calls: whether the second one is the only correct way to write the first one. Then nothing else about the two is compared. */
  rewritten?: (before: ts.CallExpression, after: ts.CallExpression) => boolean;
  /** What the assertion expects. A scope or filter chosen by it would find it whatever else the page shows. Left out where nothing is asserted. */
  expected?: KnownText;
  /**
   * Asked for every pair of calls the comparison enters: who judges what these two
   * send. Null for a call that sends nothing this can read. Left out where no value
   * may change, such as in what an assertion expects.
   */
  payloadOf?: (before: ts.CallExpression, after: ts.CallExpression) => PayloadJudge | null;
  /** The judge of the call that the comparison is in. */
  payload?: PayloadJudge;
  /**
   * Asked for a call that got one argument more: whether that is the body it was sent
   * without. Null when it may have it, a reason when it may not, undefined when the new
   * argument is something else. Left out where no value may change.
   */
  addedBody?: (before: ts.CallExpression, after: ts.CallExpression) => string | null | undefined;
  /**
   * Asked for an argument that differs: whether the function that is called only sends
   * it as a field of a request, and whether that field may change. The same three answers.
   */
  handedOver?: (before: ts.CallExpression, after: ts.CallExpression, at: number) => string | null | undefined;
  /**
   * Asked for a name whose value differs: whether it reads the same field at another
   * place of the same answer. Null when it may, a reason when it may not, undefined
   * for every other difference. Left out where no value may change.
   */
  movedRead?: (before: ts.Identifier, after: ts.Identifier) => string | null | undefined;
  /** Comparisons left. Names that use each other many times could otherwise take for ever. */
  steps: { left: number };
};

export type PayloadProperty = ts.PropertyAssignment | ts.ShorthandPropertyAssignment;
/**
 * Why a field of a payload may not change from `before` to `after`, null when it may, and
 * undefined for a property that is no field of it. The two can have different names.
 */
export type PayloadJudge = (before: PayloadProperty | null, after: PayloadProperty) => string | null | undefined;

export const MAX_COMPARE_STEPS = 200_000;

/** Reads whose result depends on how many elements match, or that also answer for a missing one. */
const COUNTING_READS: ReadonlySet<string> = new Set(['all', 'allInnerTexts', 'allTextContents', 'count', 'evaluateAll', 'isDisabled', 'isHidden', 'isVisible']);

const code = (node: ts.Node, facts: SpecFacts): string => shortCode(tokenText(node, facts.sf));

/**
 * An identifier that stands for a value, not the name of a property or of what is
 * declared. A default and the body of `() => EXPECTED` are values like any other.
 */
export function isReference(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === node;
  // A computed name such as `{ [KEY]: value }` has a parent of its own, so it stays a reference.
  if (ts.isBindingElement(parent)) return parent.name !== node && parent.propertyName !== node;
  if (ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionLike(parent) || ts.isClassLike(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)) return parent.name !== node;
  return !ts.isTypeNode(parent) && !ts.isImportSpecifier(parent);
}

// ---------------------------------------------------------------- what the callers give a parameter

/** The parameter that a value of a name is, or that it is a part of: `cents` of `({ cents }) => ...`. */
function parameterOf(feed: ts.Node): ts.ParameterDeclaration | null {
  let node = feed;
  while (ts.isBindingElement(node)) node = node.parent.parent;
  return ts.isParameter(node) ? node : null;
}

type Givers = ts.Node[][] | null;
const knownGivers = new WeakMap<ts.ParameterDeclaration, Givers>();

/**
 * What decides the value of a parameter, once for each place that runs its function: the
 * argument that stands there, or, for a function that is handed to a call, that call with
 * everything else it is given, such as the list of `amounts.forEach((cents) => ...)`. The
 * runner gives a test its `page` whatever the title says, so a title counts for nothing.
 * None for a function that nobody runs, and null when only a run would tell who does.
 */
function giversOf(parameter: ts.ParameterDeclaration, facts: SpecFacts): Givers {
  const known = knownGivers.get(parameter);
  if (known !== undefined) return known;
  const fn = parameter.parent;
  const at = fn.parameters.indexOf(parameter);
  const out: ts.Node[][] = [];
  const met = new Set<ts.Node>();
  const roots = testRootsOf(facts.sf);
  const isRunner = (callee: ts.Expression): boolean => roots.has(rootName(callee) ?? '') && !facts.feeds.has(rootName(callee)!);
  /** Whether every place where a name of the function stands could be read. */
  const isRead = (name: string, value: ts.Node): boolean => {
    let isWhole = true;
    walk(facts.sf, (node) => {
      if (ts.isIdentifier(node) && node.text === name && isReference(node) && !ts.isExportSpecifier(node.parent) && valuesOf(node, facts).includes(value)) isWhole &&= isRun(node);
    });
    return isWhole;
  };
  /** The same for a function that is a member of something: whatever has a member of that name could be it. */
  const isMemberRead = (name: ts.PropertyName): boolean => {
    const key = propertyKey(name);
    let isWhole = key !== undefined;
    walk(facts.sf, (node) => {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && memberOf(node)?.key === key) isWhole &&= isRun(node);
    });
    return isWhole;
  };
  const isRun = (node: ts.Expression): boolean => {
    if (met.has(node)) return true;
    met.add(node);
    let e = node;
    while (ts.isExpression(e.parent) && unwrapped(e.parent) === unwrapped(node)) e = e.parent;
    const { parent } = e;
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      const args = [...(parent.arguments ?? [])];
      const isOpen = parameter.dotDotDotToken !== undefined || args.slice(0, at + 1).some(ts.isSpreadElement);
      if (parent.expression === e) out.push(isOpen ? args : args.slice(at, at + 1));
      else out.push([parent.expression, ...(isRunner(parent.expression) ? [] : args.filter((arg) => arg !== e))]);
      return true;
    }
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return isRead(parent.name.text, e);
    return ts.isPropertyAssignment(parent) && isMemberRead(parent.name);
  };
  const owner = ts.isConstructorDeclaration(fn) ? fn.parent : fn;
  const isWhole = ts.isFunctionDeclaration(owner) || ts.isClassDeclaration(owner) ? owner.name !== undefined && isRead(owner.name.text, owner)
    : ts.isMethodDeclaration(owner) ? isMemberRead(owner.name)
    : ts.isExpression(owner) && isRun(owner);
  const givers = isWhole ? out : null;
  knownGivers.set(parameter, givers);
  return givers;
}

/** The functions of the file that an expression is or names, by the place where each of them stands. */
function functionsIn(node: ts.Node, facts: SpecFacts): string[] {
  const e = ts.isExpression(node) ? unwrapped(node) : node;
  const feeds = ts.isIdentifier(e) && isReference(e) ? valuesOf(e, facts).map((feed) => (ts.isExpression(feed) ? unwrapped(feed) : feed)) : [e];
  return feeds.filter(ts.isFunctionLike).map((fn) => `()${fn.pos}`);
}

// ---------------------------------------------------------------- the short way for what did not change

/** What a piece of code is made of: its tokens, the tree they form, and the names it uses. */
type Print = { tokens: string; tree: string; references: ts.Identifier[] };
const prints = new WeakMap<ts.Node, Print>();

/** The tree stands next to the tokens, because a line break after `return` changes the code and none of its tokens. */
function printOf(node: ts.Node, sf: ts.SourceFile): Print {
  const known = prints.get(node);
  if (known) return known;
  const kinds: number[] = [];
  const references: ts.Identifier[] = [];
  const visit = (at: ts.Node): void => {
    kinds.push(at.kind);
    if (ts.isIdentifier(at) && isReference(at)) references.push(at);
    ts.forEachChild(at, visit);
    kinds.push(-1);
  };
  visit(node);
  const print = { tokens: tokenText(node, sf), tree: kinds.join(' '), references };
  prints.set(node, print);
  return print;
}

const samePairs = new WeakMap<ts.Node, WeakMap<ts.Node, boolean>>();
const MAX_SAME_PAIRS = 100_000;

const sideOf = (feed: ts.Node, ref: ts.Identifier): number => (feed.end <= ref.pos ? -1 : feed.pos >= ref.end ? 1 : 0);

/**
 * Whether two pieces are the same word for word, and every name in them stands for the
 * same words, too, however far that goes. It says yes only where the long comparison
 * would find no difference: a declaration, a parameter, an assignment or a change in
 * place that one side has and the other has not is another number of values, and one
 * that differs has other words. The words of a parameter are always the same, so what its
 * callers give it is compared in its place. A no means nothing and leaves the question open.
 */
export function isWordForWord(before: ts.Node, after: ts.Node, old: SpecFacts, now: SpecFacts): boolean {
  const known = samePairs.get(before)?.get(after);
  if (known !== undefined) return known;
  const remember = (b: ts.Node, a: ts.Node, same: boolean): void => {
    const pairs = samePairs.get(b) ?? new WeakMap<ts.Node, boolean>();
    samePairs.set(b, pairs.set(a, same));
  };
  const visited = new Map<ts.Node, Set<ts.Node>>();
  const pairs: Array<readonly [ts.Node, ts.Node]> = [];
  const add = (b: ts.Node, a: ts.Node): boolean => {
    const known = samePairs.get(b)?.get(a);
    if (known !== undefined) return known;
    const met = visited.get(b) ?? new Set<ts.Node>();
    if (met.has(a)) return true;
    visited.set(b, met.add(a));
    pairs.push([b, a]);
    return pairs.length <= MAX_SAME_PAIRS;
  };
  /** Whether a parameter gets the same from every caller, and any other value of a name is given by nobody. */
  const isGivenAlike = (b: ts.Node, a: ts.Node): boolean => {
    const [from, to] = [parameterOf(b), parameterOf(a)];
    if (from === null || to === null) return from === to;
    const [was, is] = [giversOf(from, old), giversOf(to, now)];
    return was !== null && is !== null && was.length === is.length && was.every((given, i) => given.length === is[i].length && given.every((part, n) => add(part, is[i][n])));
  };
  const isSame = (b: ts.Node, a: ts.Node): boolean => {
    const [was, is] = [printOf(b, old.sf), printOf(a, now.sf)];
    if (was.tokens !== is.tokens || was.tree !== is.tree || was.references.length !== is.references.length) return false;
    return was.references.every((name, i) => {
      const [from, to] = [valuesOf(name, old), valuesOf(is.references[i], now)];
      return name.text === is.references[i].text && from.length === to.length
        && from.every((feed, n) => sideOf(feed, name) === sideOf(to[n], is.references[i]) && add(feed, to[n]) && isGivenAlike(feed, to[n]));
    });
  };
  add(before, after);
  let same = true;
  // The list grows while it is read: a name leads to its values, and those lead on.
  for (let i = 0; same && i < pairs.length; i += 1) same = isSame(...pairs[i]);
  if (same) for (const [b, a] of pairs) remember(b, a, true);
  else remember(before, after, false);
  return same;
}

/** The fields of an object literal in their order; a spread has no key. Null when only a run would tell a name, or one stands there twice. */
export function payloadProperties(node: ts.ObjectLiteralExpression): Array<{ key: string | null; property: PayloadProperty | ts.SpreadAssignment }> | null {
  const out: Array<{ key: string | null; property: PayloadProperty | ts.SpreadAssignment }> = [];
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) {
      out.push({ key: null, property });
      continue;
    }
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return null;
    const key = propertyKey(property.name);
    if (key === undefined || out.some((entry) => entry.key === key)) return null;
    out.push({ key, property });
  }
  return out;
}

/**
 * Why a parameter of a function can have another value than before; null when every old
 * caller still gives it the same one, in the old order. A new caller, such as an added
 * setup call, takes nothing from the old ones.
 */
function givenDifference(before: ts.ParameterDeclaration, after: ts.ParameterDeclaration, options: CompareOptions, seen: ReadonlySet<string>): string | null {
  const { old, now } = options;
  const key = `G${before.pos}:${after.pos}`;
  // The call that the comparison came through is compared itself, with all that it gives.
  if (seen.has(key) || seen.has(`()${before.parent.pos}`)) return null;
  const [was, is] = [giversOf(before, old), giversOf(after, now)];
  const name = code(before.name, old);
  if (was === null || is === null) return `only a run would tell what ${name} gets from its callers`;
  const inner = new Set([...seen, key]);
  let next = 0;
  for (const given of was) {
    let why: string | null = null;
    const found = is.findIndex((other, i) => {
      if (i < next) return false;
      const reason = given.length !== other.length ? 'it gets another number of arguments' : given.reduce<string | null>((known, part, n) => known ?? difference(part, other[n], options, inner), null);
      why ??= reason;
      return reason === null;
    });
    if (found < 0) return `${name} gets another value from its caller: ${why ?? 'the call is gone'}`;
    next = found + 1;
  }
  return null;
}

/** Why `after` is not the same as `before`; null when it is. */
export function difference(before: ts.Node, after: ts.Node, options: CompareOptions, seen: ReadonlySet<string> = new Set()): string | null {
  const { old, now, steps } = options;
  // Before a step is counted: a long spec of which little changed must not use up the comparison.
  if (isWordForWord(before, after, old, now)) return null;
  steps.left -= 1;
  if (steps.left < 0) return 'the spec is too tangled to compare';
  const b = ts.isExpression(before) ? unwrapped(before) : before;
  const a = ts.isExpression(after) ? unwrapped(after) : after;
  const changed = (): string => `${code(b, old)} became ${code(a, now)}`;

  if (ts.isExpression(b) && ts.isExpression(a)) {
    const was = locatorChain(b, old);
    const is = locatorChain(a, now);
    if (was.segments.length > 0 || is.segments.length > 0) {
      if (was.segments.length === 0 || is.segments.length === 0) return changed();
      const pairKey = `L:${b.pos}:${a.pos}:${options.narrow ? 1 : 0}`;
      if (seen.has(pairKey)) return null;
      const reason = locatorDifference(was, is, options, new Set([...seen, pairKey]));
      return reason === null ? null : `the locator ${code(b, old)} became ${code(a, now)}: ${reason}`;
    }
  }
  if (ts.isIdentifier(b) && ts.isIdentifier(a)) {
    if (!isReference(b) || !isReference(a)) return b.text === a.text ? null : changed();
    const from = valuesOf(b, old);
    const to = valuesOf(a, now);
    if (b.text !== a.text && from.length === 0) return changed();
    // A test that forgot to ask for `request` gets it; nothing in the draft had that name.
    if (from.length === 0 && to.every(isFixture)) return null;
    // One name can stand for something else in another function, so its values are part of the key.
    const key = [b.text, a.text, ...from.map((node) => node.pos), '', ...to.map((node) => node.pos)].join('\0');
    if (seen.has(key)) return null;
    if (from.length !== to.length) return `${b.text} gets its value in another way`;
    const inner = new Set([...seen, key]);
    for (const [i, node] of from.entries()) {
      if (sideOf(node, b) !== sideOf(to[i], a)) return `${b.text} is changed at another point relative to this check`;
      const [given, handed] = [parameterOf(node), parameterOf(to[i])];
      // Where a value may change, the call that gives it is judged as an event of its own. What a check expects may not change on any way.
      const reason = difference(node, to[i], options, inner) ?? (given && handed && options.handedOver === undefined ? givenDifference(given, handed, options, inner) : null);
      if (reason === null) continue;
      const word = options.movedRead?.(b, a);
      return word === undefined ? `${b.text} gets another value: ${reason}` : word;
    }
    return null;
  }
  // A constant and its value are the same thing.
  const inlined = (node: ts.Node, facts: SpecFacts): ts.Node | null => {
    const feeds = ts.isIdentifier(node) && isReference(node) ? valuesOf(node, facts) : [];
    return feeds.length === 1 && ts.isExpression(feeds[0]) && !seen.has(`=${(node as ts.Identifier).text}`) ? feeds[0] : null;
  };
  if (ts.isIdentifier(b) !== ts.isIdentifier(a)) {
    const name = ts.isIdentifier(b) ? b : a;
    const left = inlined(b, old) ?? b;
    const right = inlined(a, now) ?? a;
    return left === b && right === a ? changed() : difference(left, right, options, new Set([...seen, `=${(name as ts.Identifier).text}`]));
  }
  const isSameField = isPayloadProperty(b) && isPayloadProperty(a) && propertyKey(b.name) === propertyKey(a.name);
  // `{ title }` and `{ title: 'x' }` give the same field.
  if (isSameField && b.kind !== a.kind) {
    const word = options.payload?.(b, a);
    return word === undefined ? changed() : word;
  }
  if (options.payload && isPayloadProperty(b) && isPayloadProperty(a) && !isSameField) {
    const word = options.payload(b, a);
    if (word !== undefined) return word;
  }
  if (options.rewritten !== undefined && ts.isCallExpression(b) && ts.isCallExpression(a) && options.rewritten(b, a)) return null;
  if (b.kind !== a.kind) return ts.isStringLiteralLike(b) && ts.isStringLiteralLike(a) && b.text === a.text ? null : changed();
  if (ts.isStringLiteralLike(b)) return b.text === (a as ts.StringLiteralLike).text ? null : changed();

  const parts = (node: ts.Node, facts: SpecFacts): ts.Node[] => {
    const list = node.getChildren(facts.sf).flatMap((child) => (child.kind === ts.SyntaxKind.SyntaxList ? child.getChildren(facts.sf) : [child])).filter((child) => child.getText(facts.sf) !== '');
    // A trailing comma is formatting only.
    return list.filter((child, i) => !(child.kind === ts.SyntaxKind.CommaToken && [')', ']', '}', undefined].includes(list[i + 1]?.getText(facts.sf))));
  };
  const { payload } = options;
  if (payload && ts.isObjectLiteralExpression(b) && ts.isObjectLiteralExpression(a) && a.properties.length > b.properties.length) {
    const reason = addedFieldsDifference(b, a, options, payload, seen);
    return reason === undefined ? changed() : reason;
  }
  if (ts.isCallExpression(b) && ts.isCallExpression(a) && a.arguments.length === b.arguments.length + 1 && options.addedBody) {
    const word = options.addedBody(b, a);
    if (word === undefined || (b.typeArguments?.length ?? 0) !== (a.typeArguments?.length ?? 0)) return changed();
    if (word !== null) return word;
    const pairs: Array<readonly [ts.Node, ts.Node]> = [[b.expression, a.expression], ...[...(b.typeArguments ?? []), ...b.arguments].map((part, i) => [part, [...(a.typeArguments ?? []), ...a.arguments][i]] as const)];
    for (const [part, next] of pairs) {
      const reason = difference(part, next, options, seen);
      if (reason !== null) return reason;
    }
    return null;
  }
  const from = parts(b, old);
  const to = parts(a, now);
  if (from.length === 0 && to.length === 0) return b.getText(old.sf) === a.getText(now.sf) ? null : changed();
  if (from.length !== to.length) return changed();
  const member = ts.isCallExpression(b) ? memberOf(b.expression) : null;
  const judge = ts.isCallExpression(b) && ts.isCallExpression(a) ? options.payloadOf?.(b, a)
    : ts.isVariableDeclaration(b) && ts.isVariableDeclaration(a) ? payloadOfName(b, a, options) : undefined;
  const inner = { ...options, ...(member && COUNTING_READS.has(member.key) ? { narrow: false } : {}), ...(judge ? { payload: judge } : {}) };
  for (const [i, part] of from.entries()) {
    // What this call gives to the function it runs stands next to it, so no other call of that function counts.
    const run = ts.isCallExpression(b) || ts.isNewExpression(b) ? functionsIn(part, old) : [];
    const reason = difference(part, to[i], inner, run.length > 0 ? new Set([...seen, ...run]) : seen);
    if (reason === null) continue;
    if (ts.isVariableDeclaration(b) && ts.isVariableDeclaration(a) && ts.isIdentifier(b.name) && ts.isIdentifier(a.name)) {
      const word = options.movedRead?.(b.name, a.name);
      return word === undefined ? reason : word;
    }
    // Only a whole field is judged, by what it is worth in the end: its value may stand in a constant somewhere else.
    const at = ts.isCallExpression(b) && ts.isCallExpression(a) ? b.arguments.indexOf(part as ts.Expression) : -1;
    const word = payload && isSameField ? payload(b as PayloadProperty, a as PayloadProperty) : at >= 0 ? options.handedOver?.(b as ts.CallExpression, a as ts.CallExpression, at) : undefined;
    return word === undefined ? reason : word;
  }
  return null;
}

const isPayloadProperty = (node: ts.Node): node is PayloadProperty => ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node);

/**
 * An object that got more fields: every old one stays in its order, under its name or
 * under one that is allowed, and each new one has to be allowed, too. Undefined when
 * this cannot be read. Whether a field may stand next to a spread is for `payload` to say.
 */
function addedFieldsDifference(before: ts.ObjectLiteralExpression, after: ts.ObjectLiteralExpression, options: CompareOptions, payload: PayloadJudge, seen: ReadonlySet<string>): string | null | undefined {
  const [from, to] = [payloadProperties(before), payloadProperties(after)];
  if (from === null || to === null) return undefined;
  const [known, wanted] = [new Set(from.map(({ key }) => key)), new Set(to.map(({ key }) => key))];
  let next = 0;
  let why: string | undefined;
  for (const { key, property } of to) {
    const old = from[next];
    const isKept = old !== undefined && old.key === key;
    if (key === null || isKept) {
      const reason = isKept ? difference(old.property, property, options, seen) : undefined;
      if (reason !== null) return reason;
      next += 1;
      continue;
    }
    if (known.has(key)) return undefined;
    // The name of an old field that is gone can be the one that was corrected.
    const renamed = old !== undefined && old.key !== null && !wanted.has(old.key) ? payload(old.property as PayloadProperty, property as PayloadProperty) : undefined;
    if (renamed === null) {
      next += 1;
      continue;
    }
    // Neither null nor a reason: the new property is no field that this call sends.
    const added = payload(null, property as PayloadProperty);
    if (added !== null) return renamed ?? added;
    why ??= renamed;
  }
  return next === from.length ? null : why;
}

/**
 * The judge of a payload that has a name of its own: `const payload = { ... }`. The
 * declaration belongs to the one call that sends it, and to nothing else.
 */
function payloadOfName(before: ts.VariableDeclaration, after: ts.VariableDeclaration, options: CompareOptions): PayloadJudge | null {
  const sender = (declaration: ts.VariableDeclaration, facts: SpecFacts): ts.CallExpression | null => {
    const value = declaration.initializer;
    if (!value || !ts.isObjectLiteralExpression(unwrapped(value)) || !ts.isIdentifier(declaration.name)) return null;
    const { text } = declaration.name;
    const uses: ts.Identifier[] = [];
    walk(facts.sf, (node) => {
      if (ts.isIdentifier(node) && node.text === text && isReference(node) && valuesOf(node, facts).includes(value)) uses.push(node);
    });
    let at: ts.Node | undefined = uses.length === 1 ? uses[0].parent : undefined;
    while (at && (ts.isPropertyAssignment(at) || ts.isShorthandPropertyAssignment(at) || ts.isObjectLiteralExpression(at) || ts.isParenthesizedExpression(at) || ts.isAsExpression(at) || ts.isSatisfiesExpression(at))) at = at.parent;
    return at && ts.isCallExpression(at) ? at : null;
  };
  if (!options.payloadOf) return null;
  const [was, is] = [sender(before, options.old), sender(after, options.now)];
  return was && is ? options.payloadOf(was, is) : null;
}

/** The expressions a segment finds its elements by their text with; null when its options cannot be read. */
function searchedBy({ method, args }: Segment): ts.Expression[] | null {
  const [first, second] = args;
  if (PICKS.has(method) && method !== 'filter') return [];
  if (method === 'getByTestId') return [];
  const options = optionsOf(method === 'filter' ? first : second);
  if (options === null) return null;
  const by = ['name', 'has', 'hasText'].flatMap((key) => options.get(key) ?? []);
  // A role is no text of the page, and neither is a selector without a quoted or text part.
  const target = method === 'filter' || method === 'getByRole' || (method === 'locator' && !/["']|text/i.test(literalText(first) ?? '"')) ? [] : [first];
  return [...target, ...by].filter((node): node is ts.Expression => node !== undefined);
}

/** Segments that find an element by a text that a person reads. Only there may a pattern stand: of a role or a test id it would hide which one is meant. */
const FOUND_BY_TEXT: ReadonlySet<string> = new Set(['getByAltText', 'getByLabel', 'getByPlaceholder', 'getByText', 'getByTitle']);

/** Whether an expression is a pattern that stands there to be read, also under a name. */
function isPattern(node: ts.Expression, facts: SpecFacts): boolean {
  const e = unwrapped(node);
  const feeds = ts.isIdentifier(e) ? valuesOf(e, facts) : [];
  return ts.isRegularExpressionLiteral(e) || (feeds.length === 1 && ts.isExpression(feeds[0]) && ts.isRegularExpressionLiteral(unwrapped(feeds[0])));
}

/**
 * Why nobody can say where a segment looks; null when its target stands there to be read.
 * What decides by the role or the test id whether a scope is allowed sees nothing in
 * `getByRole(isOpen ? 'dialog' : 'main')`, and nothing seen must not mean nothing wrong.
 */
export function targetProblem({ method, args: [first] }: Segment, facts: SpecFacts): string | null {
  const isKnown = first !== undefined && (staticText(first, facts) !== null || (FOUND_BY_TEXT.has(method) && isPattern(first, facts)));
  return isKnown ? null : `${method}(...) has a target that only a run would tell`;
}

const EXPECTED_TEXT = 'it is found by the very text the assertion expects';

/** An inserted scope or pick that can only leave elements out, and not by what the assertion is there to find out. */
function narrows(segment: Segment, beforeTarget: boolean, options: CompareOptions, locator: LocatorChain): string | null {
  const [first] = segment.args;
  if (!PICKS.has(segment.method)) {
    if (!beforeTarget) return `${segment.method}(...) after the element points to another one`;
    const reason = names(segment) ? targetProblem(segment, options.now) : null;
    if (reason !== null) return reason;
    const selector = segment.method === 'locator' ? literalText(first) : null;
    if (!isGetBy(segment.method) && (selector === null || /^\s*\(*\/|xpath|\.\./i.test(selector))) return `${segment.method}(...) does not only narrow the scope`;
  } else if (segment.method === 'nth' || segment.method === 'last') return `${segment.method}(...) picks one of several elements by its place, and only first() may do that`;
  if (options.expected !== undefined) {
    const by = searchedBy(segment);
    if (by === null) return `${segment.method}(...) has options that only a run would tell`;
    // Leaving out what shows another text hides the element that is wrong.
    if (segment.method === 'filter' && [...optionsOf(first)!.keys()].some((key) => !['has', 'hasText', 'visible'].includes(key))) return 'a new filter leaves elements out by what they show';
    if (findsExpected(knownText(by, options.now), options.expected)) return EXPECTED_TEXT;
  }
  return (segment.method === 'first' ? options.first?.(locator) : options.scope?.(segment)) ?? null;
}

/** Null when `is` finds the element of `was`, in the same or a narrower scope. */
function locatorDifference(was: LocatorChain, is: LocatorChain, options: CompareOptions, seen: ReadonlySet<string>): string | null {
  const root = difference(was.root, is.root, options, seen);
  if (root) return root;
  const strict: CompareOptions = { ...options, narrow: false };
  const equal = (b: ts.Expression, a: ts.Expression): boolean => difference(b, a, strict, seen) === null;
  let kept: string | null = null;

  const renamed = (role: string | null, b: ts.Expression, a: ts.Expression): boolean => {
    const [designed, observed] = [literalText(b), literalText(a)];
    if (!options.narrow || designed === null || observed === null) return false;
    if (!options.drift.some((entry) => (role === null || entry.role === role) && flat(entry.designed) === flat(designed) && flat(entry.observed) === flat(observed))) return false;
    if (options.stated?.(designed) !== true) return true;
    kept = `the case states ${JSON.stringify(designed)}, so another text on the page is a finding and not a reason to change the check`;
    return false;
  };
  const same = (b: Segment, a: Segment): boolean => {
    if (b.method !== a.method) return false;
    if (!isGetBy(b.method)) return b.args.length === a.args.length && b.args.every((arg, i) => equal(arg, a.args[i]));
    const [bTarget, bOptions] = b.args;
    const [aTarget, aOptions] = a.args;
    if (!bTarget || !aTarget) return !bTarget && !aTarget;
    if (!equal(bTarget, aTarget) && !(b.method === 'getByLabel' && renamed(null, bTarget, aTarget))) return false;
    const from = optionsOf(bOptions);
    const to = optionsOf(aOptions);
    if (from === null || to === null) return bOptions !== undefined && aOptions !== undefined && equal(bOptions, aOptions);
    const isTrue = (value: ts.Expression): boolean => unwrapped(value).kind === ts.SyntaxKind.TrueKeyword;
    for (const [key, value] of from) {
      const next = to.get(key);
      if (!next) return false;
      const role = literalText(bTarget);
      if (!equal(value, next) && !(key === 'name' && b.method === 'getByRole' && role !== null && renamed(role, value, next))) return false;
    }
    const added = [...to].filter(([key]) => !from.has(key));
    if (options.narrow && options.expected && added.length > 0 && findsExpected(knownText(added.filter(([key]) => key === 'name').map(([, value]) => value), options.now), options.expected)) {
      kept = EXPECTED_TEXT;
      return false;
    }
    // Every further option leaves elements out, except the one that brings hidden ones in.
    return added.length === 0 || (options.narrow && added.every(([key, value]) => key !== 'includeHidden' && (key !== 'exact' || isTrue(value))));
  };

  const targetOf = (segments: readonly Segment[]): number => segments.findLastIndex(names);
  const from = targetOf(was.segments);
  const to = targetOf(is.segments);
  if (!same(was.segments[from], is.segments[to])) return kept ?? 'it is about another element';
  for (const [b, a, beforeTarget] of [
    [was.segments.slice(0, from), is.segments.slice(0, to), true],
    [was.segments.slice(from + 1), is.segments.slice(to + 1), false],
  ] as const) {
    let next = 0;
    for (const segment of a) {
      if (next < b.length && same(b[next], segment)) {
        next += 1;
        continue;
      }
      if (!options.narrow) return 'its scope changed, and this check would pass more easily in another scope';
      const reason = narrows(segment, beforeTarget, options, is);
      if (reason) return kept ?? reason;
    }
    if (next < b.length) return kept ?? `it lost ${b[next].method}(...)`;
  }
  return null;
}
