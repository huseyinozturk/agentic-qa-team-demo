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
//
// Two more changes need a proof that is not the word of the model. A value that a
// request sends may change where a document refuses the old one and allows the new one
// (doc-bound.ts). A check of the setup, or a name that holds a part of an answer, may
// read another place of it when the recorded answer shows it (setup-path.ts). Both are
// for the way to the event only, and a call that only prepares the test (setup-call.ts)
// may get more than the event: a field, a body or a value that the application asked
// for, also where a caller hands the value to a function that only sends it there
// (setup-argument.ts).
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
import { documentedBodyFields, type ContractSlice } from './contract-slice.ts';
import type { DiagnosticTrace } from './diagnostic-recorder.ts';
import { isDocumentedValid, keepsRule, namesField, payloadChangeProblem, refusedFields, rulesOfField, setupChangeProblem, type SentValue, type SetupRefusal } from './doc-bound.ts';
import { handedTo, joined, localFunctionOf } from './setup-argument.ts';
import { setupAnswerLimit, setupCallsOf } from './setup-call.ts';
import { movedNameProblem, setupPathVerdict } from './setup-path.ts';
import { bodyOf, constantOf, httpCallOf, httpCallsIn, isMadeUp, literalOf, payloadFields, piecesOf, recordedCallsOf, sendsNoBody, type Constant, type SpecHttpCall } from './spec-calls.ts';
import { difference, folded, isFixture, isReference, knownText, locatorChain, MAX_COMPARE_STEPS, optionsOf, payloadProperties, specFacts, valuesOf, type CompareOptions, type PayloadJudge, type PayloadProperty, type SpecFacts } from './spec-compare.ts';
import { ACTION_METHODS, HTTP_METHODS, sideOf, stimulusSteps, type SpecCall, type SpecEvent, type SpecSide } from './spec-events.ts';

export type DraftFixInput = {
  beforeSource: string;
  afterSource: string;
  /** What the author wrote, when it is no longer the text before this fix. Two allowed steps must not add up to one that is not. */
  originalSource?: string;
  testCase: TestCase;
  specPath: string;
  /** Where the helpers of the spec lie. Without it a stimulus is judged from the spec alone. */
  workspaceDir?: string;
  profile?: TargetProfile;
  /** What the atlas recorded for the pages of the case. A fix cannot claim drift itself. */
  drift?: ReadonlyArray<Pick<AutomationDriftFinding, 'role' | 'designed' | 'observed'>>;
  /** What the documents of the customer say about the endpoints of the case. Without it no value that a request sends may change. */
  contractSlice?: ContractSlice | null;
  /** What the application answered to the text before this fix. Without it no check may read another place of an answer. */
  diagnosticTrace?: DiagnosticTrace | null;
};

export type DraftFixVerdict = {
  ok: boolean;
  problems: string[];
  /** Differences between the draft and the application that an allowed fix hides and that no document explains. */
  driftNotes?: string[];
};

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

type Judge = {
  old: SpecSide;
  now: SpecSide;
  testCase: TestCase;
  drift: NonNullable<DraftFixInput['drift']>;
  contract: ContractSlice | null;
  trace: DiagnosticTrace | null;
  steps: CompareOptions['steps'];
  notes: Set<string>;
  /** The text before this fix, when the comparison begins at an earlier one: what an earlier fix was allowed to send. */
  allowed: SpecSide | null;
  /** Whether a call of one side only prepares the test. */
  isSetup: (side: SpecSide, call: ts.CallExpression) => boolean;
  /** Names whose new place is being looked at, so that no name asks for itself. */
  moving: Set<ts.Node>;
  /** By setup call, the one field that changed although its own rule allowed the old value. */
  shared: Map<ts.Node, string>;
};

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

const valueOf = (property: PayloadProperty): ts.Expression => (ts.isPropertyAssignment(property) ? property.initializer : property.name);

/** What the application said about a setup call that it refused, for the value that a fix sends now. */
type RefusalOf = (repaired: (field: string) => boolean) => SetupRefusal;

/**
 * Whether the application refused a setup call, and which fields it named. An earlier
 * fix that was allowed counts as well: its call works now, so the trace no longer
 * shows the refusal. Null without one, and then nothing but the documents decides.
 */
function refusalOf(call: SpecHttpCall, { old, now, contract, trace, allowed, isSetup }: Judge): RefusalOf | null {
  const answers = trace === null ? [] : recordedCallsOf(trace.calls, call);
  const isRefusal = ({ status }: (typeof answers)[number]): boolean => status === 400 || status === 422;
  const same = (side: SpecSide): SpecHttpCall[] => httpCallsIn(side.facts.sf, side.facts).filter((other) => other.method === call.method && other.path === call.path);
  // Bound setup refusals to the AST setup calls so a later browser XHR or support-helper stimulus 4xx is never attributed to a 2xx setup call.
  const limit = setupAnswerLimit(now, same(now), (node) => isSetup(now, node));
  const refusals = (limit === null ? answers : answers.slice(0, limit)).filter(isRefusal);
  if (refusals.length === 0 && (allowed === null || !same(allowed).some((other) => isSetup(allowed, other.node)))) return null;
  const documented = documentedBodyFields(contract, call.method, call.path);
  const sent = same(old).flatMap((other) => payloadFields(other, old.facts));
  const said = refusals.map((answer) => refusedFields(answer, documented, new Set(sent.map(({ field }) => field))));
  /** One value that breaks its own rule explains the refusal, so the fields beside it stay what they are. */
  const isExplained = (fields: ReadonlySet<string>): boolean => sent.some(({ field, value }) => fields.has(field) && breaksRule(contract, call, field, constantOf(value, old.facts)));
  const together = said.filter((entry) => !isExplained(entry.together));
  return (repaired) => ({
    names: (field) => said.some(({ named }) => named.has(field)) || repaired(field),
    shares: (field) => together.some((entry) => entry.together.has(field)) || repaired(field),
  });
}

/** One change of what a setup call sends, with the pieces of the spec it is made of. */
type FieldChange = { call: SpecHttpCall; field: string; renamed_from?: string | null; before: ts.Expression | null; after: ts.Expression; is_new_body?: boolean };

/** Judges one change of what a refused setup call sends; null when it may stay. */
function setupFieldProblem({ call, field, renamed_from: oldName = null, before, after, is_new_body: isNewBody }: FieldChange, refusal: SetupRefusal, judge: Judge): string | null {
  const { old, now, testCase, contract, notes, shared } = judge;
  const sentValue = (value: ts.Expression, { facts }: SpecSide): SentValue => ({ constant: constantOf(value, facts), pieces: piecesOf(value, facts), is_plain: isMadeUp(value, facts) });
  const change = { field, renamed_from: oldName, before: before && sentValue(before, old), after: sentValue(after, now), is_new_body: isNewBody };
  const reason = setupChangeProblem(contract, call, change, refusal, testCase);
  if (reason !== null) return reason;
  const target = `${call.method} ${call.path}`;
  if (before === null) {
    if (isNewBody && !rulesOfField(contract, call, field).some((rule) => rule.kind === 'required' && rule.value === true)) notes.add(`${target} refused a setup call without a body, and no document says that ${field} is required`);
    return null;
  }
  if (oldName !== null) return null;
  const was = change.before!.constant;
  if (was !== undefined && isDocumentedValid(rulesOfField(contract, call, field), was)) {
    // Two values that do not go together: one of them gives way. With both of them the setup would be another one.
    const other = shared.get(call.node) ?? field;
    if (other !== field) return `the refusal of ${target} is about ${other} and ${field} together, and only one of them may change`;
    shared.set(call.node, field);
  }
  // No document explains this refusal, so somebody should hear of it.
  if (!breaksRule(contract, call, field, was)) notes.add(`${target} refused what the setup sent for ${field}, and no document says which rule it broke`);
  if (namesField(testCase, field)) notes.add(`the setup sends another ${field} to ${target} now, and a check of the case speaks of it`);
  return null;
}

/** The fields of a body that a call did not send before; null when only a run would tell one of them. */
function wholeBody(body: ts.Expression, facts: SpecFacts, at = ''): Array<{ field: string; value: ts.Expression }> | null {
  const literal = literalOf(body, facts);
  const properties = literal && payloadProperties(literal);
  if (!properties || properties.length === 0) return null;
  const out: Array<{ field: string; value: ts.Expression }> = [];
  for (const { key, property } of properties) {
    if (key === null || ts.isSpreadAssignment(property)) return null;
    const [field, value] = [joined(at, key), valueOf(property)];
    const inner = literalOf(value, facts) ? wholeBody(value, facts, field) : [{ field, value }];
    if (inner === null) return null;
    out.push(...inner);
  }
  return out;
}

/** Judges the body of a refused setup call that the draft sent without any. Undefined when the draft may have sent one after all. */
function newBodyProblem(was: SpecHttpCall, is: SpecHttpCall, body: ts.Expression, judge: Judge): string | null | undefined {
  const { old, now, contract, allowed } = judge;
  if (!judge.isSetup(old, was.node) || !judge.isSetup(now, is.node)) return undefined;
  // What stands beside the method and the address may be the body itself or hold it: then its fields are no new ones.
  const documented = documentedBodyFields(contract, is.method, is.path);
  if (!sendsNoBody(was, old.facts) || payloadFields(was, old.facts).some(({ field }) => documented.has(field))) return undefined;
  const refusal = refusalOf(is, judge);
  if (refusal === null) return undefined;
  const said = `${is.method} ${is.path} got a body in the setup`;
  const fields = wholeBody(body, now.facts);
  if (fields === null) return `${said}: only a run would tell what it sends`;
  const earlier = allowed === null ? [] : httpCallsIn(allowed.facts.sf, allowed.facts).filter((other) => other.method === is.method && other.path === is.path).flatMap((other) => payloadFields(other, allowed.facts));
  for (const { field, value } of fields) {
    const isRepaired = (name: string): boolean => earlier.some((entry) => entry.field === name && tokenText(entry.value, allowed!.facts.sf) === tokenText(value, now.facts.sf));
    const reason = setupFieldProblem({ call: is, field, before: null, after: value, is_new_body: true }, refusal(isRepaired), judge);
    if (reason !== null) return `${said}: ${reason}`;
  }
  return null;
}

/** Judges one more argument of a request: `request.post(url)` that became `request.post(url, { data })`. */
function addedBodyProblem(b: ts.Node, a: ts.Node, judge: Judge): string | null | undefined {
  const [was, is] = [httpCallOf(b, judge.old.facts), httpCallOf(a, judge.now.facts)];
  if (!was || !is || was.method !== is.method || was.path !== is.path || was.by_helper !== is.by_helper) return undefined;
  const added = is.node.arguments.at(-1)!;
  const body = bodyOf(is, judge.now.facts);
  if (body === null) return undefined;
  // The argument is the body, or holds the body and nothing else: a header could make it the call of somebody else.
  const holds = body.holder === null ? body.value === added : literalOf(added, judge.now.facts)?.properties.length === 1 && body.holder.parent === literalOf(added, judge.now.facts);
  return holds ? newBodyProblem(was, is, body.value, judge) : undefined;
}

/**
 * Judges the fields that a request sends, for two calls to the same address. A field
 * is known by its node, so an object that is no payload of this very call is none here.
 */
function payloadJudgeOf(b: ts.Node, a: ts.Node, judge: Judge): PayloadJudge | null {
  const { old, now, testCase, contract, allowed } = judge;
  const [was, is] = [httpCallOf(b, old.facts), httpCallOf(a, now.facts)];
  if (!was || !is || was.method !== is.method || was.path !== is.path || was.by_helper !== is.by_helper) return null;
  const [sent, sends] = [payloadFields(was, old.facts), payloadFields(is, now.facts)];
  const namesOf = (fields: typeof sent, property: PayloadProperty): string[] => [...new Set(fields.filter((entry) => entry.property === property).map((entry) => entry.field))];
  const isNested = (property: PayloadProperty | null, facts: SpecFacts): boolean => {
    let value = property && unwrapped(valueOf(property));
    for (let level = 0; value && ts.isIdentifier(value) && level < 8; level += 1) {
      const [only, ...more] = valuesOf(value, facts);
      value = only && more.length === 0 && ts.isExpression(only) ? unwrapped(only) : null;
    }
    return value !== null && (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value));
  };
  let route: RefusalOf | null | undefined;
  /** The way of a call that only prepares the test and that the application refused. Null when this is none. */
  const setupRoute = (): RefusalOf | null => (route === undefined ? route = judge.isSetup(old, was.node) && judge.isSetup(now, is.node) ? refusalOf(is, judge) : null : route);
  /** What an earlier fix was allowed to send for a field. */
  const repaired = (sentNow: ts.Expression) => (field: string): boolean => allowed !== null && httpCallsIn(allowed.facts.sf, allowed.facts)
    .filter((other) => other.method === is.method && other.path === is.path && judge.isSetup(allowed, other.node)).flatMap((other) => payloadFields(other, allowed.facts))
    .some((entry) => entry.field === field && tokenText(entry.value, allowed.facts.sf) === tokenText(sentNow, now.facts.sf));
  /** What `{ ...overrides }` gives cannot be told, so nothing new may stand behind it and take the place of a value of the caller. */
  const spreads = (property: PayloadProperty): ts.ObjectLiteralElementLike[] => property.parent.properties.filter(ts.isSpreadAssignment);
  return (before, after) => {
    const fields = namesOf(sends, after);
    if (before === null && fields.length === 0) {
      const body = bodyOf(is, now.facts);
      return body?.holder === after ? newBodyProblem(was, is, body.value, judge) : undefined;
    }
    const names = before === null ? fields : namesOf(sent, before);
    if (fields.length === 0 || names.length === 0) return undefined;
    // The fields inside are judged one by one, and what is wrong with one of them says more.
    if (isNested(before, old.facts) || isNested(after, now.facts)) return undefined;
    const isRenamed = names.join() !== fields.join();
    const from = before === null ? undefined : constantOf(valueOf(before), old.facts);
    const to = constantOf(valueOf(after), now.facts);
    const what = `${from === undefined ? fields[0] : JSON.stringify(from)} became ${from === undefined ? 'a new field' : JSON.stringify(to)}`;
    let problem: string | null = null;
    if (!isRenamed) {
      if (to === undefined || (before !== null && from === undefined)) problem = `only a run would tell what ${fields[0]} sends, so no document can allow the change`;
      else if (from === to) return null;
      else if (before !== null || spreads(after).length === 0) {
        const reason = payloadChangeProblem(contract, is, fields, from, to, testCase);
        if (reason === null) return null;
        problem = `${what}: ${reason}`;
      } else problem = `${what}: only a run would tell what the spread beside it sends`;
    }
    const refusal = setupRoute();
    if (refusal === null) return problem ?? undefined;
    const said = before === null ? `${fields[0]} is new` : isRenamed ? `${names[0]} became ${fields[0]}` : `what ${fields[0]} sends in the setup changed`;
    if (fields.length !== 1 || names.length !== 1) return `${said}: it is sent in more than one place`;
    const [field, name] = [fields[0], names[0]];
    if (isRenamed && (sent.some((entry) => entry.field === field) || sends.some((entry) => entry.field === name))) return `${said}: a field of the draft changes places with another one`;
    if ((before === null || isRenamed) && spreads(after).some((spread) => spread.pos < after.pos)) return `${said}: it stands behind a spread and could take the place of what that one sends`;
    const reason = setupFieldProblem({ call: is, field, renamed_from: isRenamed ? name : null, before: before && valueOf(before), after: valueOf(after) }, refusal(repaired(valueOf(after))), judge);
    return reason === null ? null : `${said}: ${reason}`;
  };
}

/** Whether the documents explain why a value was refused. */
const breaksRule = (contract: ContractSlice | null, call: SpecHttpCall, field: string, value: Constant | undefined): boolean =>
  value !== undefined && rulesOfField(contract, call, field).some((rule) => keepsRule(rule, value) === false);

type ChangedPart = { place: string; before: ts.Expression | null; after: ts.Expression };

/** The parts of an argument that are not what they were; null when they cannot be told apart. */
function changedParts(before: ts.Expression, after: ts.Expression, judge: Judge, place = ''): ChangedPart[] | null {
  const [b, a] = [literalOf(before, judge.old.facts), literalOf(after, judge.now.facts)];
  if (b === null && a === null) return difference(before, after, optionsFor(judge, STRICT)) === null ? [] : [{ place, before, after }];
  const [from, to] = [b && payloadProperties(b), a && payloadProperties(a)];
  if (!from || !to || [...from, ...to].some(({ key }) => key === null) || from.some(({ key }) => !to.some((entry) => entry.key === key))) return null;
  const parts = to.map(({ key, property }): ChangedPart[] | null => {
    const [at, old] = [joined(place, key!), from.find((entry) => entry.key === key)];
    const value = valueOf(property as PayloadProperty);
    return old === undefined ? [{ place: at, before: null, after: value }] : changedParts(valueOf(old.property as PayloadProperty), value, judge, at);
  });
  return parts.includes(null) ? null : parts.flatMap((part) => part!);
}

/**
 * Judges a value that the caller of a function hands it, when that function only
 * prepares the test and sends the value as a field: the rules are those of the request
 * itself. Undefined when the value does anything else.
 */
function handedOverProblem(b: ts.CallExpression, a: ts.CallExpression, at: number, judge: Judge): string | null | undefined {
  const { old, now, allowed } = judge;
  const placesOf = (call: ts.CallExpression, side: SpecSide): ReturnType<typeof handedTo> => handedTo(call, at, side, (node) => judge.isSetup(side, node));
  const [was, is] = [placesOf(b, old), placesOf(a, now)];
  const known = (places: NonNullable<typeof is>): string => places.map(({ from, call, field, is_spread: isSpread }) => JSON.stringify([from, call.method, call.path, field, isSpread])).sort().join();
  if (!was || !is || is.length === 0 || known(was) !== known(is)) return undefined;
  const parts = changedParts(b.arguments[at], a.arguments[at], judge);
  if (parts === null || parts.length === 0) return undefined;
  const callee = shortCode(tokenText(a.expression, now.facts.sf));
  /** What an earlier fix was allowed to hand to the same function at the same place. */
  const earlier: ts.Expression[] = [];
  if (allowed !== null) walk(allowed.facts.sf, (node) => {
    if (ts.isCallExpression(node) && node.arguments[at] && localFunctionOf(node, allowed.facts) !== null && tokenText(node.expression, allowed.facts.sf) === tokenText(a.expression, now.facts.sf)) earlier.push(node.arguments[at]);
  });
  const partAt = (root: ts.Expression, place: string, facts: SpecFacts): ts.Expression | null => place.split('.').filter(Boolean).reduce<ts.Expression | null>((value, key) => {
    const found = value && literalOf(value, facts) && payloadProperties(literalOf(value, facts)!)?.find((entry) => entry.key === key)?.property;
    return found && !ts.isSpreadAssignment(found) ? valueOf(found) : null;
  }, root);
  for (const { place, before, after } of parts) {
    const reached = is.filter(({ from }) => from === '' || place === from || place.startsWith(`${from}.`)).map((entry) => ({ ...entry, field: joined(entry.field, entry.from === '' ? place : place.slice(entry.from.length + 1)) }));
    // A new part of what is spread has a value already, and one that reaches no field may mean anything.
    if (reached.length === 0 || reached.some(({ field, is_spread: isSpread }) => field === '' || (before === null && isSpread))) return undefined;
    for (const { call, field } of reached) {
      const said = `what ${callee} gets for ${field} changed`;
      const refusal = refusalOf(call, judge);
      if (refusal === null) return `${said}: the application did not refuse ${call.method} ${call.path}`;
      const isRepaired = (): boolean => earlier.some((root) => {
        const value = partAt(root, place, allowed!.facts);
        return value !== null && tokenText(value, allowed!.facts.sf) === tokenText(after, now.facts.sf);
      });
      const reason = setupFieldProblem({ call, field, before, after }, refusal(isRepaired), judge);
      if (reason !== null) return `${said}: ${reason}`;
    }
  }
  return null;
}

/** Judges a name that reads the same field at another place of the same answer. */
function movedReadOf(b: ts.Identifier, a: ts.Identifier, judge: Judge): string | null | undefined {
  const { old, now, testCase, contract, trace, moving } = judge;
  if (b.text !== a.text || moving.has(a)) return undefined;
  moving.add(a);
  try {
    return movedNameProblem({
      before: b, after: a, old, now, isSetup: judge.isSetup, testCase, contract, trace,
      isSame: (from, to) => difference(from, to, optionsFor(judge, {})) === null,
    });
  } finally {
    moving.delete(a);
  }
}

const optionsFor = (judge: Judge, more: Partial<CompareOptions>): CompareOptions => ({
  old: judge.old.facts, now: judge.now.facts, narrow: false, drift: judge.drift, steps: judge.steps,
  payloadOf: (b, a) => payloadJudgeOf(b, a, judge), movedRead: (b, a) => movedReadOf(b, a, judge),
  addedBody: (b, a) => addedBodyProblem(b, a, judge), handedOver: (b, a, at) => handedOverProblem(b, a, at, judge), ...more,
});
/** Where a piece has to stay what it was, whatever a document or an answer says. */
const STRICT: Partial<CompareOptions> = { payloadOf: undefined, movedRead: undefined, addedBody: undefined, handedOver: undefined };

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

  // What a check expects is never the news of a document, also not through a value that the test sends.
  const strict = optionsFor(judge, STRICT);
  if (b.arguments.length !== a.arguments.length) return 'the expected value or the options of the matcher changed';
  for (const [i, arg] of b.arguments.entries()) {
    const reason = difference(arg, a.arguments[i], strict);
    if (reason) return `the expected value or the options of the matcher changed: ${reason}`;
  }
  const [subject, ...label] = was.expectCall.arguments;
  const [newSubject, ...newLabel] = is.expectCall.arguments;
  let note: string | null = null;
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
    const moved = reason === null ? null : setupPathVerdict({
      before: subject, after: newSubject, old: judge.old.facts, now: judge.now.facts, isSame: (from, to) => difference(from, to, optionsFor(judge, {})) === null,
      matcher: was.matcher, modifiers: from, expected: [...a.arguments], ids: idsIn(b), isBeforeStimulus: before.phases.every((phase) => phase === 'before'),
      testCase: judge.testCase, contract: judge.contract, trace: judge.trace,
    });
    if (reason !== null && moved?.problem !== null) return moved?.problem ?? reason;
    note = moved?.note ?? null;
  } else if (subject || newSubject) return 'it checks something else';
  const place = placeDifference(before, after);
  if (place === null && note !== null) judge.notes.add(note);
  return place;
}

function argumentsDifference(b: SpecCall, a: SpecCall, judge: Judge, narrow = false, isPayload = true): string | null {
  const [from, to] = [b.arguments ?? [], a.arguments ?? []];
  const sent: Partial<CompareOptions> = isPayload ? { payload: payloadJudgeOf(b, a, judge) ?? undefined } : STRICT;
  if (from.length !== to.length) {
    const word = isPayload && to.length === from.length + 1 ? addedBodyProblem(b, a, judge) : undefined;
    if (word !== null) return `its arguments changed${word === undefined ? '' : `: ${word}`}`;
  }
  for (const [i, arg] of from.entries()) {
    // What a function of the file does is compared event by event; here only its name counts.
    const [was, is] = [unwrapped(arg), unwrapped(to[i])];
    if (ts.isIdentifier(was) && ts.isIdentifier(is) && was.text === is.text && judge.old.acting.has(was.text) && judge.now.acting.has(is.text)) continue;
    const reason = difference(arg, to[i], optionsFor(judge, { narrow, ...sent }));
    // A function that checks something may still only send this value: then its checks are compared where they stand.
    const word = reason !== null && ts.isCallExpression(b) && ts.isCallExpression(a) ? handedOverProblem(b, a, i, judge) : undefined;
    if (reason !== null && word !== null) return `its arguments changed: ${word ?? reason}`;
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
  // Of what is sent, only a value that a document refuses may become one that it allows.
  const reason = b.type === 'action' ? inputDifference(from, to, judge)
    : b.type === 'request' ? requestDifference(from, to, judge)
    : argumentsDifference(from, to, judge, b.type !== 'helper', b.type !== 'helper');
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

type Alignment = { problems: string[]; /** Each event of the draft with what became of it, up to the first problem. */ pairs: Array<readonly [SpecEvent, SpecEvent]> };

/** Every old event has to come again, in the old order. New ones may stand between them. */
function alignEvents(judge: Judge): Alignment {
  const { old, now } = judge;
  const words = new Map([...old.events.map((event) => [event, old] as const), ...now.events.map((event) => [event, now] as const)].map(([event, side]) => [event, tokenText(event.node, side.facts.sf)]));
  const align = (isWanted: (event: SpecEvent, candidate: SpecEvent) => boolean): Alignment => {
    const pairs: Array<readonly [SpecEvent, SpecEvent]> = [];
    let next = 0;
    for (const event of old.events) {
      const fits = (candidate: SpecEvent, i: number): boolean => i >= next && eventDifference(event, candidate, judge) === null;
      const wanted = now.events.findIndex((candidate, i) => isWanted(event, candidate) && fits(candidate, i));
      const found = wanted >= 0 ? wanted : now.events.findIndex(fits);
      if (found >= 0) {
        pairs.push([event, now.events[found]]);
        next = found + 1;
        continue;
      }
      // The best explanation is what became of the same check, or of the next one of its kind.
      const ids = new Set(idsIn(event.node));
      const nextAlike = now.events.find((candidate, i) => i >= next && candidate.type === event.type);
      const alike = now.events.filter((candidate) => candidate.type === event.type && (ids.size > 0 ? idsIn(candidate.node).some((id) => ids.has(id)) : candidate === nextAlike));
      const reasons = alike.map((candidate) => eventDifference(event, candidate, judge)).filter((reason): reason is string => reason !== null);
      return { pairs, problems: [`${WHAT[event.type]}: ${shortCode(words.get(event)!)}${reasons.length > 0 ? ` (${reasons[0]})` : alike.length > 0 ? ' (it runs in another order now)' : ''}`] };
    }
    return { pairs, problems: addedActionProblems(judge, new Set(pairs.map(([, event]) => event))) };
  };
  // An action may get another locator, so an added one can pass for the next old one. The one with the same words is the better match.
  const byWords = align((event, candidate) => words.get(event) === words.get(candidate));
  if (byWords.problems.length === 0) return byWords;
  const byOrder = align(() => false);
  return byOrder.problems.length === 0 ? byOrder : byWords;
}

/** The checks of an outcome, each with its item ids, modifiers and matcher. A fix can add none, not even a copy. */
function oracleOf({ events }: SpecSide, testCase: TestCase): string[] {
  const outcomes = new Set(collectCaseItems(testCase).filter((item) => item.kind === 'expectation').map((item) => item.id));
  return events.flatMap(({ type, node }) => {
    const ids = type === 'assertion' ? idsIn(node).filter((id) => outcomes.has(id)) : [];
    const root = ids.length > 0 ? rootExpectFromExpression(node as ts.CallExpression) : null;
    return root ? [`${ids.join(', ')} ${[...modifiersOf(node as ts.CallExpression), root.matcher].join('.')}`] : ids;
  });
}

function oracleProblems(judge: Judge): string[] {
  const [was, is] = [oracleOf(judge.old, judge.testCase), oracleOf(judge.now, judge.testCase)];
  const at = is.findIndex((entry, i) => entry !== was[i]);
  if (at < 0 && was.length === is.length) return [];
  return [`the checks of an outcome are not the same ones in the same order: ${at < 0 ? `${was[is.length]} is gone` : `${is[at]} stands where ${was[at] ?? 'nothing'} stood`}`];
}

/**
 * A locator under a name that both a check and an action use. Whoever changes it to
 * reach the control also changes what is checked, and nobody could say which of the two
 * was meant. Each of them can get a locator of its own instead, which is judged alone.
 */
function sharedLocatorProblems(judge: Judge): string[] {
  const { old, now } = judge;
  /** The names of locators that a piece uses, also those that stand behind another name. */
  const locatorsIn = (nodes: readonly ts.Node[]): Set<string> => {
    const found = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isIdentifier(node) && isReference(node) && !found.has(node.text) && locatorChain(node, now.facts).segments.length > 0) {
        found.add(node.text);
        valuesOf(node, now.facts).forEach(visit);
      }
      ts.forEachChild(node, visit);
    };
    nodes.forEach(visit);
    return found;
  };
  const checked = locatorsIn(now.events.filter((event) => event.type === 'assertion' || event.type === 'helper').map((event) => event.node));
  const acted = locatorsIn(now.events.filter((event) => event.type !== 'assertion' && event.type !== 'helper').map((event) => event.node));
  return [...checked].filter((name) => {
    const [from, to] = [old.facts.feeds.get(name), now.facts.feeds.get(name) ?? []];
    return acted.has(name) && from !== undefined && (from.length !== to.length || !from.every((feed, i) => difference(feed, to[i], optionsFor(judge, STRICT)) === null));
  }).map((name) => `the locator ${name} is used by a check and by an action, so it stays: give the action a locator of its own`);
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
  for (const { node, changes_parameter: changesParameter } of facts.mutations) if (changesParameter) out.push(text(node));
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

/** Names the draft used without a meaning and the fix imports. The calls behind them are no new ones, so both sides are read with these names. */
function foundNames(before: ts.SourceFile, after: ts.SourceFile): Set<string> {
  const [known, { feeds }] = [importOrigins(before), specFacts(before)];
  const used = new Set<string>();
  walk(before, (node) => {
    if (ts.isIdentifier(node) && isReference(node)) used.add(node.text);
  });
  return new Set([...importOrigins(after)].flatMap(([name, { specifier }]) => (specifier.startsWith('./') && used.has(name) && !known.has(name) && !feeds.has(name) ? [name] : [])));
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
  const { beforeSource, afterSource, originalSource } = input;
  const [broken] = parseErrors(afterSource);
  if (broken !== undefined) return { ok: false, problems: [`the fixed spec does not parse: ${broken}`] };
  const notes = new Set<string>();
  const problems = [beforeSource, ...(originalSource === undefined || originalSource === beforeSource ? [] : [originalSource])].flatMap((from) => problemsSince(input, from, notes));
  // A note belongs to a fix that stays.
  return { ok: problems.length === 0, problems: [...new Set(problems)], ...(problems.length === 0 && notes.size > 0 ? { driftNotes: [...notes] } : {}) };
}

function judgeOf(input: DraftFixInput, before: ts.SourceFile, after: ts.SourceFile, helpers: ReadonlySet<string>, notes: Set<string>): Judge {
  const found = foundNames(before, after);
  const { testCase, beforeSource } = input;
  const setups = new Map<SpecSide, (call: ts.CallExpression) => boolean>();
  const isSetup: Judge['isSetup'] = (side, call) => {
    const known = setups.get(side) ?? setupCallsOf(side, testCase);
    setups.set(side, known);
    return known(call);
  };
  return {
    old: sideOf(before, helpers, found), now: sideOf(after, helpers, found), testCase, drift: input.drift ?? [],
    contract: input.contractSlice ?? null, trace: input.diagnosticTrace ?? null, steps: { left: MAX_COMPARE_STEPS }, notes,
    allowed: before.text === beforeSource ? null : sideOf(parse(beforeSource), helpers), isSetup, moving: new Set(), shared: new Map(),
  };
}

/** What became of each event of a draft in a fix that the guard allows; null for every other fix. */
export function fixedEvents(input: DraftFixInput): { old: SpecSide; now: SpecSide; pairs: Alignment['pairs'] } | null {
  if (!checkDraftFix(input).ok) return null;
  const before = parse(input.beforeSource);
  const judge = judgeOf(input, before, parse(input.afterSource), assertingNames(before), new Set());
  return { old: judge.old, now: judge.now, pairs: alignEvents(judge).pairs };
}

/** What is wrong with the fixed text, compared with one earlier text of the draft. */
function problemsSince(input: DraftFixInput, beforeSource: string, notes: Set<string>): string[] {
  const { afterSource, testCase } = input;
  const before = parse(beforeSource);
  const after = parse(afterSource);
  if (tokenText(before, before) === tokenText(after, after)) return ['the fix changes nothing but comments or formatting'];

  const problems: string[] = [];
  if (JSON.stringify(parseSpecHeader(beforeSource)) !== JSON.stringify(parseSpecHeader(afterSource))) problems.push('the spec header was changed');
  const lost = missingFrom(itemIds(beforeSource), itemIds(afterSource));
  if (lost.length > 0) problems.push(`check item ids were removed: ${lost.join(', ')}`);

  const helpers = assertingNames(before);
  const judge = judgeOf(input, before, after, helpers, notes);
  problems.push(...alignEvents(judge).problems, ...oracleProblems(judge), ...sharedLocatorProblems(judge));
  for (const entry of missingFrom(testMachinery(after, helpers), testMachinery(before, helpers))) problems.push(`the meaning of expect or test was changed: ${shortCode(entry)}`);
  for (const entry of new Set(missingFrom(weakeners(after), weakeners(before)))) problems.push(`the fix adds or changes something that can hide a failure: ${shortCode(entry)}`);
  problems.push(...importProblems(input, before, after));
  const values = lostInputValues(testCase, before, after);
  if (values.length > 0) problems.push(`input values of the case are gone: ${values.join(', ')}`);
  problems.push(...stimulusProblems(input, judge));
  return problems;
}
