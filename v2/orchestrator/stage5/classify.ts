// Step 5.4a: whose fault a failed draft is, decided by code
// (docs/adr/stage5-packet-decomposition.md).
//
// `script` opens the draft fix, so it needs a proof: the error itself says that
// the spec cannot run or cannot find what it acts on. `infra` needs a failure
// around the test. Everything else is `app-suspect` and goes to triage, because
// a wrong "script" could teach a test to accept a bug, while a wrong
// "app-suspect" only costs somebody a look.
//
// Messages of the application can stand inside an error, so only the first line
// of an error and the lines Playwright itself writes are read as a statement.
import type { InfraErrorRecord } from '../infra-error.ts';
import type { AutomationDriftFinding } from '../../schemas.ts';
import { namedNodes, printedErrorStatus } from './aria-page.ts';
import { byText, safeLine, scrubbed } from './shared.ts';

export type FailureClass = 'script' | 'app-suspect' | 'infra';
export type FailureVerdict = { class: FailureClass; reason: string };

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
/** Calls that operate a control. Waiting for something or reading it may be the check of an outcome, so those are not here. */
const ACTIONS: ReadonlySet<string> = new Set([
  'blur', 'check', 'clear', 'click', 'dblclick', 'dispatchEvent', 'dragAndDrop', 'dragTo', 'fill', 'focus', 'hover', 'press',
  'pressSequentially', 'scrollIntoViewIfNeeded', 'selectOption', 'selectText', 'setChecked', 'setInputFiles', 'tap', 'type', 'uncheck',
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

const verdict = (kind: FailureClass, reason: string): FailureVerdict => ({ class: kind, reason: safeLine(reason) });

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

/**
 * The class of one failed case. The order matters: a spec that never ran says
 * nothing about the application, a broken environment nothing about the spec, and
 * an answer of the server that is wrong by itself outweighs what the spec did next.
 */
export function classifyFailure(input: FailureInput): FailureVerdict {
  const [finding] = input.static_findings ?? [];
  if (finding !== undefined) return verdict('script', `a static check refuses the spec: ${finding}`);
  const infra = input.infra_error;
  if (infra) {
    if (infra.code === 'spec_refused') return verdict('script', infra.message);
    // A spec that does not compile leaves no test result, and the runner calls that a driver failure.
    if (infra.code === 'driver' && BROKEN_CODE.some((pattern) => pattern.test(messageOf(infra.message)))) return verdict('script', `the spec cannot run: ${infra.message}`);
    return verdict('infra', `${infra.code}: ${infra.message}`);
  }
  const wrong = input.responses?.find((answer) => answer.off_contract === true || !(answer.status < 500));
  if (wrong) return verdict('app-suspect', `the application answered with status ${wrong.status}${wrong.off_contract ? ', which its contract does not allow' : ''}`);

  const messages = (typeof input.error === 'string' ? [input.error] : [...(input.error ?? [])]).map((error) => messageOf(error).replace(TEST_TIMEOUT_LINE, '').trim()).filter(Boolean);
  if (messages.length === 0) return verdict('app-suspect', 'the run failed without an error that names a cause');
  const verdicts = messages.map((message) => classifyMessage(message, input));
  // One open question is enough: every error has to be proven before the whole failure is.
  return verdicts.find((entry) => entry.class === 'app-suspect') ?? verdicts.find((entry) => entry.class === 'infra') ?? verdicts[0];
}

// ---------------------------------------------------------------- one cause behind many failures

export const MIN_CLUSTER_SIZE = 3;

export type FailedSpec = {
  case_id: string;
  spec_path: string;
  error: string | readonly string[] | null;
  /** The route or endpoint that failed, when the caller knows it. Used only when the error names no element. */
  route?: string | null;
};

export type FailureCluster = {
  kind: 'locator' | 'route';
  /** The normalized locator or route. */
  signature: string;
  case_ids: string[];
  spec_paths: string[];
};

/** `/orders/17?x=1` and `/orders/18` are one route; so are two addresses that differ in the host. */
const routeSignature = (route: string): string =>
  route.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/\?[^#]*/g, '')
    .split('/').map((segment) => (/^(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24,})$/i.test(segment) ? '{id}' : segment)).join('/').replace(/(?<=[^/#])\/+$/, '') || '/';

function signatureOf(failure: FailedSpec): { kind: FailureCluster['kind']; signature: string } | null {
  const messages = (typeof failure.error === 'string' ? [failure.error] : [...(failure.error ?? [])]).map(messageOf);
  for (const message of messages) {
    const locator = locatorOf(message);
    // `row-17` and `row-18` are the same mistake.
    if (locator !== null) return { kind: 'locator', signature: safeLine(locator.replace(/\d+/g, '#')) };
  }
  const address = failure.route ?? messages.map((message) => /^(?:Error: )?(?:page|frame)\.\w+: [^\n]*? at (\S+)/.exec(message)?.[1] ?? /^\s*-\s+→ [A-Z]+ (\S+)$/m.exec(message)?.[1]).find(Boolean);
  return address ? { kind: 'route', signature: safeLine(routeSignature(address)) } : null;
}

/**
 * Failures of at least `minClusterSize` specs at the same element or route. Then
 * the atlas, the drift or the application is the finding, and no single spec is
 * worth a fix. Two failures of one spec count once.
 */
export function detectFailureClusters(failures: readonly FailedSpec[], minClusterSize: number = MIN_CLUSTER_SIZE): FailureCluster[] {
  const clusters = new Map<string, FailureCluster>();
  for (const failure of failures) {
    const found = signatureOf(failure);
    if (!found) continue;
    const key = `${found.kind}\0${found.signature}`;
    const cluster = clusters.get(key) ?? { ...found, case_ids: [], spec_paths: [] };
    cluster.case_ids.push(failure.case_id);
    cluster.spec_paths.push(failure.spec_path);
    clusters.set(key, cluster);
  }
  const unique = (list: string[]): string[] => [...new Set(list)].sort(byText);
  return [...clusters.values()].map((cluster) => ({ ...cluster, case_ids: unique(cluster.case_ids), spec_paths: unique(cluster.spec_paths) }))
    .filter((cluster) => cluster.spec_paths.length >= minClusterSize)
    .sort((a, b) => b.spec_paths.length - a.spec_paths.length || byText(a.kind, b.kind) || byText(a.signature, b.signature));
}

/** Whether a fix moved the failure to a later step of the case, which earns one more round. An unknown step proves nothing. */
export function didFailureAdvance(prevStepIndex: number | null | undefined, nextStepIndex: number | null | undefined): boolean {
  return Number.isSafeInteger(prevStepIndex) && Number.isSafeInteger(nextStepIndex) && (prevStepIndex as number) >= 0 && (nextStepIndex as number) > (prevStepIndex as number);
}
