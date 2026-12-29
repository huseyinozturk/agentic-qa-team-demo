// The one change that a fix of some failed actions may make.
//
// Two failures of an action name their cause so exactly that only one repair is
// honest. An action that met a hidden control, while the atlas saw a visible one in
// another part of the page, may look for it in that part (`hidden-duplicate`). An
// action on the wrong kind of element, such as text into a `<div>`, may name the form
// control of the same name (`form-misuse`). Nothing else in the spec changes: one more
// action, a wait, a longer timeout or a key press would work around a defect.
//
// These rules come on top of the ones for every fix (draft-guard.ts).
import ts from 'typescript';
import { parse, shortCode } from '../audit-rework.ts';
import { memberOf } from '../mapping-ast.ts';
import { tokenText } from '../repair.ts';
import { foldedName } from './aria-page.ts';
import { LANDMARK_ROLES, type RecordedScope } from './page-facts.ts';
import { knownText, locatorChain, optionsOf, specFacts, type LocatorChain, type Segment, type SpecFacts } from './spec-compare.ts';

export type ActionRepair = {
  kind: 'hidden-duplicate' | 'form-misuse';
  /** The method of the action that failed, such as `click`. */
  method: string;
  /** What the action was about. Null when its locator has no name that a fix could keep. */
  target: { role: string | null; name: string } | null;
  /** The line of the spec the error points to. */
  line: number | null;
};

/** The text an expression stands for when nothing about it is left to a run. */
export function constantText(node: ts.Expression | undefined, facts: SpecFacts): string | null {
  if (node === undefined) return null;
  const { whole, parts, patterns, names } = knownText([node], facts);
  return whole.length === 1 && parts.length + patterns.length + names.size === 0 ? whole[0] : null;
}

/** The last segment that names an element. What follows it only picks one of several. */
const targetIndex = ({ segments }: LocatorChain): number => segments.findLastIndex(({ method }) => /^getBy[A-Z]/.test(method) || method === 'locator');

type Named = { role: string | null; name: string; exact: boolean };

/** The name a segment finds its element by, when it stands there for everybody to read. */
function namedBy({ method, args }: Segment, facts: SpecFacts): Named | null {
  const options = optionsOf(args[1]);
  if (options === null || [...options.keys()].some((key) => key !== 'name' && key !== 'exact')) return null;
  const exact = options.get('exact');
  if (exact !== undefined && exact.kind !== ts.SyntaxKind.TrueKeyword && exact.kind !== ts.SyntaxKind.FalseKeyword) return null;
  const isRole = method === 'getByRole';
  if (!isRole && (options.has('name') || (method !== 'getByLabel' && method !== 'getByText'))) return null;
  const [role, name] = [isRole ? constantText(args[0], facts) : null, constantText(isRole ? options.get('name') : args[0], facts)];
  return name === null || (isRole && role === null) ? null : { role, name, exact: exact?.kind === ts.SyntaxKind.TrueKeyword };
}

/** Whether two segments of a locator are the same word for word. */
export const isSameSegment = (b: Segment, a: Segment, old: SpecFacts, now: SpecFacts): boolean =>
  b.method === a.method && b.args.length === a.args.length && b.args.every((arg, i) => tokenText(arg, old.sf) === tokenText(a.args[i], now.sf));
const areSame = (from: readonly Segment[], to: readonly Segment[], old: SpecFacts, now: SpecFacts): boolean => from.length === to.length && from.every((segment, i) => isSameSegment(segment, to[i], old, now));

/** Roles of the elements that take an input. */
const FORM_ROLES: ReadonlySet<string> = new Set(['checkbox', 'combobox', 'listbox', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'textbox']);

/** Why one locator is not the form control of the same name as the other; null when it is, and nothing else about it changed. */
export function formTargetProblem(was: LocatorChain, is: LocatorChain, old: SpecFacts, now: SpecFacts): string | null {
  const [from, to] = [targetIndex(was), targetIndex(is)];
  const isFrame = from === to && tokenText(was.root, old.sf) === tokenText(is.root, now.sf)
    && areSame(was.segments.slice(0, from), is.segments.slice(0, to), old, now) && areSame(was.segments.slice(from + 1), is.segments.slice(to + 1), old, now);
  if (!isFrame) return 'something else than the target of the action changed';
  const [before, after] = [namedBy(was.segments[from], old), namedBy(is.segments[to], now)];
  if (before === null) return 'the old target has no name that the new one could keep';
  if (after === null || is.segments[to].method === 'getByText' || (after.role !== null && !FORM_ROLES.has(after.role))) return 'the new target is no form control, found by getByLabel or by its role and name';
  if (foldedName(before.name) !== foldedName(after.name) || (before.exact && !after.exact)) return `the new target has another name than ${JSON.stringify(before.name)}`;
  return null;
}

/** Why a segment is no part of the page in which the atlas saw the visible control; null when it is one. */
function scopeProblem(segment: Segment, facts: SpecFacts, recorded: readonly RecordedScope[]): string | null {
  const first = constantText(segment.args[0], facts);
  if (segment.method === 'getByTestId' && segment.args.length === 1) return recorded.some(({ testid }) => testid !== undefined && testid === first) ? null : `the atlas saw no visible control inside the test id ${JSON.stringify(first)}`;
  if (segment.method !== 'getByRole' || first === null || !LANDMARK_ROLES.has(first)) return 'only a landmark or a part of the page with a test id may be the new scope';
  if (segment.args.length === 1) return recorded.some(({ role }) => role === first) ? null : `the atlas saw no visible control inside a ${first}`;
  const named = namedBy(segment, facts);
  return named !== null && recorded.some(({ role, name }) => role === first && foldedName(name) === foldedName(named.name)) ? null : `the atlas saw no visible control inside that ${first}`;
}

/** Why the new locator does more than look for the same control inside one recorded part of the page. */
function scopedTargetProblem(was: LocatorChain, is: LocatorChain, old: SpecFacts, now: SpecFacts, recorded: readonly RecordedScope[]): string | null {
  const [from, to] = [targetIndex(was), targetIndex(is)];
  if (tokenText(was.root, old.sf) !== tokenText(is.root, now.sf)) return 'the locator begins somewhere else';
  if (to !== from + 1) return to === from ? 'it adds no scope' : 'it adds more than one scope, or takes one away';
  if (!areSame(was.segments.slice(0, from), is.segments.slice(0, from), old, now)) return 'the scope that was there changed';
  if (!areSame(was.segments.slice(from), is.segments.slice(to), old, now)) return 'the role, the name or the pick of the control changed';
  return scopeProblem(is.segments[from], now, recorded);
}

/** The calls of one method on a locator, in the order of the file. */
function actionsOf(facts: SpecFacts, method: string): Array<{ call: ts.CallExpression; object: ts.Expression; chain: LocatorChain }> {
  const out: ReturnType<typeof actionsOf> = [];
  const visit = (node: ts.Node): void => {
    const member = ts.isCallExpression(node) ? memberOf(node.expression) : null;
    const chain = member?.key === method ? locatorChain(member.object, facts) : null;
    if (member !== null && chain !== null && chain.segments.length > 0) out.push({ call: node as ts.CallExpression, object: member.object, chain });
    ts.forEachChild(node, visit);
  };
  visit(facts.sf);
  return out.sort((a, b) => a.call.getStart(facts.sf) - b.call.getStart(facts.sf));
}

/** The action an error is about: the one at its line, or the only one of its kind on this control. Below zero when nobody can tell. */
function failedAction(actions: ReturnType<typeof actionsOf>, { target, line }: ActionRepair, facts: SpecFacts): number {
  const lineOf = (position: number): number => facts.sf.getLineAndCharacterOfPosition(position).line + 1;
  const isAtLine = ({ call }: (typeof actions)[number]): boolean => line !== null && lineOf(call.getStart(facts.sf)) <= line && line <= lineOf(call.getEnd());
  const isTarget = ({ chain }: (typeof actions)[number]): boolean => {
    const named = target && namedBy(chain.segments[targetIndex(chain)], facts);
    return named !== null && named.role === target!.role && foldedName(named.name) === foldedName(target!.name);
  };
  const atLine = actions.filter(isAtLine);
  const found = atLine.length === 1 ? atLine : (atLine.length > 1 ? atLine : actions).filter(isTarget);
  return found.length === 1 ? actions.indexOf(found[0]) : -1;
}

/** Why a fix does anything else than the one repair of a failed action. `recorded` are the parts of the page that hold its visible twin. */
export function actionRepairProblem(repair: ActionRepair, beforeSource: string, afterSource: string, recorded: readonly RecordedScope[]): string | null {
  const [old, now] = [specFacts(parse(beforeSource)), specFacts(parse(afterSource))];
  const [before, after] = [actionsOf(old, repair.method), actionsOf(now, repair.method)];
  const at = failedAction(before, repair, old);
  const what = repair.kind === 'hidden-duplicate' ? 'the control was hidden, so the fix may only look for the same one inside another part of the page' : 'the action needs a form control, so the fix may only name the one with the same name';
  if (at < 0) return `${what}: nobody can tell which ${repair.method} failed`;
  if (before.length !== after.length) return `${what}: an action came or went`;
  const [was, is] = [before[at], after[at]];
  /** The spec with a mark in place of the locator of this one action. */
  const without = (source: string, object: ts.Expression, { sf }: SpecFacts): string => {
    const text = parse(`${source.slice(0, object.getStart(sf))}__target__${source.slice(object.getEnd())}`);
    return tokenText(text, text);
  };
  if (without(beforeSource, was.object, old) !== without(afterSource, is.object, now)) return `${what}: something outside of the locator of this one ${repair.method} changed`;
  const reason = repair.kind === 'hidden-duplicate' ? scopedTargetProblem(was.chain, is.chain, old, now, recorded) : formTargetProblem(was.chain, is.chain, old, now);
  return reason === null ? null : `${what}: ${reason} (${shortCode(tokenText(is.object, now.sf))})`;
}
