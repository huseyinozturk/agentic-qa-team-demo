// Which forbidden transitions tell the most about a lifecycle? (real)
//
// A lifecycle with many forbidden pairs is sampled, not tested in full: one
// refusal per state. That sample can miss the two mistakes applications make
// most, letting an object go backwards and letting it jump over a step. This
// module finds the pairs that would show them. It is pure: the same design
// always gives the same answer, and no name of an application is known here.
import type { StateTransitionDesign } from '../schemas.ts';
import { comparableText, termMatches, type LanguageCuePack } from './cue-packs.ts';

/**
 * `regression`: the event leads to an earlier state. `skip`: it leads to a
 * later state that is only reached through another one. `terminal_exit`: it
 * would lead out of a state that no transition leaves.
 */
export type TransitionSample = 'regression' | 'skip' | 'terminal_exit';

export const SAMPLE_LABEL: Readonly<Record<TransitionSample, string>> = {
  regression: 'backward',
  skip: 'skipped step',
  terminal_exit: 'terminal exit',
};

type Edges = ReadonlyMap<string, ReadonlySet<string>>;
/** For each state, every state it reaches and the steps the shortest way takes. */
type Reach = ReadonlyMap<string, ReadonlyMap<string, number>>;

/** Which state leads to which; an event that leaves an object where it is ("edit" in draft) leads nowhere. */
function edgesOf(design: StateTransitionDesign): Edges {
  const edges = new Map<string, Set<string>>(design.states.map((state) => [state, new Set()]));
  for (const { from, to } of design.transitions) if (from !== to) edges.get(from)?.add(to);
  return edges;
}

/** Steps from `start` to every state it reaches, the shortest way. */
function distances(start: string, edges: Edges): Map<string, number> {
  const found = new Map([[start, 0]]);
  for (const [state, steps] of found) {
    for (const next of edges.get(state) ?? []) if (!found.has(next)) found.set(next, steps + 1);
  }
  return found;
}

/** States that some chain of transitions joins, whatever its direction, carry the same label. */
function componentsOf(states: readonly string[], edges: Edges): Map<string, number> {
  const joined = new Map<string, Set<string>>(states.map((state) => [state, new Set()]));
  for (const [from, next] of edges) {
    for (const to of next) {
      joined.get(from)?.add(to);
      joined.get(to)?.add(from);
    }
  }
  const component = new Map<string, number>();
  for (const [index, state] of states.entries()) {
    if (component.has(state)) continue;
    for (const member of distances(state, joined).keys()) component.set(member, index);
  }
  return component;
}

/**
 * How far along its lifecycle each state is: the longest way from the start,
 * so that a shortcut does not put a late state before the steps it jumps over.
 * An edge that closes a loop does not count. A state without any transition
 * has no place.
 */
function inferredOrder(states: readonly string[], edges: Edges): Map<string, number> {
  const entered = new Set([...edges.values()].flatMap((next) => [...next]));
  const leaves = states.filter((state) => (edges.get(state)?.size ?? 0) > 0);
  // Depth first from each start; an edge back to a state still being visited closes a loop.
  const done: string[] = [];
  const visited = new Set<string>();
  const open = new Set<string>();
  const forward = new Map<string, string[]>(states.map((state) => [state, []]));
  const visit = (start: string): void => {
    const path = [{ state: start, next: [...(edges.get(start) ?? [])] }];
    visited.add(start);
    open.add(start);
    while (path.length > 0) {
      const { state, next } = path[path.length - 1];
      const to = next.shift();
      if (to === undefined) {
        path.pop();
        open.delete(state);
        done.push(state);
        continue;
      }
      if (open.has(to)) continue;
      forward.get(state)?.push(to);
      if (visited.has(to)) continue;
      visited.add(to);
      open.add(to);
      path.push({ state: to, next: [...(edges.get(to) ?? [])] });
    }
  };
  for (const state of leaves) if (!entered.has(state)) visit(state);
  // A lifecycle that is one loop starts at the state the design lists first.
  for (const state of leaves) if (!visited.has(state)) visit(state);

  const order = new Map<string, number>();
  for (const state of done.reverse()) {
    const place = order.get(state) ?? 0;
    order.set(state, place);
    for (const to of forward.get(state) ?? []) order.set(to, Math.max(order.get(to) ?? 0, place + 1));
  }
  return order;
}

/**
 * The order of a declared state set that holds every state of the design and
 * does not contradict its transitions: a transition may lead to an earlier
 * state only when it closes a loop.
 */
function declaredOrder(
  states: readonly string[],
  edges: Edges,
  reach: Reach,
  stateSets: Readonly<Record<string, readonly string[]>>,
  packs: readonly LanguageCuePack[],
): Map<string, number> | undefined {
  const plain = (value: string): string => comparableText(value.replace(/[_\s-]+/g, ' '), packs);
  for (const set of Object.values(stateSets)) {
    const places = new Map(set.map((word, index) => [plain(word), index]));
    const order = new Map<string, number>();
    for (const state of states) {
      const place = places.get(plain(state));
      if (place !== undefined) order.set(state, place);
    }
    if (order.size !== states.length) continue;
    const agrees = states.every((from) =>
      [...(edges.get(from) ?? [])].every((to) => order.get(to)! > order.get(from)! || reach.get(to)?.has(from) === true),
    );
    if (agrees) return order;
  }
  return undefined;
}

/**
 * The states an event names ("set back to draft"). A name that only stands
 * inside a longer one is not meant: "mark not approved" names `not_approved`,
 * never `approved`.
 */
function namedStates(event: string, states: readonly string[], packs: readonly LanguageCuePack[]): string[] {
  const named = new Set<string>();
  for (const pack of packs) {
    const spans = states.flatMap((state) =>
      termMatches(event, state, pack, { contiguous: true }).map((words) => ({ state, from: words[0], to: words[words.length - 1] })),
    );
    for (const span of spans) {
      const isInside = spans.some(
        (other) => other.from <= span.from && other.to >= span.to && other.to - other.from > span.to - span.from,
      );
      if (!isInside) named.add(span.state);
    }
  }
  return states.filter((state) => named.has(state));
}

/** The states an event leads to. Only an event that no transition uses is read by its name. */
function targetsOf(event: string, design: StateTransitionDesign, packs: readonly LanguageCuePack[]): string[] {
  const used = design.transitions.filter((transition) => transition.event === event);
  if (used.length === 0) return namedStates(event, design.states, packs);
  return [...new Set(used.filter(({ from, to }) => from !== to).map(({ to }) => to))];
}

/**
 * What each forbidden pair would show, keyed by `point`. A pair is left out
 * when the design does not tell where its event leads, or when the two states
 * belong to separate lifecycles, which have no common order.
 */
export function classifyForbiddenTransitions(
  design: StateTransitionDesign,
  forbidden: ReadonlyArray<{ point: string; from: string; event: string }>,
  stateSets: Readonly<Record<string, readonly string[]>>,
  packs: readonly LanguageCuePack[],
): Map<string, TransitionSample[]> {
  const edges = edgesOf(design);
  const reach: Reach = new Map(design.states.map((state) => [state, distances(state, edges)]));
  const component = componentsOf(design.states, edges);
  const declared = declaredOrder(design.states, edges, reach, stateSets, packs);
  const order = declared ?? inferredOrder(design.states, edges);
  const targets = new Map(design.events.map((event) => [event, targetsOf(event, design, packs)]));

  const samples = new Map<string, TransitionSample[]>();
  for (const { point, from, event } of forbidden) {
    const leadsTo = targets.get(event) ?? [];
    const place = order.get(from);
    const everyTarget = (test: (to: string, at: number) => boolean): boolean =>
      place !== undefined &&
      leadsTo.length > 0 &&
      leadsTo.every((to) => order.has(to) && component.get(to) === component.get(from) && test(to, order.get(to)!));
    // Without a declared order, "earlier" needs proof: the lifecycle leads from there to here.
    const isEarlier = (to: string, at: number): boolean => at < place! && (declared !== undefined || reach.get(to)?.has(from) === true);
    const isBehindAStep = (to: string, at: number): boolean => at > place! && (reach.get(from)?.get(to) ?? 0) >= 2;
    const found: TransitionSample[] = [];
    if (everyTarget(isEarlier)) found.push('regression');
    if (everyTarget(isBehindAStep)) found.push('skip');
    if (edges.get(from)?.size === 0 && leadsTo.some((to) => to !== from)) found.push('terminal_exit');
    if (found.length > 0) samples.set(point, found);
  }
  return samples;
}
