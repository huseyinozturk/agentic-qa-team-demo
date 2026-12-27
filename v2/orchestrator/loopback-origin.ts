// Loopback addresses with a port in cases and specs (real).
//
// Where the application listens is a fact of one run: a developer's machine, a
// CI job and an isolated copy each have their own port. A document often names
// one ("Base URL (local default): ..."). A case that turns it into a check
// cannot pass anywhere else, although nothing is wrong with the application,
// and the engineer who has to automate that case can only copy the mistake. So
// both sides refuse it for a project target: the cases gate before a spec
// exists, and `spec_lint` in the spec.
//
// An address can also be test data, for example the target of a webhook that
// must be refused. A case says so in `input_values`, the schema's field for
// literal inputs, and then both sides accept it. The application's own port is
// never test data: that would only be the same mistake in another field.
import type { TestCase } from '../schemas.ts';
import type { TargetProfile } from '../profile.ts';

export const LOOPBACK_RULE = 'loopback-origin';

/**
 * `localhost`, `*.localhost`, 127.0.0.0/8, the unspecified address and their IPv6
 * forms, with a port. A scheme may stand before it. A name may end with the dot of
 * the DNS root, and an IPv6 address may write its zeros in any way: `[0::1]`,
 * `[::0]`, `[0:0:0:0:0:0:0:1]`, `[::ffff:7f00:1]`.
 */
const LOOPBACK_RE = new RegExp(
  String.raw`(?<![\w.-])(?:(?:[a-z0-9-]+\.)*localhost\.?|127(?:\.\d{1,3}){3}\.?|0\.0\.0\.0\.?|\[(?:` +
  // The value 0 or 1: all eight groups, or `::` for some of them.
  String.raw`(?:0{1,4}:){7}0{0,3}[01]|(?:0{1,4}(?::0{1,4}){0,6})?::(?:(?:0{1,4}:){0,6}0{0,3}[01])?` +
  // An IPv4 loopback address inside an IPv6 one.
  String.raw`|(?:(?:0{1,4}:){5}|(?:0{1,4}(?::0{1,4}){0,4})?::(?:0{1,4}:){0,4})ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})` +
  String.raw`)\]):(\d{1,5})(?!\d)`,
  'gi',
);

/** Every loopback address with a port in a text, in lower case and without its scheme: `127.0.0.1:3100`. */
export function loopbackOrigins(text: string): string[] {
  return [...new Set([...text.matchAll(LOOPBACK_RE)].map((match) => match[0].toLowerCase()))];
}

const portOf = (origin: string): string => origin.slice(origin.lastIndexOf(':') + 1);

/** The ports at which the profile's own surfaces answer. */
function ownPorts(profile: TargetProfile): Set<string> {
  const ports = new Set<string>();
  for (const { enabled, base_url } of [profile.surfaces.api, profile.surfaces.web]) {
    if (enabled) for (const origin of loopbackOrigins(base_url)) ports.add(portOf(origin));
  }
  return ports;
}

/** The loopback addresses a case declares as input of its test. */
export function loopbackTestData(testCase: TestCase | undefined, profile: TargetProfile): Set<string> {
  const own = ownPorts(profile);
  const inputs = (testCase?.steps ?? []).flatMap((step) => (step.items ?? []).flatMap((item) => item.input_values ?? []));
  return new Set(inputs.flatMap((input) => loopbackOrigins(String(input))).filter((origin) => !own.has(portOf(origin))));
}

/**
 * What the ready cases of a project say about loopback addresses with a port.
 * A blocked case is not automated, and the bench app's cases keep their rules.
 */
export function caseLoopbackProblems(cases: readonly TestCase[], profile: TargetProfile | undefined): string[] {
  if (profile === undefined || profile.project === 'tokenmart') return [];
  const problems: string[] = [];
  for (const testCase of cases) {
    if (testCase.status !== 'ready') continue;
    const testData = loopbackTestData(testCase, profile);
    const check = (where: string, ...values: unknown[]): void => {
      const text = values.filter((value) => typeof value === 'string').join('\n');
      const named = loopbackOrigins(text).filter((origin) => !testData.has(origin));
      if (named.length === 0) return;
      problems.push(
        `case ${testCase.id} ${where} names the loopback address ${named.join(', ')}, which is true for one machine only; ` +
        'say "the configured API base URL" or "the configured web base URL" instead. ' +
        "A source that only documents a local default address is informational, not testable. An address that is input of the test, not the application's own, belongs in input_values of the item that uses it",
      );
    };
    check('title', testCase.title);
    check('can_fail_rationale', testCase.can_fail_rationale);
    check('design_targets', ...(testCase.design_targets ?? []).map((target) => target.point));
    check('special_setup', testCase.special_setup);
    check('stimulus_contract', testCase.stimulus_contract?.stimulus_action, testCase.stimulus_contract?.discriminating_data);
    for (const [index, step] of testCase.steps.entries()) {
      check(`step ${index + 1}`, step.action, step.expected);
      for (const item of step.items ?? []) {
        check(`item ${item.id}`, item.text, item.expected_value, item.derived_from, ...(item.input_values ?? []));
      }
    }
  }
  return problems;
}
