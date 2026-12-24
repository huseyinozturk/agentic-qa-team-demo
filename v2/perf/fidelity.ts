// Whether a replay with one virtual user did what the trace says (real, Phase 4b
// of docs/adr/startup-onboarding-roadmap.md).
//
// An exit code of 0 from k6 only means "it ran", so the verdict comes from here.
// The calls k6 sent are compared with the calls the script was compiled from, in
// five ways: how many (in the journey and in each wave), the method, the path
// template, the status class, and the order. Waves are compared strictly in
// order. The calls inside a parallel wave are compared as a set, because their
// order is different each time.
//
// One difference fails the check. A script that fails it is not the journey that
// was recorded, so a larger run with it would measure something else.
//
// Pure.
import type { ExpectedCall, ExpectedWave, FidelityDifference, FidelityDimension, ReplayFact } from './types.ts';

/** What came back from k6: the calls it sent, and its own count of iterations and requests. */
export type Replay = { facts: ReplayFact[]; iterations: number; http_reqs: number; problem: string | null };

type Call = Omit<ReplayFact, 'wave'>;
type Placed = { wave: number; call: Call };

const FIELDS = ['method', 'path_template', 'status_class'] as const;

/** The surface is a part of the address, so it is named and compared with the path. */
const field = (call: Call, name: (typeof FIELDS)[number]): string => (name === 'path_template' ? `${call.surface} ${call.path_template}` : call[name]);
const show = (call: Call): string => FIELDS.map((name) => field(call, name)).join(' ');
const calls = (count: number): string => `${count} call(s)`;

const placed = ({ wave, method, surface, path_template, status_class }: ReplayFact): Placed => ({ wave, call: { method, surface, path_template, status_class } });
const expectedFacts = (waves: readonly ExpectedWave[]): Placed[] =>
  waves.flatMap(({ wave, calls: inWave }) => inWave.map((call: ExpectedCall) => placed({ wave, ...call })));

/** Take out of both lists what is the same in both, one for one. */
function takeEqual(expected: Placed[], observed: Placed[], equal: (a: Placed, b: Placed) => boolean): Array<[Placed, Placed]> {
  const found: Array<[Placed, Placed]> = [];
  for (const one of [...expected]) {
    const at = observed.findIndex((other) => equal(one, other));
    if (at < 0) continue;
    found.push([one, observed.splice(at, 1)[0]!]);
    expected.splice(expected.indexOf(one), 1);
  }
  return found;
}

/** Pair calls that differ in as few fields as possible, and say in which. */
function fieldDifferences(expected: Placed[], observed: Placed[], sameWave: boolean): FidelityDifference[] {
  const pairs = [1, 2, 3].flatMap((most) => takeEqual(expected, observed, (a, b) =>
    (!sameWave || a.wave === b.wave) && FIELDS.filter((name) => field(a.call, name) !== field(b.call, name)).length <= most));
  return pairs.flatMap(([one, other]) => FIELDS
    .filter((name) => field(one.call, name) !== field(other.call, name))
    .map((name) => ({ dimension: name, wave: one.wave, expected: show(one.call), observed: show(other.call) })));
}

const countIn = (list: readonly Placed[], wave: number): number => list.filter((item) => item.wave === wave).length;

/** Every difference between the expected and the observed calls; none means the replay is faithful. */
export function compareReplay(waves: readonly ExpectedWave[], replay: Replay): FidelityDifference[] {
  const expected = expectedFacts(waves);
  const observed = replay.facts.map(placed);
  const difference = (dimension: FidelityDimension, wave: number | null, wanted: string, got: string): FidelityDifference => ({ dimension, wave, expected: wanted, observed: got });
  const found: FidelityDifference[] = [];

  if (replay.problem !== null) found.push(difference('replay', null, 'the journey runs to its end', replay.problem));
  if (replay.iterations !== 1) found.push(difference('replay', null, '1 iteration', `${replay.iterations} iteration(s)`));
  if (replay.http_reqs !== observed.length) found.push(difference('count', null, `${calls(observed.length)} noted by the script`, `${calls(replay.http_reqs)} counted by k6`));
  if (expected.length !== observed.length) found.push(difference('count', null, calls(expected.length), calls(observed.length)));
  for (const wave of new Set([...expected, ...observed].map((item) => item.wave).sort((a, b) => a - b))) {
    if (countIn(expected, wave) !== countIn(observed, wave)) found.push(difference('count', wave, calls(countIn(expected, wave)), calls(countIn(observed, wave))));
  }
  const backwards = observed.find((item, index) => index > 0 && item.wave < observed[index - 1]!.wave);
  if (backwards) found.push(difference('order', backwards.wave, 'waves one after the other', `${show(backwards.call)} after a later wave`));

  // First what is right, then the right call in the wrong place, then what is left.
  const equalCall = (a: Placed, b: Placed): boolean => show(a.call) === show(b.call);
  takeEqual(expected, observed, (a, b) => a.wave === b.wave && equalCall(a, b));
  for (const [one, other] of takeEqual(expected, observed, equalCall)) {
    found.push(difference('order', one.wave, `${show(one.call)} in wave ${one.wave}`, `in wave ${other.wave}`));
  }
  found.push(...fieldDifferences(expected, observed, true), ...fieldDifferences(expected, observed, false));
  for (const { wave, call } of expected) found.push(difference('count', wave, show(call), 'not sent'));
  for (const { wave, call } of observed) found.push(difference('count', wave, 'no such call', show(call)));
  return found;
}
