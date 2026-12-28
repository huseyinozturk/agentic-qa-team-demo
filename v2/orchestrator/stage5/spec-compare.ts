// Compares two versions of a piece of a spec by its syntax tree. Two pieces are
// the same when their tokens are, where a name stands for everything the file
// gives it. The one tolerated difference is a locator that finds the same element
// in a narrower scope, and only where the caller allows it.
import ts from 'typescript';
import type { AutomationDriftFinding } from '../../schemas.ts';
import { rootName, shortCode, walk } from '../audit-rework.ts';
import { memberOf, unwrapped } from '../mapping-ast.ts';
import { tokenText } from '../repair.ts';

// ---------------------------------------------------------------- what a file gives its names

export type SpecFacts = {
  sf: ts.SourceFile;
  /** Every value a name of this file gets: its declarations, parameters, later assignments, and changes to what it holds. */
  feeds: ReadonlyMap<string, readonly ts.Node[]>;
  /** Calls that change a value in place, with the names that hold it. */
  mutations: ReadonlyArray<{ node: ts.CallExpression; names: readonly string[] }>;
};

/** The function whose parameter gives a name this value; null for a value that is not bound to one function. */
function parameterOf(feed: ts.Node): ts.Node | null {
  let node = feed;
  while (ts.isBindingElement(node) || ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) node = node.parent;
  return ts.isParameter(node) ? node.parent : null;
}

/** What a name can stand for where it is used. A parameter counts only in its own function; every other value counts in the whole file. */
export function valuesOf(name: ts.Identifier, facts: SpecFacts): readonly ts.Node[] {
  const feeds = facts.feeds.get(name.text) ?? [];
  return feeds.filter((feed) => {
    const fn = parameterOf(feed);
    return fn === null || (fn.pos <= name.pos && name.end <= fn.end);
  });
}

/** Array, Map and Set methods that change the value they are called on. */
const MUTATORS: ReadonlySet<string> = new Set(['add', 'clear', 'copyWithin', 'delete', 'fill', 'pop', 'push', 'reverse', 'set', 'shift', 'sort', 'splice', 'unshift']);

/** Whether a name gets this value from the test runner: `page` in `async ({ page }) => ...`. */
export const isFixture = (feed: ts.Node): boolean =>
  ts.isBindingElement(feed) && feed.initializer === undefined && ts.isParameter(feed.parent.parent) && feed.parent.parent.initializer === undefined;

export function specFacts(sf: ts.SourceFile): SpecFacts {
  const feeds = new Map<string, ts.Node[]>();
  const feed = (name: string | null, node: ts.Node | undefined): void => {
    if (name !== null && node) feeds.set(name, [...(feeds.get(name) ?? []), node]);
  };
  const bind = (name: ts.BindingName, ...sources: ts.Node[]): void => {
    if (ts.isIdentifier(name)) {
      for (const source of sources) feed(name.text, source);
      return;
    }
    // `const { body } = await ...`: the pattern is part of where the value comes from.
    for (const element of name.elements) if (!ts.isOmittedExpression(element)) {
      const names: string[] = [];
      walk(element.name, (node) => {
        if (ts.isIdentifier(node)) names.push(node.text);
      });
      for (const own of names) for (const source of [element, ...sources]) feed(own, source);
    }
  };
  const calls: ts.CallExpression[] = [];
  walk(sf, (node) => {
    if (ts.isVariableDeclaration(node)) {
      const loop = node.parent.parent;
      bind(node.name, node.initializer ?? (ts.isForOfStatement(loop) || ts.isForInStatement(loop) ? loop.expression : node));
    } else if (ts.isParameter(node)) {
      // A type or an overload gives no name a value. The whole parameter stands for what a caller passes, and it is no constant.
      if (!('body' in node.parent) || !node.parent.body) return;
      if (ts.isIdentifier(node.name)) feed(node.name.text, node);
      else bind(node.name, ...(node.initializer ? [node.initializer] : []));
    } else if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassLike(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
      if (node.name && ts.isIdentifier(node.name)) feed(node.name.text, node);
    } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) feed(rootName(node.initializer), node.expression);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) feed(rootName(node.left), node);
    else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) feed(rootName(node.operand), node);
    else if (ts.isCallExpression(node)) {
      calls.push(node);
      const member = memberOf(node.expression);
      if (member?.key === 'assign' && ts.isIdentifier(member.object) && member.object.text === 'Object' && node.arguments[0]) feed(rootName(node.arguments[0]), node);
    }
  });

  // What a call changes is read with the declarations of the whole file, since only they tell a list from a locator.
  const declared: SpecFacts = { sf, feeds: new Map(feeds), mutations: [] };
  const mutations = calls.flatMap((node) => {
    const member = memberOf(node.expression);
    const names = member && MUTATORS.has(member.key) ? holdersOf(member.object, declared) : [];
    return names.length > 0 ? [{ node, names }] : [];
  });
  for (const { node, names } of mutations) for (const name of names) feed(name, node);
  return { sf, feeds, mutations };
}

/**
 * The names that hold the value `expr` reaches into: `body` for `body.items`, and
 * `rows` too for a `row` of `for (const row of rows)`. None for the page and for
 * what a locator finds there: `fill` and `clear` type into that.
 */
function holdersOf(expr: ts.Expression, facts: SpecFacts): string[] {
  for (let e = unwrapped(expr); ; e = unwrapped(e.expression)) {
    if (locatorChain(e, facts).segments.length > 0) return [];
    if (!ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e) && !ts.isCallExpression(e) && !ts.isAwaitExpression(e)) break;
  }
  const names = new Set<string>();
  const add = (name: string | null): void => {
    const feeds = name === null ? [] : facts.feeds.get(name) ?? [];
    if (name === null || names.has(name) || (feeds.length > 0 && feeds.every(isFixture))) return;
    names.add(name);
    for (const feed of feeds) {
      // Another name for the same value; what a call returns is a value of its own.
      let e = ts.isExpression(feed) ? unwrapped(feed) : feed;
      while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = unwrapped(e.expression);
      if (ts.isIdentifier(e)) add(e.text);
    }
  };
  add(rootName(expr));
  return [...names];
}

// ---------------------------------------------------------------- locators

type Segment = { method: string; args: readonly ts.Expression[] };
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

export function knownText(nodes: readonly ts.Node[], facts: SpecFacts): KnownText {
  const out: KnownText = { whole: [], parts: [], patterns: [], names: new Set() };
  const constant = (node: ts.Expression, seen: ReadonlySet<string>): string | null => {
    const e = unwrapped(node);
    if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) return e.text;
    if (ts.isIdentifier(e) && isReference(e)) {
      const feeds = valuesOf(e, facts);
      return feeds.length === 1 && ts.isExpression(feeds[0]) && !seen.has(e.text) ? constant(feeds[0], new Set([...seen, e.text])) : null;
    }
    const pieces = ts.isTemplateExpression(e) ? [e.head.text, ...e.templateSpans.flatMap((span) => [constant(span.expression, seen), span.literal.text])]
      : ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken ? [constant(e.left, seen), constant(e.right, seen)] : [null];
    return pieces.includes(null) ? null : pieces.join('');
  };
  const visit = (node: ts.Node, seen: ReadonlySet<string>): void => {
    if (ts.isExpression(node)) {
      const text = constant(node, new Set());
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
  /** Designed texts the piece is about. A name in one of them never gives way to an observed one. */
  stated?: readonly string[];
  /** What the assertion expects. A scope or filter chosen by it would find it whatever else the page shows. Left out where nothing is asserted. */
  expected?: KnownText;
  /** Comparisons left. Names that use each other many times could otherwise take for ever. */
  steps: { left: number };
};

export const MAX_COMPARE_STEPS = 200_000;

/** Reads whose result depends on how many elements match, or that also answer for a missing one. */
const COUNTING_READS: ReadonlySet<string> = new Set(['all', 'allInnerTexts', 'allTextContents', 'count', 'evaluateAll', 'isDisabled', 'isHidden', 'isVisible']);

const code = (node: ts.Node, facts: SpecFacts): string => shortCode(tokenText(node, facts.sf));

/** An identifier that stands for a value, not the name of a property or of what is declared. */
export function isReference(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === node;
  if (ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent)) return parent.name !== node;
  return !ts.isBindingElement(parent) && !ts.isFunctionLike(parent) && !ts.isClassLike(parent) && !ts.isTypeNode(parent) && !ts.isImportSpecifier(parent);
}

/** Why `after` is not the same as `before`; null when it is. */
export function difference(before: ts.Node, after: ts.Node, options: CompareOptions, seen: ReadonlySet<string> = new Set()): string | null {
  const { old, now, steps } = options;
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
      const reason = difference(node, to[i], options, inner);
      if (reason) return `${b.text} gets another value: ${reason}`;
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
  if (b.kind !== a.kind) return ts.isStringLiteralLike(b) && ts.isStringLiteralLike(a) && b.text === a.text ? null : changed();
  if (ts.isStringLiteralLike(b)) return b.text === (a as ts.StringLiteralLike).text ? null : changed();

  const parts = (node: ts.Node, facts: SpecFacts): ts.Node[] => {
    const list = node.getChildren(facts.sf).flatMap((child) => (child.kind === ts.SyntaxKind.SyntaxList ? child.getChildren(facts.sf) : [child])).filter((child) => child.getText(facts.sf) !== '');
    // A trailing comma is formatting only.
    return list.filter((child, i) => !(child.kind === ts.SyntaxKind.CommaToken && [')', ']', '}', undefined].includes(list[i + 1]?.getText(facts.sf))));
  };
  const from = parts(b, old);
  const to = parts(a, now);
  if (from.length === 0 && to.length === 0) return b.getText(old.sf) === a.getText(now.sf) ? null : changed();
  if (from.length !== to.length) return changed();
  const member = ts.isCallExpression(b) ? memberOf(b.expression) : null;
  const inner = member && COUNTING_READS.has(member.key) ? { ...options, narrow: false } : options;
  for (const [i, part] of from.entries()) {
    const reason = difference(part, to[i], inner, seen);
    if (reason) return reason;
  }
  return null;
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

const EXPECTED_TEXT = 'it is found by the very text the assertion expects';

/** An inserted scope or pick that can only leave elements out, and not by what the assertion is there to find out. */
function narrows(segment: Segment, beforeTarget: boolean, options: CompareOptions): string | null {
  const [first] = segment.args;
  if (!PICKS.has(segment.method)) {
    if (!beforeTarget) return `${segment.method}(...) after the element points to another one`;
    const selector = segment.method === 'locator' ? literalText(first) : null;
    if (!isGetBy(segment.method) && (selector === null || /^\s*\(*\/|xpath|\.\./i.test(selector))) return `${segment.method}(...) does not only narrow the scope`;
  } else if (segment.method === 'nth' || segment.method === 'last') return `${segment.method}(...) picks one of several elements by its place, and only first() may do that`;
  if (options.expected === undefined) return null;
  const by = searchedBy(segment);
  if (by === null) return `${segment.method}(...) has options that only a run would tell`;
  // Leaving out what shows another text hides the element that is wrong.
  if (segment.method === 'filter' && [...optionsOf(first)!.keys()].some((key) => !['has', 'hasText', 'visible'].includes(key))) return 'a new filter leaves elements out by what they show';
  return findsExpected(knownText(by, options.now), options.expected) ? EXPECTED_TEXT : null;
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
    if (!(options.stated ?? []).some((text) => folded(text).includes(folded(designed)))) return true;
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
      const reason = narrows(segment, beforeTarget, options);
      if (reason) return kept ?? reason;
    }
    if (next < b.length) return kept ?? `it lost ${b[next].method}(...)`;
  }
  return null;
}
