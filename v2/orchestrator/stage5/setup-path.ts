// When a setup check may read its value from another place of an answer
// (docs/adr/stage5-packet-decomposition.md, "Setup-item path correction").
//
// An author who has never seen an answer can take `body.name` for `body.user.name`.
// The check itself is right then, and only its address is wrong. A moved field of
// the application looks the same, so every condition here has to hold, and where no
// document says which of the two it is, somebody hears about it.
import ts from 'typescript';
import type { CaseCheckItem, CaseStep, TestCase } from '../../schemas.ts';
import { unwrapped } from '../mapping-ast.ts';
import { documentedResponsePaths, type ContractSlice } from './contract-slice.ts';
import type { DiagnosticTrace } from './diagnostic-recorder.ts';
import { answerRead, constantOf, jsonPathsOf, leavesOfShape, recordedCallsOf, shapeAt } from './spec-calls.ts';
import type { SpecFacts } from './spec-compare.ts';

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
  const states = (dotted: string): boolean => documented.some((entry) => entry === dotted || entry.startsWith(`${dotted}.`) || entry.startsWith(`${dotted}[`));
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
