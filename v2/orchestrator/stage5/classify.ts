// Step 5.4a: whose fault a failed draft is, decided by code
// (docs/adr/stage5-packet-decomposition.md).
//
// The question is how far the draft came. A failure in the `reach` zone lies before
// the first check of an outcome, or an earlier call was refused, so the test never
// saw the event it is about: that and an error that proves itself (`script`) open the
// draft fix. In the `oracle` zone the event happened and the check disagrees, and a
// draft that passes once and then fails (`state-dependent`) looks exactly like an
// application that breaks on the second try. Both go to triage and never to a fix:
// a wrong "script" could teach a test to accept a bug, while a wrong "app-suspect"
// only costs somebody a look. `infra` needs a failure around the test, and a spec that
// is still running when its time is up is none: it fails alone, and the stage goes on.
//
// Messages of the application can stand inside an error, so only the first line
// of an error and the lines Playwright itself writes are read as a statement.
import type { InfraErrorRecord } from '../infra-error.ts';
import type { AutomationDriftFinding, TestCase } from '../../schemas.ts';
import { namedNodes, printedErrorStatus, type AriaNode } from './aria-page.ts';
import type { ContractSlice } from './contract-slice.ts';
import type { DiagnosticRun } from './diagnostic-recorder.ts';
import { readUpstream, type Upstream } from './reach.ts';
import { byText, RUN_TIMED_OUT, RUN_TIMED_OUT_WHY, safeLine, scrubbed } from './shared.ts';
import type { FailedStepInfo } from './verify.ts';

export type FailureClass = 'script' | 'state-dependent' | 'app-suspect' | 'infra';
export type FailureZone = 'reach' | 'script' | 'oracle' | 'state-dependent' | 'infra';
export type FailureVerdict = {
  class: FailureClass;
  reason: string;
  /** Where the failure lies. Only `reach` and `script` ever open a draft fix, and both have the class `script`. */
  zone?: FailureZone;
  /** The draft fix may see none of the values that the application gave, also not on the page. */
  valueBlind?: boolean;
  /**
   * The only thing in the way is that the application refused the event itself. A draft may
   * have sent it wrongly, so it gets its fix, but without one the refusal is a question for triage.
   */
  eventRefused?: true;
};

/** Whether a verdict may open a draft fix. Everything else belongs to triage. */
export const mayFix = (verdict: FailureVerdict): boolean => verdict.class === 'script';

export type FailureInput = {
  /** The error of the run, or all of them in the order of the report. */
  error: string | readonly string[] | null;
  /** The runner's own word that something around the test failed. */
  infra_error?: Pick<InfraErrorRecord, 'code' | 'message'> | null;
  /** What `spec_lint` or a static gate refused, when the spec never ran. */
  static_findings?: readonly string[];
  /** Answers of the application that the failed step got. */
  responses?: ReadonlyArray<{ status: number; /** The answer breaks the documented contract. */ off_contract?: boolean }>;
  /** The page the case ended on: untrusted. It can only take a `script` verdict away. */
  aria_excerpt?: string | null;
  /** Drift the atlas recorded for the pages of the case. */
  drift?: ReadonlyArray<Pick<AutomationDriftFinding, 'role' | 'designed' | 'observed'>>;
  /** Which of the two runs failed, as the check of the case recorded it. */
  attempt_failed?: 1 | 2 | null;
  /** Where in the case it failed (`failedStepInfo`). Without it only an error that proves itself opens a fix. */
  step?: Pick<FailedStepInfo, 'phase' | 'itemId' | 'itemKind'> & { line?: number | null };
  /** One more run of the same draft through the recorder. It moves a failure between the zones and accepts nothing. */
  diagnostic?: DiagnosticRun | null;
  /** The spec, its case and the documents of its endpoints. The trace is read against them. */
  spec_source?: string;
  test_case?: TestCase;
  contract_slice?: ContractSlice | null;
};

// ---------------------------------------------------------------- reading an error

/** The message without stack lines and quoted source, which show code that did not fail. */
const messageOf = (error: string): string =>
  scrubbed(error).split('\n').filter((line) => !/^\s*>?\s*\d*\s*\|/.test(line) && !/^\s+at\s/.test(line)).join('\n').trim();

/** Playwright reports that the test ran out of time and then, as an error of its own, what it was waiting for. */
const TEST_TIMEOUT_LINE = /^(?:Error: )?Test timeout of \d+ ?ms exceeded(?: while [^\n]*)?\.?(?:\n|$)/;

const ASSERTION = /^(?:Error: )?expect\([^)\n]*\)(?:\.\w+)*\.to[A-Z]\w*\(/m;
const STRICT_IN_ASSERTION = /^Error: strict mode violation: /m;
const NOT_FOUND_IN_ASSERTION = /^(?:Error: |Received: <)element\(s\) not found>?$/m;
const RECEIVED = /^\s*Received(?: \w+)?:\s+(?!<element\(s\) not found>)/m;

/** A call of the browser API that failed: its method and what Playwright says about it. */
const API_CALL = /^(?:TimeoutError|Error): (?:locator|page|frame|frameLocator|elementHandle)\.(\w+): ([^\n]*)/;
const TIMED_OUT = /^(?:Timeout|Test timeout of) \d+ ?ms exceeded/;
/**
 * Calls that need the element they name: they operate it or read it, and without one they
 * have checked nothing yet. Waiting for something may be the check of an outcome itself,
 * so `waitFor` and `waitForURL` are not here.
 */
const ACTIONS: ReadonlySet<string> = new Set([
  'blur', 'check', 'clear', 'click', 'dblclick', 'dispatchEvent', 'dragAndDrop', 'dragTo', 'fill', 'focus', 'hover', 'press',
  'pressSequentially', 'scrollIntoViewIfNeeded', 'selectOption', 'selectText', 'setChecked', 'setInputFiles', 'tap', 'type', 'uncheck',
  'allInnerTexts', 'allTextContents', 'boundingBox', 'getAttribute', 'innerHTML', 'innerText', 'inputValue', 'textContent',
]);
const BAD_SELECTOR = /while parsing (?:css )?selector|is not a valid selector|^Unknown engine\b|^Unexpected token\b.*\bselector\b/;

/** The spec or a helper cannot be loaded, or uses a name that does not exist. A `SyntaxError` of JSON.parse is about an answer and is not here. */
const BROKEN_CODE: readonly RegExp[] = [
  /^SyntaxError: \S[^\n]*\.[cm]?[jt]sx?: /,
  /^SyntaxError: The requested module /,
  /^(?:Error|TypeError)(?: \[ERR_\w+\])?: Cannot find (?:module|package) /,
  /^ReferenceError: [\w$]+ is not defined(?:\n|$)/,
  /^ReferenceError: Cannot access '[\w$]+' before initialization/,
  /^TypeError: (?:expect|page|context|request|browser|test)\b[\w.()]* is not a function(?:\n|$)/,
];

const NETWORK = String.raw`net::ERR_(?:CONNECTION_\w+|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|EMPTY_RESPONSE|ADDRESS_UNREACHABLE|NETWORK_CHANGED|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED)\b`
  + String.raw`|(?:connect|read|write|getaddrinfo) (?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b|socket hang up|Target crashed|Page crashed`;
/** The connection or the browser broke. Only where the network code of Node or the browser says so, never inside other text. */
const AROUND_THE_TEST: readonly RegExp[] = [
  new RegExp(`^(?:Error: )?(?:(?:page|frame|locator|apiRequestContext|browserContext|browser)\\.\\w+: )?(?:${NETWORK})`),
  /^TypeError: fetch failed(?:\n|$)/,
  /^(?:Error: )?browserType\.\w+: /,
  /^playwright (?:driver failed|driver wrote|timed out after|reported no test results)\b/i,
];

/** What the runner writes in front of the output of a run that it killed. */
const KILLED = /^(?:playwright (?:timed out after \d+ ?ms|driver failed)|spec run timed out)(?::\s*|$)/i;

/** The locator an error is about, as Playwright prints it. */
function locatorOf(message: string): string | null {
  const found = /^\s*Locator:\s+(\S.*)$/m.exec(message)?.[1] ?? /strict mode violation: (.+) resolved to \d+ elements/.exec(message)?.[1]
    ?? /^\s*-\s+waiting for ((?:getBy|locator|frameLocator|internal:)\S.*?)(?: to be \w+)?$/m.exec(message)?.[1];
  return found?.trim() ?? null;
}

/** Role and name of a locator that is one `getByRole` and nothing else. */
function roleAndName(locator: string): { role: string; name: string } | null {
  const match = /^getByRole\('([a-z]+)', \{ name: '((?:\\.|[^'\\])*)'(?:, exact: true)? \}\)$/.exec(locator);
  return match ? { role: match[1], name: match[2].replace(/\\(.)/g, '$1') } : null;
}

const folded = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

// ---------------------------------------------------------------- the verdict

const ZONE_OF: Readonly<Record<FailureClass, FailureZone>> = { script: 'script', 'state-dependent': 'state-dependent', 'app-suspect': 'oracle', infra: 'infra' };
const verdict = (kind: FailureClass, reason: string): FailureVerdict => ({ class: kind, reason: safeLine(reason), zone: ZONE_OF[kind] });
/** The draft never saw its event. What it did see is no help for a fix, only a temptation. */
const reached = (reason: string): FailureVerdict => ({ class: 'script', reason: safeLine(reason), zone: 'reach', valueBlind: true });

/** A `script` verdict that rests on the error alone: broken code, a selector that is none, or more than one element. */
const provesItself = (message: string): boolean =>
  BROKEN_CODE.some((pattern) => pattern.test(message)) || isAmbiguous(message) || BAD_SELECTOR.test(API_CALL.exec(message)?.[2] ?? '');
/** A call outside of every assertion found more than one element, so it neither did nor read anything. */
const isAmbiguousCall = (message: string): boolean => !ASSERTION.test(message) && /^Error: strict mode violation: /.test(API_CALL.exec(message)?.[2] ?? '');
/** Playwright found more than one element. A value next to it would mean that one of them was read after all. */
const isAmbiguous = (message: string): boolean =>
  ASSERTION.test(message) ? STRICT_IN_ASSERTION.test(message) && !RECEIVED.test(message) : isAmbiguousCall(message);
/** An error that the spec itself ran into. The end of a killed run also leaves errors of calls that somebody cut off. */
const isOfTheSpec = (message: string): boolean => ASSERTION.test(message) || TIMED_OUT.test(API_CALL.exec(message)?.[2] ?? '') || provesItself(message);

function classifyMessage(message: string, input: FailureInput): FailureVerdict {
  const [first = ''] = message.split('\n');
  const suspect = (reason: string): FailureVerdict => verdict('app-suspect', reason);
  if (BROKEN_CODE.some((pattern) => pattern.test(message))) return verdict('script', `the spec cannot run: ${first}`);

  const page = input.aria_excerpt ?? '';
  if (ASSERTION.test(message)) {
    // A value next to it would mean that the element was found after all.
    if (STRICT_IN_ASSERTION.test(message) && !RECEIVED.test(message)) return verdict('script', `an assertion finds more than one element: ${locatorOf(message) ?? first}`);
    const target = NOT_FOUND_IN_ASSERTION.test(message) && !RECEIVED.test(message) ? roleAndName(locatorOf(message) ?? '') : null;
    const drift = target && input.drift?.find((entry) => entry.role === target.role && folded(entry.designed) === folded(target.name));
    // The guard allows no other new element inside an assertion, so nothing else here could be fixed.
    if (drift) return verdict('script', `the atlas shows ${drift.role} "${drift.designed}" as "${drift.observed}"`);
    return suspect(`an assertion failed: ${message.split('\n').find((line) => ASSERTION.test(line)) ?? first}`);
  }

  const call = API_CALL.exec(message);
  if (call) {
    const [, method, says] = call;
    if (says.startsWith('Error: strict mode violation: ')) return verdict('script', `${method} finds more than one element: ${locatorOf(message) ?? says}`);
    if (BAD_SELECTOR.test(says)) return verdict('script', `the selector is not valid: ${says}`);
    if (TIMED_OUT.test(says) && ACTIONS.has(method)) {
      const locator = locatorOf(message);
      if (locator === null || /^\s*-?\s*(?:\d+ × )?locator resolved to /m.test(message)) return suspect(`the control was there, but ${method} did not work on it: ${locator ?? first}`);
      if (printedErrorStatus(page) !== null) return suspect(`${method} found no control, because the page says status ${printedErrorStatus(page)}`);
      const wanted = roleAndName(locator);
      if (wanted && namedNodes(page).some((node) => node.role === wanted.role && folded(node.name).includes(folded(wanted.name)))) {
        return suspect(`${method} found no ${locator}, but the page shows one`);
      }
      return verdict('script', `${method} found no control: ${locator}`);
    }
  }
  if (AROUND_THE_TEST.some((pattern) => pattern.test(message))) return verdict('infra', first);
  return suspect(first === '' ? 'the run failed without an error text' : `no proof of a script error: ${first}`);
}

const messagesOf = (error: FailureInput['error']): string[] =>
  (typeof error === 'string' ? [error] : [...(error ?? [])]).map((entry) => messageOf(entry).replace(TEST_TIMEOUT_LINE, '').trim()).filter(Boolean);

/** What the trace says. A run that passed this time says nothing about the failure. */
function upstreamOf(input: FailureInput): Upstream | null {
  const { diagnostic, spec_source: source, test_case: testCase } = input;
  if (!diagnostic || diagnostic.passed_on_diagnostic_rerun || source === undefined || testCase === undefined) return null;
  return readUpstream({ trace: diagnostic.trace, source, testCase, contract: input.contract_slice ?? null, itemId: input.step?.itemId ?? null, line: input.step?.line ?? null });
}

/**
 * The class of one failed case. The order matters, and the first rule that fits decides:
 *
 * 1. A spec that never ran says nothing about the application, a broken environment nothing about the spec.
 *    A run that was killed because its time was up is the fault of its spec, unless one of its errors says something else.
 * 2. A 5xx or an answer against its document is a finding, whatever the draft did next.
 * 3. Passed once and then failed: a real bug of a repeated submission looks the same, so nobody fixes the test.
 *    Only a call that found more than one element is still the fault of its locator, because no outcome was checked with it.
 * 4. An error that proves itself is the fault of the script.
 * 5. Before the first check of an outcome the draft did not reach what it is about.
 * 6. Neither did it when an earlier call was refused, or lacked a field that the draft reads, or when the check reads its value from a refusal of the event
 *    (`eventRefused`: when no fix gets past that one, triage hears of it all the same).
 * 7. Nor when the event was refused over a field of which neither the case nor a document says anything.
 * 8. Any other failed check is a question about the application.
 */
export function classifyFailure(input: FailureInput): FailureVerdict {
  const [finding] = input.static_findings ?? [];
  if (finding !== undefined) return verdict('script', `a static check refuses the spec: ${finding}`);
  const infra = input.infra_error;
  const messages = messagesOf(input.error);
  const isKilled = infra?.code === 'run_timeout';
  if (isKilled) {
    // The runner calls it a timeout, too, when the browser or the connection never came up.
    const around = [infra.message, ...messages].map((message) => messageOf(message).replace(KILLED, '')).find((message) => AROUND_THE_TEST.some((pattern) => pattern.test(message)));
    if (around !== undefined) return verdict('infra', `${infra.code}: ${around}`);
  } else if (infra) {
    if (infra.code === 'spec_refused') return verdict('script', infra.message);
    // A spec that does not compile leaves no test result, and the runner calls that a driver failure.
    if (infra.code === 'driver' && BROKEN_CODE.some((pattern) => pattern.test(messageOf(infra.message)))) return verdict('script', `the spec cannot run: ${infra.message}`);
    return verdict('infra', `${infra.code}: ${infra.message}`);
  }
  const wrong = input.responses?.find((answer) => answer.off_contract === true || !(answer.status < 500));
  if (wrong) return verdict('app-suspect', `the application answered with status ${wrong.status}${wrong.off_contract ? ', which its contract does not allow' : ''}`);

  const verdicts = (isKilled ? messages.filter(isOfTheSpec) : messages).map((message) => classifyMessage(message, input));
  // One open question is enough: every error has to be proven before the whole failure is.
  const byError = verdicts.length === 0 ? (isKilled ? verdict('script', `${RUN_TIMED_OUT}: ${RUN_TIMED_OUT_WHY}`) : verdict('app-suspect', 'the run failed without an error that names a cause'))
    : verdicts.find((entry) => entry.class === 'app-suspect') ?? verdicts.find((entry) => entry.class === 'infra') ?? verdicts[0];
  if (byError.class === 'infra') return byError;

  const upstream = upstreamOf(input);
  if (upstream?.broken) return verdict('app-suspect', upstream.broken);
  const status = printedErrorStatus(input.aria_excerpt ?? '');
  if (status !== null && Number(status) >= 500) return byError.class === 'app-suspect' ? byError : verdict('app-suspect', `the page says status ${status}`);
  if (input.attempt_failed === 2 && !(messages.length > 0 && messages.every(isAmbiguousCall))) return verdict('state-dependent', `the first run passed and the second one failed: ${byError.reason}`);
  if (byError.class === 'script' && messages.some(provesItself)) return byError;

  const { phase = 'unknown', itemKind = null } = input.step ?? {};
  if (phase === 'before-oracle') return reached(`it failed before the first check of an outcome: ${byError.reason}`);
  if (byError.class === 'script') return byError;
  if (upstream?.reach && (itemKind === 'expectation' || phase === 'in-stimulus')) {
    return { ...reached(`the draft never reached what it checks: ${upstream.reach}`), ...(upstream.event_refused ? { eventRefused: true } : {}) };
  }
  return byError;
}

// ---------------------------------------------------------------- one cause behind many failures

export const MIN_CLUSTER_SIZE = 3;

export type FailedSpec = {
  case_id: string;
  spec_path: string;
  error: string | readonly string[] | null;
  /** The route or endpoint that failed, when the caller knows it. Used only when the error names no element. */
  route?: string | null;
  /** Where in its case the spec failed (`failedStepInfo`). */
  step?: Pick<FailedStepInfo, 'phase' | 'itemKind'>;
};

/** What the area knows about its pages. Without it a cluster has no cause. */
export type ClusterContext = {
  /** Every page that somebody saw: those of the atlas, and those on which a failed run ended. */
  pages: ReadonlyArray<{ nodes: readonly AriaNode[]; /** The page goes on, so a missing element proves nothing. */ truncated: boolean }>;
  /** Controls that the design names and that no page shows when it opens. A dialog or a menu may hold them. */
  not_seen_when_opened: readonly AriaNode[];
  /** Designed names that a page shows in another form. The atlas recorded that, so a fix may use the observed one. */
  renamed?: readonly AriaNode[];
};

/**
 * `drift`: no page of the area has the element, so no draft is worth a fix.
 * `repairable`: the drafts look for something in the wrong way or too early, and what
 * repairs one of them may repair all. `symptom`: they met at an element or a route
 * that is there; the cluster is worth a line for triage, and every case goes its own way.
 */
export type ClusterCause = 'drift' | 'repairable' | 'symptom';

export type FailureCluster = {
  kind: 'locator' | 'route';
  /** The normalized locator or route. */
  signature: string;
  case_ids: string[];
  spec_paths: string[];
  cause?: ClusterCause;
};

/** `/orders/17?x=1` and `/orders/18` are one route; so are two addresses that differ in the host. */
const routeSignature = (route: string): string =>
  route.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/\?[^#]*/g, '')
    .split('/').map((segment) => (/^(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24,})$/i.test(segment) ? '{id}' : segment)).join('/').replace(/(?<=[^/#])\/+$/, '') || '/';

/** What a failure looks for, and the error that says so. */
type Symptom = { kind: FailureCluster['kind']; signature: string; locator: string | null; message: string };

function symptomOf(failure: FailedSpec): Symptom | null {
  const messages = messagesOf(failure.error);
  for (const message of messages) {
    const locator = locatorOf(message);
    // `row-17` and `row-18` are the same mistake.
    if (locator !== null) return { kind: 'locator', signature: safeLine(locator.replace(/\d+/g, '#')), locator, message };
  }
  const named = messages.flatMap((message) => {
    const address = /^(?:Error: )?(?:page|frame)\.\w+: [^\n]*? at (\S+)/.exec(message)?.[1] ?? /^\s*-\s+→ [A-Z]+ (\S+)$/m.exec(message)?.[1];
    return address ? [{ address, message }] : [];
  })[0];
  const address = failure.route ?? named?.address;
  return address ? { kind: 'route', signature: safeLine(routeSignature(address)), locator: null, message: named?.message ?? messages[0] ?? '' } : null;
}

type Member = { failure: FailedSpec; symptom: Symptom };

/** Whether a cluster proves that the application lacks something. In doubt it does not: then a fix may be tried. */
function causeOf(kind: FailureCluster['kind'], members: readonly Member[], { pages, not_seen_when_opened: notSeen, renamed = [] }: ClusterContext): ClusterCause {
  // A value was read, so the element is there.
  if (members.some(({ symptom }) => RECEIVED.test(symptom.message))) return 'symptom';
  const mayBeTheDraft = ({ failure: { step }, symptom }: Member): boolean => isAmbiguous(symptom.message) || step?.phase === 'before-oracle' || step?.itemKind === 'setup';
  // A route has no locator that could be carried from one draft to the next.
  if (kind === 'route') return members.some(mayBeTheDraft) ? 'symptom' : 'drift';
  const isNowhere = ({ symptom }: Member): boolean => {
    const wanted = roleAndName(symptom.locator!);
    if (wanted === null || pages.length === 0) return false;
    const shows = (node: AriaNode): boolean => node.role === wanted.role && folded(node.name).includes(folded(wanted.name));
    // The case may name it in fewer words than the draft, or in more.
    const isDesigned = (node: AriaNode): boolean => shows(node) || (node.role === wanted.role && folded(wanted.name).includes(folded(node.name)));
    return ![...notSeen, ...renamed].some(isDesigned) && pages.every((page) => !page.truncated && !page.nodes.some(shows));
  };
  return members.every((member) => !mayBeTheDraft(member) && isNowhere(member)) ? 'drift' : 'repairable';
}

/**
 * Failures of at least `minClusterSize` specs at the same element or route. Two
 * failures of one spec count once. With a `context` every cluster has a cause, and
 * only a `drift` is a reason to give up on its drafts before anybody tried a fix.
 */
export function detectFailureClusters(failures: readonly FailedSpec[], minClusterSize: number = MIN_CLUSTER_SIZE, context?: ClusterContext): FailureCluster[] {
  const clusters = new Map<string, Member[]>();
  for (const failure of failures) {
    const symptom = symptomOf(failure);
    if (!symptom) continue;
    const key = `${symptom.kind}\0${symptom.signature}`;
    clusters.set(key, [...(clusters.get(key) ?? []), { failure, symptom }]);
  }
  const unique = (list: string[]): string[] => [...new Set(list)].sort(byText);
  return [...clusters.values()].map((members): FailureCluster => {
    const [{ symptom: { kind, signature } }] = members;
    return {
      kind, signature, case_ids: unique(members.map(({ failure }) => failure.case_id)), spec_paths: unique(members.map(({ failure }) => failure.spec_path)),
      ...(context ? { cause: causeOf(kind, members, context) } : {}),
    };
  }).filter((cluster) => cluster.spec_paths.length >= minClusterSize)
    .sort((a, b) => b.spec_paths.length - a.spec_paths.length || byText(a.kind, b.kind) || byText(a.signature, b.signature));
}

/** Whether a fix moved the failure to a later step of the case, which earns one more round. An unknown step proves nothing. */
export function didFailureAdvance(prevStepIndex: number | null | undefined, nextStepIndex: number | null | undefined): boolean {
  return Number.isSafeInteger(prevStepIndex) && Number.isSafeInteger(nextStepIndex) && (prevStepIndex as number) >= 0 && (nextStepIndex as number) > (prevStepIndex as number);
}
