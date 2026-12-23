// Live judge runners for the pre-registered evaluation series.
//
// Two entrypoints share one caller:
//   - `sampleHeldOutItems` draws the area-stratified held-out sample of
//     `steps[].items[]` from a completed run's `work/cases/<area>.json`, with the
//     calibration sampler's own section 6.2 allocation rule (`allocateQuotas`:
//     one slot per area, then largest remainder) and a seeded shuffle per area,
//     and accounts for every scanned item (sampled population or a named
//     exclusion) so the denominator can be checked;
//   - `createAnthropicJudgeCaller` is the only module that performs a live
//     Anthropic Messages call. It reads the API key from the option or
//     `ANTHROPIC_API_KEY`, sends the bare model id (no `anthropic/` routing
//     prefix), pins per-million-token pricing and the per-model request shape
//     in code, refuses a call that could pass the USD 6 judge cap, appends
//     every completed call to `spend.jsonl`, and supports an injected `fetchFn`
//     so tests are $0. It uses `fetch` rather than the Anthropic SDK because the
//     repository has no SDK dependency; the request shape is the Messages API's.
//
// The CLI plans a sample with `--dry-run` and makes no call. Without
// `--approved-external-provider` it refuses every live call (#179), and it
// refuses to write a run output or spend log inside the repository. A live
// held-out series also needs `--calibration`, a trusted calibration report for
// the same judge model and the current rubric version.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ROOT } from '../../control/lib.ts';
import { listRegularFiles, readRegularFile, writeRegularFile } from '../orchestrator/safe-fs.ts';
import { getItemSources, getPrimaryItemSource, type CaseCheckItem } from '../schemas.ts';
import { isFixtureSetupItem } from '../schemas-v3.ts';
import {
  DEFAULT_CALIBRATION_SEED,
  allocateQuotas,
  assertJudgeCalibrated,
  calibrationItemToJudgeInput,
  ensureRealOutputDir,
  hashCalibrationKey,
  pathResolvesInside,
  readCalibrationItems,
  readCalibrationReport,
  sampleStratifiedItems,
  seededShuffle,
  type CalibrationItem,
  type CalibrationReport,
} from './calibrate.ts';
import {
  DEFAULT_JUDGE_SERIES_USD_CAP,
  JUDGE_RUBRIC_VERSION,
  JUDGE_TEMPERATURE,
  PRIMARY_JUDGE,
  assertModelMatchesFamily,
  judgeAnalystFaithfulness,
  type AnalystFaithfulnessVerdict,
  type JudgeCaller,
  type JudgeCaseContext,
  type JudgeRequest,
  type JudgeSource,
} from './judge.ts';

export { DEFAULT_JUDGE_SERIES_USD_CAP };

/** The pinned held-out judge sample size (section 6.2). */
export const DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE = 60;
/** Producer family of the pipeline roles this judge grades. */
export const DEFAULT_PRODUCER_FAMILY = 'deepseek';
/** The smallest spend the cap check always reserves, so a cheap first call cannot bypass it. */
export const MINIMUM_JUDGE_CALL_ESTIMATE_USD = 0.02;
/** Room for the structured verdict with its per-step notes; a cut answer is still billed. */
export const DEFAULT_JUDGE_MAX_TOKENS = 1024;

/**
 * Pinned per-million-token prices for the judge models of the series. A model
 * without a pinned price is refused before any request, so an unpriced call
 * cannot pass the cap. Changing a price is a recorded amendment, not a tunable.
 */
export const JUDGE_MODEL_PRICING_USD_PER_MILLION = Object.freeze({
  'claude-sonnet-5-5': Object.freeze({ input: 2, output: 10 }),
  'claude-opus-5-5': Object.freeze({ input: 4, output: 20 }),
  // Prompts up to 100K tokens; a judge prompt is far below that.
  'claude-haiku-5-5': Object.freeze({ input: 0.1, output: 0.5 }),
});

export type JudgeModelPricing = (typeof JUDGE_MODEL_PRICING_USD_PER_MILLION)[keyof typeof JUDGE_MODEL_PRICING_USD_PER_MILLION];

export type JudgeModelRequestShape = {
  /** The model returns HTTP 400 for a non-default `temperature`, so temperature 0 cannot be sent. */
  readonly rejectsNonDefaultTemperature: boolean;
  /** Extra Messages API fields that keep a verdict inside `max_tokens` and the cap. */
  readonly extraFields: Readonly<Record<string, unknown>>;
};

/**
 * Pinned per-model request shape. All three models reject a non-default
 * sampling temperature (HTTP 400), so protocol section 6.2's temperature 0
 * needs a recorded deviation (`omitTemperature`). Extended thinking is turned
 * off where the model allows it: a judge verdict is a short structured answer,
 * and thinking tokens would count against `max_tokens` and the USD 6 cap. No
 * server-side refusal fallback is requested, because a fallback would let a
 * different model answer than the one the calibration report trusts.
 */
export const JUDGE_MODEL_REQUEST_SHAPE: Readonly<Record<string, JudgeModelRequestShape>> = Object.freeze({
  'claude-sonnet-5-5': Object.freeze({
    rejectsNonDefaultTemperature: true,
    extraFields: Object.freeze({ thinking: Object.freeze({ type: 'between_tools' }) }),
  }),
  'claude-opus-5-5': Object.freeze({
    rejectsNonDefaultTemperature: true,
    // Thinking cannot be disabled on this model; the lowest effort keeps it short.
    extraFields: Object.freeze({ output_config: Object.freeze({ effort: 'low' }) }),
  }),
  'claude-haiku-5-5': Object.freeze({
    rejectsNonDefaultTemperature: true,
    extraFields: Object.freeze({ thinking: Object.freeze({ type: 'disabled' }) }),
  }),
});

export type HeldOutJudgeItem = {
  run_id: string | null;
  area: string;
  case_id: string;
  item: CaseCheckItem;
  sources: JudgeSource[];
  case_context?: JudgeCaseContext;
  category: HeldOutItemCategory;
  step_kind: HeldOutStepKind;
};

/**
 * The sampled population by item kind. `check` holds expectation items,
 * `precondition_setup` schema v3 setup items that are not fixtures, and
 * `setup_unspecified` setup items of an older schema, which has no setup_role.
 * The step the item sits in is reported separately as `step_kind`.
 */
export type HeldOutItemCategory = 'check' | 'precondition_setup' | 'setup_unspecified';
export type HeldOutStepKind = 'check' | 'setup' | 'unknown';

export type HeldOutExclusion = 'excluded_fixtures' | 'unresolved_sources' | 'malformed' | 'duplicate_ids';

export type HeldOutDenominatorBucket = { count: number; share: number };

/**
 * Every item of every readable case file lands in exactly one bucket, so the
 * bucket counts add up to `population_total`. Shares are of that total.
 */
export type HeldOutDenominators = Record<HeldOutItemCategory | HeldOutExclusion, HeldOutDenominatorBucket> & {
  population_total: number;
  /** check + precondition_setup + setup_unspecified: what the sample is drawn from. */
  eligible_total: number;
  eligible_by_step_and_item_kind: Record<`step_${HeldOutStepKind}`, { item_expectation: number; item_setup: number }>;
};

export type HeldOutUnresolvedItem = { item_id: string; area: string; missing_sources: string[] };

export type HeldOutJudgeStratum = {
  area: string;
  population: number;
  sampled: number;
};

export type HeldOutJudgeSample = {
  run_id: string | null;
  seed: string;
  requested_size: number;
  sample_size: number;
  items: HeldOutJudgeItem[];
  strata: HeldOutJudgeStratum[];
  denominators: HeldOutDenominators;
  /** Items left out because at least one cited statement has no inventory text. */
  unresolved_items: HeldOutUnresolvedItem[];
  /** Case files that could not be read or parsed; their items are in no count. */
  unreadable_case_files: string[];
  warnings: string[];
};

export type HeldOutSampleOptions = {
  sampleSize?: number;
  seed?: string;
  runId?: string;
  onWarning?: (message: string) => void;
};

export type JudgeSpendEntry = {
  ts: string;
  model: string;
  task: string;
  item_id: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  cumulative_usd: number;
  temperature_sent: number | null;
};

export type AnthropicJudgeCallerOptions = {
  /** Read from here first; otherwise `ANTHROPIC_API_KEY`. Never from OpenCode state. */
  apiKey?: string;
  model?: string;
  family?: string;
  spendLogPath: string;
  usdCap?: number;
  fetchFn?: typeof fetch;
  /** Send no `temperature` field and record `temperature_sent: null`. */
  omitTemperature?: boolean;
  maxTokens?: number;
  endpoint?: string;
  now?: () => Date;
};

const ANTHROPIC_MESSAGES_ENDPOINT = ['https:', '', 'api.anthropic.com', 'v1', 'messages'].join('/');
const ANTHROPIC_VERSION = '2023-06-01';

export class JudgeBudgetExceededError extends Error {
  readonly code = 'judge_budget_exceeded';
  readonly spentUsd: number;
  readonly estimateUsd: number;
  readonly usdCap: number;

  constructor(spentUsd: number, estimateUsd: number, usdCap: number) {
    super(
      `judge spend cap reached: USD ${spentUsd.toFixed(2)} spent + USD ${estimateUsd.toFixed(2)} next-call estimate ` +
        `would pass the USD ${usdCap.toFixed(2)} cap; no call is made`,
    );
    this.name = 'JudgeBudgetExceededError';
    this.spentUsd = spentUsd;
    this.estimateUsd = estimateUsd;
    this.usdCap = usdCap;
  }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * The bare Messages API model id: `anthropic/claude-sonnet-5-5` is the
 * OpenCode-style routing id the protocol pins, and the API itself only knows
 * `claude-sonnet-5-5` (a prefixed id is a not-found error).
 */
export function anthropicApiModelId(model: string): string {
  return model.trim().split('#')[0].split('/').at(-1) ?? '';
}

/** The pinned request shape of a judge model, or a fail-closed error. */
export function requestShapeForJudgeModel(model: string): JudgeModelRequestShape {
  const shape = JUDGE_MODEL_REQUEST_SHAPE[anthropicApiModelId(model)];
  if (!shape) throw new Error(`no pinned request shape for judge model "${model}"`);
  return shape;
}

/** Strip one Markdown code fence around the whole answer; the judge still parses strictly. */
export function stripJsonFence(text: string): string {
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i.exec(text.trim());
  return match ? match[1].trim() : text;
}

/** The pinned price of a judge model, or a fail-closed error for an unpriced one. */
export function pricingForJudgeModel(model: string): JudgeModelPricing {
  const name = anthropicApiModelId(model);
  const pricing = (JUDGE_MODEL_PRICING_USD_PER_MILLION as Record<string, JudgeModelPricing | undefined>)[name];
  if (!pricing) {
    throw new Error(
      `no pinned pricing for judge model "${model}"; pinned models: ` +
        Object.keys(JUDGE_MODEL_PRICING_USD_PER_MILLION).join(', '),
    );
  }
  return pricing;
}

export function estimateJudgeCallUsd(model: string, inputTokens: number, outputTokens: number): number {
  const pricing = pricingForJudgeModel(model);
  return round6(
    (Math.max(0, inputTokens) / 1_000_000) * pricing.input +
      (Math.max(0, outputTokens) / 1_000_000) * pricing.output,
  );
}

function requirePositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}

function readStatementTexts(workspaceDir: string): Map<string, string> {
  const texts = new Map<string, string>();
  const text = readRegularFile(workspaceDir, 'inputs/statement-inventory.json');
  if (text === null) return texts;
  try {
    const parsed = JSON.parse(text) as { statements?: Array<{ id?: unknown; text?: unknown }> };
    for (const statement of Array.isArray(parsed.statements) ? parsed.statements : []) {
      if (typeof statement?.id === 'string' && typeof statement.text === 'string' && statement.text.trim()) {
        texts.set(statement.id, statement.text);
      }
    }
  } catch {
    // A malformed inventory leaves no source text; the caller reports it.
  }
  return texts;
}

type AreaItem = {
  area: string;
  case_id: string;
  item: CaseCheckItem;
  source_ids: string[];
  case_context?: JudgeCaseContext;
  category: HeldOutItemCategory;
  step_kind: HeldOutStepKind;
};

function buildCaseContext(rawCase: Record<string, unknown>, rawStep: Record<string, unknown>): JudgeCaseContext | undefined {
  const ctx: JudgeCaseContext = {};
  if (typeof rawCase.title === 'string' && rawCase.title.trim()) ctx.case_title = rawCase.title.trim();
  if (typeof rawStep.kind === 'string' && rawStep.kind.trim()) ctx.step_kind = rawStep.kind.trim();
  if (typeof rawStep.action === 'string' && rawStep.action.trim()) ctx.step_action = rawStep.action.trim();
  return Object.keys(ctx).length > 0 ? ctx : undefined;
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function buildDenominators(
  items: readonly AreaItem[],
  excluded: Record<HeldOutExclusion, number>,
  populationTotal: number,
): HeldOutDenominators {
  const bucket = (count: number): HeldOutDenominatorBucket => ({
    count,
    share: populationTotal === 0 ? 0 : round6(count / populationTotal),
  });
  const inCategory = (category: HeldOutItemCategory) => items.filter((entry) => entry.category === category).length;
  const kinds = {
    step_check: { item_expectation: 0, item_setup: 0 },
    step_setup: { item_expectation: 0, item_setup: 0 },
    step_unknown: { item_expectation: 0, item_setup: 0 },
  };
  for (const entry of items) {
    kinds[`step_${entry.step_kind}`][entry.item.kind === 'setup' ? 'item_setup' : 'item_expectation'] += 1;
  }
  const counts = {
    check: inCategory('check'),
    precondition_setup: inCategory('precondition_setup'),
    setup_unspecified: inCategory('setup_unspecified'),
    ...excluded,
  };
  const sum = Object.values(counts).reduce((total, count) => total + count, 0);
  if (sum !== populationTotal) {
    throw new Error(`held-out denominators do not reconcile: ${sum} counted of ${populationTotal} scanned items`);
  }
  return {
    population_total: populationTotal,
    eligible_total: items.length,
    check: bucket(counts.check),
    precondition_setup: bucket(counts.precondition_setup),
    setup_unspecified: bucket(counts.setup_unspecified),
    excluded_fixtures: bucket(counts.excluded_fixtures),
    unresolved_sources: bucket(counts.unresolved_sources),
    malformed: bucket(counts.malformed),
    duplicate_ids: bucket(counts.duplicate_ids),
    eligible_by_step_and_item_kind: kinds,
  };
}

/** SHA-256 over everything of the drawn sample that the judge is shown. */
export function hashHeldOutSample(sample: HeldOutJudgeSample): string {
  const canonical = sample.items.map((entry) => [
    entry.area,
    entry.case_id,
    entry.item.id,
    entry.item.kind,
    entry.item.text,
    entry.item.expected_kind ?? null,
    entry.item.expected_value ?? null,
    entry.item.derived_from ?? null,
    entry.sources.map((source) => [source.statement_id, source.text]),
    entry.case_context ?? null,
  ]);
  return createHash('sha256').update(JSON.stringify([sample.run_id, sample.seed, canonical])).digest('hex');
}

/**
 * The deterministic held-out sample of section 6.2: all items when the run has
 * at most `sampleSize`, otherwise one slot per area plus proportional slots,
 * drawn with a seeded per-area shuffle and returned in the fixed order
 * (run id, area, case id, item id).
 */
export function sampleHeldOutItems(
  workspaceDir: string,
  opts: HeldOutSampleOptions = {},
): HeldOutJudgeSample {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) throw new Error('workspaceDir is required');
  let workspaceStat: fs.Stats;
  try {
    workspaceStat = fs.lstatSync(workspaceDir);
  } catch {
    throw new Error(`workspace does not exist: ${workspaceDir}`);
  }
  if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory()) {
    throw new Error(`workspace must be a real directory, not a symlink or a file: ${workspaceDir}`);
  }
  const requested = requirePositiveInteger(opts.sampleSize ?? DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE, 'sampleSize');
  const seed = opts.seed ?? DEFAULT_CALIBRATION_SEED;
  if (typeof seed !== 'string' || !seed.trim()) throw new Error('seed must be a non-empty string');
  const runId = opts.runId ?? null;
  if (runId !== null && !runId.trim()) throw new Error('runId must be a non-empty string when supplied');
  const runKey = runId ?? '';
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    opts.onWarning?.(message);
  };
  if (runId === null) warn('no runId supplied; the sample order and shuffle use an empty run id');

  const statements = readStatementTexts(workspaceDir);
  const items: AreaItem[] = [];
  const seen = new Set<string>();
  const unresolved: HeldOutUnresolvedItem[] = [];
  const unreadable: string[] = [];
  const excluded: Record<HeldOutExclusion, number> = {
    excluded_fixtures: 0,
    unresolved_sources: 0,
    malformed: 0,
    duplicate_ids: 0,
  };
  let populationTotal = 0;
  for (const file of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const text = readRegularFile(workspaceDir, `work/cases/${file.name}`);
    if (text === null) {
      unreadable.push(file.name);
      warn(`could not read work/cases/${file.name}; it is not a regular workspace file`);
      continue;
    }
    let parsed: { area?: unknown; cases?: unknown; schema_version?: unknown };
    try {
      parsed = JSON.parse(text) as { area?: unknown; cases?: unknown; schema_version?: unknown };
    } catch {
      unreadable.push(file.name);
      warn(`work/cases/${file.name} is not valid JSON; its check items are not sampled`);
      continue;
    }
    const fallbackArea = file.name.replace(/\.json$/, '');
    const area =
      typeof parsed.area === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(parsed.area) ? parsed.area : fallbackArea;
    for (const rawCase of Array.isArray(parsed.cases) ? parsed.cases : []) {
      if (!rawCase || typeof rawCase !== 'object') continue;
      const caseDef = rawCase as { id?: unknown; steps?: unknown };
      for (const rawStep of Array.isArray(caseDef.steps) ? caseDef.steps : []) {
        if (!rawStep || typeof rawStep !== 'object') continue;
        const step = rawStep as { kind?: unknown; items?: unknown };
        const stepKind: HeldOutStepKind = step.kind === 'check' || step.kind === 'setup' ? step.kind : 'unknown';
        for (const rawItem of Array.isArray(step.items) ? step.items : []) {
          populationTotal += 1;
          if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
            excluded.malformed += 1;
            continue;
          }
          const item = rawItem as CaseCheckItem;
          const sourceIds = getItemSources(item);
          const invalidV3SetupRole =
            parsed.schema_version === 3 &&
            item.setup_role !== undefined &&
            (item.kind !== 'setup' || (item.setup_role !== 'fixture' && item.setup_role !== 'precondition'));
          if (
            !isNonBlank(caseDef.id) ||
            !isNonBlank(item.id) ||
            !isNonBlank(item.text) ||
            (item.kind !== 'setup' && item.kind !== 'expectation') ||
            sourceIds.length === 0 ||
            invalidV3SetupRole
          ) {
            excluded.malformed += 1;
            continue;
          }
          if (seen.has(item.id)) {
            excluded.duplicate_ids += 1;
            warn(`duplicate check item id ${item.id} in work/cases/${file.name}; kept the first`);
            continue;
          }
          seen.add(item.id);
          if (isFixtureSetupItem(item, parsed.schema_version)) {
            excluded.excluded_fixtures += 1;
            continue;
          }
          // All or nothing: an item judged on part of its citations would be a
          // different question, and a silently smaller denominator.
          const missing = sourceIds.filter((id) => !statements.has(id));
          if (missing.length > 0) {
            excluded.unresolved_sources += 1;
            unresolved.push({ item_id: item.id, area, missing_sources: missing });
            continue;
          }
          const case_context = buildCaseContext(rawCase as Record<string, unknown>, rawStep as Record<string, unknown>);
          items.push({
            area,
            case_id: caseDef.id,
            item,
            source_ids: sourceIds,
            category:
              item.kind !== 'setup'
                ? 'check'
                : parsed.schema_version === 3 && item.setup_role === 'precondition'
                  ? 'precondition_setup'
                  : 'setup_unspecified',
            step_kind: stepKind,
            ...(case_context ? { case_context } : {}),
          });
        }
      }
    }
  }
  unresolved.sort((a, b) => compareStrings(a.area, b.area) || compareStrings(a.item_id, b.item_id));
  if (unresolved.length > 0) {
    const preview = unresolved.slice(0, 5).map((entry) => `${entry.item_id} (${entry.missing_sources.join(', ')})`);
    warn(
      `${unresolved.length} check item(s) cite a source with no statement-inventory text and are not sampled` +
        ` (first: ${preview.join(', ')}${unresolved.length > 5 ? ', ...' : ''})`,
    );
  }
  if (excluded.malformed > 0) {
    warn(`${excluded.malformed} malformed check item(s) are counted and not sampled (missing id, kind, text or source)`);
  }

  items.sort(
    (a, b) =>
      compareStrings(a.area, b.area) ||
      compareStrings(a.case_id, b.case_id) ||
      compareStrings(a.item.id, b.item.id),
  );
  const byArea = new Map<string, AreaItem[]>();
  for (const entry of items) {
    const bucket = byArea.get(entry.area) ?? [];
    bucket.push(entry);
    byArea.set(entry.area, bucket);
  }
  const areas = [...byArea.keys()].sort(compareStrings);
  const sizes = areas.map((area) => byArea.get(area)!.length);
  // The calibration sampler's own rule over alphabetically sorted areas: one
  // slot per area, then largest remainder; a tie goes to the larger area, then
  // to the alphabetically first one.
  const quotas = allocateQuotas(sizes, requested);

  const selected: HeldOutJudgeItem[] = [];
  for (const [index, area] of areas.entries()) {
    const quota = quotas[index];
    if (quota <= 0) continue;
    const ordered = [...byArea.get(area)!].sort(
      (a, b) => compareStrings(a.case_id, b.case_id) || compareStrings(a.item.id, b.item.id),
    );
    const shuffled = seededShuffle(ordered, `${seed}:${runKey}:${area}`);
    for (const entry of shuffled.slice(0, quota)) {
      selected.push({
        run_id: runId,
        area: entry.area,
        case_id: entry.case_id,
        item: entry.item,
        sources: entry.source_ids.map((id) => ({ statement_id: id, text: statements.get(id)! })),
        ...(entry.case_context ? { case_context: entry.case_context } : {}),
        category: entry.category,
        step_kind: entry.step_kind,
      });
    }
  }
  selected.sort(
    (a, b) =>
      compareStrings(a.run_id ?? '', b.run_id ?? '') ||
      compareStrings(a.area, b.area) ||
      compareStrings(a.case_id, b.case_id) ||
      compareStrings(a.item.id, b.item.id),
  );

  if (items.length < requested) {
    warn(`requested ${requested} held-out items but only ${items.length} sampled check items exist; using all ${items.length}`);
  }
  if (requested < areas.length) {
    warn(`requested ${requested} items across ${areas.length} areas; ${areas.length - requested} areas have no sample slot`);
  }

  return {
    run_id: runId,
    seed,
    requested_size: requested,
    sample_size: selected.length,
    items: selected,
    strata: areas.map((area, index) => ({ area, population: sizes[index], sampled: quotas[index] })),
    denominators: buildDenominators(items, excluded, populationTotal),
    unresolved_items: unresolved,
    unreadable_case_files: unreadable,
    warnings,
  };
}

function validateSpendCap(usdCap: number): number {
  if (!Number.isFinite(usdCap) || usdCap <= 0) throw new Error('usdCap must be a positive finite number');
  return usdCap;
}

/** A spend log of regular-file JSONL entries; a symlink or a malformed line is refused. */
export function readJudgeSpendLog(spendLogPath: string): JudgeSpendEntry[] {
  const abs = path.resolve(spendLogPath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    return [];
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
    throw new Error(`spend log must be a regular file with one link, not a symlink, hard link or special file: ${abs}`);
  }
  const entries: JudgeSpendEntry[] = [];
  for (const line of fs.readFileSync(abs, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`spend log has a malformed JSONL line; refusing to spend on an unreadable log: ${abs}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`spend log entry is not an object; refusing to spend: ${abs}`);
    }
    const entry = parsed as Partial<JudgeSpendEntry>;
    if (typeof entry.cost_usd !== 'number' || !Number.isFinite(entry.cost_usd) || entry.cost_usd < 0) {
      throw new Error(`spend log entry has no non-negative cost_usd; refusing to spend: ${abs}`);
    }
    entries.push(entry as JudgeSpendEntry);
  }
  return entries;
}

function spentUsd(entries: readonly JudgeSpendEntry[]): number {
  return round6(entries.reduce((sum, entry) => sum + entry.cost_usd, 0));
}

function appendSpendEntry(spendLogPath: string, entry: JudgeSpendEntry): void {
  const abs = path.resolve(spendLogPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    stat = null;
  }
  if (stat !== null && (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1)) {
    throw new Error(`spend log must be a regular file with one link, not a symlink, hard link or special file: ${abs}`);
  }
  fs.appendFileSync(abs, `${JSON.stringify(entry)}\n`);
}

function responseText(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '';
  const content = (body as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        Boolean(block) &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function usageTokens(body: unknown): { input: number; output: number } {
  const usage = body && typeof body === 'object' ? (body as { usage?: unknown }).usage : undefined;
  const record = usage && typeof usage === 'object' ? (usage as Record<string, unknown>) : {};
  const token = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  return { input: token(record.input_tokens), output: token(record.output_tokens) };
}

/**
 * The live Anthropic Messages caller. Every pre-call condition is checked
 * before `fetch`, so a refused call sends nothing and costs nothing; every
 * completed call is appended to the spend log before its response is returned.
 */
export function createAnthropicJudgeCaller(opts: AnthropicJudgeCallerOptions): JudgeCaller {
  if (typeof opts.spendLogPath !== 'string' || !opts.spendLogPath.trim()) {
    throw new Error('spendLogPath is required');
  }
  const model = opts.model ?? PRIMARY_JUDGE.model;
  const family = opts.family ?? PRIMARY_JUDGE.family;
  assertModelMatchesFamily(model, family);
  const pricing = pricingForJudgeModel(model);
  const shape = requestShapeForJudgeModel(model);
  const apiModel = anthropicApiModelId(model);
  const usdCap = validateSpendCap(opts.usdCap ?? DEFAULT_JUDGE_SERIES_USD_CAP);
  const fetchFn = opts.fetchFn ?? fetch;
  const endpoint = opts.endpoint ?? ANTHROPIC_MESSAGES_ENDPOINT;
  const maxTokens = opts.maxTokens ?? DEFAULT_JUDGE_MAX_TOKENS;
  if (!Number.isInteger(maxTokens) || maxTokens < 1) throw new Error('maxTokens must be a positive integer');
  const omitTemperature = opts.omitTemperature === true;
  if (!omitTemperature && shape.rejectsNonDefaultTemperature) {
    // Fail before any request: the API would answer HTTP 400, and silently
    // dropping the field would hide a deviation from the pinned temperature 0.
    throw new Error(
      `judge model ${apiModel} rejects a non-default temperature (HTTP 400), so the pinned temperature ` +
        `${JUDGE_TEMPERATURE} cannot be sent; record the deviation (EVAL-PROTOCOL section 7.5) and pass ` +
        '--omit-temperature (omitTemperature: true), which logs temperature_sent: null',
    );
  }
  const now = opts.now ?? (() => new Date());
  const spendLogPath = path.resolve(opts.spendLogPath);

  const call = async (request: JudgeRequest): Promise<unknown> => {
    if (request.model !== model) {
      throw new Error(`judge caller is pinned to ${model}, but the request names ${request.model}`);
    }
    const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (typeof apiKey !== 'string' || !apiKey.trim()) {
      throw new Error('ANTHROPIC_API_KEY is required for a live judge call; it is read only from the option or the environment');
    }
    const entriesBefore = readJudgeSpendLog(spendLogPath);
    const spentBefore = spentUsd(entriesBefore);
    const lastCallUsd = entriesBefore.length > 0 ? entriesBefore[entriesBefore.length - 1].cost_usd : 0;
    const estimate = Math.max(Number.isFinite(lastCallUsd) ? lastCallUsd : 0, MINIMUM_JUDGE_CALL_ESTIMATE_USD);
    if (spentBefore + estimate > usdCap) {
      throw new JudgeBudgetExceededError(spentBefore, estimate, usdCap);
    }

    const payload: Record<string, unknown> = {
      model: apiModel,
      max_tokens: maxTokens,
      system: request.system,
      messages: [{ role: 'user', content: request.prompt }],
      ...shape.extraFields,
    };
    if (!omitTemperature) payload.temperature = JUDGE_TEMPERATURE;
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify(payload),
    });
    const bodyText = await response.text();
    if (!response.ok) {
      const excerpt = bodyText.length > 300 ? `${bodyText.slice(0, 300)}...` : bodyText;
      throw new Error(`anthropic messages API returned HTTP ${response.status}: ${excerpt}`);
    }
    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      throw new Error('anthropic messages API returned a non-JSON body');
    }
    // Record the billed usage before judging the answer: a refusal, a
    // truncated answer or an empty one still costs money and must reach the log.
    const tokens = usageTokens(body);
    const cost = round6((tokens.input / 1_000_000) * pricing.input + (tokens.output / 1_000_000) * pricing.output);
    try {
      appendSpendEntry(spendLogPath, {
        ts: now().toISOString(),
        model,
        task: request.task,
        item_id: request.item_id ?? '',
        input_tokens: tokens.input,
        output_tokens: tokens.output,
        cost_usd: cost,
        cumulative_usd: round6(spentBefore + cost),
        temperature_sent: omitTemperature ? null : JUDGE_TEMPERATURE,
      });
    } catch (error) {
      // The call already happened. Refuse to hide its cost: stop the series
      // until the operator can write the spend log again.
      throw new Error(
        `judge call completed but its spend could not be recorded (USD ${cost.toFixed(6)}); ` +
          `stop the series and fix the spend log: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const stopReason = (body as { stop_reason?: unknown }).stop_reason;
    if (stopReason === 'refusal') {
      const category = (body as { stop_details?: { category?: unknown } | null }).stop_details?.category;
      throw new Error(
        `judge model declined the item (stop_reason refusal${typeof category === 'string' ? `, category ${category}` : ''}); ` +
          'the call is in the spend log and no verdict is recorded',
      );
    }
    if (stopReason === 'max_tokens') {
      throw new Error(
        `judge answer was cut at max_tokens ${maxTokens}; the call is in the spend log and no verdict is recorded`,
      );
    }
    const text = responseText(body);
    if (!text) throw new Error('anthropic messages API returned no text content; the call is in the spend log');
    return stripJsonFence(text);
  };

  return {
    model,
    family,
    external: true,
    call,
  };
}

// ------------------------------------------------------------------ CLI

export type LiveJudgeCliOptions = {
  mode: 'calibrate' | 'heldout';
  keyFile?: string;
  outFile?: string;
  workspaceDir?: string;
  runId?: string;
  outDir?: string;
  spendLogPath: string;
  model: string;
  family: string;
  sampleSize: number;
  seed: string;
  usdCap: number;
  approvedExternalProvider: boolean;
  /** Send no temperature field; a recorded deviation from protocol section 6.2's temperature 0. */
  omitTemperature: boolean;
  dryRun: boolean;
  allowInRepo: boolean;
  resume: boolean;
  /** Held-out only: the calibration.json that authorizes this judge; required for a live series. */
  calibrationFile?: string;
};

const REPO_ROOT = path.resolve(ROOT);

/** Inside the repository lexically or through a symlinked ancestor (see `pathResolvesInside`). */
export function pathInsideRepository(target: string): boolean {
  return pathResolvesInside(target, REPO_ROOT);
}

export function parseLiveJudgeArgs(args: string[]): LiveJudgeCliOptions {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      mode: { type: 'string' },
      key: { type: 'string' },
      out: { type: 'string' },
      workspace: { type: 'string' },
      'run-id': { type: 'string' },
      'out-dir': { type: 'string' },
      'spend-log': { type: 'string' },
      model: { type: 'string' },
      family: { type: 'string' },
      'sample-size': { type: 'string' },
      seed: { type: 'string' },
      'usd-cap': { type: 'string' },
      'approved-external-provider': { type: 'boolean', default: false },
      'omit-temperature': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'allow-in-repo': { type: 'boolean', default: false },
      resume: { type: 'boolean', default: false },
      calibration: { type: 'string' },
    },
  });
  const mode = values.mode;
  if (mode !== 'calibrate' && mode !== 'heldout') {
    throw new Error('--mode must be calibrate or heldout');
  }
  if (mode === 'calibrate' && (!values.key || !values.out)) {
    throw new Error(
      'usage: live-judge.ts --mode calibrate --key <keyed-items.json> --out <labels.json> --spend-log <spend.jsonl> ' +
        '[--model anthropic/claude-sonnet-5-5] [--family anthropic] [--sample-size 60] [--seed day13-calibration-v1] ' +
        '[--usd-cap 6] [--approved-external-provider] [--omit-temperature] [--dry-run]',
    );
  }
  if (mode === 'calibrate' && values.calibration !== undefined) {
    throw new Error('--calibration applies only to --mode heldout');
  }
  if (mode === 'calibrate' && values.resume === true) {
    throw new Error('--resume applies only to --mode heldout');
  }
  if (mode === 'heldout' && (!values.workspace || !values['run-id'] || !values['out-dir'])) {
    throw new Error(
      'usage: live-judge.ts --mode heldout --workspace <dir> --run-id <id> --out-dir <dir> --spend-log <spend.jsonl> ' +
        '--calibration <calibration.json> (required for a live series) [--resume] ' +
        '[--model anthropic/claude-sonnet-5-5] [--family anthropic] [--sample-size 60] [--seed day13-calibration-v1] ' +
        '[--usd-cap 6] [--approved-external-provider] [--omit-temperature] [--dry-run]',
    );
  }
  const rawSampleSize = values['sample-size'];
  if (rawSampleSize !== undefined && !/^[1-9][0-9]*$/.test(rawSampleSize)) {
    throw new Error('--sample-size must be a positive integer');
  }
  const rawCap = values['usd-cap'];
  if (rawCap !== undefined && (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(rawCap) || !(Number(rawCap) > 0))) {
    throw new Error('--usd-cap must be a positive number');
  }
  const model = values.model ?? PRIMARY_JUDGE.model;
  const family = values.family ?? PRIMARY_JUDGE.family;
  assertModelMatchesFamily(model, family);
  pricingForJudgeModel(model);
  requestShapeForJudgeModel(model);
  return {
    mode,
    keyFile: values.key,
    outFile: values.out,
    workspaceDir: values.workspace,
    runId: values['run-id'],
    outDir: values['out-dir'],
    spendLogPath: values['spend-log'] ?? 'spend.jsonl',
    model,
    family,
    sampleSize: rawSampleSize === undefined ? DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE : Number(rawSampleSize),
    seed: values.seed ?? DEFAULT_CALIBRATION_SEED,
    usdCap: rawCap === undefined ? DEFAULT_JUDGE_SERIES_USD_CAP : Number(rawCap),
    approvedExternalProvider: values['approved-external-provider'] === true,
    omitTemperature: values['omit-temperature'] === true,
    dryRun: values['dry-run'] === true,
    allowInRepo: values['allow-in-repo'] === true,
    resume: values.resume === true,
    calibrationFile: values.calibration,
  };
}

function assertWritablePath(target: string, allowInRepo: boolean, label: string): string {
  if (!allowInRepo && pathInsideRepository(target)) {
    throw new Error(`${label} must be outside the repository (${target}); pass --allow-in-repo only in a test`);
  }
  return path.resolve(target);
}

function calibrationLabelPlan(items: readonly CalibrationItem[]): Array<{ item_id: string; area: string; expected_label: string }> {
  return items.map((item) => ({ item_id: item.item_id, area: item.area, expected_label: item.expected_label }));
}

export type LiveJudgeDeps = {
  /** Injected in tests so a live-mode run is $0. */
  fetchFn?: typeof fetch;
  apiKey?: string;
  now?: () => Date;
};

type JudgeLoopOutcome = {
  complete: boolean;
  judged: number;
  budget_stopped: boolean;
  stopped_reason: string | null;
};

function isRetryableVerdictError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof JudgeBudgetExceededError) return false;
  return /^(?:invalid (?:analyst-faithfulness|auditor-validity) verdict:|judge response is not valid JSON:)/.test(
    error.message,
  );
}

function callerWithValidationFeedback(base: JudgeCaller, validationError: string): JudgeCaller {
  return {
    model: base.model,
    family: base.family,
    external: base.external,
    call: (request: JudgeRequest) =>
      base.call({
        ...request,
        prompt: [
          request.prompt,
          '',
          'SCHEMA VALIDATION FEEDBACK (your previous JSON response for this item was rejected):',
          validationError,
          'Remember the strict consistency rule: verdict "supported" requires score 1.0 and every rubric_step passed:true; any score < 1.0 requires verdict "unsupported" and at least one rubric_step passed:false. Re-evaluate the INPUT independently and return one valid JSON object.',
        ].join('\n'),
      }),
  };
}

/**
 * Judge every entry in order and keep what was judged when a call fails: a
 * cap stop or an error mid-series leaves an incomplete result (k of n judged)
 * on disk instead of discarding verdicts that were already paid for. Up to two
 * retries are allowed ONLY when the judge returned a malformed or inconsistent
 * verdict (never for budget, HTTP, refusal or max_tokens errors), passing the
 * neutral schema validation error on retry; every retry still goes through the
 * caller's cap check and spend log.
 */
async function judgeEach<E, V>(
  entries: readonly E[],
  judgeOne: (entry: E, validationError: string | null) => Promise<V>,
  out: V[],
  maxValidationRetries = 2,
): Promise<JudgeLoopOutcome> {
  for (const entry of entries) {
    let attempt = 0;
    let lastValidationError: string | null = null;
    for (;;) {
      try {
        out.push(await judgeOne(entry, lastValidationError));
        break;
      } catch (error) {
        if (attempt < maxValidationRetries && isRetryableVerdictError(error)) {
          attempt += 1;
          lastValidationError = error instanceof Error ? error.message : String(error);
          continue;
        }
        return {
          complete: false,
          judged: out.length,
          budget_stopped: error instanceof JudgeBudgetExceededError,
          stopped_reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }
  return { complete: true, judged: out.length, budget_stopped: false, stopped_reason: null };
}

function temperatureSent(cli: LiveJudgeCliOptions): number | null {
  return cli.omitTemperature ? null : JUDGE_TEMPERATURE;
}

/** Dry-run warning: what a live run with these flags would refuse before any request. */
function temperaturePlanWarnings(cli: LiveJudgeCliOptions): string[] {
  if (cli.omitTemperature || !requestShapeForJudgeModel(cli.model).rejectsNonDefaultTemperature) return [];
  return [
    `${anthropicApiModelId(cli.model)} rejects temperature ${JUDGE_TEMPERATURE} (HTTP 400): a live run refuses to start ` +
      'until the deviation is recorded and --omit-temperature is passed',
  ];
}

function liveCaller(cli: LiveJudgeCliOptions, deps: LiveJudgeDeps): JudgeCaller {
  return createAnthropicJudgeCaller({
    model: cli.model,
    family: cli.family,
    spendLogPath: cli.spendLogPath,
    usdCap: cli.usdCap,
    omitTemperature: cli.omitTemperature,
    ...(deps.fetchFn === undefined ? {} : { fetchFn: deps.fetchFn }),
    ...(deps.apiKey === undefined ? {} : { apiKey: deps.apiKey }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });
}

async function runCalibrateLive(cli: LiveJudgeCliOptions, deps: LiveJudgeDeps): Promise<Record<string, unknown>> {
  const items = readCalibrationItems(cli.keyFile!);
  const sample = sampleStratifiedItems(items, { sampleSize: cli.sampleSize, seed: cli.seed });
  const inputWarnings: string[] = [];
  const entries = sample.items.map((item) => ({
    item,
    input: calibrationItemToJudgeInput(item, (message) => inputWarnings.push(message)),
  }));
  const hashes = {
    rubric_version: JUDGE_RUBRIC_VERSION,
    key_hash: hashCalibrationKey(items),
    sample_hash: hashCalibrationKey(sample.items),
  };
  if (cli.dryRun) {
    return {
      mode: 'calibrate',
      dry_run: true,
      model: cli.model,
      family: cli.family,
      seed: sample.seed,
      requested_size: sample.requested_size,
      sample_size: sample.sample_size,
      strata: sample.strata,
      temperature_sent: temperatureSent(cli),
      ...hashes,
      warnings: [...sample.warnings, ...inputWarnings, ...temperaturePlanWarnings(cli)],
      calls: calibrationLabelPlan(sample.items),
      note: 'no judge call is made; live calls wait for --approved-external-provider (#179)',
    };
  }
  const outFile = assertWritablePath(cli.outFile!, cli.allowInRepo, '--out');
  assertWritablePath(cli.spendLogPath, cli.allowInRepo, '--spend-log');
  if (sample.sample_size === 0) {
    throw new Error('calibration sample is empty; nothing to judge');
  }
  if (!cli.approvedExternalProvider) {
    throw new Error('refusing live judge calls without --approved-external-provider (#179)');
  }
  const caller = liveCaller(cli, deps);
  const labels: Array<{ item_id: string; label: string; score: number; rationale: string }> = [];
  const outcome = await judgeEach(
    entries,
    async ({ item, input }, validationError) => {
      const activeCaller = validationError ? callerWithValidationFeedback(caller, validationError) : caller;
      const verdict: AnalystFaithfulnessVerdict = await judgeAnalystFaithfulness(input, {
        caller: activeCaller,
        producerFamily: DEFAULT_PRODUCER_FAMILY,
        approvedExternalProvider: true,
      });
      return { item_id: item.item_id, label: verdict.verdict, score: verdict.score, rationale: verdict.rationale };
    },
    labels,
  );
  // An incomplete label file stays fail-closed: calibrate.ts refuses a sampled
  // item without a label, so a partial series can never be reported as trusted.
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const outRoot = ensureRealOutputDir(path.dirname(outFile));
  const labelFile = {
    ...hashes,
    judge_model: cli.model,
    judge_family: cli.family,
    seed: sample.seed,
    sample_size: sample.sample_size,
    judged: outcome.judged,
    complete: outcome.complete,
    temperature_sent: temperatureSent(cli),
    labels,
  };
  writeRegularFile(outRoot, path.basename(outFile), `${JSON.stringify(labelFile, null, 2)}\n`);
  return {
    mode: 'calibrate',
    dry_run: false,
    sample_size: sample.sample_size,
    out: outFile,
    labels: labels.length,
    temperature_sent: temperatureSent(cli),
    warnings: [...sample.warnings, ...inputWarnings],
    ...outcome,
  };
}

type HeldOutVerdict = {
  area: string;
  case_id: string;
  item_id: string;
  verdict: AnalystFaithfulnessVerdict['verdict'];
  score: number;
  rationale: string;
  category: HeldOutItemCategory;
  step_kind: HeldOutStepKind;
  item_kind: CaseCheckItem['kind'];
  source_ids: string[];
};

type VerdictTally = {
  sampled: number;
  judged: number;
  supported: number;
  unsupported: number;
  /** supported / judged; null when nothing was judged. */
  supported_share: number | null;
};

/**
 * Verdicts by item category and by step kind. The sample is stratified by area
 * only, so these splits describe the sample and are not separate estimates.
 */
function verdictBreakdown(sample: HeldOutJudgeSample, verdicts: readonly HeldOutVerdict[]) {
  const verdictById = new Map(verdicts.map((entry) => [entry.item_id, entry.verdict]));
  const tally = (entries: readonly HeldOutJudgeItem[]): VerdictTally => {
    const judged = entries.flatMap((entry) => verdictById.get(entry.item.id) ?? []);
    const supported = judged.filter((verdict) => verdict === 'supported').length;
    return {
      sampled: entries.length,
      judged: judged.length,
      supported,
      unsupported: judged.length - supported,
      supported_share: judged.length === 0 ? null : round6(supported / judged.length),
    };
  };
  const category = (name: HeldOutItemCategory) => tally(sample.items.filter((entry) => entry.category === name));
  const stepKind = (name: HeldOutStepKind) => tally(sample.items.filter((entry) => entry.step_kind === name));
  return {
    all: tally(sample.items),
    by_category: {
      check: category('check'),
      precondition_setup: category('precondition_setup'),
      setup_unspecified: category('setup_unspecified'),
    },
    by_step_kind: { check: stepKind('check'), setup: stepKind('setup'), unknown: stepKind('unknown') },
  };
}

/** The D5 gate for a held-out series: a trusted report for this judge and the current rubric. */
function calibratedReport(cli: LiveJudgeCliOptions): CalibrationReport {
  return assertJudgeCalibrated(readCalibrationReport(cli.calibrationFile!), {
    judgeModel: cli.model,
    judgeFamily: cli.family,
    producerFamily: DEFAULT_PRODUCER_FAMILY,
  });
}

/**
 * The verdicts of an earlier partial series, reused only when that series graded
 * the same sample with the same judge and rubric. Anything else is refused, so
 * paid verdicts are never mixed or silently overwritten.
 */
function resumableVerdicts(
  outDir: string,
  expected: Record<'run_id' | 'judge_model' | 'seed' | 'sample_size' | 'rubric_version' | 'sample_hash', unknown>,
): Map<string, HeldOutVerdict> {
  const resumed = new Map<string, HeldOutVerdict>();
  const existingText = fs.existsSync(outDir) ? readRegularFile(outDir, 'heldout-judge.json') : null;
  if (existingText === null) return resumed;
  const existing = JSON.parse(existingText) as Record<string, unknown>;
  const mismatched = Object.entries(expected)
    .filter(([field, value]) => existing[field] !== value)
    .map(([field, value]) => `${field} is ${JSON.stringify(existing[field]) ?? 'not recorded'}, this series has ${JSON.stringify(value)}`);
  if (mismatched.length > 0) {
    throw new Error(
      `--resume refuses to reuse ${path.join(outDir, 'heldout-judge.json')}: ${mismatched.join('; ')}. ` +
        'Keep that file and pass another --out-dir.',
    );
  }
  for (const entry of Array.isArray(existing.verdicts) ? (existing.verdicts as HeldOutVerdict[]) : []) {
    if (entry && typeof entry.item_id === 'string' && (entry.verdict === 'supported' || entry.verdict === 'unsupported')) {
      resumed.set(entry.item_id, entry);
    }
  }
  return resumed;
}

async function runHeldOutLive(cli: LiveJudgeCliOptions, deps: LiveJudgeDeps): Promise<Record<string, unknown>> {
  const sample = sampleHeldOutItems(cli.workspaceDir!, {
    sampleSize: cli.sampleSize,
    seed: cli.seed,
    runId: cli.runId,
  });
  const sampleHash = hashHeldOutSample(sample);
  if (cli.dryRun) {
    const calibrationWarnings: string[] = [];
    if (cli.calibrationFile) calibratedReport(cli);
    else calibrationWarnings.push('no --calibration report supplied: a live held-out run refuses to start without one');
    return {
      mode: 'heldout',
      dry_run: true,
      run_id: sample.run_id,
      model: cli.model,
      family: cli.family,
      seed: sample.seed,
      requested_size: sample.requested_size,
      sample_size: sample.sample_size,
      rubric_version: JUDGE_RUBRIC_VERSION,
      sample_hash: sampleHash,
      calibration_checked: Boolean(cli.calibrationFile),
      strata: sample.strata,
      denominators: sample.denominators,
      unresolved_items: sample.unresolved_items,
      unreadable_case_files: sample.unreadable_case_files,
      temperature_sent: temperatureSent(cli),
      items: sample.items.map((entry) => ({
        area: entry.area,
        case_id: entry.case_id,
        item_id: entry.item.id,
        source: getPrimaryItemSource(entry.item),
        sources: entry.sources.map((source) => source.statement_id),
        category: entry.category,
        step_kind: entry.step_kind,
      })),
      warnings: [...sample.warnings, ...calibrationWarnings, ...temperaturePlanWarnings(cli)],
      note: 'no judge call is made; live calls wait for --approved-external-provider (#179)',
    };
  }
  const outDir = assertWritablePath(cli.outDir!, cli.allowInRepo, '--out-dir');
  assertWritablePath(cli.spendLogPath, cli.allowInRepo, '--spend-log');
  if (sample.sample_size === 0) {
    throw new Error('held-out sample is empty; no check item cites a statement with text');
  }
  if (!cli.approvedExternalProvider) {
    throw new Error('refusing live judge calls without --approved-external-provider (#179)');
  }
  if (!cli.calibrationFile) {
    throw new Error(
      `refusing live held-out judge calls without --calibration <calibration.json>: the judge needs a trusted report ` +
        `for rubric version ${JUDGE_RUBRIC_VERSION}`,
    );
  }
  const calibration = calibratedReport(cli);
  const resumedById = cli.resume
    ? resumableVerdicts(outDir, {
        run_id: sample.run_id,
        judge_model: cli.model,
        seed: sample.seed,
        sample_size: sample.sample_size,
        rubric_version: JUDGE_RUBRIC_VERSION,
        sample_hash: sampleHash,
      })
    : new Map<string, HeldOutVerdict>();
  const caller = liveCaller(cli, deps);
  const verdicts: HeldOutVerdict[] = [];
  const outcome = await judgeEach(
    sample.items,
    async (entry, validationError): Promise<HeldOutVerdict> => {
      const described = {
        category: entry.category,
        step_kind: entry.step_kind,
        item_kind: entry.item.kind,
        source_ids: entry.sources.map((source) => source.statement_id),
      };
      const cached = resumedById.get(entry.item.id);
      if (cached) return { ...cached, ...described };
      const activeCaller = validationError ? callerWithValidationFeedback(caller, validationError) : caller;
      const verdict = await judgeAnalystFaithfulness(
        {
          case_id: entry.case_id,
          item: entry.item,
          sources: entry.sources,
          ...(entry.case_context ? { case_context: entry.case_context } : {}),
        },
        { caller: activeCaller, producerFamily: DEFAULT_PRODUCER_FAMILY, approvedExternalProvider: true },
      );
      return {
        area: entry.area,
        case_id: entry.case_id,
        item_id: entry.item.id,
        verdict: verdict.verdict,
        score: verdict.score,
        rationale: verdict.rationale,
        ...described,
      };
    },
    verdicts,
  );
  fs.mkdirSync(outDir, { recursive: true });
  const outRoot = ensureRealOutputDir(outDir);
  // Section 6.2: a run whose sample was not all judged is reported as
  // incomplete (k of n items judged) and left out of the mean and range.
  const report = {
    run_id: sample.run_id,
    generated_at: (deps.now ?? (() => new Date()))().toISOString(),
    judge_model: cli.model,
    judge_family: cli.family,
    rubric_version: JUDGE_RUBRIC_VERSION,
    seed: sample.seed,
    sample_hash: sampleHash,
    requested_size: sample.requested_size,
    sample_size: sample.sample_size,
    judged: outcome.judged,
    complete: outcome.complete,
    status: outcome.complete ? 'complete' : `incomplete (${outcome.judged} of ${sample.sample_size} items judged)`,
    stopped_reason: outcome.stopped_reason,
    calibration: {
      kappa: calibration.kappa,
      sample_size: calibration.sample_size,
      seed: calibration.seed,
      rubric_version: calibration.rubric_version,
      key_hash: calibration.key_hash ?? null,
    },
    denominators: sample.denominators,
    excluded_fixtures: sample.denominators.excluded_fixtures,
    unresolved_items: sample.unresolved_items,
    unreadable_case_files: sample.unreadable_case_files,
    breakdown: verdictBreakdown(sample, verdicts),
    warnings: sample.warnings,
    approved_external_provider: true,
    temperature_sent: temperatureSent(cli),
    usd_cap: cli.usdCap,
    verdicts,
  };
  writeRegularFile(outRoot, 'heldout-judge.json', `${JSON.stringify(report, null, 2)}\n`);
  return {
    mode: 'heldout',
    dry_run: false,
    run_id: sample.run_id,
    sample_size: sample.sample_size,
    out: path.join(outRoot, 'heldout-judge.json'),
    temperature_sent: temperatureSent(cli),
    ...outcome,
  };
}

/** The CLI body: a dry-run plan or a live series (live needs owner approval). */
export async function runLiveJudge(cli: LiveJudgeCliOptions, deps: LiveJudgeDeps = {}): Promise<Record<string, unknown>> {
  return cli.mode === 'calibrate' ? runCalibrateLive(cli, deps) : runHeldOutLive(cli, deps);
}

async function main(): Promise<void> {
  const cli = parseLiveJudgeArgs(process.argv.slice(2));
  const result = await runLiveJudge(cli);
  console.log(JSON.stringify(result, null, 2));
  if (result.complete === false) {
    console.error(`[live-judge] incomplete: ${String(result.stopped_reason)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
