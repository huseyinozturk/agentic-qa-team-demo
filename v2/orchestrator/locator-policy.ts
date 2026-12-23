// The one place that turns a target profile's `locators` section into rules.
//
// Prompts, the spec lint, the testability diff, the repair checks, spec
// publication, project setup and the report all ask this module instead of
// reading `profile.locators` themselves, so a prompt can never order a locator
// that the lint then refuses, and a missing test id has one meaning in every
// layer. Only `profile.ts`, which validates that section, reads it directly.
//
// - `testid-only` (the built-in TokenMart profile, and the default without a
//   profile): test ids come from app facts and a missing id blocks its cases.
//   The behavior of a frozen benchmark run is exactly what it was before this
//   module: `testids` and `forbid` were never lint rules there and still are not.
// - `semantic-first`: specs locate by accessible role, name, label, placeholder
//   or visible text. Test ids are an optional allowlist, and a missing one is
//   testability debt for the application team, never a blocker.
import { loadEffectiveProfile, type TargetProfile } from '../profile.ts';

export type LocatorMethod = 'getByTestId' | 'getByRole' | 'getByLabel' | 'getByPlaceholder' | 'getByText';
export type ForbiddenLocator = 'css' | 'xpath' | 'nth';

export type TestIdRule =
  /** testid-only: the ids the app renders (app-facts/testids.json) decide. */
  | { mode: 'app-facts' }
  | { mode: 'all' }
  | { mode: 'none' }
  | { mode: 'allowlist'; ids: readonly string[] };

export type LocatorPolicy = {
  strategy: 'testid-only' | 'semantic-first';
  semanticFirst: boolean;
  testIds: TestIdRule;
  /** Selector kinds the spec lint refuses. Empty under `testid-only`. */
  forbid: ReadonlySet<ForbiddenLocator>;
  /**
   * What a test id the design names but the app lacks means:
   * `blocking` sends it to the testability judge and holds publication;
   * `testability-debt` records it for the application team and blocks nothing.
   */
  missingTestId: 'blocking' | 'testability-debt';
  /** Locators a repair may write, strongest first. A repair never moves to a weaker one. */
  repairLocators: readonly LocatorMethod[];
  /**
   * What the profile lists, whatever the strategy. Under `testid-only` this is
   * a statement for the reader of the generated project files, never a lint rule.
   */
  declared: { testids: readonly string[]; forbid: readonly ForbiddenLocator[] };
};

/** Every locator call a repair may name in any policy; a policy narrows it. */
export const LOCATOR_METHODS: readonly LocatorMethod[] = Object.freeze<LocatorMethod[]>(['getByTestId', 'getByRole', 'getByLabel', 'getByPlaceholder', 'getByText']);

const TESTID_ONLY_REPAIR_LOCATORS: readonly LocatorMethod[] = Object.freeze<LocatorMethod[]>(['getByTestId', 'getByRole', 'getByLabel', 'getByText']);
const SEMANTIC_REPAIR_LOCATORS: readonly LocatorMethod[] = Object.freeze<LocatorMethod[]>(['getByRole', 'getByLabel', 'getByPlaceholder', 'getByText']);
/** An allowed test id is the last resort: it ranks below every semantic locator. */
const SEMANTIC_AND_TESTID_REPAIR_LOCATORS: readonly LocatorMethod[] = Object.freeze<LocatorMethod[]>([...SEMANTIC_REPAIR_LOCATORS, 'getByTestId']);

/**
 * Semantic locators a spec may already contain but a repair may not write.
 * The repair checks still track them, so one can never disappear unnoticed.
 */
const TRACKED_SEMANTIC_LOCATORS: ReadonlySet<string> = new Set(['getByAltText', 'getByTitle']);

function semanticTestIds(testids: TargetProfile['locators']['testids']): TestIdRule {
  if (testids === 'all') return Object.freeze({ mode: 'all' });
  // An omitted or empty list declares no test id, which is the same as `none`.
  if (testids === undefined || testids === 'none' || testids.length === 0) return Object.freeze({ mode: 'none' });
  return Object.freeze({ mode: 'allowlist', ids: Object.freeze([...new Set(testids)]) });
}

/**
 * The effective locator rules of a profile; no profile means the built-in
 * `testid-only` behavior. Every call returns its own frozen object and its own
 * `forbid` set, so no caller can change the rules another one reads.
 */
export function locatorPolicy(profile?: TargetProfile | null): LocatorPolicy {
  const section = profile?.locators;
  const declared = Object.freeze({
    testids: Object.freeze(Array.isArray(section?.testids) ? [...new Set(section.testids)] : []),
    forbid: Object.freeze([...(section?.forbid ?? [])]),
  });
  if (section?.strategy !== 'semantic-first') {
    return Object.freeze<LocatorPolicy>({
      strategy: 'testid-only',
      semanticFirst: false,
      testIds: Object.freeze({ mode: 'app-facts' }),
      forbid: new Set<ForbiddenLocator>(),
      missingTestId: 'blocking',
      repairLocators: TESTID_ONLY_REPAIR_LOCATORS,
      declared,
    });
  }
  const testIds = semanticTestIds(section.testids);
  return Object.freeze<LocatorPolicy>({
    strategy: 'semantic-first',
    semanticFirst: true,
    testIds,
    forbid: new Set(declared.forbid),
    missingTestId: 'testability-debt',
    repairLocators: testIds.mode === 'none' ? SEMANTIC_REPAIR_LOCATORS : SEMANTIC_AND_TESTID_REPAIR_LOCATORS,
    declared,
  });
}

/**
 * The policy of the profile stored in a control directory, for code that reads
 * a finished workspace. Without a readable profile the answer is `testid-only`:
 * there a pending test id request blocks, so a corrupt profile frees nothing.
 */
export function storedLocatorPolicy(controlDir: string): LocatorPolicy {
  try {
    return locatorPolicy(loadEffectiveProfile(controlDir));
  } catch {
    return locatorPolicy();
  }
}

/** True when the policy itself lets a spec use this literal test id (`app-facts` leaves that to the lint). */
export function policyAllowsTestId(policy: LocatorPolicy, id: string): boolean {
  switch (policy.testIds.mode) {
    case 'none':
      return false;
    case 'allowlist':
      return policy.testIds.ids.includes(id);
    default:
      return true;
  }
}

/**
 * Strength of a locator in a repair: higher is stronger, 0 is not allowed by
 * the policy. Under `semantic-first`, getByAltText and getByTitle weigh as much
 * as getByText, so replacing one with a stronger locator is an upgrade and
 * replacing one with a test id is not.
 */
export function repairLocatorRank(policy: LocatorPolicy, method: string): number {
  const name = policy.semanticFirst && TRACKED_SEMANTIC_LOCATORS.has(method) ? 'getByText' : method;
  const index = policy.repairLocators.indexOf(name as LocatorMethod);
  return index < 0 ? 0 : policy.repairLocators.length - index;
}

/** True when `locator` is one complete-looking call to one of `methods`, such as `getByRole('button', { name: 'Save' })`. */
export function startsWithLocatorCall(locator: unknown, methods: readonly LocatorMethod[]): locator is string {
  if (typeof locator !== 'string') return false;
  const call = /^(\w+)\(\s*[^\s)][\s\S]*\)$/.exec(locator.trimEnd());
  return call !== null && (methods as readonly string[]).includes(call[1]);
}

/**
 * True when a pending `testid-request` is advice instead of a blocker: only
 * under a semantic-first profile, and only when the item is well formed. A
 * malformed one keeps blocking, so a corrupt inbox never reads as clean.
 */
export function pendingTestIdRequestIsDebt(policy: LocatorPolicy, payload: unknown): boolean {
  if (!policy.semanticFirst || typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
  const cases = (payload as { blocks_cases?: unknown }).blocks_cases;
  return Array.isArray(cases) && cases.length > 0 && Array.from(cases).every((id) => typeof id === 'string' && id.trim().length > 0);
}
