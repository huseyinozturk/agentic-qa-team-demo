// The guard of step 5.4b: a draft fix repairs how a test reaches the application
// and never what it checks (docs/adr/stage5-packet-decomposition.md, "Boundary to
// owner-approved repair"). A model wrote the fix, so nothing it says about it
// counts; only the two syntax trees do.
//
// What stays: every check item id, every assertion with its matcher, polarity and
// expected value, where and in which order the assertions and actions run, the
// typed input, the requests, and the stimulus event. What may change: the locator of
// an action, waiting, and names that do not exist. A locator inside an assertion may narrow
// its scope, or take the observed name when the atlas recorded that drift and the
// case does not state the designed one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { parseSpecHeader } from '../../../runner/src/webflows.ts';
import type { TargetProfile } from '../../profile.ts';
import type { AutomationDriftFinding, TestCase } from '../../schemas.ts';
import { assertingNames, missingFrom, parse, rootName, shortCode, testHandles, testMachinery, walk } from '../audit-rework.ts';
import { callbackCall, isExpressionAwaitedOrReturned, isPromiseCombinator, memberOf, propertyKey, rootExpectFromExpression, testRootsOf, unwrapped } from '../mapping-ast.ts';
import { collectCaseItems, ITEM_ID_RE } from '../mapping.ts';
import { analyzeSpecText, itemIds, parseErrors, tokenText } from '../repair.ts';
import { readRegularFile } from '../safe-fs.ts';
import { stimulusFindingText } from '../stimulus-gate.ts';
import { difference, folded, isFixture, isReference, knownText, locatorChain, MAX_COMPARE_STEPS, optionsOf, specFacts, valuesOf, type CompareOptions, type SpecFacts } from './spec-compare.ts';
import { ACTION_METHODS, HTTP_METHODS, sideOf, stimulusSteps, type SpecCall, type SpecEvent, type SpecSide } from './spec-events.ts';

export type DraftFixInput = {
  beforeSource: string;
  afterSource: string;
  testCase: TestCase;
  specPath: string;
  /** Where the helpers of the spec lie. Without it a stimulus is judged from the spec alone. */
  workspaceDir?: string;
  profile?: TargetProfile;
  /** What the atlas recorded for the pages of the case. A fix cannot claim drift itself. */
  drift?: ReadonlyArray<Pick<AutomationDriftFinding, 'role' | 'designed' | 'observed'>>;
};

export type DraftFixVerdict = { ok: boolean; problems: string[] };

// ---------------------------------------------------------------- comparing two events

/** The first argument of these is the input of the test. */
const INPUT_METHODS: ReadonlySet<string> = new Set(['fill', 'press', 'pressSequentially', 'selectOption', 'setChecked', 'setInputFiles', 'setOffline', 'setViewportSize', 'type']);

/** Matchers about a state. There a name only says which element is meant; anywhere else it may be the very thing under test. */
const STATE_MATCHERS: ReadonlySet<string> = new Set([
  'toBeChecked', 'toBeDisabled', 'toBeEditable', 'toBeEnabled', 'toBeFocused', 'toHaveAttribute', 'toHaveClass', 'toHaveCSS', 'toHaveValue', 'toHaveValues',
]);
/** These pass more easily the fewer elements a locator finds. */
const ABSENCE_MATCHERS: ReadonlySet<string> = new Set(['toBeEmpty', 'toBeHidden', 'toHaveCount']);

/** What an action types or chooses; `page.fill(selector, value)` has it after the selector. */
function inputOf(node: ts.CallExpression, facts: SpecFacts): ts.Expression | undefined {
  const object = memberOf(node.expression)!.object;
  const onPage = ts.isIdentifier(object) && locatorChain(object, facts).segments.length === 0 && ['fill', 'press', 'selectOption', 'setChecked', 'setInputFiles', 'type'].includes(memberOf(node.expression)!.key);
  return node.arguments[onPage && node.arguments.length > 1 ? 1 : 0];
}

type Judge = { old: SpecSide; now: SpecSide; testCase: TestCase; drift: NonNullable<DraftFixInput['drift']>; steps: CompareOptions['steps'] };

const idsIn = (node: ts.Node): string[] => {
  const ids: string[] = [];
  walk(node, (n) => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) ids.push(...[...n.text.matchAll(ITEM_ID_RE)].map((match) => match[1]));
  });
  return ids;
};

/** The words of the case about the check items a call names. */
function statedBy(node: ts.Node, testCase: TestCase): string[] {
  const ids = new Set(idsIn(node));
  return collectCaseItems(testCase).filter((item) => ids.has(item.id)).flatMap((item) => [item.text, ...(item.expected_value === undefined ? [] : [String(item.expected_value)])]);
}

const literalsOf = (nodes: readonly ts.Node[]): string[] => {
  const out: string[] = [];
  for (const root of nodes) walk(root, (node) => {
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) out.push(node.text);
  });
  return out;
};

const optionsFor = (judge: Judge, more: Partial<CompareOptions>): CompareOptions =>
  ({ old: judge.old.facts, now: judge.now.facts, narrow: false, drift: judge.drift, steps: judge.steps, ...more });

/** Modifiers between `expect(...)` and the matcher, in order: `not`, `resolves`, `rejects`. */
function modifiersOf(matcherCall: ts.CallExpression): string[] {
  const out: string[] = [];
  for (let node = (matcherCall.expression as ts.PropertyAccessExpression).expression; ts.isPropertyAccessExpression(node); node = node.expression) out.unshift(node.name.text);
  return out;
}

function placeDifference(b: SpecEvent, a: SpecEvent): string | null {
  if (b.place !== a.place) return `it no longer runs where it ran: "${shortCode(b.place)}" became "${shortCode(a.place)}"`;
  return isExpressionAwaitedOrReturned(b.node) && !isExpressionAwaitedOrReturned(a.node) ? 'it is no longer awaited' : null;
}

/** Whether a matcher is given a list. It then compares every element that the locator finds, so a narrower scope leaves some of them unchecked. */
function isList(expr: ts.Expression | undefined, facts: SpecFacts, level = 0): boolean {
  const e = expr && unwrapped(expr);
  if (!e || level > 8) return false;
  if (ts.isArrayLiteralExpression(e)) return true;
  if (ts.isIdentifier(e)) return valuesOf(e, facts).some((feed) => ts.isExpression(feed) && isList(feed, facts, level + 1));
  return ts.isCallExpression(e) && ['concat', 'filter', 'flat', 'flatMap', 'from', 'map', 'slice', 'sort', 'split'].includes(memberOf(e.expression)?.key ?? '');
}

/** Whether `toBeVisible` or `toBeAttached` may ask that something is not there: `{ visible: false }`, or options that only a run would tell. */
function mayExpectAbsence(matcher: string, options: ts.Expression | undefined): boolean {
  if (matcher !== 'toBeVisible' && matcher !== 'toBeAttached') return false;
  const read = optionsOf(options);
  return read === null || ['visible', 'attached'].some((key) => read.has(key) && unwrapped(read.get(key)!).kind !== ts.SyntaxKind.TrueKeyword);
}

/** Why an assertion is not the old one; null when it checks the same about the same element. */
function assertionDifference(before: SpecEvent, after: SpecEvent, judge: Judge): string | null {
  const [b, a] = [before.node as ts.CallExpression, after.node as ts.CallExpression];
  const was = rootExpectFromExpression(b);
  const is = rootExpectFromExpression(a);
  // `other.expect(...)` has no form this can read, so it has to stay word for word.
  if (!was || !is) return tokenText(b, judge.old.facts.sf) === tokenText(a, judge.now.facts.sf) ? placeDifference(before, after) : 'it was changed';
  if (was.matcher !== is.matcher) return `the matcher ${was.matcher} became ${is.matcher}`;
  const [from, to] = [modifiersOf(b), modifiersOf(a)];
  if (from.join('.') !== to.join('.')) return `"${['expect', ...from].join('.')}" became "${['expect', ...to].join('.')}"`;
  if (was.soft !== is.soft || was.poll !== is.poll) return `expect became ${is.soft ? 'expect.soft' : is.poll ? 'expect.poll' : 'a plain expect'}`;

  const strict = optionsFor(judge, {});
  if (b.arguments.length !== a.arguments.length) return 'the expected value or the options of the matcher changed';
  for (const [i, arg] of b.arguments.entries()) {
    const reason = difference(arg, a.arguments[i], strict);
    if (reason) return `the expected value or the options of the matcher changed: ${reason}`;
  }
  const [subject, ...label] = was.expectCall.arguments;
  const [newSubject, ...newLabel] = is.expectCall.arguments;
  if (label.length !== newLabel.length) return 'its check item id or message changed';
  for (const [i, arg] of label.entries()) {
    const reason = difference(arg, newLabel[i], strict);
    if (reason) return `its check item id or message changed: ${reason}`;
  }
  if (subject && newSubject) {
    const about = optionsFor(judge, {
      narrow: !from.includes('not') && !ABSENCE_MATCHERS.has(was.matcher) && !mayExpectAbsence(was.matcher, b.arguments[0]) && !isList(b.arguments[0], judge.old.facts),
      stated: STATE_MATCHERS.has(was.matcher) ? [] : statedBy(b, judge.testCase),
      expected: knownText(b.arguments, judge.old.facts),
    });
    const reason = difference(subject, newSubject, about);
    if (reason) return reason;
  } else if (subject || newSubject) return 'it checks something else';
  return placeDifference(before, after);
}

function argumentsDifference(b: SpecCall, a: SpecCall, judge: Judge, narrow = false): string | null {
  const [from, to] = [b.arguments ?? [], a.arguments ?? []];
  if (from.length !== to.length) return 'its arguments changed';
  for (const [i, arg] of from.entries()) {
    // What a function of the file does is compared event by event; here only its name counts.
    const [was, is] = [unwrapped(arg), unwrapped(to[i])];
    if (ts.isIdentifier(was) && ts.isIdentifier(is) && was.text === is.text && judge.old.acting.has(was.text) && judge.now.acting.has(is.text)) continue;
    const reason = difference(arg, to[i], optionsFor(judge, { narrow }));
    if (reason) return `its arguments changed: ${reason}`;
  }
  return null;
}

/** A request is sent by the same client, which holds the session, with the same arguments. */
function requestDifference(b: ts.CallExpression, a: ts.CallExpression, judge: Judge): string | null {
  const [from, to] = [memberOf(b.expression)?.object, memberOf(a.expression)?.object];
  if (!from !== !to) return 'it is sent in another way';
  if (from && to) {
    const root = rootName(from);
    // A client that the draft never had may get a name that exists.
    const reason = root === null || judge.old.facts.feeds.has(root) || judge.old.imported.has(root) ? difference(from, to, optionsFor(judge, {})) : null;
    if (reason) return `it is sent in another way: ${reason}`;
  }
  return argumentsDifference(b, a, judge);
}

function inputDifference(b: ts.CallExpression, a: ts.CallExpression, judge: Judge): string | null {
  if (!INPUT_METHODS.has(memberOf(b.expression)!.key)) return null;
  const [from, to] = [inputOf(b, judge.old.facts), inputOf(a, judge.now.facts)];
  if (from && to) return difference(from, to, optionsFor(judge, {}));
  return from || to ? 'its input changed' : null;
}

function eventDifference(b: SpecEvent, a: SpecEvent, judge: Judge): string | null {
  if (b.type !== a.type || ('name' in b && 'name' in a && b.name !== a.name)) return 'it is gone';
  if (b.phases.join() !== a.phases.join()) return 'it stands on another side of the stimulus now';
  if (b.type === 'assertion') return assertionDifference(b, a, judge);
  const [from, to] = [b.node as ts.CallExpression, a.node as ts.CallExpression];
  if (b.type === 'helper') {
    const text = (node: ts.CallExpression, side: SpecSide): string => shortCode(tokenText(node.expression, side.facts.sf));
    if (tokenText(from.expression, judge.old.facts.sf) !== tokenText(to.expression, judge.now.facts.sf)) return `${text(from, judge.old)} became ${text(to, judge.now)}`;
  }
  // A helper that checks something is out of sight here: it may count, or expect that something is missing. So its locators stay.
  // For the others, who signs in and what is sent are input of the test, and a locator may find its element in a narrower scope.
  const reason = b.type === 'action' ? inputDifference(from, to, judge)
    : b.type === 'request' ? requestDifference(from, to, judge)
    : argumentsDifference(from, to, judge, b.type !== 'helper');
  return reason ?? placeDifference(b, a);
}

const WHAT: Readonly<Record<SpecEvent['type'], string>> = {
  assertion: 'an assertion was changed, moved or removed',
  helper: 'a helper call that checks something was changed, moved or removed',
  action: 'an action or its input was changed, moved or removed',
  request: 'a request was changed, moved or removed',
  import: 'a call of a helper was changed, moved or removed',
  local: 'a call that acts through a function of the spec was changed, moved or removed',
};

/** Whether two actions, requests or acting calls do the same to the same thing, however they are written. */
function isSameAct(b: SpecEvent, old: SpecSide, a: SpecEvent, now: SpecSide, judge: Judge): boolean {
  if (b.type !== a.type || ('name' in b && 'name' in a && b.name !== a.name)) return false;
  const between: Judge = { ...judge, old, now };
  if (b.type === 'action') {
    const [from, to] = [memberOf(b.node.expression)!.object, memberOf((a.node as ts.CallExpression).expression)!.object];
    // The other options of a click on the same control, such as a timeout, make it no other click.
    if (locatorChain(from, old.facts).segments.length > 0) return difference(from, to, optionsFor(between, {})) === null && inputDifference(b.node, a.node as ts.CallExpression, between) === null;
  }
  return tokenText(b.node, old.facts.sf) === tokenText(a.node, now.facts.sf) || difference(b.node, a.node, optionsFor(between, {})) === null;
}

/**
 * An added action may open what the next one needs, such as a menu. It runs where
 * the draft itself does something: not in a new condition, loop or function, where
 * nobody could tell whether and when it runs. It may not stand after the stimulus,
 * where it would do what the application failed to do, for example load the page
 * again. And it may not repeat an action of the draft: a control that works only
 * the second time is a finding.
 */
function addedActionProblems(judge: Judge, kept: ReadonlySet<SpecEvent>): string[] {
  const { old, now } = judge;
  const added = now.events.filter((event) => event.acts && !kept.has(event));
  if (added.length === 0) return [];
  const isLate = (event: SpecEvent): boolean => event.phases.includes('after');
  // A function of the file can run after the stimulus although it stands before it.
  const isCalledLate = now.events.some((event) => event.acts && (event.type === 'local' || event.type === 'helper') && isLate(event));
  const places = new Set(old.events.map((event) => event.place));
  const repeats = (event: SpecEvent): boolean => {
    // A pure helper, such as one that makes a name, may be called again.
    if (event.type === 'import' && !isExpressionAwaitedOrReturned(event.node)) return false;
    const count = (side: SpecSide): number => side.events.filter((other) => other === event || (other.acts && isSameAct(other, side, event, now, judge))).length;
    const times = count(now);
    return times > 1 && times > count(old);
  };
  const first = (why: string, test: (event: SpecEvent) => boolean): string[] => {
    const found = added.find(test);
    return found ? [`${why}: ${shortCode(tokenText(found.node, now.facts.sf))}`] : [];
  };
  return [
    ...first('the fix acts again after the stimulus', (event) => isLate(event) || (isCalledLate && /(?:^| in )function [^ ]+$/.test(event.place))),
    ...first('the fix acts in a condition, a loop or a function that the draft does not have', (event) => !places.has(event.place)),
    ...first('the fix repeats an action of the draft', repeats),
  ];
}

/** Every old event has to come again, in the old order. New ones may stand between them. */
function eventProblems(judge: Judge): string[] {
  const { old, now } = judge;
  const words = new Map([...old.events.map((event) => [event, old] as const), ...now.events.map((event) => [event, now] as const)].map(([event, side]) => [event, tokenText(event.node, side.facts.sf)]));
  const align = (isWanted: (event: SpecEvent, candidate: SpecEvent) => boolean): string[] => {
    const kept = new Set<SpecEvent>();
    let next = 0;
    for (const event of old.events) {
      const fits = (candidate: SpecEvent, i: number): boolean => i >= next && eventDifference(event, candidate, judge) === null;
      const wanted = now.events.findIndex((candidate, i) => isWanted(event, candidate) && fits(candidate, i));
      const found = wanted >= 0 ? wanted : now.events.findIndex(fits);
      if (found >= 0) {
        kept.add(now.events[found]);
        next = found + 1;
        continue;
      }
      // The best explanation is what became of the same check, or of the next one of its kind.
      const ids = new Set(idsIn(event.node));
      const nextAlike = now.events.find((candidate, i) => i >= next && candidate.type === event.type);
      const alike = now.events.filter((candidate) => candidate.type === event.type && (ids.size > 0 ? idsIn(candidate.node).some((id) => ids.has(id)) : candidate === nextAlike));
      const reasons = alike.map((candidate) => eventDifference(event, candidate, judge)).filter((reason): reason is string => reason !== null);
      return [`${WHAT[event.type]}: ${shortCode(words.get(event)!)}${reasons.length > 0 ? ` (${reasons[0]})` : alike.length > 0 ? ' (it runs in another order now)' : ''}`];
    }
    return addedActionProblems(judge, kept);
  };
  // An action may get another locator, so an added one can pass for the next old one. The one with the same words is the better match.
  const problems = align((event, candidate) => words.get(event) === words.get(candidate));
  return problems.length > 0 && align(() => false).length === 0 ? [] : problems;
}

// ---------------------------------------------------------------- what weakens a test without touching an assertion

const EXPECT_SETTINGS: ReadonlySet<string> = new Set(['configure', 'extend', 'setState', 'soft']);
const TEST_SETTINGS: ReadonlySet<string> = new Set(['fail', 'fixme', 'only', 'setTimeout', 'skip', 'slow']);
/** Calls that change the application under test, answer in its place, or wait blindly. */
const STAGING_METHODS: ReadonlySet<string> = new Set([
  '$$eval', '$eval', 'abort', 'addInitScript', 'addScriptTag', 'addStyleTag', 'dispatchEvent', 'evaluate', 'evaluateAll', 'evaluateHandle', 'exposeBinding', 'exposeFunction',
  'fulfill', 'route', 'routeFromHAR', 'routeWebSocket', 'setContent', 'setTimeout', 'waitForTimeout',
]);

/** Methods that only a direct call shows: under another name nobody would find the action again. */
const PAGE_METHODS: ReadonlySet<string> = new Set([...ACTION_METHODS, ...STAGING_METHODS, ...HTTP_METHODS]);
/** Some of them are also usual fields of an answer: `body.type`. */
const FIELD_NAMES: ReadonlySet<string> = new Set(['check', 'close', 'head', 'patch', 'post', 'press', 'route', 'type']);
/** Names that run text as code, or something later without anybody waiting for it. */
const CODE_NAMES: ReadonlySet<string> = new Set(['eval', 'Function', 'require', 'setTimeout']);

/** The call that runs an expression as its callee, through parentheses and type assertions. */
function callOf(expr: ts.Expression): ts.CallExpression | null {
  let current: ts.Node = expr;
  while (ts.isExpression(current.parent) && unwrapped(current.parent) === expr) current = current.parent;
  return ts.isCallExpression(current.parent) && current.parent.expression === current ? current.parent : null;
}

/** Each construct that can hide a failure, once per use, so a second one is noticed next to a first. */
function weakeners(sf: ts.SourceFile): string[] {
  const handles = testHandles(sf);
  const roots = testRootsOf(sf);
  const facts = specFacts(sf);
  const { feeds } = facts;
  /** The page, another fixture, or an element. */
  const isOnPage = (object: ts.Expression): boolean =>
    locatorChain(object, facts).segments.length > 0 || (ts.isIdentifier(object) && valuesOf(object, facts).some(isFixture));
  const text = (node: ts.Node): string => tokenText(node, sf);
  const out: string[] = [];
  // A function that empties what it is given changes the value a check reads, wherever it is called.
  for (const { node, names } of facts.mutations) if (names.some((name) => feeds.get(name)!.some((feed) => ts.isParameter(feed)))) out.push(text(node));
  walk(sf, (node) => {
    if (ts.isTryStatement(node)) out.push('try');
    // The tag of a template is a call that looks like a text.
    if (ts.isDeleteExpression(node) || ts.isTaggedTemplateExpression(node)) out.push(text(node));
    // `page.getByRole = ...` would give every later check another meaning.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && !ts.isIdentifier(node.left)) out.push(text(node));
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const member = memberOf(node);
      const root = rootName(node);
      if (root !== null && ['global', 'globalThis', 'process', 'Reflect'].includes(root)) out.push(text(node));
      if (root === 'Object' && /^(?:assign|defineProperty|defineProperties|setPrototypeOf)$/.test(member?.key ?? '')) out.push(text(node.parent));
      const call = callOf(node);
      if (member === null) {
        // `page['rel' + 'oad']()`: only a run would tell what that calls.
        if (call) out.push(text(call));
        return;
      }
      if (['apply', 'bind', 'call', 'constructor'].includes(member.key)) out.push(text(call ?? node));
      if (!call && PAGE_METHODS.has(member.key) && (!FIELD_NAMES.has(member.key) || isOnPage(member.object))) out.push(text(node));
      if (root === 'expect' && EXPECT_SETTINGS.has(member.key)) out.push(`expect.${member.key}`);
      if (root !== null && handles.has(root) && TEST_SETTINGS.has(member.key)) out.push(`${root}.${member.key}`);
    } else if (ts.isCallExpression(node)) {
      const key = memberOf(node.expression)?.key;
      if (key === 'catch' || (key === 'then' && node.arguments.length > 1)) out.push(`.${key}(...)`);
      if (isPromiseCombinator(node) && key !== 'all') out.push(`Promise.${key}`);
      if (key !== undefined && STAGING_METHODS.has(key)) out.push(text(node));
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) out.push(text(node));
    } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ['force', 'timeout'].includes(node.name.getText(sf).replace(/['"]/g, ''))) {
      // With the values of the names in it: `timeout: LIMIT` stays the same text when LIMIT grows.
      const values: string[] = [];
      walk(node, (part) => {
        if (ts.isIdentifier(part)) values.push(...(feeds.get(part.text) ?? []).map(text));
      });
      out.push([text(node), ...values].join(' = '));
    } else if (ts.isIdentifier(node)) {
      if (!isReference(node)) return;
      // With its arguments, so that a longer wait is no old one. `(0, eval)` and `const run = eval` count like a call.
      if (CODE_NAMES.has(node.text)) out.push(text(callOf(node) ?? (ts.isNewExpression(node.parent) ? node.parent : node)));
      else if (node.text === 'fetch' && !feeds.has('fetch') && !callOf(node)) out.push('fetch');
    } else if (ts.isBindingElement(node)) {
      const name = node.propertyName ?? node.name;
      const key = ts.isObjectBindingPattern(node.parent) && !ts.isBindingName(name) ? propertyKey(name) : name.getText(sf);
      if (key === undefined || (ts.isObjectBindingPattern(node.parent) && PAGE_METHODS.has(key) && !FIELD_NAMES.has(key))) out.push(text(node));
    } else if (ts.isBreakStatement(node)) out.push('break');
    else if (ts.isContinueStatement(node)) out.push('continue');
    else if (ts.isReturnStatement(node)) {
      let fn: ts.Node = node.parent;
      while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
      const call = fn ? callbackCall(fn) : null;
      // It ends the test, or a step of it, before the assertions after it.
      if (call && roots.has(rootName(call.expression) ?? '')) out.push('return');
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !/^\.\/(?!.*\.\.)(?!.*\.spec\b)/.test(node.moduleSpecifier.text)) out.push(`import from ${node.moduleSpecifier.text}`);
  });
  return out;
}

/** Where each imported name comes from: `./support.ts#signIn`. */
function importOrigins(sf: ts.SourceFile): Map<string, { specifier: string; origin: string }> {
  const out = new Map<string, { specifier: string; origin: string }>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    walk(statement, (node) => {
      if ((ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node)) && node.name) {
        const imported = ts.isImportSpecifier(node) ? (node.propertyName ?? node.name).text : ts.isNamespaceImport(node) ? '*' : 'default';
        out.set(node.name.text, { specifier, origin: `${specifier}#${imported}` });
      }
    });
  }
  return out;
}

/** An imported name keeps its meaning. Only an import of a file that does not exist may be corrected. */
function importProblems(input: DraftFixInput, before: ts.SourceFile, after: ts.SourceFile): string[] {
  const now = importOrigins(after);
  const { feeds } = specFacts(after);
  const isMissing = (specifier: string): boolean => {
    if (input.workspaceDir === undefined || !specifier.startsWith('./')) return false;
    const file = path.posix.join(path.posix.dirname(input.specPath), specifier);
    return ['', '.ts', '.js'].every((suffix) => readRegularFile(input.workspaceDir!, `${file}${suffix}`) === null);
  };
  return [...importOrigins(before)].flatMap(([name, { specifier, origin }]) => {
    if (feeds.has(name)) return [`${name} was imported from ${specifier} and has a meaning of its own now`];
    const next = now.get(name);
    return !next || next.origin === origin || isMissing(specifier) ? [] : [`${name} came from ${origin} and comes from ${next.origin} now`];
  });
}

// ---------------------------------------------------------------- the stimulus

function stimulusProblems(input: DraftFixInput, judge: Judge): string[] {
  const now = stimulusSteps(judge.now.facts.sf);
  for (const [label, step] of stimulusSteps(judge.old.facts.sf)) {
    const after = now.get(label);
    if (!after) return [`the step "${label}" is gone`];
    // The event may find its control in a narrower scope or under its observed name. Nothing else about it changes.
    const reason = difference(step, after, optionsFor(judge, { narrow: true }));
    if (reason) return [`the step "${label}" was changed: ${reason}`];
  }
  if (!input.testCase.stimulus_contract) return [];
  // A folder of its own, so that a missing workspace never means the current directory.
  const empty = input.workspaceDir === undefined ? fs.mkdtempSync(path.join(os.tmpdir(), 'qa-draft-guard-')) : null;
  try {
    const { stimulus } = analyzeSpecText(input.workspaceDir ?? empty!, input.specPath, input.afterSource, input.testCase.id, collectCaseItems(input.testCase), {
      testCase: input.testCase, ...(input.profile ? { profile: input.profile } : {}),
    });
    return stimulus.map((finding) => `the spec breaks its stimulus contract: ${stimulusFindingText(finding)}`);
  } catch (error) {
    return [`the stimulus contract could not be checked: ${(error as Error).message}`];
  } finally {
    if (empty !== null) fs.rmSync(empty, { recursive: true, force: true });
  }
}

/** Input values the case lists and the spec no longer uses as often as before. */
function lostInputValues(testCase: TestCase, before: ts.SourceFile, after: ts.SourceFile): string[] {
  const listed = new Set(collectCaseItems(testCase).flatMap((item) => item.input_values ?? []).map((value) => folded(String(value))));
  const used = (sf: ts.SourceFile): string[] => literalsOf([sf]).map(folded).filter((text) => listed.has(text));
  return [...new Set(missingFrom(used(before), used(after)))];
}

// ---------------------------------------------------------------- the guard

/** Judges the fix of a draft that was never accepted. Any doubt is a problem, and a fix with a problem is thrown away. */
export function checkDraftFix(input: DraftFixInput): DraftFixVerdict {
  const { beforeSource, afterSource, testCase } = input;
  const refuse = (...problems: string[]): DraftFixVerdict => ({ ok: false, problems });
  const [broken] = parseErrors(afterSource);
  if (broken !== undefined) return refuse(`the fixed spec does not parse: ${broken}`);
  const before = parse(beforeSource);
  const after = parse(afterSource);
  if (tokenText(before, before) === tokenText(after, after)) return refuse('the fix changes nothing but comments or formatting');

  const problems: string[] = [];
  if (JSON.stringify(parseSpecHeader(beforeSource)) !== JSON.stringify(parseSpecHeader(afterSource))) problems.push('the spec header was changed');
  const lost = missingFrom(itemIds(beforeSource), itemIds(afterSource));
  if (lost.length > 0) problems.push(`check item ids were removed: ${lost.join(', ')}`);

  const helpers = assertingNames(before);
  const judge: Judge = { old: sideOf(before, helpers), now: sideOf(after, helpers), testCase, drift: input.drift ?? [], steps: { left: MAX_COMPARE_STEPS } };
  problems.push(...eventProblems(judge));
  for (const entry of missingFrom(testMachinery(after, helpers), testMachinery(before, helpers))) problems.push(`the meaning of expect or test was changed: ${shortCode(entry)}`);
  for (const entry of new Set(missingFrom(weakeners(after), weakeners(before)))) problems.push(`the fix adds or changes something that can hide a failure: ${shortCode(entry)}`);
  problems.push(...importProblems(input, before, after));
  const values = lostInputValues(testCase, before, after);
  if (values.length > 0) problems.push(`input values of the case are gone: ${values.join(', ')}`);
  problems.push(...stimulusProblems(input, judge));
  return { ok: problems.length === 0, problems: [...new Set(problems)] };
}
