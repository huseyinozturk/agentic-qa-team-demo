// What a saved trace says about the network use of a page (real, Phase 4a of
// docs/adr/startup-onboarding-roadmap.md). `$0`: rules, no model.
//
// Every finding is advice for a person (`observed_only`). None is a defect, none
// changes a verdict, and none is a performance requirement: one run on one
// machine shows a pattern, not a load limit.
//
// The rules look at the calls of one route and one step together, because calls
// of different steps were set off by different actions. They prefer to miss a
// pattern over reporting a wrong one:
// - "The same call" means the same method, address, query values and body
//   (`resource`), so the next page of a list is no duplicate.
// - A call that follows a failed or cancelled one is a retry: no duplicate and no
//   polling.
// - A call the profile refused was never answered, so it proves nothing.
//
// Pure: the same trace always gives the same profile.
import {
  type AnalysisThresholds,
  type AssetRow,
  type InventoryRow,
  type PerfCaveat,
  type PerfFinding,
  type PerfProfile,
  type PerfTrace,
  type TraceRequest,
} from './types.ts';

export const DEFAULT_THRESHOLDS: AnalysisThresholds = {
  duplicate_window_ms: 1_000,
  n_plus_one_min_calls: 3,
  waterfall_min_depth: 3,
  waterfall_max_gap_ms: 100,
  polling_min_calls: 3,
  polling_min_interval_ms: 200,
  polling_max_jitter: 0.5,
  large_payload_bytes: 512 * 1024,
};

/** Chains reported for one step of one route; a longer list helps nobody. */
const MAX_CHAINS = 10;
/** What a page loads to render: counted here, and left out of a load script (replay-plan.ts). */
export const ASSET_TYPES: ReadonlySet<string> = new Set(['script', 'stylesheet', 'image', 'font', 'media', 'texttrack', 'manifest', 'other']);

export const STRICT_MODE_CAVEAT: PerfCaveat = {
  code: 'react_strict_mode',
  text:
    'A development build of React runs effects twice in StrictMode, so every call an effect makes can appear twice. ' +
    'Confirm a duplicate_call on a production build before anybody works on it.',
};

const isData = (request: TraceRequest): boolean =>
  (request.resource_type === 'xhr' || request.resource_type === 'fetch') && request.method !== 'OPTIONS' && request.status_class !== 'blocked';
/** 304 confirms what the browser has, so the call was answered. */
const succeeded = (request: TraceRequest): boolean => request.status_class === '2xx' || request.status === 304;
const endOf = (request: TraceRequest): number => request.end_ms ?? Number.POSITIVE_INFINITY;

/**
 * A browser can note the end of an answer a moment after the page already used
 * it: up to 2 ms were measured for calls of 35 ms. The tolerance shrinks with the
 * call, so that short calls that ran side by side are not taken for a chain.
 */
const MAX_END_SKEW_MS = 10;
const END_SKEW_SHARE = 0.2;

/** Milliseconds from the answer of `before` to the start of `call`; null when `call` did not wait for it. */
export function gapAfter(before: TraceRequest, call: TraceRequest): number | null {
  if (before.end_ms === null) return null;
  const gap = call.start_ms - before.end_ms;
  return gap >= -Math.min(MAX_END_SKEW_MS, END_SKEW_SHARE * (before.end_ms - before.start_ms)) ? Math.max(0, gap) : null;
}

/** Whether `call` repeats `before` because that one had failed or was cancelled. While `before` is still running, nobody knows how it ends. */
function isRetry(before: TraceRequest, call: TraceRequest): boolean {
  return endOf(before) > call.start_ms ? before.status_class === 'aborted' : !succeeded(before);
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => unknown): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = JSON.stringify(keyOf(item));
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

/** One finding over the given calls; the first one names it. */
function finding(kind: PerfFinding['kind'], calls: readonly TraceRequest[], named: TraceRequest, message: string): PerfFinding {
  const ids = new Set(calls.map((call) => call.item_id));
  return {
    kind,
    observed_only: true,
    route: named.route,
    item_id: ids.size === 1 ? named.item_id : null,
    journey_step: named.journey_step,
    method: named.method,
    path_template: named.path_template,
    count: calls.length,
    requests: calls.map((call) => call.seq),
    message,
  };
}

const callName = (request: TraceRequest): string => `${request.method} ${request.path_template}`;
const ms = (value: number): string => `${Math.round(value)} ms`;

/** The longest series of the same `GET` at regular intervals. A second call right after another is left out: that is a duplicate. */
function pollingSeries(calls: readonly TraceRequest[], limits: AnalysisThresholds): TraceRequest[] {
  const spaced: TraceRequest[] = [];
  for (const call of calls) if (spaced.length === 0 || call.start_ms - spaced.at(-1)!.start_ms >= limits.polling_min_interval_ms) spaced.push(call);
  let best: TraceRequest[] = [];
  for (let from = 0; from < spaced.length; from += 1) {
    const intervals: number[] = [];
    let to = from;
    while (to + 1 < spaced.length) {
      const next = [...intervals, spaced[to + 1]!.start_ms - spaced[to]!.start_ms];
      const mean = next.reduce((sum, interval) => sum + interval, 0) / next.length;
      if (next.some((interval) => Math.abs(interval - mean) > limits.polling_max_jitter * mean)) break;
      intervals.push(next.at(-1)!);
      to += 1;
    }
    if (to - from + 1 > best.length) best = spaced.slice(from, to + 1);
    if (best.length >= spaced.length - from) break;
  }
  return best.length >= limits.polling_min_calls ? best : [];
}

/** The calls between two failures: a retry starts anew, so a client that waits and tries again does not look like one that polls. */
function withoutRetries(same: readonly TraceRequest[]): TraceRequest[][] {
  const runs: TraceRequest[][] = [];
  for (const [index, call] of same.entries()) {
    if (index === 0 || isRetry(same[index - 1]!, call)) runs.push([call]);
    else runs.at(-1)!.push(call);
  }
  return runs;
}

function polling(calls: readonly TraceRequest[], limits: AnalysisThresholds): PerfFinding[] {
  return groupBy(calls.filter((call) => call.method === 'GET'), (call) => call.resource).flatMap((same) => {
    const series = withoutRetries(same).map((run) => pollingSeries(run, limits)).reduce((best, next) => (next.length > best.length ? next : best));
    if (series.length === 0) return [];
    const interval = (series.at(-1)!.start_ms - series[0]!.start_ms) / (series.length - 1);
    return [finding('polling', series, series[0]!, `${callName(series[0]!)} was called ${series.length} times, about every ${ms(interval)}`)];
  });
}

function duplicates(calls: readonly TraceRequest[], polled: ReadonlySet<number>, limits: AnalysisThresholds): PerfFinding[] {
  return groupBy(calls, (call) => call.resource).flatMap((same) => {
    const clusters: TraceRequest[][] = [];
    for (const call of same) {
      const before = clusters.at(-1)?.at(-1);
      const repeats =
        before !== undefined &&
        call.start_ms - before.start_ms <= limits.duplicate_window_ms &&
        !(polled.has(before.seq) && polled.has(call.seq)) &&
        !isRetry(before, call);
      if (repeats) clusters.at(-1)!.push(call);
      else clusters.push([call]);
    }
    return clusters.filter((cluster) => cluster.length > 1).map((cluster) => {
      const span = cluster.at(-1)!.start_ms - cluster[0]!.start_ms;
      return finding('duplicate_call', cluster, cluster[0]!, `the same ${callName(cluster[0]!)} was called ${cluster.length} times within ${ms(span)}`);
    });
  });
}

function nPlusOne(calls: readonly TraceRequest[], limits: AnalysisThresholds): PerfFinding[] {
  const reads = calls.filter((call) => call.method === 'GET');
  const lists = reads.filter((call) => succeeded(call) && !call.path_template.endsWith('/:id'));
  const items = reads.filter((call) => /\/:id(?:\/|$)/.test(call.path_template));
  return groupBy(items, (call) => [call.surface, call.host, call.path_template]).flatMap((same) => {
    const template = same[0]!.path_template;
    const isParent = (list: TraceRequest): boolean => template.startsWith(`${list.path_template}/`);
    // The list the calls came from: the one above them in the path, else the last one that was answered before them.
    let best: { list: TraceRequest; following: TraceRequest[] } | null = null;
    for (const list of lists) {
      if (list.path_template === template) continue;
      const following = same.filter((call) => gapAfter(list, call) !== null);
      if (new Set(following.map((call) => call.resource)).size < limits.n_plus_one_min_calls) continue;
      if (best === null || (isParent(list) === isParent(best.list) ? endOf(list) >= endOf(best.list) : isParent(list))) best = { list, following };
    }
    if (best === null) return [];
    const { list, following } = best;
    return [finding('n_plus_one', [list, ...following], following[0]!, `${callName(list)} was followed by ${following.length} calls of ${callName(following[0]!)}`)];
  });
}

/** Chains in which each call starts right after another one was answered. */
function waterfalls(calls: readonly TraceRequest[], limits: AnalysisThresholds): PerfFinding[] {
  const found: PerfFinding[] = [];
  let left = [...calls];
  while (found.length < MAX_CHAINS) {
    let longest: TraceRequest[] = [];
    const chains = new Map<number, TraceRequest[]>();
    for (const call of left) {
      let chain = [call];
      for (const before of left) {
        if (before.seq >= call.seq) break;
        const gap = gapAfter(before, call);
        const earlier = chains.get(before.seq)!;
        if (gap === null || gap > limits.waterfall_max_gap_ms || !succeeded(before) || earlier.length < chain.length) continue;
        if (!earlier.some((member) => member.resource === call.resource)) chain = [...earlier, call];
      }
      chains.set(call.seq, chain);
      if (chain.length > longest.length) longest = chain;
    }
    if (longest.length < limits.waterfall_min_depth) break;
    const [first, last] = [longest[0]!, longest.at(-1)!];
    const total = (last.end_ms ?? last.start_ms) - first.start_ms;
    found.push(finding('waterfall', longest, first, `${longest.length} calls ran one after the other in ${ms(total)}: ${longest.map(callName).join(', then ')}`));
    const used = new Set(longest.map((call) => call.seq));
    left = left.filter((call) => !used.has(call.seq));
  }
  return found;
}

const sizeOf = (request: TraceRequest): number => Math.max(request.response_body_bytes ?? 0, request.transfer_bytes ?? 0);

function largePayloads(requests: readonly TraceRequest[], limits: AnalysisThresholds): PerfFinding[] {
  return groupBy(requests.filter((request) => sizeOf(request) >= limits.large_payload_bytes), (request) => request.resource).map((same) => {
    const size = Math.max(...same.map(sizeOf));
    return finding('large_payload', same, same[0]!, `${callName(same[0]!)} answered with ${Math.round(size / 1024)} KiB (limit ${Math.round(limits.large_payload_bytes / 1024)} KiB)`);
  });
}

export function findPatterns(requests: readonly TraceRequest[], limits: AnalysisThresholds = DEFAULT_THRESHOLDS): PerfFinding[] {
  const inOrder = [...requests].sort((a, b) => a.start_ms - b.start_ms || a.seq - b.seq);
  const together = groupBy(inOrder.filter(isData), (request) => [request.journey_step, request.route]);
  return [
    ...together.flatMap((calls) => {
      const polled = polling(calls, limits);
      return [
        ...duplicates(calls, new Set(polled.flatMap((item) => item.requests)), limits),
        ...nPlusOne(calls, limits),
        ...waterfalls(calls, limits),
        ...polled,
      ];
    }),
    ...largePayloads(inOrder, limits),
  ];
}

/** The value that 95 of 100 values do not exceed (nearest rank); `sorted` is ascending. */
function p95(sorted: readonly number[]): number {
  return sorted[Math.ceil(sorted.length * 0.95) - 1]!;
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function inventory(requests: readonly TraceRequest[]): InventoryRow[] {
  return groupBy(requests, (request) => [request.route, request.item_id, request.surface, request.host, request.method, request.path_template])
    .map((same) => {
      const { route, item_id, method, path_template, surface, host } = same[0]!;
      const statusClasses: InventoryRow['status_classes'] = {};
      for (const { status_class: name } of same) statusClasses[name] = (statusClasses[name] ?? 0) + 1;
      const durations = same.flatMap(({ duration_ms, status_class }) => (duration_ms === null || status_class === 'blocked' ? [] : [duration_ms])).sort((a, b) => a - b);
      return {
        route,
        item_id,
        method,
        path_template,
        surface,
        host,
        count: same.length,
        status_classes: statusClasses,
        duration_ms: durations.length === 0 ? null : { min: durations[0]!, p95: p95(durations), max: durations.at(-1)! },
        transfer_bytes: sum(same.map((request) => request.transfer_bytes ?? 0)),
      };
    })
    .sort((a, b) => compare(a.route ?? '', b.route ?? '') || compare(a.item_id ?? '', b.item_id ?? '') || compare(a.path_template, b.path_template) || compare(a.method, b.method));
}

function assets(requests: readonly TraceRequest[]): AssetRow[] {
  return groupBy(requests, (request) => request.resource_type)
    .map((same) => ({ resource_type: same[0]!.resource_type, count: same.length, transfer_bytes: sum(same.map((request) => request.transfer_bytes ?? 0)) }))
    .sort((a, b) => compare(a.resource_type, b.resource_type));
}

function caveatsOf(trace: PerfTrace, blocked: number): PerfCaveat[] {
  return [
    STRICT_MODE_CAVEAT,
    { code: 'single_run', text: 'One run with one user. The times depend on this machine and are no load test and no performance requirement.' },
    ...(trace.mode === 'spec-attached'
      ? [{
          code: 'attribution_by_time',
          text: 'A call belongs to a check because of when it started. A timer of the page that fires in the same window is counted for the check too.',
        }]
      : [{
          code: 'fetched_for_the_page',
          text: 'The capture fetches every call on behalf of the page, one connection each and without a browser cache, so the times are only a rough guide.',
        }]),
    ...(blocked > 0
      ? [{ code: 'blocked_calls', text: `${blocked} call(s) were refused by the capture and got no answer; a page can behave differently without them.` }]
      : []),
  ];
}

export function analyzeTrace(trace: PerfTrace, limits: Partial<AnalysisThresholds> = {}): PerfProfile {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...limits };
  const { requests } = trace;
  const attributed = requests.filter((request) => request.attribution === 'attributed');
  const byItem = groupBy(attributed, (request) => request.item_id).map((same) => [same[0]!.item_id!, same.length] as const);
  const blocked = requests.filter((request) => request.status_class === 'blocked').length;
  return {
    version: 1,
    kind: 'perf-profile',
    observed_only: true,
    journey: {
      id: trace.journey,
      mode: trace.mode,
      actor: trace.actor,
      web_url: trace.web_url,
      api_url: trace.api_url,
      spec: trace.spec,
      visits: trace.visits,
      captured_at: trace.captured_at,
      complete: trace.complete,
    },
    totals: {
      requests: requests.length,
      duration_ms: trace.duration_ms,
      transfer_bytes: sum(requests.map((request) => request.transfer_bytes ?? 0)),
      unknown_sizes: requests.filter((request) => request.transfer_bytes === null && request.status_class !== 'blocked').length,
      blocked,
    },
    attribution: {
      attributed: attributed.length,
      unattributed: requests.length - attributed.length,
      by_item: Object.fromEntries(byItem.sort(([a], [b]) => compare(a, b))),
    },
    thresholds,
    inventory: inventory(requests.filter((request) => !ASSET_TYPES.has(request.resource_type))),
    assets: assets(requests.filter((request) => ASSET_TYPES.has(request.resource_type))),
    findings: findPatterns(requests, thresholds),
    caveats: caveatsOf(trace, blocked),
    warnings: trace.warnings,
  };
}
