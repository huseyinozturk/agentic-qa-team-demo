// When a setup check, or a name of the setup, may read its value from another place
// of an answer (docs/adr/stage5-packet-decomposition.md, "Setup-item path correction").
//
// An author who has never seen an answer can take `body.name` for `body.user.name`.
// The check itself is right then, and only its address is wrong. A moved field of
// the application looks the same, so every condition here has to hold, and where no
// document says which of the two it is, somebody hears about it.
//
// A name such as `const managerId = me.body.id` goes further than one check, because
// later calls send it. So there a document has to state the new place, and no silence
// of the documents is enough.
import ts from 'typescript';
import type { CaseCheckItem, CaseStep, TestCase } from '../../schemas.ts';
import { walk } from '../audit-rework.ts';
import { ancestors, rootExpectFromExpression, unwrapped } from '../mapping-ast.ts';
import { ITEM_ID_RE } from '../mapping.ts';
import { expectCallNodes } from '../repair.ts';
import { documentedResponsePaths, type ContractSlice } from './contract-slice.ts';
import type { DiagnosticTrace } from './diagnostic-recorder.ts';
import { reachableFrom, sourceOf } from './setup-call.ts';
import { addressOf, answerRead, constantOf, httpCallOf, jsonPathsOf, leavesOfShape, recordedCallsOf, shapeAt } from './spec-calls.ts';
import { isReference, valuesOf, type SpecFacts } from './spec-compare.ts';
import { stimulusSteps, type SpecSide } from './spec-events.ts';

export type SubjectChange = {
  /** What the assertion is about, before and after the fix. */
  before: ts.Expression;
  after: ts.Expression;
  old: SpecFacts;
  now: SpecFacts;
  /** Whether two expressions are the same, the names in them included. */
  isSame: (before: ts.Expression, after: ts.Expression) => boolean;
  matcher: string;
  /** `not`, `resolves` and `rejects` in front of the matcher. */
  modifiers: readonly string[];
  /** The arguments of the matcher, which the fix left alone. */
  expected: readonly ts.Expression[];
  /** The check items the assertion names. */
  ids: readonly string[];
  /** Whether it stands before every stimulus of the spec. */
  isBeforeStimulus: boolean;
  testCase: TestCase;
  contract: ContractSlice | null;
  trace: DiagnosticTrace | null;
};

/** `problem` is the first condition that does not hold. Without one the change is allowed, and `note` is what triage hears when no document decides. */
export type PathVerdict = { problem: string | null; note: string | null };

const EXACT_MATCHERS: ReadonlySet<string> = new Set(['toBe', 'toEqual', 'toStrictEqual']);

/** An expression without the property names behind it. Null stands for an index or a key that only a run would tell. */
function rootAndKeys(expr: ts.Expression): { root: ts.Expression; keys: Array<string | null> } {
  const keys: Array<string | null> = [];
  let at = unwrapped(expr);
  for (;;) {
    if (ts.isPropertyAccessExpression(at)) keys.unshift(at.name.text);
    else if (ts.isElementAccessExpression(at)) {
      const key = unwrapped(at.argumentExpression);
      keys.unshift(ts.isStringLiteralLike(key) && !/^\d+$/.test(key.text) ? key.text : null);
    } else return { root: at, keys };
    at = unwrapped(at.expression);
  }
}

const itemsOf = (testCase: TestCase): Map<string, { item: CaseCheckItem; step: CaseStep }> =>
  new Map(testCase.steps.flatMap((step) => (step.items ?? []).map((item) => [item.id, { item, step }] as const)));

/** Whether the documents state a place of an answer: itself, or something inside of it. */
const statesPlace = (documented: readonly string[], dotted: string): boolean => documented.some((entry) => entry === dotted || entry.startsWith(`${dotted}.`) || entry.startsWith(`${dotted}[`));

/** Null when the fix changed something else than the place that the assertion reads. */
export function setupPathVerdict(change: SubjectChange): PathVerdict | null {
  const { before, after, old, now, ids, testCase, contract, trace } = change;
  const [was, is] = [rootAndKeys(before), rootAndKeys(after)];
  if (was.keys.join('\0') === is.keys.join('\0') || is.keys.length === 0 || was.keys.length === 0) return null;
  // Only the assertion itself may change. A name that other lines read, too, has to stay what it was.
  if (!change.isSame(was.root, is.root)) return null;
  const refuse = (problem: string): PathVerdict => ({ problem: `the check reads another place of the answer now, and ${problem}`, note: null });

  if (was.keys.includes(null) || is.keys.includes(null)) return refuse('a place in a list is no fixed address');
  const items = itemsOf(testCase);
  const named = ids.map((id) => items.get(id));
  if (named.length === 0 || !named.every((entry) => entry?.item.kind === 'setup' && entry.step.kind === 'setup')) return refuse('only a check of the setup may do that');
  if (!change.isBeforeStimulus) return refuse('it does not stand before the stimulus');
  const dependent = [...items.values()].find(({ item }) => ids.some((id) => (item.derived_from_items ?? []).includes(id) || (item.id !== id && (item.derived_from ?? '').includes(id))));
  if (dependent) return refuse(`${dependent.item.id} is derived from it`);
  if (!EXACT_MATCHERS.has(change.matcher) || change.modifiers.length > 0 || change.expected.length !== 1) return refuse('only an exact and positive comparison shows that it is the same value');
  const expected = constantOf(change.expected[0], now);
  const stated = named.flatMap((entry) => (entry!.item.expected_value === undefined ? [] : [entry!.item.expected_value]));
  if (expected === undefined || stated.length === 0 || !stated.every((value) => value === expected)) return refuse('its expected value is not the literal value of the case');

  const [from, to] = [answerRead(before, old), answerRead(after, now)];
  if (!from || !to || from.indexed || to.indexed || from.call.method !== to.call.method || from.call.path !== to.call.path) return refuse('nothing says which answer it reads');
  const { method, path } = to.call;
  const [oldPaths, newPaths] = [jsonPathsOf(from), jsonPathsOf(to)];
  if (oldPaths.length === 0 || newPaths.length === 0) return refuse('nothing says where the JSON of the answer begins');

  // The document comes before the trace: an answer without what it states is a finding of the application.
  const documented = documentedResponsePaths(contract, method, path);
  const states = (dotted: string): boolean => statesPlace(documented, dotted);
  const kept = oldPaths.map((keys) => keys.join('.')).find(states);
  if (kept !== undefined) return refuse(`the document of ${method} ${path} states ${kept}: an answer without it is a finding`);

  const answers = trace === null ? [] : recordedCallsOf(trace.calls, to.call);
  if (answers.length === 0) return refuse(`no recorded answer of ${method} ${path} shows it`);
  const key = is.keys.at(-1)!;
  if (key !== was.keys.at(-1)) return refuse('it is another field');
  let place: string[] | null = null;
  for (const { status, truncated, response_shape: shape } of answers) {
    if (status === null || status < 200 || status > 299 || truncated || shape === null) return refuse(`not every recorded answer of ${method} ${path} is a whole one`);
    if (oldPaths.some((keys) => shapeAt(shape, keys) !== 'absent')) return refuse('the recorded answer may have the old place');
    const { leaves, whole } = leavesOfShape(shape);
    const alike = leaves.filter((leaf) => leaf.path.at(-1) === key && leaf.type.split('|').includes(typeof expected));
    const [only] = alike;
    if (!whole || alike.length !== 1 || !newPaths.some((keys) => keys.join('\0') === only.path.join('\0'))) return refuse(`the recorded answer does not show it as the only place of ${key}`);
    place = only.path;
  }
  const dotted = place!.join('.');
  // The document describes this answer without the new place, so the application gave the value an address of its own.
  if (documented.length > 0 && !states(dotted)) return refuse(`the document of ${method} ${path} does not state ${dotted}`);
  return { problem: null, note: documented.length > 0 ? null : `${ids.join(', ')}: ${method} ${path} answers with ${dotted}, the draft read ${oldPaths[0].join('.')}, and no document says which of them is right` };
}

// ---------------------------------------------------------------- a name of the setup

export type NameChange = {
  /** The name, where it is declared or used, before and after the fix. */
  before: ts.Identifier;
  after: ts.Identifier;
  old: SpecSide;
  now: SpecSide;
  isSetup: (side: SpecSide, call: ts.CallExpression) => boolean;
  /** Whether two pieces are the same, the names in them included. */
  isSame: (before: ts.Node, after: ts.Node) => boolean;
  testCase: TestCase;
  contract: ContractSlice | null;
  trace: DiagnosticTrace | null;
};

/** Whether the event sends a value, or does anything else with it than to put it into an address. */
function isPartOfEvent(value: ts.Node, { facts }: SpecSide): boolean {
  const isInAddress = (name: ts.Node): boolean => ancestors(name).some((call, i, all) => {
    const arg = i === 0 ? name : all[i - 1];
    return ts.isCallExpression(call) && httpCallOf(call, facts) !== null && call.arguments.some((entry) => entry === arg) && addressOf(arg as ts.Expression, facts) !== null;
  });
  return [...stimulusSteps(facts.sf).values()].some((step) => {
    let isUsed = false;
    walk(step, (node) => {
      if (ts.isIdentifier(node) && isReference(node) && !isInAddress(node)) isUsed ||= reachableFrom(node, facts).has(value);
    });
    return isUsed;
  });
}

/**
 * Why a name of the setup may not read the same field at another place of the same
 * answer; null when it may, and undefined when the fix changed something else about it.
 * No check of an outcome may see the value, as what it looks at or as what it expects,
 * and the event may not send it: there a wrong place would be the news.
 */
export function movedNameProblem(change: NameChange): string | null | undefined {
  const { before, after, old, now, isSetup, testCase, contract, trace } = change;
  const [from, to] = [answerRead(before, old.facts), answerRead(after, now.facts)];
  if (!from || !to || from.path.join('\0') === to.path.join('\0') || from.is_json !== to.is_json || !change.isSame(from.call.node, to.call.node)) return undefined;
  const refuse = (problem: string): string => `${after.text} reads another place of the answer now, and ${problem}`;
  if (from.indexed || to.indexed) return refuse('a place in a list is no fixed address');
  const key = to.path.at(-1);
  if (key === undefined || key !== from.path.at(-1)) return refuse('it is another field');
  if (!isSetup(old, from.call.node) || !isSetup(now, to.call.node)) return refuse('only the answer to a call that prepares the test may be read elsewhere');

  // `valuesOf` gives the pattern first for a name in brackets, and the value last.
  const value = valuesOf(after, now.facts).at(-1);
  if (value === undefined) return undefined;
  const items = itemsOf(testCase);
  const assertions = expectCallNodes(now.facts.sf).flatMap((node) => {
    const subject = rootExpectFromExpression(node)?.expectCall.arguments[0];
    const ids = [...node.getText(now.facts.sf).matchAll(ITEM_ID_RE)].map(([, id]) => id).filter((id) => items.has(id));
    return subject && sourceOf(subject, now.facts).values.has(value) ? [{ node, ids }] : [];
  });
  const checked = assertions.flatMap(({ ids }) => ids);
  const outcome = checked.find((id) => items.get(id)!.item.kind !== 'setup');
  if (outcome !== undefined) return refuse(`${outcome} looks at it`);
  const dependent = [...items.values()].find(({ item }) => checked.some((id) => (item.derived_from_items ?? []).includes(id) || (item.id !== id && (item.derived_from ?? '').includes(id))));
  if (dependent) return refuse(`${dependent.item.id} is derived from it`);
  if (isPartOfEvent(value, now)) return refuse('the event uses it');
  // The checks of a value that nothing else needs can each say where they read it.
  if (!now.events.some((event) => event.acts && (event.node.arguments ?? []).some((arg) => !ts.isFunctionLike(unwrapped(arg)) && reachableFrom(arg, now.facts).has(value)))) return refuse('only checks need it: change the place inside of each expect(...)');

  const { method, path } = to.call;
  const [oldPaths, newPaths] = [jsonPathsOf(from), jsonPathsOf(to)];
  if (oldPaths.length === 0 || newPaths.length === 0) return refuse('nothing says where the JSON of the answer begins');
  const documented = documentedResponsePaths(contract, method, path);
  const kept = oldPaths.map((keys) => keys.join('.')).find((dotted) => statesPlace(documented, dotted));
  if (kept !== undefined) return refuse(`the document of ${method} ${path} states ${kept}: an answer without it is a finding`);
  // A page may ask the same before anybody is signed in, and that refusal has no such place.
  const answers = trace === null ? [] : recordedCallsOf(trace.calls, to.call).filter(({ status }) => status !== null && status >= 200 && status < 300);
  if (answers.length === 0) return refuse(`no recorded answer of ${method} ${path} shows it`);
  for (const { truncated, response_shape: shape } of answers) {
    if (truncated || shape === null) return refuse(`not every recorded answer of ${method} ${path} is a whole one`);
    if (oldPaths.some((keys) => shapeAt(shape, keys) !== 'absent')) return refuse('the recorded answer may have the old place');
    const { leaves, whole } = leavesOfShape(shape);
    const alike = leaves.filter((leaf) => leaf.path.at(-1) === key);
    if (!whole || alike.length !== 1 || !newPaths.some((keys) => keys.join('\0') === alike[0].path.join('\0'))) return refuse(`the recorded answer does not show it as the only place of ${key}`);
    if (!statesPlace(documented, alike[0].path.join('.'))) return refuse(`the document of ${method} ${path} does not state ${alike[0].path.join('.')}`);
  }
  return null;
}
