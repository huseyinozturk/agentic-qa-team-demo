// Which check item a network call belongs to (real, Phase 4a of
// docs/adr/startup-onboarding-roadmap.md). Only for a spec: a route profile has
// no checks, so nothing here is ever called for one.
//
// The rule, by the time a call STARTED:
// 1. Inside a `test.step` whose title names one item: that item. Of nested steps
//    the innermost one that names an item counts.
// 2. Else inside the window of an `expect` whose message names one item. The
//    window ends when the check ends, because a check waits for the page. It
//    begins with the last action of the test before the check (a click, a
//    navigation), because that action set off what the check waits for. It never
//    reaches back behind the end of an earlier check or step that names an item.
//    Without an action in between it begins with the check itself.
// 3. Else no item. The same goes for a call that lies in the windows of two
//    different items, as checks that run at the same time can have.
//
// So a call is rather left without an item than given to a wrong one. It is a
// statement about time, not about cause: a timer of the page that fires inside
// the window is counted for the check too.
//
// Pure.
import { UNATTRIBUTED, type Attribution, type RawMark } from './types.ts';

/**
 * Playwright notes the start of an action in whole milliseconds of the test's
 * clock, the browser the start of a call by its own. Measured on one machine they
 * differ by about 1 ms.
 */
const CLOCK_SKEW_MS = 2;
/** What separates the end of one window from the start of the next. */
const TICK_MS = 0.001;

export type CheckWindow = { item_id: string; kind: 'expect' | 'step'; from: number; started_at: number; ended_at: number; mark: number };

export type SpecAttribution = {
  checks: CheckWindow[];
  attributionOf: (startedAt: number) => Attribution;
  /** How many actions of the spec had started by then. */
  stepOf: (startedAt: number) => number;
};

/** The one item a mark names; null when it names several, or one that is not an item of this spec's case. */
function itemOf(mark: RawMark, isItem: (id: string) => boolean): string | null {
  const [id, ...others] = mark.item_ids;
  return id !== undefined && others.length === 0 && isItem(id) ? id : null;
}

/** Whether the mark `inner` is the step `outer` or lies in it. */
function isWithin(marks: readonly RawMark[], inner: number, outer: number): boolean {
  for (let index: number | null = inner; index !== null; index = marks[index]!.inside) if (index === outer) return true;
  return false;
}

/** The windows of all checks and steps. The marks come in the order in which they started. */
function checkWindows(marks: readonly RawMark[], isItem: (id: string) => boolean): CheckWindow[] {
  const windows: CheckWindow[] = [];
  let test = 0;
  let lastAction: number | null = null;
  let lastEnd = Number.NEGATIVE_INFINITY;
  let open: CheckWindow[] = [];
  for (const [index, mark] of marks.entries()) {
    if (mark.test !== test) {
      test = mark.test;
      lastAction = null;
      lastEnd = Number.NEGATIVE_INFINITY;
      open = [];
    }
    if (mark.kind === 'action') {
      lastAction = mark.started_at;
      continue;
    }
    const id = itemOf(mark, isItem);
    if (id === null) continue;
    // No window reaches back behind the end of an earlier one. A step around this mark is not over yet.
    const isOver = (earlier: CheckWindow): boolean => earlier.ended_at <= mark.started_at && !isWithin(marks, index, earlier.mark);
    for (const earlier of open) if (isOver(earlier)) lastEnd = Math.max(lastEnd, earlier.ended_at);
    open = open.filter((earlier) => !isOver(earlier));
    const setOffAt = mark.kind === 'step' ? mark.started_at : lastAction;
    const from = setOffAt === null ? mark.started_at : Math.min(mark.started_at, Math.max(setOffAt - CLOCK_SKEW_MS, lastEnd + TICK_MS));
    const window: CheckWindow = { item_id: id, kind: mark.kind, from, started_at: mark.started_at, ended_at: mark.ended_at, mark: index };
    open.push(window);
    windows.push(window);
  }
  return windows;
}

export function attributeSpec(marks: readonly RawMark[], isItem: (id: string) => boolean): SpecAttribution {
  const checks = checkWindows(marks, isItem);
  const steps = checks.filter((check) => check.kind === 'step');
  const expects = checks.filter((check) => check.kind === 'expect');
  const actions = marks.filter((mark) => mark.kind === 'action').map((mark) => mark.started_at - CLOCK_SKEW_MS).sort((a, b) => a - b);
  const around = (windows: CheckWindow[], at: number): CheckWindow[] => windows.filter((window) => window.from <= at && at <= window.ended_at);

  const attributionOf = (at: number): Attribution => {
    const inSteps = around(steps, at);
    if (inSteps.length > 0) {
      const innermost = inSteps.at(-1)!;
      const oneChain = inSteps.every((step) => isWithin(marks, innermost.mark, step.mark));
      if (!oneChain && new Set(inSteps.map((step) => step.item_id)).size > 1) return UNATTRIBUTED;
      return { attribution: 'attributed', item_id: innermost.item_id, attribution_basis: 'step' };
    }
    const found = around(expects, at);
    if (found.length === 0 || new Set(found.map((check) => check.item_id)).size > 1) return UNATTRIBUTED;
    const during = found.some((check) => check.started_at <= at);
    return { attribution: 'attributed', item_id: found[0]!.item_id, attribution_basis: during ? 'expect' : 'before_expect' };
  };
  const stepOf = (at: number): number => {
    let count = 0;
    while (count < actions.length && actions[count]! <= at) count += 1;
    return count;
  };
  return { checks, attributionOf, stepOf };
}
