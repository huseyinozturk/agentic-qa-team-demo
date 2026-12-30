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
// case does not state the designed one. A matcher that Playwright does not have becomes
// the one that a closed table gives for it (`matcherReplacement`), and no other.
//
// What the page looks like comes from the atlas, which saw it before any run
// (page-facts.ts). A dialog, a landmark or a name that only the failed page shows may be
// the defect itself, so it opens no way.
//
// Two more changes need a proof that is not the word of the model. A value that a
// request sends may change where a document refuses the old one and allows the new one
// (doc-bound.ts). A check of the setup, or a name that holds a part of an answer, may
// read another place of it when the recorded answer shows it (setup-path.ts). Both are
// for the way to the event only, and a call that only prepares the test (setup-call.ts)
// may get more than the event: a field, a body or a value that the application asked
// for, also where a caller hands the value to a function that only sends it there
// (setup-argument.ts). When the documents alone show the slip, three of these changes
// need less of the refusal: a field of an earlier call that a later one was refused over,
// the letter case of a listed value, and the documented key for an unknown one
// (docs/adr/stage5-round2-spa-chained-setup-and-overlays.md, EXP-R2-02).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { parseSpecHeader } from '../../../runner/src/webflows.ts';
import type { TargetProfile } from '../../profile.ts';
import type { AutomationDriftFinding, TestCase } from '../../schemas.ts';
import { assertingNames, missingFrom, parse, rootName, shortCode, testHandles, testMachinery, walk } from '../audit-rework.ts';
import { locatorPolicy } from '../locator-policy.ts';
import { callbackCall, isExpressionAwaitedOrReturned, isPromiseCombinator, lacksMatcher, matcherReplacement, memberOf, propertyKey, rootExpectFromExpression, testRootsOf, unwrapped, type MatcherReplacement } from '../mapping-ast.ts';
import { collectCaseItems, ITEM_ID_RE } from '../mapping.ts';
import { analyzeSpecText, itemIds, parseErrors, tokenText } from '../repair.ts';
import { readRegularFile } from '../safe-fs.ts';
import { stimulusFindingText } from '../stimulus-gate.ts';
import { actionRepairProblem, constantText, formTargetProblem, isSameSegment, type ActionRepair } from './action-repair.ts';
import { mentionsDialog, statesControlName, statesName } from './case-facts.ts';
import type { FailureZone } from './classify.ts';
import { documentedBodyFields, type ContractSlice } from './contract-slice.ts';
import type { DiagnosticCall, DiagnosticTrace } from './diagnostic-recorder.ts';
import { isDocumentedAddition, isDocumentedKey, isDocumentedSpelling, isDocumentedValid, keepsRule, namesField, namesStem, namesStemInSetup, payloadChangeProblem, plainBodyFields, plainField, refusalsOf, refusedFields, rulesOfField, setupChangeProblem, type SentValue, type SetupRefusal } from './doc-bound.ts';
import { confirmsDrift, DIALOG_ROLES, hasDialog, hasLandmark, LANDMARK_ROLES, spansScopes, testIdSpansScopes, viewsOfCase, visibleTwinScopes, type PageFacts } from './page-facts.ts';
import { actorSwapProblem, signInOf, type AreaRules, type SetupActorInput } from './setup-actor.ts';
import { handedTo, isSentBySetupAlone, joined, localFunctionOf } from './setup-argument.ts';
import { directReachableCalls, reachableFrom, runsBefore, setupAnswerLimit, setupCallsOf, sourceOf, transitiveCallsOf } from './setup-call.ts';
import { movedNameProblem, setupPathVerdict } from './setup-path.ts';
import { addressOf, bodyOf, constantOf, httpCallOf, httpCallsIn, isMadeUp, literalOf, payloadFields, piecesOf, recordedCallsOf, sendsNoBody, type Constant, type SpecHttpCall } from './spec-calls.ts';
import { difference, folded, isFixture, isReference, isWordForWord, knownText, locatorChain, MAX_COMPARE_STEPS, optionsOf, payloadProperties, specFacts, targetProblem, valuesOf, type CompareOptions, type KnownText, type LocatorChain, type PayloadJudge, type PayloadProperty, type Segment, type SpecFacts } from './spec-compare.ts';
import { ACTION_METHODS, HTTP_METHODS, importOrigins, sideOf, stimulusSteps, type SpecCall, type SpecEvent, type SpecSide } from './spec-events.ts';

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
  /** What the atlas recorded for the pages of the case. A fix cannot claim drift itself, and neither can the page a run ended on. */
  drift?: ReadonlyArray<Pick<AutomationDriftFinding, 'role' | 'designed' | 'observed'>>;
  /** The pages of the case as the atlas saw them before any run (`pagesOfCase`). Without them no page is known, and what needs one is refused. */
  pages?: readonly PageFacts[];
  /** The one change that this failure allows, when it names its cause so exactly. */
  repair?: ActionRepair;
  /** What the documents of the customer say about the endpoints of the case. Without it no value that a request sends may change. */
  contractSlice?: ContractSlice | null;
  /** What the application answered to the text before this fix. Without it no check may read another place of an answer. */
  diagnosticTrace?: DiagnosticTrace | null;
  /** The rules of the area. Without them no setup may sign in another actor (setup-actor.ts). */
  rules?: AreaRules;
  /** Where the failure lies, as `classifyFailure` says. Only one on the way to the event lets a setup sign in another actor. */
  zone?: FailureZone;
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

/** Matchers that only ask whether something is there. Every other one reads the element, and then it matters which of several it is. */
const PRESENCE_MATCHERS: ReadonlySet<string> = new Set(['toBeAttached', 'toBeVisible']);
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
  pages: readonly PageFacts[];
  repair: ActionRepair | null;
  /** Whether the project refuses a locator that picks an element by its place. */
  forbidsPicks: boolean;
  /** Whether the draft calls a matcher that nobody gives it. */
  lacksMatcher: (matcher: string) => boolean;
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
  /** The fields that this fix adds to a setup call for the sake of a later one. */
  chained: Set<string>;
  /** What says whether a setup may sign in another actor. Null without a profile or rules, and then none may. */
  actors: SetupActorInput | null;
  /** The answers of `signInProblem`, which one comparison asks for many times. */
  swaps: Map<ts.Node, Map<ts.Node, string | null | undefined>>;
};

const idsIn = (node: ts.Node): string[] => {
  const ids: string[] = [];
  walk(node, (n) => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) ids.push(...[...n.text.matchAll(ITEM_ID_RE)].map((match) => match[1]));
  });
  return ids;
};

const literalsOf = (nodes: readonly ts.Node[]): string[] => {
  const out: string[] = [];
  for (const root of nodes) walk(root, (node) => {
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) out.push(node.text);
  });
  return out;
};

const valueOf = (property: PayloadProperty): ts.Expression => (ts.isPropertyAssignment(property) ? property.initializer : property.name);

/** What the application said about a setup call that it refused, for the value that a fix sends now. */
type RefusalOf = (repaired: (field: string) => boolean) => CallRefusal;
type CallRefusal = SetupRefusal & {
  /** Whether the trace shows the refusal. Else only an earlier fix speaks for the change. */
  is_recorded: boolean;
  /** Whether the call of the spec itself was refused, and not one that a page sent to the same address. */
  is_own: (field: string) => boolean;
  /** Whether that refusal says a field by a name that is no common word. */
  names_exactly: (field: string) => boolean;
};
const isInputRefusal = ({ status }: DiagnosticCall): boolean => status === 400 || status === 422;
/** A page asks the same endpoints on its own, and what it was told says nothing about a request of the spec. */
const isOfSpec = ({ client }: DiagnosticCall): boolean => client !== 'browser';

/** Keep error-code stem matching symmetric with case prose: stem-only matches check all case texts; full-phrase matches with a code stem check setup texts and any 400/422/statusless refusal case. */
function stemAllowedForCase(testCase: TestCase): (plain: string, stem: readonly string[], isStemOnly: boolean) => boolean {
  const { statuses, is_about_one: isAboutOne } = refusalsOf(testCase);
  const isInputRefusalCase = isAboutOne && (statuses.size === 0 || statuses.has(400) || statuses.has(422));
  return (_plain, stem, isStemOnly) => {
    if (isStemOnly) return !namesStem(testCase, stem);
    if (namesStemInSetup(testCase, stem)) return false;
    return !(isInputRefusalCase && namesStem(testCase, stem));
  };
}

/**
 * Whether the application refused a setup call, and which fields it named. An earlier
 * fix that was allowed counts as well: its call works now, so the trace no longer
 * shows the refusal. Null without one, and then nothing but the documents decides.
 */
function refusalOf(call: SpecHttpCall, { old, now, testCase, contract, trace, allowed, isSetup }: Judge): RefusalOf | null {
  const answers = trace === null ? [] : recordedCallsOf(trace.calls, call);
  const same = (side: SpecSide): SpecHttpCall[] => httpCallsIn(side.facts.sf, side.facts).filter((other) => other.method === call.method && other.path === call.path);
  // Bound setup refusals to the AST setup calls so a later browser XHR or support-helper stimulus 4xx is never attributed to a 2xx setup call.
  const limit = setupAnswerLimit(now, same(now), (node) => isSetup(now, node));
  const refusals = (limit === null ? answers : answers.slice(0, limit)).filter(isInputRefusal);
  if (refusals.length === 0 && (allowed === null || !same(allowed).some((other) => isSetup(allowed, other.node)))) return null;
  const documented = documentedBodyFields(contract, call.method, call.path);
  const sent = same(old).flatMap((other) => payloadFields(other, old.facts));
  const allowStem = stemAllowedForCase(testCase);
  const read = (answer: DiagnosticCall): ReturnType<typeof refusedFields> => refusedFields(answer, documented, new Set(sent.map(({ field }) => field)), allowStem);
  const said = refusals.map(read);
  const own = answers.filter(isOfSpec).slice(0, limit ?? undefined).filter(isInputRefusal);
  const exact = new Set(own.flatMap((answer) => [...read(answer).exact].map(plainField)));
  /** One value that breaks its own rule explains the refusal, so the fields beside it stay what they are. */
  const isExplained = (fields: ReadonlySet<string>): boolean => sent.some(({ field, value }) => fields.has(field) && breaksRule(contract, call, field, constantOf(value, old.facts)));
  const together = said.filter((entry) => !isExplained(entry.together));
  return (repaired) => ({
    names: (field) => said.some(({ named }) => named.has(field)) || repaired(field),
    shares: (field) => together.some((entry) => entry.together.has(field)) || repaired(field),
    is_recorded: refusals.length > 0,
    is_own: (field) => own.length > 0 || repaired(field),
    names_exactly: (field) => exact.has(plainField(field)) || repaired(field),
  });
}

/** One change of what a setup call sends, with the pieces of the spec it is made of. */
type FieldChange = {
  call: SpecHttpCall;
  field: string;
  renamed_from?: string | null;
  before: ts.Expression | null;
  after: ts.Expression;
  is_new_body?: boolean;
  /** For a new name: whether it is the one key of the body of this very request that this fix renames, or one of several that the refusal says. */
  is_own_key?: boolean;
};

/**
 * Whether a change only corrects what the documents spell in another way: the letter
 * case of a listed value, or a key that no document knows. What is sent stays the same,
 * so it does not matter that the case speaks of the field.
 */
function isRespelled({ call, field, renamed_from: oldName = null, before, after, is_own_key: isOwnKey = false }: FieldChange, values: { before: SentValue; after: SentValue }, refusal: CallRefusal, judge: Judge): boolean {
  const { old, now, testCase, contract } = judge;
  if (before === null || !refusal.is_own(field)) return false;
  if (oldName === null) {
    return isDocumentedSpelling(contract, call, field, values.before.constant, values.after.constant, testCase)
      && isSentBySetupAlone(after, now, (node) => judge.isSetup(now, node));
  }
  const [was, is] = [values.before, values.after];
  const isSameValue = was.constant !== undefined || is.constant !== undefined ? was.constant === is.constant
    : tokenText(before, old.facts.sf) === tokenText(after, now.facts.sf) && was.pieces !== null && is.pieces !== null && was.pieces.join('\0') === is.pieces.join('\0')
      && difference(before, after, optionsFor(judge, STRICT)) === null;
  return isOwnKey && isSameValue && isDocumentedKey(contract, call, oldName, field, is, refusal.names_exactly(field), testCase);
}

/** Judges one change of what a refused setup call sends; null when it may stay. */
function setupFieldProblem(wanted: FieldChange, refusal: CallRefusal, judge: Judge): string | null {
  const { call, field, renamed_from: oldName = null, before, after, is_new_body: isNewBody } = wanted;
  const { old, now, testCase, contract, notes, shared } = judge;
  const sentValue = (value: ts.Expression, { facts }: SpecSide): SentValue => ({ constant: constantOf(value, facts), pieces: piecesOf(value, facts), is_plain: isMadeUp(value, facts) });
  const change = { field, renamed_from: oldName, before: before && sentValue(before, old), after: sentValue(after, now), is_new_body: isNewBody };
  const isSlip = change.before !== null && isRespelled(wanted, { before: change.before, after: change.after }, refusal, judge);
  const reason = isSlip ? null : setupChangeProblem(contract, call, change, refusal, testCase);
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

/** The object that a request sends as its body, where the spec writes it down. */
const bodyLiteral = (call: SpecHttpCall, facts: SpecFacts): ts.ObjectLiteralExpression | null => {
  const body = bodyOf(call, facts);
  return body === null ? null : literalOf(body.value, facts);
};

const MAX_CHAINED_FIELDS = 3;

/**
 * Which fields an accepted setup call may still lack, by what the application said about
 * a later one: `POST /records` was fine, and handing in the record of its answer was
 * refused over a field that only `POST /records` documents. Null without such a refusal.
 *
 * The one tie between the two is the answer that the later call uses. What it says
 * about its own fields is no news about the earlier call, and neither is a common word
 * of a message, nor a refusal over a right, a state or a record that is not there.
 */
function chainedRefusalOf(was: SpecHttpCall, call: SpecHttpCall, { now, old, allowed, testCase, contract, trace, isSetup }: Judge): ((field: string) => SpecHttpCall | null) | null {
  if (trace === null) return null;
  const { facts } = now;
  const calls = httpCallsIn(facts.sf, facts);
  const isSame = (a: SpecHttpCall, b: SpecHttpCall): boolean => a.method === b.method && a.path === b.path;
  /** The text that the trace is about. A call that the fix adds has no answer in it, and a link fabricated by the fix never held in that run. */
  const ran = allowed ?? old;
  const ranCalls = httpCallsIn(ran.facts.sf, ran.facts);
  const sameSetup = (side: SpecSide, sideCalls: readonly SpecHttpCall[], about: SpecHttpCall): SpecHttpCall[] =>
    sideCalls.filter((other) => isSame(other, about) && isSetup(side, other.node));
  const feedsOf = (side: SpecSide, sideCalls: readonly SpecHttpCall[], target: SpecHttpCall): SpecHttpCall[] | null => {
    const body = bodyOf(target, side.facts);
    const parts = [...target.node.arguments.filter((arg) => addressOf(arg, side.facts) !== null), ...(body === null ? [] : [body.value])].map((part) => sourceOf(part, side.facts));
    return parts.some(({ open }) => open) ? null : sideCalls.filter(({ node }) => parts.some((part) => part.calls.has(node)));
  };
  const answersOf = (about: SpecHttpCall): DiagnosticCall[] => {
    if (sameSetup(ran, ranCalls, about).length === 0) return [];
    const limits = [[ran, ranCalls] as const, [now, calls] as const].flatMap(([side, sent]) => setupAnswerLimit(side, sent.filter((other) => isSame(other, about)), (node) => isSetup(side, node)) ?? []);
    return recordedCallsOf(trace.calls, about).filter(isOfSpec).slice(0, limits.length === 0 ? undefined : Math.min(...limits));
  };
  const nowEarliers = sameSetup(now, calls, call);
  const ranEarliers = sameSetup(ran, ranCalls, call);
  const earlierIndex = nowEarliers.findIndex((other) => other.node === call.node);
  const ranEarlier = allowed === null ? (isSetup(ran, was.node) ? was : undefined) : (nowEarliers.length === ranEarliers.length && earlierIndex >= 0 ? ranEarliers[earlierIndex] : undefined);
  const made = answersOf(call);
  if (!ranEarlier || !isSetup(now, call.node) || made.length === 0 || !made.every(({ status }) => status !== null && status >= 200 && status < 300)) return null;
  const refused = calls.flatMap((later) => {
    if (isSame(later, call) || !isSetup(now, later.node) || !runsBefore(call.node, later.node, now)) return [];
    const nowLaters = sameSetup(now, calls, later);
    const ranLaters = sameSetup(ran, ranCalls, later);
    const laterIndex = nowLaters.findIndex((other) => other.node === later.node);
    const ranLater = nowLaters.length === ranLaters.length && laterIndex >= 0 ? ranLaters[laterIndex] : undefined;
    if (!ranLater || !runsBefore(ranEarlier.node, ranLater.node, ran)) return [];
    const answers = answersOf(later);
    if (answers.length === 0 || !answers.every(isInputRefusal) || !made.every(({ index }) => index < answers[0].index)) return [];
    const feeding = feedsOf(now, calls, later);
    const ranFeeding = feedsOf(ran, ranCalls, ranLater);
    if (!feeding || !ranFeeding || !feeding.some(({ node }) => node === call.node) || !ranFeeding.some(({ node }) => node === ranEarlier.node)) return [];
    const [own, others] = [plainBodyFields(contract, later), plainBodyFields(contract, call)];
    const sent = new Set(ranCalls.filter((other) => isSame(other, later)).flatMap((other) => payloadFields(other, ran.facts)).map(({ field }) => field));
    const allowStem = stemAllowedForCase(testCase);
    const named = new Set(answers.flatMap((answer) => [...refusedFields(answer, new Set([...own, ...others]), sent, allowStem).exact].map(plainField)));
    return [{ later, feeding, ranFeeding, own, named }];
  });
  if (refused.length === 0) return null;
  // Of two calls that both could take the field nobody could say which one lacks it.
  return (field) => refused.find(({ feeding, ranFeeding, own, named }) => named.has(field) && !own.has(field)
    && feeding.filter((other) => plainBodyFields(contract, other).has(field)).length === 1
    && ranFeeding.filter((other) => plainBodyFields(contract, other).has(field)).length === 1)?.later ?? null;
}

/**
 * Whether a new field of a setup call that the application accepted may stay: a later
 * call of the setup was refused over it, and the fix does nothing else to this call.
 */
function isChainedAddition(was: SpecHttpCall, is: SpecHttpCall, field: string, property: PayloadProperty, isRepaired: boolean, judge: Judge): boolean {
  const { old, now, testCase, contract, allowed, chained, notes } = judge;
  if (!judge.isSetup(old, was.node) || !judge.isSetup(now, is.node)) return false;
  const value = valueOf(property);
  const literal = bodyLiteral(is, now.facts);
  const fields = literal && payloadProperties(literal);
  // What a spread gives cannot be told, so the field may have been sent already.
  if (!fields || property.parent !== literal || fields.some(({ key }) => key === null)) return false;
  if (!isDocumentedAddition(contract, is, field, { constant: constantOf(value, now.facts), pieces: piecesOf(value, now.facts), is_plain: isMadeUp(value, now.facts) }, testCase) || readsPage(value, now)) return false;
  // An earlier fix was allowed to send it, and since then the later call may have been accepted.
  if (isRepaired) return true;
  const refusedOver = chainedRefusalOf(was, is, judge)?.(plainField(field)) ?? null;
  if (refusedOver === null) return false;
  // Compared with an earlier text, another field may have changed in an earlier fix. The text before this fix is always compared, too.
  if (allowed === null) {
    const before = bodyLiteral(was, old.facts);
    const from = before && payloadProperties(before);
    const kept = fields.filter(({ key }) => from?.some((entry) => entry.key === key));
    const isKept = (entry: NonNullable<typeof from>[number], i: number): boolean => entry.key !== null && kept[i]?.key === entry.key
      && difference(valueOf(entry.property as PayloadProperty), valueOf(kept[i].property as PayloadProperty), optionsFor(judge, STRICT)) === null;
    if (!from || !from.every(isKept)) return false;
  }
  const key = `${is.node.pos} ${field}`;
  if (!chained.has(key) && chained.size >= MAX_CHAINED_FIELDS) return false;
  chained.add(key);
  notes.add(`${refusedOver.method} ${refusedOver.path} refused the setup over ${field}, which only ${is.method} ${is.path} documents, and no document says that the one needs it from the other`);
  return true;
}

const PAGE_FIXTURES: ReadonlySet<string> = new Set(['page', 'context', 'browser']);
const SAFE_FIXTURES: ReadonlySet<string> = new Set(['request', 'baseURL', 'browserName']);
const PAGE_TYPES: ReadonlySet<string> = new Set(['Page', 'BrowserContext', 'Browser', 'Frame', 'FrameLocator', 'Locator']);

/** Whether a node is only used to reach `.request` (e.g. `page.request.post(...)`). */
function isRequestAccess(node: ts.Node): boolean {
  let up: ts.Node = node;
  while (up.parent && ts.isParenthesizedExpression(up.parent)) up = up.parent;
  const member = up.parent && ts.isExpression(up.parent) ? memberOf(up.parent) : null;
  return member !== null && member.object === unwrapped(up as ts.Expression) && member.key === 'request';
}

/** Whether a parameter is the Playwright fixtures parameter (first arg) of a test/hook callback. */
function isFixtureParam(node: ts.Node, roots: ReadonlySet<string>): boolean {
  if (!ts.isParameter(node) || node.parent.parameters.indexOf(node) !== 0) return false;
  const call = callbackCall(node.parent);
  return call !== null && roots.has(rootName(call.expression) ?? '');
}

/** Whether a type annotation names a Playwright page, context, browser, frame or locator type. */
function isPageType(type: ts.TypeNode | undefined): boolean {
  if (!type) return false;
  let found = false;
  walk(type, (node) => {
    if (ts.isIdentifier(node) && PAGE_TYPES.has(node.text)) found = true;
  });
  return found;
}

/** Whether a value comes from a page. The answer of a request that a page sends for the spec is none of what the page shows. */
function readsPage(value: ts.Expression, { facts, roots }: SpecSide): boolean {
  let isRead = false;
  const bindingKey = (feed: ts.BindingElement): string | null => {
    const target = feed.propertyName ?? (ts.isIdentifier(feed.name) ? feed.name : null);
    return target === null ? null : propertyKey(target);
  };
  const isPageFeed = (feed: ts.Node): boolean => {
    if (ts.isBindingElement(feed)) {
      const key = bindingKey(feed);
      if (isFixture(feed)) return key === null || !SAFE_FIXTURES.has(key);
      const owner = ts.findAncestor(feed, (part) => ts.isParameter(part) || ts.isVariableDeclaration(part));
      if (owner && ts.isParameter(owner) && isFixtureParam(owner, roots)) return key === null || !SAFE_FIXTURES.has(key);
      if (owner && ts.isVariableDeclaration(owner) && owner.initializer) {
        const init = unwrapped(owner.initializer);
        if (ts.isIdentifier(init) && valuesOf(init, facts).some((outer) => isFixtureParam(outer, roots))) {
          return key === null || !SAFE_FIXTURES.has(key);
        }
      }
    }
    return ts.isParameter(feed) && isPageType(feed.type);
  };
  for (const part of reachableFrom(value, facts)) walk(part, (node) => {
    if (isRead) return;
    if (ts.isCallExpression(node) && locatorChain(node, facts).segments.length > 0) {
      isRead = true;
      return;
    }
    if (ts.isExpression(node)) {
      const member = memberOf(node);
      if (member && !SAFE_FIXTURES.has(member.key)) {
        const obj = unwrapped(member.object);
        if (ts.isIdentifier(obj) && valuesOf(obj, facts).some((feed) => isFixtureParam(feed, roots))) {
          isRead ||= !isRequestAccess(node);
          return;
        }
      }
    }
    if (!ts.isIdentifier(node) || !isReference(node)) return;
    if (PAGE_FIXTURES.has(node.text) || valuesOf(node, facts).some(isPageFeed)) {
      isRead ||= !isRequestAccess(node);
    }
  });
  return isRead;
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
  /** Whether this fix gives one key of the request another name, or the refusal says every new key. A fix that was compared with an earlier text is compared with the one before it, too. */
  const isOnlyRename = (refusal: CallRefusal): boolean => {
    const [gone, added] = [[sent, sends], [sends, sent]].map(([from, others]) => [...new Set(from.map(({ field }) => field))].filter((field) => !others.some((entry) => entry.field === field)));
    return gone.length <= 1 || added.every((field) => refusal.names_exactly(field));
  };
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
    const found = setupRoute();
    const refusal = found && found(repaired(valueOf(after)));
    if (before === null && fields.length === 1 && !refusal?.is_recorded && isChainedAddition(was, is, fields[0], after, repaired(valueOf(after))(fields[0]), judge)) return null;
    if (refusal === null) return problem ?? undefined;
    const said = before === null ? `${fields[0]} is new` : isRenamed ? `${names[0]} became ${fields[0]}` : `what ${fields[0]} sends in the setup changed`;
    if (fields.length !== 1 || names.length !== 1) return `${said}: it is sent in more than one place`;
    const [field, name] = [fields[0], names[0]];
    if (isRenamed && (sent.some((entry) => entry.field === field) || sends.some((entry) => entry.field === name))) return `${said}: a field of the draft changes places with another one`;
    if ((before === null || isRenamed) && spreads(after).some((spread) => spread.pos < after.pos)) return `${said}: it stands behind a spread and could take the place of what that one sends`;
    const isOwnKey = isRenamed && before!.parent === bodyLiteral(was, old.facts) && after.parent === bodyLiteral(is, now.facts) && (allowed !== null || isOnlyRename(refusal));
    const reason = setupFieldProblem({ call: is, field, renamed_from: isRenamed ? name : null, before: before && valueOf(before), after: valueOf(after), is_own_key: isOwnKey }, refusal, judge);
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

// ---------------------------------------------------------------- where a locator may look

/** A word for something that opens over the page, in a selector or a test id. */
const DIALOG_IN_NAME = /(?:^|[^a-z])(?:(?:alert)?dialog|modal|drawer|popup)(?![a-z])/i;

/** The dialog that a segment looks inside; null when it is none. The name is undefined when only a run would tell it. */
function dialogOf({ method, args }: Segment, facts: SpecFacts): { roles: string[]; name: string | null | undefined } | null {
  const text = constantText(args[0], facts);
  if (text === null) return null;
  if (method !== 'getByRole') return (method === 'locator' || method === 'getByTestId') && DIALOG_IN_NAME.test(text) ? { roles: [...DIALOG_ROLES], name: null } : null;
  if (!DIALOG_ROLES.has(text)) return null;
  const options = optionsOf(args[1]);
  const name = options?.get('name');
  return { roles: [text], name: options === null ? undefined : name === undefined ? null : constantText(name, facts) ?? undefined };
}

/**
 * Why a new scope may not be a dialog. A dialog that nobody expected can be what the
 * defect opened, and a test that looks inside it would then pass because of the defect.
 */
function dialogProblem(segment: Segment, { now, testCase, pages }: Judge): string | null {
  const dialog = dialogOf(segment, now.facts);
  if (dialog === null || mentionsDialog(testCase)) return null;
  const testId = segment.method === 'getByTestId' ? constantText(segment.args[0], now.facts) : null;
  const isRecorded = testId !== null
    ? pages.some((page) => page.testid_regions.some((region) => region.testid === testId) || (page.overlays !== 'discarded' && page.overlays.some(({ container }) => container?.testid === testId)))
    : dialog.name !== undefined && dialog.roles.some((role) => hasDialog(pages, role, dialog.name!));
  return isRecorded ? null : 'neither the case nor the page before the failure knows that dialog, so it may be open because of the failure';
}

const wordsOf = (texts: readonly string[]): Set<string> => new Set(texts.flatMap((text) => folded(text).split(/[^\p{L}\p{N}]+/u)).filter(Boolean));

/**
 * Why a check may not look inside a landmark whose name has a word of what it expects:
 * such a name could be chosen because of the answer. It may when the case names that part
 * of the page, the atlas saw it there under exactly this name, and the name holds no
 * value. A name that holds the expected text, or stands in it, is refused before this.
 */
function landmarkProblem({ method, args }: Segment, ids: readonly string[], expected: KnownText, { now, testCase, pages }: Judge): string | null {
  const role = method === 'getByRole' ? constantText(args[0], now.facts) : null;
  const given = role !== null && LANDMARK_ROLES.has(role) ? optionsOf(args[1])?.get('name') : undefined;
  if (role === null || given === undefined) return null;
  const { whole, parts, patterns } = knownText([given], now.facts);
  const wanted = [...expected.whole, ...expected.parts, ...expected.patterns.map(({ source }) => source)];
  const known = wordsOf(wanted);
  if (![...wordsOf([...whole, ...parts, ...patterns.map(({ source }) => source)])].some((word) => known.has(word))) return null;
  const name = constantText(given, now.facts);
  const says = `the ${role} ${name === null ? '' : `${JSON.stringify(name)} `}shares a word with what the check expects`;
  if (name === null) return `${says}, and only a run would tell its name`;
  if (/[\p{N}\p{Sc}]/u.test(name)) return `${says}, and its name holds a value`;
  if (wanted.map(folded).some((text) => text !== '' && (text.includes(folded(name)) || folded(name).includes(text)))) return `${says}, and one of the two is a part of the other`;
  if (!statesName(testCase, ids, name)) return `${says}, and the case does not name it`;
  return hasLandmark(pages, role, name) ? null : `${says}, and the atlas saw no such part of the page before the failure`;
}

/** Whether a segment only leaves out some of the elements found so far. */
const isPick = ({ method }: Segment): boolean => ['filter', 'first', 'last', 'nth'].includes(method);

/**
 * Why nobody can say whether a segment looks inside a dialog; null when its role, its test
 * id or its selector stands there to be read. A text can be read by a run alone, such as
 * the name that the test gave to its own record: no text opens a dialog. An action may find
 * a record by a test id that is made for it, as long as no known part of it means a dialog.
 */
function hiddenPlace(segment: Segment, facts: SpecFacts, isCheck: boolean): string | null {
  if (!['getByRole', 'getByTestId', 'locator'].includes(segment.method)) return null;
  const reason = targetProblem(segment, facts);
  if (reason === null || isCheck || segment.method === 'getByRole') return reason;
  const { whole, parts, patterns } = knownText(segment.args.slice(0, 1), facts);
  return [...whole, ...parts, ...patterns.map(({ source }) => source)].some((text) => DIALOG_IN_NAME.test(text)) ? reason : null;
}

/** Whether a locator starts at a page of the test itself. What a condition or a function hands over could be a locator that nobody sees. */
function startsAtPage({ root }: LocatorChain, facts: SpecFacts): boolean {
  const feeds = ts.isIdentifier(root) ? valuesOf(root, facts) : [];
  const isNewPage = (feed: ts.Node): boolean => {
    const value = ts.isExpression(feed) ? unwrapped(feed) : feed;
    const call = ts.isAwaitExpression(value) ? unwrapped(value.expression) : value;
    return ts.isCallExpression(call) && memberOf(call.expression)?.key === 'newPage';
  };
  const isPage = (feed: ts.Node): boolean => isFixture(feed) || (ts.isParameter(feed) && feed.type?.getText(facts.sf) === 'Page') || (feeds.length === 1 && isNewPage(feed));
  return feeds.length > 0 && feeds.every(isPage);
}

/**
 * Why a new scope or filter may not stand there, by what `own` says about each of its
 * parts. `locator('div').filter({ has: page.getByRole('dialog') })` looks inside a dialog
 * as `getByRole('dialog')` does, so every segment behind `has` is judged like a scope.
 */
function scopeProblem(segment: Segment, judge: Judge, own: (segment: Segment) => string | null, isCheck = true): string | null {
  const { facts } = judge.now;
  const reason = own(segment);
  if (reason !== null || (segment.method !== 'filter' && segment.method !== 'locator')) return reason;
  const options = optionsOf(segment.args[segment.method === 'filter' ? 0 : 1]);
  if (options === null) return `${segment.method}(...) has options that only a run would tell`;
  const has = options.get('has');
  if (has === undefined) return null;
  const chain = locatorChain(has, facts);
  if (chain.segments.length === 0 || !startsAtPage(chain, facts)) return `only a run would tell what ${segment.method}({ has }) looks for`;
  for (const part of chain.segments) {
    if (!isPick(part) && !/^getBy[A-Z]/.test(part.method) && part.method !== 'locator') return `${segment.method}({ has }) uses ${part.method}(...), and only a run would tell what that finds`;
    const problem = hiddenPlace(part, facts, isCheck) ?? scopeProblem(part, judge, own, isCheck);
    if (problem !== null) return problem;
  }
  return null;
}

/** Why an action may not look for its control there. It may leave a part of the page to the run, but no dialog. */
const actionScopeProblem = (segment: Segment, judge: Judge): string | null =>
  (mentionsDialog(judge.testCase) ? null : hiddenPlace(segment, judge.now.facts, false)) ?? scopeProblem(segment, judge, (part) => dialogProblem(part, judge), false);

const NO_PICKS = 'the locator policy of the project forbids to pick an element by its place';

/** Whether a segment could mean a control. What only a run would tell could mean every one, and so does a role without a name. */
function couldMean({ method, args: [first, second] }: Segment, facts: SpecFacts): (control: { role: string; name: string }) => boolean {
  const options = optionsOf(second);
  const [role, named] = method === 'getByRole' ? [constantText(first, facts), options?.get('name')] : [null, first];
  const text = constantText(named, facts);
  const isExact = options?.get('exact')?.kind === ts.SyntaxKind.TrueKeyword;
  const { whole, parts, patterns, names } = knownText(named === undefined ? [] : [named], facts);
  const pattern = patterns.length === 1 && whole.length + parts.length + names.size === 0 ? patterns[0] : /(?:)/;
  return (control) => {
    if (role !== null && role !== control.role) return false;
    if (text === null) return pattern.test(control.name);
    return isExact ? folded(control.name) === folded(text) : folded(control.name).includes(folded(text));
  };
}

/** Why the event of the case may not take the first of several controls: when they stand in different parts of the page, the first one may be another control. */
function firstControlProblem({ segments }: LocatorChain, { now: { facts }, pages }: Judge): string | null {
  const target = segments.findLast(({ method }) => /^getBy[A-Z]/.test(method));
  const testId = target?.method === 'getByTestId' ? constantText(target.args[0], facts) : null;
  const isSpread = target !== undefined && (testId === null ? spansScopes(pages, couldMean(target, facts)) : testIdSpansScopes(pages, testId));
  return isSpread ? 'first() picks one of several elements by its place, and the atlas saw that control in different parts of the page: a scope has to say which one is meant' : null;
}

/** Whether a call is the only correct way to write an assertion with a matcher that Playwright does not have. */
function replacedMatcher(b: ts.CallExpression, a: ts.CallExpression, judge: Judge): MatcherReplacement | null {
  const [was, is, wanted] = [rootExpectFromExpression(b), rootExpectFromExpression(a), matcherReplacement(b)];
  if (!was || !is || wanted === null || !judge.lacksMatcher(was.matcher)) return null;
  const isWanted = is.matcher === wanted.matcher && modifiersOf(a).join('.') === wanted.modifiers.join('.') && a.arguments.length === wanted.args.length
    && a.arguments.every((arg, i) => ts.isStringLiteralLike(unwrapped(arg)) && (unwrapped(arg) as ts.StringLiteralLike).text === wanted.args[i]);
  return isWanted ? wanted : null;
}

/** Whether an action only names the form control that it needs, because this fix or an earlier one may do that (`form-misuse`). */
function isRetargeted(b: ts.CallExpression, a: ts.CallExpression, judge: Judge): boolean {
  const { old, now, allowed, repair } = judge;
  const [from, to] = [memberOf(b.expression), memberOf(a.expression)];
  if (!from || !to || from.key !== to.key || !ACTION_METHODS.has(from.key) || b.arguments.length !== a.arguments.length) return false;
  const text = tokenText(to.object, now.facts.sf);
  const isAllowed = repair?.kind === 'form-misuse' || (allowed !== null && allowed.events.some((event) => event.type === 'action' && event.name === to.key && tokenText(memberOf(event.node.expression)!.object, allowed.facts.sf) === text));
  if (!isAllowed) return false;
  const [was, is] = [locatorChain(from.object, old.facts), locatorChain(to.object, now.facts)];
  return was.segments.length > 0 && is.segments.length > 0 && formTargetProblem(was, is, old.facts, now.facts) === null
    && b.arguments.every((arg, i) => difference(arg, a.arguments[i], optionsFor(judge, STRICT)) === null);
}

/**
 * Whether a call signs in another actor than before, and why it may not: null when it
 * may, undefined when that is not what differs. Only the setup of a test may do so, and
 * only with a session that stands alone (setup-actor.ts).
 */
function signInProblem(b: ts.Node, a: ts.Node, judge: Judge): string | null | undefined {
  const { old, now, allowed, actors, swaps } = judge;
  if (actors === null) return undefined;
  const known = swaps.get(b) ?? new Map<ts.Node, string | null | undefined>();
  swaps.set(b, known);
  if (known.has(a)) return known.get(a);
  const judged = (): string | null | undefined => {
    const [was, is] = [signInOf(b, old, actors), signInOf(a, now, actors)];
    if (!was || !is || was.at !== is.at || was.actor === is.actor || was.node.arguments.length !== is.node.arguments.length) return undefined;
    if (tokenText(was.node.expression, old.facts.sf) !== tokenText(is.node.expression, now.facts.sf)) return undefined;
    if (was.node.arguments.some((arg, i) => i !== was.at && difference(arg, is.node.arguments[i], optionsFor(judge, STRICT)) !== null)) return undefined;
    /** Who signs in, one after the other. An earlier fix that was allowed has the same list. */
    const listOf = (side: SpecSide): string => side.events.flatMap(({ node }) => signInOf(node, side, actors)?.actor ?? []).join('\0');
    return actorSwapProblem({ side: old, signIn: was }, { side: now, signIn: is }, actors, allowed !== null && listOf(allowed) === listOf(now));
  };
  known.set(a, judged());
  return known.get(a);
}

const optionsFor = (judge: Judge, more: Partial<CompareOptions>): CompareOptions => ({
  old: judge.old.facts, now: judge.now.facts, narrow: false, drift: judge.drift, steps: judge.steps,
  first: () => (judge.forbidsPicks ? NO_PICKS : null), scope: (segment) => scopeProblem(segment, judge, (part) => dialogProblem(part, judge)),
  payloadOf: (b, a) => payloadJudgeOf(b, a, judge), movedRead: (b, a) => movedReadOf(b, a, judge),
  addedBody: (b, a) => addedBodyProblem(b, a, judge), handedOver: (b, a, at) => handedOverProblem(b, a, at, judge),
  rewritten: (b, a) => signInProblem(b, a, judge) === null, ...more,
});
/** Where a piece has to stay what it was, whatever a document or an answer says. */
const STRICT: Partial<CompareOptions> = { payloadOf: undefined, movedRead: undefined, addedBody: undefined, handedOver: undefined, rewritten: undefined };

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
  const replaced = was.matcher === is.matcher ? null : replacedMatcher(b, a, judge);
  if (was.matcher !== is.matcher && replaced === null) return `the matcher ${was.matcher} became ${is.matcher}`;
  const { matcher } = is;
  const [from, to] = [replaced === null ? modifiersOf(b) : [...replaced.modifiers], modifiersOf(a)];
  if (from.join('.') !== to.join('.')) return `"${['expect', ...from].join('.')}" became "${['expect', ...to].join('.')}"`;
  if (was.soft !== is.soft || was.poll !== is.poll) return `expect became ${is.soft ? 'expect.soft' : is.poll ? 'expect.poll' : 'a plain expect'}`;

  // What a check expects is never the news of a document, also not through a value that the test sends.
  // One narrow exception: when a runtime expected expression reads a later call's answer (`baselineAuditLength + 1`),
  // an earlier setup HTTP call reached EXCLUSIVELY transitively through that later call's arguments (never directly
  // read, indexed, filtered, wrapped, or open) stays aligned when that earlier setup call gets an approved setup repair.
  const strict = optionsFor(judge, STRICT);
  const transitiveAllowed = (oldArg: ts.Expression, nowArg: ts.Expression): { old: ReadonlySet<ts.CallExpression>; now: ReadonlySet<ts.CallExpression> } | null => {
    if (constantOf(oldArg, judge.old.facts) !== undefined || literalOf(oldArg, judge.old.facts) !== null) return null;
    if (constantOf(nowArg, judge.now.facts) !== undefined || literalOf(nowArg, judge.now.facts) !== null) return null;
    const [oldSrc, nowSrc] = [sourceOf(oldArg, judge.old.facts), sourceOf(nowArg, judge.now.facts)];
    if (oldSrc.open || oldSrc.calls.size === 0 || nowSrc.open || nowSrc.calls.size === 0) return null;
    const [oldDirect, nowDirect] = [
      directReachableCalls(oldArg, oldSrc.calls, judge.old.facts),
      directReachableCalls(nowArg, nowSrc.calls, judge.now.facts),
    ];
    if (oldDirect === null || nowDirect === null) return null;
    const oldAllowed = new Set([...transitiveCallsOf(oldSrc.calls, judge.old.facts)].filter((call) => !oldDirect.has(call)));
    const nowAllowed = new Set([...transitiveCallsOf(nowSrc.calls, judge.now.facts)].filter((call) => !nowDirect.has(call)));
    return oldAllowed.size > 0 && nowAllowed.size > 0 ? { old: oldAllowed, now: nowAllowed } : null;
  };
  if (replaced === null) {
    if (b.arguments.length !== a.arguments.length) return 'the expected value or the options of the matcher changed';
    for (const [i, arg] of b.arguments.entries()) {
      const allowedCalls = transitiveAllowed(arg, a.arguments[i]);
      const opts = allowedCalls === null ? strict : optionsFor(judge, {
        ...STRICT,
        payloadOf: (bc, ac) => (ts.isCallExpression(bc) && ts.isCallExpression(ac)
          && allowedCalls.old.has(bc) && allowedCalls.now.has(ac)
          && judge.isSetup(judge.old, bc) && judge.isSetup(judge.now, ac)
          ? payloadJudgeOf(bc, ac, judge) : null),
      });
      const reason = difference(arg, a.arguments[i], opts);
      if (reason) return `the expected value or the options of the matcher changed: ${reason}`;
    }
  } else if (judge.allowed === null && !isWordForWord(was.expectCall, is.expectCall, judge.old.facts, judge.now.facts)) {
    // One fix corrects the matcher and nothing else about the check. The text of the author is compared by the usual rules, since a later fix may narrow the scope.
    return `the matcher ${was.matcher} became ${matcher}, and what it checks changed with it`;
  }
  const [expected, side] = replaced === null ? [b.arguments, judge.old.facts] : [a.arguments, judge.now.facts];
  const [subject, ...label] = was.expectCall.arguments;
  const [newSubject, ...newLabel] = is.expectCall.arguments;
  let note: string | null = null;
  if (label.length !== newLabel.length) return 'its check item id or message changed';
  for (const [i, arg] of label.entries()) {
    const reason = difference(arg, newLabel[i], strict);
    if (reason) return `its check item id or message changed: ${reason}`;
  }
  if (subject && newSubject) {
    const [ids, known] = [idsIn(b), knownText(expected, side)];
    const about = optionsFor(judge, {
      narrow: !from.includes('not') && !ABSENCE_MATCHERS.has(matcher) && !mayExpectAbsence(matcher, expected[0]) && !isList(expected[0], side),
      stated: (name) => statesControlName(judge.testCase, ids, name),
      expected: known,
      first: () => (judge.forbidsPicks ? NO_PICKS : PRESENCE_MATCHERS.has(matcher) ? null : `first() picks one of several elements by its place, and ${matcher} reads only that one: a scope has to say which one is meant`),
      scope: (segment) => scopeProblem(segment, judge, (part) => dialogProblem(part, judge) ?? landmarkProblem(part, ids, known, judge)),
    });
    const reason = difference(subject, newSubject, about);
    const moved = reason === null ? null : setupPathVerdict({
      before: subject, after: newSubject, old: judge.old.facts, now: judge.now.facts, isSame: (from, to) => difference(from, to, optionsFor(judge, {})) === null,
      matcher, modifiers: from, expected: [...a.arguments], ids, isBeforeStimulus: before.phases.every((phase) => phase === 'before'),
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

/** What the locator of an action looks inside before it comes to its control. */
function scopesOf(event: SpecEvent, facts: SpecFacts): Segment[] {
  const { segments } = locatorChain(memberOf((event.node as ts.CallExpression).expression)!.object, facts);
  return segments.slice(0, Math.max(0, segments.findLastIndex(({ method }) => /^getBy[A-Z]/.test(method) || method === 'locator')));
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
  // Where an action looks for its control is its own matter, but not in a dialog that nobody knows.
  if (b.type === 'action') {
    const known = scopesOf(b, judge.old.facts);
    const added = scopesOf(a, judge.now.facts).filter((segment) => !known.some((old) => isSameSegment(old, segment, judge.old.facts, judge.now.facts)));
    const reason = added.map((segment) => actionScopeProblem(segment, judge)).find((entry) => entry !== null);
    if (reason !== undefined) return `its scope changed: ${reason}`;
  }
  // A helper that checks something is out of sight here: it may count, or expect that something is missing. So its locators stay.
  // For the others, who signs in and what is sent are input of the test, and a locator may find its element in a narrower scope.
  // Of what is sent, only a value that a document refuses may become one that it allows. Of who signs in, only an actor of the setup alone.
  const swap = b.type === 'import' ? signInProblem(from, to, judge) : undefined;
  if (swap !== undefined) return swap === null ? placeDifference(b, a) : `its arguments changed: ${swap}`;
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
  /** To close or to use a dialog that nobody expected would hide why it is open. */
  const isInStrangeDialog = (event: SpecEvent): boolean => event.type === 'action' && scopesOf(event, now.facts).some((segment) => actionScopeProblem(segment, judge) !== null)
    && !old.events.some((other) => other.type === 'action' && scopesOf(other, old.facts).some((segment) => dialogOf(segment, old.facts) !== null));
  return [
    ...first('the fix acts in a dialog that neither the case nor the page before the failure knows', isInStrangeDialog),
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
function oracleOf({ events }: SpecSide, { testCase, lacksMatcher: isMissing }: Judge): string[] {
  const outcomes = new Set(collectCaseItems(testCase).filter((item) => item.kind === 'expectation').map((item) => item.id));
  return events.flatMap(({ type, node }) => {
    const ids = type === 'assertion' ? idsIn(node).filter((id) => outcomes.has(id)) : [];
    const root = ids.length > 0 ? rootExpectFromExpression(node as ts.CallExpression) : null;
    // A matcher that does not exist counts as the one it has to become.
    const { modifiers, matcher } = (root && isMissing(root.matcher) ? matcherReplacement(node as ts.CallExpression) : null) ?? { modifiers: root ? modifiersOf(node as ts.CallExpression) : [], matcher: root?.matcher };
    return root ? [`${ids.join(', ')} ${[...modifiers, matcher].join('.')}`] : ids;
  });
}

function oracleProblems(judge: Judge): string[] {
  const [was, is] = [oracleOf(judge.old, judge), oracleOf(judge.now, judge)];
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

/** The text of a file that the spec imports; null when there is none, undefined when nobody can look. */
export function importedText({ workspaceDir, specPath }: Pick<DraftFixInput, 'workspaceDir' | 'specPath'>, specifier: string): string | null | undefined {
  if (workspaceDir === undefined || !specifier.startsWith('./')) return undefined;
  const file = path.posix.join(path.posix.dirname(specPath), specifier);
  return ['', '.ts', '.js'].map((suffix) => readRegularFile(workspaceDir, `${file}${suffix}`)).find((text) => text !== null) ?? null;
}

const importedSources = (input: DraftFixInput, sf: ts.SourceFile): ts.SourceFile[] => sf.statements.flatMap((statement) => {
  const text = ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) ? importedText(input, statement.moduleSpecifier.text) : undefined;
  return typeof text === 'string' ? [parse(text)] : [];
});

/** An imported name keeps its meaning. Only an import of a file that does not exist may be corrected. */
function importProblems(input: DraftFixInput, before: ts.SourceFile, after: ts.SourceFile): string[] {
  const now = importOrigins(after);
  const { feeds } = specFacts(after);
  const isMissing = (specifier: string): boolean => importedText(input, specifier) === null;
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

/** How often a file picks an element by its place, wherever that stands. */
function picksIn(facts: SpecFacts): number {
  let count = 0;
  walk(facts.sf, (node) => {
    const member = ts.isCallExpression(node) ? memberOf(node.expression) : null;
    if (member !== null && ['first', 'last', 'nth'].includes(member.key) && locatorChain(member.object, facts).segments.length > 0) count += 1;
  });
  return count;
}

// ---------------------------------------------------------------- the stimulus

function stimulusProblems(input: DraftFixInput, judge: Judge): string[] {
  const now = stimulusSteps(judge.now.facts.sf);
  for (const [label, step] of stimulusSteps(judge.old.facts.sf)) {
    const after = now.get(label);
    if (!after) return [`the step "${label}" is gone`];
    // The event may find its control in a narrower scope or under its observed name. Nothing else about it changes.
    const eventOf = (side: SpecSide, node: ts.CallExpression): SpecEvent | undefined => side.events.find((event) => event.type === 'assertion' && event.node === node);
    const reason = difference(step, after, optionsFor(judge, {
      narrow: true,
      first: (locator) => (judge.forbidsPicks ? NO_PICKS : firstControlProblem(locator, judge)),
      // Two calls may be written in another way there: a check whose matcher does not exist, and an action that needs a form control.
      rewritten: (b, a) => {
        const [was, is] = [eventOf(judge.old, b), eventOf(judge.now, a)];
        return was && is ? replacedMatcher(b, a, judge) !== null && assertionDifference(was, is, judge) === null : isRetargeted(b, a, judge);
      },
    }));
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
  const { beforeSource, afterSource, originalSource, drift, repair, pages = [], testCase } = input;
  const [broken] = parseErrors(afterSource);
  if (broken !== undefined) return { ok: false, problems: [`the fixed spec does not parse: ${broken}`] };
  // A page of a failed run is a text and no list of names that the atlas compared with the design.
  if (drift !== undefined && !(Array.isArray(drift) && drift.every((entry) => [entry?.role, entry?.designed, entry?.observed].every((part) => typeof part === 'string')))) {
    return { ok: false, problems: ['the names that the page shows differently do not come from the atlas'] };
  }
  const notes = new Set<string>();
  const problems = [beforeSource, ...(originalSource === undefined || originalSource === beforeSource ? [] : [originalSource])].flatMap((from) => problemsSince(input, from, notes));
  if (repair) {
    const { target } = repair;
    const recorded = repair.kind === 'hidden-duplicate' && target?.role ? visibleTwinScopes(pages, { role: target.role, name: target.name }, viewsOfCase(testCase)) : [];
    const reason = actionRepairProblem(repair, beforeSource, afterSource, recorded);
    if (reason !== null) problems.unshift(reason);
  }
  // A note belongs to a fix that stays.
  return { ok: problems.length === 0, problems: [...new Set(problems)], ...(problems.length === 0 && notes.size > 0 ? { driftNotes: [...notes] } : {}) };
}

function judgeOf(input: DraftFixInput, before: ts.SourceFile, after: ts.SourceFile, helpers: ReadonlySet<string>, notes: Set<string>): Judge {
  const found = foundNames(before, after);
  const { testCase, beforeSource, pages } = input;
  const drift = (input.drift ?? []).filter((entry) => pages === undefined || confirmsDrift(pages, entry));
  const setups = new Map<SpecSide, (call: ts.CallExpression) => boolean>();
  const isSetup: Judge['isSetup'] = (side, call) => {
    const known = setups.get(side) ?? setupCallsOf(side, testCase);
    setups.set(side, known);
    return known(call);
  };
  let others: ts.SourceFile[] | undefined;
  const { profile, rules } = input;
  // Any other failure than one on the way to the event is no reason for another actor, so its trace counts for nothing here.
  const actors: SetupActorInput | null = profile && rules
    ? { testCase, profile, rules, calls: input.zone === 'reach' ? input.diagnosticTrace?.calls ?? [] : [], importedText: (specifier) => importedText(input, specifier) ?? null } : null;
  return {
    old: sideOf(before, helpers, found), now: sideOf(after, helpers, found), testCase, drift, pages: pages ?? [], repair: input.repair ?? null,
    forbidsPicks: input.profile !== undefined && locatorPolicy(input.profile).forbid.has('nth'),
    lacksMatcher: (matcher) => lacksMatcher(matcher, before, others ??= importedSources(input, before)),
    contract: input.contractSlice ?? null, trace: input.diagnosticTrace ?? null, steps: { left: MAX_COMPARE_STEPS }, notes,
    allowed: before.text === beforeSource ? null : sideOf(parse(beforeSource), helpers), isSetup, moving: new Set(), shared: new Map(), chained: new Set(), actors, swaps: new Map(),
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
  if (judge.forbidsPicks && picksIn(judge.now.facts) > picksIn(judge.old.facts)) problems.push(NO_PICKS);
  for (const entry of missingFrom(testMachinery(after, helpers), testMachinery(before, helpers))) problems.push(`the meaning of expect or test was changed: ${shortCode(entry)}`);
  for (const entry of new Set(missingFrom(weakeners(after), weakeners(before)))) problems.push(`the fix adds or changes something that can hide a failure: ${shortCode(entry)}`);
  problems.push(...importProblems(input, before, after));
  const values = lostInputValues(testCase, before, after);
  if (values.length > 0) problems.push(`input values of the case are gone: ${values.join(', ')}`);
  problems.push(...stimulusProblems(input, judge));
  return problems;
}
