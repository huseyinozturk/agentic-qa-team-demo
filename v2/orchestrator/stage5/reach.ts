// How far a failing draft came before its check failed, read from the trace of one
// more run (docs/adr/stage5-packet-decomposition.md, "Reach vs Oracle Zones").
//
// Two answers count. `broken`: the application breaks itself or its own document, so
// the failure goes to triage whatever the script did. `reach`: the event that the
// failing check is about never happened, because an earlier call was refused, the
// answer that the check reads is a refusal itself, or the draft read a field that no
// answer has. Without any of them the check itself is the news.
//
// The trace holds no value, and it is a hint only: a run that passed this time says
// nothing about why the draft failed before.
import ts from 'typescript';
import type { CaseCheckItem, TestCase } from '../../schemas.ts';
import { assertingNames, parse, walk } from '../audit-rework.ts';
import { callbackCall, unwrapped } from '../mapping-ast.ts';
import { ITEM_ID_RE } from '../mapping.ts';
import { expectCallNodes } from '../repair.ts';
import { documentedResponsePaths, endpointsIn, normalizedPath, type ContractSlice } from './contract-slice.ts';
import type { DiagnosticCall, DiagnosticTrace } from './diagnostic-recorder.ts';
import { isDocumentedValid, isStated, namesField, plainField, refusalsOf, rulesOfField } from './doc-bound.ts';
import { answerRead, BASE_SEGMENT_RE, constantOf, httpCallOf, httpCallsIn, isMutating, jsonPathsOf, payloadFields, readsBody, recordedCallsOf, shapeAt, type AnswerRead, type SpecHttpCall } from './spec-calls.ts';
import { specFacts, type SpecFacts } from './spec-compare.ts';
import { sideOf, stimulusSteps } from './spec-events.ts';

export type UpstreamInput = {
  trace: DiagnosticTrace;
  source: string;
  testCase: TestCase;
  contract: ContractSlice | null;
  /** The check item that failed, or null when the error names none. */
  itemId: string | null;
  /** What that item is about. */
  itemKind?: CaseCheckItem['kind'] | null;
  /** The line of the spec the error points to, when it is known. */
  line: number | null;
};

export type Upstream = {
  broken: string | null;
  reach: string | null;
  /** The way was clean, and the application refused the event itself with 400 or 403. When no fix gets past that, it is a finding and no missing result. */
  event_refused?: true;
  /**
   * The draft failed at a step that only prepares the test, and the application refused
   * a call of it. Set when nothing else is known: `reach` says the same of a check of an
   * outcome.
   */
  setup_refused?: string;
  /** The same for a call that was refused over a right, with 401 or 403. Who may do something is a question for triage, unless the setup signed in the wrong actor (`setup-actor.ts`). */
  setup_forbidden?: string;
};

const is4xx = (call: DiagnosticCall): boolean => call.status !== null && call.status >= 400 && call.status < 500;
const is2xx = (call: DiagnosticCall): boolean => call.status !== null && call.status >= 200 && call.status < 300;
const nameOf = (call: Pick<DiagnosticCall, 'method' | 'path'>): string => `${call.method} ${call.path}`;
const statusOf = (call: DiagnosticCall): string => `${nameOf(call)} answered with status ${call.status}`;

/** Which refusals the case itself is about. With a refusal but no status, every one could be. */
function expectedRefusals(testCase: TestCase): (status: number) => boolean {
  const { statuses, is_about_one: isAboutOne } = refusalsOf(testCase);
  return (status) => (statuses.size > 0 ? statuses.has(status) : isAboutOne);
}

/** The assertion that names a check item. */
const assertionOf = (sf: ts.SourceFile, itemId: string | null): ts.CallExpression | null =>
  itemId === null ? null : expectCallNodes(sf).find((node) => [...node.getText(sf).matchAll(ITEM_ID_RE)].some(([, id]) => id === itemId)) ?? null;

/** What an assertion is about: the first argument of its `expect`. */
function subjectOf(assertion: ts.CallExpression): ts.Expression | null {
  let node: ts.Expression = assertion.expression;
  while (ts.isPropertyAccessExpression(node)) node = node.expression;
  return ts.isCallExpression(node) ? node.arguments[0] ?? null : null;
}

/**
 * The recorded call that the failing check is about, as an index of the trace. Calls
 * before it only prepared it. In this order: the first call of the stimulus step, the
 * address its action names, the call whose answer the check reads, the last call that
 * changes something, the last call.
 */
function eventIndex(calls: readonly DiagnosticCall[], sf: ts.SourceFile, facts: SpecFacts, testCase: TestCase, subject: SpecHttpCall | null): number {
  const first = (wanted: ReadonlyArray<Pick<SpecHttpCall, 'method' | 'path'>>): number | undefined =>
    wanted.flatMap((call) => recordedCallsOf(calls, call)).map((call) => call.index).sort((a, b) => a - b)[0];
  const contract = testCase.stimulus_contract;
  const steps = [...stimulusSteps(sf).values()];
  const last = (list: readonly DiagnosticCall[]): number | undefined => list.at(-1)?.index;
  const changing = calls.filter((call) => isMutating(call.method));
  return first(steps.flatMap((step) => httpCallsIn(step, facts)))
    ?? (contract ? first(endpointsIn(contract.stimulus_action).map(({ method, path }) => ({ method, path: normalizedPath(path) }))) ?? last(changing) : undefined)
    ?? (subject ? last(recordedCallsOf(calls, subject)) : undefined)
    ?? last(changing) ?? last(calls) ?? 0;
}

/** What the draft reads from an answer that has no such place, up to `end` in the file. */
function missingReads(sf: ts.SourceFile, facts: SpecFacts, calls: readonly DiagnosticCall[], contract: ContractSlice | null, from: number, end: number): Array<{ text: string; documented: string | null }> {
  const out: Array<{ text: string; documented: string | null }> = [];
  const visit = (node: ts.Node): void => {
    if (node.getStart(sf) >= end || node.getEnd() <= from) return;
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
      const read = answerRead(node, facts);
      const paths = read === null || read.indexed ? [] : jsonPathsOf(read);
      const answers = read === null ? [] : recordedCallsOf(calls, read.call);
      const isMissing = paths.length > 0 && answers.length > 0 && paths.every((path) =>
        answers.every((answer) => is2xx(answer) && !answer.truncated && answer.response_shape !== null && shapeAt(answer.response_shape, path) === 'absent'));
      if (isMissing) {
        const known = documentedResponsePaths(contract, read!.call.method, read!.call.path);
        out.push({ text: `${node.getText(sf)} of ${nameOf(read!.call)}`, documented: paths.map((path) => path.join('.')).find((path) => known.includes(path)) ?? null });
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** A part of an address that signs somebody in. Signing out stands under the same names and proves nothing. */
const SIGN_IN_RE = /^(?:auth|authenticate|authentication|login|log-in|signin|sign-in|oauth2?|sso)$/i;
/** A session and a token are also records of other things: `/api/session` signs somebody in, `/api/projects/{id}/tokens` does not. */
const SIGN_IN_RECORD_RE = /^(?:sessions?|tokens?)$/i;
const SIGN_OUT_RE = /^(?:logout|log-out|signout|sign-out|revoke)$/i;
const signsIn = (call: DiagnosticCall): boolean => {
  const segments = call.path.replace(/\?.*$/, '').split('/').filter(Boolean);
  const isOwnRecord = SIGN_IN_RECORD_RE.test(segments.at(-1) ?? '') && segments.slice(0, -1).every((segment) => BASE_SEGMENT_RE.test(segment) || /^(?:connect|identity)$/i.test(segment));
  return call.method === 'POST' && is2xx(call) && (isOwnRecord || segments.some((segment) => SIGN_IN_RE.test(segment))) && !segments.some((segment) => SIGN_OUT_RE.test(segment));
};

/** What gives a page the session of somebody who signed in outside of it, or a call of the spec the session of the page. */
const SHARED_SESSION_RE = /\b(?:storageState|addCookies|setExtraHTTPHeaders|extraHTTPHeaders|addInitScript|localStorage|sessionStorage)\b/;

/**
 * Whether a spec may share a session between its pages and its own HTTP calls. Then an
 * API sign-in could be that of the page, too, and a 401 after it is no question of a
 * page that nobody signed in. The `request` that the runner hands out and a context of
 * `playwright.request` have cookies of their own; the `request` of a page or of a
 * browser context has theirs. What only a run would tell counts as shared.
 */
function sharesSession(sf: ts.SourceFile): boolean {
  let isShared = false;
  const isOwnClient = (from: ts.Expression | undefined): boolean => from !== undefined && ts.isIdentifier(unwrapped(from)) && (unwrapped(from) as ts.Identifier).text === 'playwright';
  walk(sf, (node) => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) isShared ||= SHARED_SESSION_RE.test(node.text);
    if (ts.isPropertyAccessExpression(node)) isShared ||= node.name.text === 'request' && !isOwnClient(node.expression);
    if (ts.isElementAccessExpression(node)) isShared ||= ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'request' && !isOwnClient(node.expression);
    if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText(sf).replace(/['"]/g, '') === 'request') {
      const owner = ts.findAncestor(node, (part) => ts.isParameter(part) || ts.isVariableDeclaration(part));
      // `async ({ page, request }) => ...` of a test is what the runner hands out. The same of another function can be a page.
      isShared ||= owner === undefined || (ts.isParameter(owner) ? callbackCall(owner.parent) === null : !isOwnClient((owner as ts.VariableDeclaration).initializer));
    }
  });
  return isShared;
}

/**
 * Says of a call whether it is the question of a page that did not know yet who is
 * there: a read that got a 401 before anybody signed in. A spec that first prepares its
 * test over the API signs in there, too, and its page still knows nobody. So where the
 * recorder saw that a page sent the call, only the sign-ins of the page count, unless
 * the spec shares a session between the two.
 */
function asksWhoIsThere(calls: readonly DiagnosticCall[], sf: ts.SourceFile): (call: DiagnosticCall) => boolean {
  const firstOf = (signIns: readonly DiagnosticCall[]): number => Math.min(...signIns.map((call) => call.index));
  const signIns = calls.filter(signsIn);
  const [first, firstOfPage] = [firstOf(signIns), firstOf(signIns.filter(({ client }) => client === 'browser'))];
  let isApart: boolean | undefined;
  const isBefore = (call: DiagnosticCall, signIn: number): boolean => Number.isFinite(signIn) && call.index < signIn;
  return (call) => call.method === 'GET' && call.status === 401
    && (isBefore(call, first) || (call.client === 'browser' && isBefore(call, firstOfPage) && (isApart ??= !sharesSession(sf))));
}

/** Every call of a spec that was refused over a right, without the questions of a page that did not know yet who is there. */
export function forbiddenCalls(calls: readonly DiagnosticCall[], sf: ts.SourceFile): DiagnosticCall[] {
  const isQuestion = asksWhoIsThere(calls, sf);
  return calls.filter((call) => FORBIDDEN.has(call.status ?? 0) && !isQuestion(call));
}

/**
 * Refusals that a draft may have to answer for. A page asks for much on its own, such
 * as who is signed in, and a refusal of that is a normal answer. So a call that the
 * spec does not make itself counts only when it changes something and never worked,
 * and a read that got a 401 before anybody signed in is the question of a page that
 * did not know yet, also when the spec asks the same address later. Between the
 * sign-ins of two people it is none: there somebody was signed in, and was refused.
 */
function ownRefusals(calls: readonly DiagnosticCall[], sent: readonly SpecHttpCall[], isExpected: (status: number) => boolean, sf: ts.SourceFile): DiagnosticCall[] {
  const isSent = (call: DiagnosticCall): boolean => sent.some((entry) => recordedCallsOf([call], entry).length > 0);
  const workedLater = (call: DiagnosticCall): boolean => calls.some((other) => other.index > call.index && other.method === call.method && other.path === call.path && is2xx(other));
  const isBeforeSignIn = asksWhoIsThere(calls, sf);
  return calls.filter((call) => is4xx(call) && !isExpected(call.status!) && !isBeforeSignIn(call) && (isSent(call) || (isMutating(call.method) && !workedLater(call))));
}

/** Parts of an answer that only a refusal has. A check of one of them is about the refusal. */
const ERROR_PLACE_RE = /^(?:errors?|error_?codes?|codes?|messages?|details?)$/i;

/**
 * The refusal that a failing check reads its value from: `expect(approved.body.status)`,
 * where the call behind `approved` answered 400 or 403. Such an answer has no value to
 * look at, wherever the author put the call, also in the step of the event. Null when
 * the case is about a refusal, when the check reads the error itself, and when nobody
 * can tell which of several answers it reads and one of them was no refusal. Whether
 * the refusal stands in the way of the event is for the caller to say.
 */
function refusedAnswer(about: AnswerRead | null, calls: readonly DiagnosticCall[], sent: readonly SpecHttpCall[], testCase: TestCase): DiagnosticCall | null {
  if (about === null || !readsBody(about) || refusalsOf(testCase).is_about_one || about.path.some((key) => ERROR_PLACE_RE.test(key))) return null;
  const answers = recordedCallsOf(calls, about.call);
  const alike = sent.filter((entry) => entry.method === about.call.method && entry.path === about.call.path);
  const own = alike.length === answers.length ? answers[alike.findIndex((entry) => entry.node === about.call.node)] : undefined;
  const read = own === undefined ? answers : [own];
  return read.length > 0 && read.every(({ status }) => status === 400 || status === 403) ? read[0] : null;
}

/** Refusals over what a test sent or left behind. */
const SETUP_REFUSALS: ReadonlySet<number> = new Set([400, 404, 409, 422]);
/** These say who may do something, and that is a question for triage, also in a setup. */
const FORBIDDEN: ReadonlySet<number> = new Set([401, 403]);

/** The call of an imported helper that stands before every stimulus of the spec, at the line an error names. */
function setupHelperAt(sf: ts.SourceFile, line: number | null): ts.CallExpression | null {
  if (line === null) return null;
  const lineOf = (position: number): number => sf.getLineAndCharacterOfPosition(position).line + 1;
  const found = sideOf(sf, assertingNames(sf)).events.find(({ type, node, phases }) => type === 'import' && phases.length > 0 && phases.every((phase) => phase === 'before')
    && lineOf(node.getStart(sf)) <= line && line <= lineOf(node.getEnd()));
  return found ? found.node as ts.CallExpression : null;
}

/**
 * The refused call behind a failure of the setup: a check of a setup item, or a helper
 * that ran before the stimulus. When the draft names the call, that call answers;
 * otherwise every refusal that the draft has to answer for. The event of the case is no
 * setup, whatever stands around it, and one refusal over a right next to another one is
 * enough to leave the question open.
 */
function refusedSetup({ trace: { calls }, testCase, itemKind = null, line }: UpstreamInput, sf: ts.SourceFile, facts: SpecFacts, sent: readonly SpecHttpCall[], about: AnswerRead | null): { call: DiagnosticCall; is_forbidden: boolean } | null {
  const helper = itemKind === null ? setupHelperAt(sf, line) : null;
  if (itemKind !== 'setup' && helper === null) return null;
  const isExpected = expectedRefusals(testCase);
  const steps = [...stimulusSteps(sf).values()];
  const events = [
    ...steps.flatMap((step) => httpCallsIn(step, facts)),
    ...endpointsIn(testCase.stimulus_contract?.stimulus_action ?? '').map(({ method, path }) => ({ method, path: normalizedPath(path) })),
  ];
  const named = helper === null ? about?.call ?? null : httpCallOf(helper, facts);
  const answers = named === null ? ownRefusals(calls, sent, isExpected, sf) : recordedCallsOf(calls, named).filter((call) => is4xx(call) && !isExpected(call.status!));
  const own = answers.filter((call) => !events.some((event) => recordedCallsOf([call], event).length > 0));
  const [first] = own;
  if (first === undefined) return null;
  return [SETUP_REFUSALS, FORBIDDEN].flatMap((kind) => (own.every(({ status }) => kind.has(status!)) ? [{ call: first, is_forbidden: kind === FORBIDDEN }] : []))[0] ?? null;
}

/** What the trace of a failing draft says about the way to its failing check. */
export function readUpstream(input: UpstreamInput): Upstream {
  const { trace: { calls }, source, testCase, contract, itemId, line } = input;
  const down = calls.find((call) => call.status !== null && call.status >= 500);
  if (down) return { broken: `${nameOf(down)} answered with status ${down.status}`, reach: null };
  const sf = parse(source);
  const facts = specFacts(sf);
  const sent = httpCallsIn(sf, facts);
  const failing = assertionOf(sf, itemId);
  const subject = failing && subjectOf(failing);
  const about = subject && answerRead(subject, facts, 0, true);
  const at = eventIndex(calls, sf, facts, testCase, about?.call ?? null);

  let reach: string | null = null;
  /** Nothing before the event went wrong, and what the event was refused over is nothing that the case speaks of. */
  let [isCleanWay, isStatedRefusal] = [true, false];
  for (const call of ownRefusals(calls, sent, expectedRefusals(testCase), sf)) {
    const matching = sent.filter((entry) => recordedCallsOf([call], entry).length > 0);
    for (const { field: named } of call.validation_fields) {
      if (named === null) continue;
      const field = plainField(named);
      const values = matching.flatMap((entry) => payloadFields(entry, facts).filter((part) => part.field === field)).map(({ value }) => constantOf(value, facts));
      const rules = rulesOfField(contract, call, field);
      if (values.length > 0 && values.every((value) => value !== undefined && isDocumentedValid(rules, value))) {
        return { broken: `${nameOf(call)} refuses ${field} with status ${call.status}, although its document allows the value that was sent`, reach: null };
      }
      // The event itself was refused. That is the news of the check when the case names the field or states the value,
      // and always when no input was at fault: a missing right, a missing record and a wrong state are answers of the application.
      // A check that reads a value from the refusal is another matter (`refusedAnswer`).
      const isAboutInput = call.status === 400 || call.status === 422;
      const isStatedField = namesField(testCase, field) || values.some((value) => value !== undefined && isStated(testCase, value));
      if (call.index === at && isStatedField) isStatedRefusal = true;
      if (call.index === at && isAboutInput && !isStatedField) reach ??= `${nameOf(call)} refuses ${field} with status ${call.status}, and the case says nothing about that field`;
    }
    if (call.index < at) {
      reach ??= `an earlier call was refused: ${nameOf(call)} answered with status ${call.status}`;
      isCleanWay = false;
    }
  }

  // Only the event itself can be refused in the way of its own outcome. What is refused after it is an answer of the
  // application to a test that did its part, and so is a refusal of the very thing that the case states.
  const refused = refusedAnswer(about, calls, sent, testCase);
  const isEventRefused = refused !== null && refused.index === at && !isStatedRefusal;
  if (isEventRefused) reach ??= `the check reads an answer that is a refusal: ${nameOf(refused)} answered with status ${refused.status}`;

  // Where the draft failed: in the assertion, or at the line the error names.
  const starts = sf.getLineStarts();
  const [from, end] = failing ? [failing.getStart(sf), failing.getEnd()] : line !== null && line >= 1 && line <= starts.length ? [starts[line - 1], starts[line] ?? sf.getEnd()] : [0, 0];
  const own = missingReads(sf, facts, calls, contract, from, end);
  const earlier = failing ? missingReads(sf, facts, calls, contract, 0, from) : [];
  // An answer without what its document states is a finding, also when the draft could be bent around it.
  const moved = [...own, ...earlier].find((read) => read.documented !== null);
  if (moved) return { broken: `the answer has no ${moved.documented}, which its document states: ${moved.text}`, reach: null };
  if (earlier.length > 0) reach ??= `the draft reads a field that the answer does not have: ${earlier[0].text}`;
  const setup = refusedSetup(input, sf, facts, sent, about);
  return {
    broken: null, reach, ...(isEventRefused && isCleanWay && earlier.length === 0 ? { event_refused: true } : {}),
    ...(setup === null ? {} : setup.is_forbidden ? { setup_forbidden: statusOf(setup.call) } : { setup_refused: statusOf(setup.call) }),
  };
}
