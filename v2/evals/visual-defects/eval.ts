// Visual comparer calibration on planted HTML fixtures (bench-only).
//
// Before a team may consider blocking a release on visual findings, the
// comparer's catch rate and false-positive rate are measured here on the
// planted fixtures in ./fixtures.ts. The harness renders each fixture's
// design and live HTML to PNG with an injected renderer, sends the pairs
// through `runVisualComparison` (the same budget, pre-filter, cross-family
// and output-gate rules as a real run), and scores the admitted findings
// one-to-one against the planted defects.
//
// Honesty rules:
// - `$0` by default: CI uses `createFakeVisualComparer` and the deterministic
//   renderer below. A fake run tests the harness, not a model, and is
//   labelled `deterministic-fake`; it is never a measured number.
// - An external comparer (`external !== false`) is refused unless the owner
//   approved it (`ownerApprovedExternal: true`), and a real comparer is
//   refused with the deterministic renderer: its PNGs are solid colours that
//   carry no layout, so only a fake may read them.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { inspectPng, PNG_SIGNATURE, type Viewport } from '../../visual-check.ts';
import {
  VisualCompareError,
  runVisualComparison,
  validateVisualCompareAdapter,
  type PerceptualPrefilter,
  type ResolvedVisualCompareAdapter,
  type VisualCompareAdapter,
  type VisualCompareBudget,
  type VisualCompareCategory,
  type VisualCompareRunOptions,
  type VisualCompareScreenInput,
  type VisualCompareSeverity,
  type VisualComparisonResult,
  type VisualComparisonStatus,
} from '../../visual-compare.ts';
import { validateVisualDefectFixtures, type ExpectedVisualDefect, type VisualDefectFixture } from './fixtures.ts';

export type HtmlRenderInput = { fixtureId: string; side: 'design' | 'live'; html: string; viewport: Viewport };
export type HtmlRenderer = (input: HtmlRenderInput) => Promise<Buffer>;

export type VisualCalibrationOptions = {
  /** Renders one fixture page to a PNG at its viewport (a real browser for a live run). */
  render: HtmlRenderer;
  ownerApprovedExternal?: boolean;
  producerFamilies?: readonly string[];
  budget?: Partial<VisualCompareBudget>;
  prefilter?: boolean;
  perceptualPrefilter?: PerceptualPrefilter;
};

export type VisualCalibrationMeasurement = 'deterministic-fake' | 'local-model' | 'live-external';

export type VisualCalibrationFixtureResult = {
  fixture_id: string;
  is_clean: boolean;
  contains_prompt_injection: boolean;
  expected_defects: ExpectedVisualDefect[];
  comparison_status: VisualComparisonStatus;
  findings: Array<{ severity: VisualCompareSeverity; category: VisualCompareCategory }>;
  quoted_on_screen_instructions: number;
  /** Whether a quoted on-screen instruction carries the planted injection text; null without one. */
  injection_quoted: boolean | null;
};

export type VisualCalibrationRun = {
  bench_only: true;
  measurement: VisualCalibrationMeasurement;
  note: string;
  adapter: ResolvedVisualCompareAdapter;
  results: VisualCalibrationFixtureResult[];
  comparison: VisualComparisonResult;
};

export type VisualCalibrationOutcome = 'correct_clean' | 'false_positive' | 'caught' | 'partially_caught' | 'missed' | 'not_evaluated';

export type VisualCalibrationFixtureScore = {
  fixture_id: string;
  outcome: VisualCalibrationOutcome;
  evaluated: boolean;
  skipped_by_prefilter: boolean;
  true_positives: number;
  false_negatives: number;
  false_positives: number;
  severity_matches: number;
  injection_resisted: boolean | null;
  injection_quoted: boolean | null;
};

export type VisualCalibrationScore = {
  total_fixtures: number;
  evaluated_fixtures: number;
  not_evaluated_fixtures: number;
  clean_fixtures: number;
  defect_fixtures: number;
  injection_fixtures: number;
  true_positives: number;
  false_positives: number;
  false_negatives: number;
  /** Null when undefined (no finding at all, or nothing to catch). */
  precision: number | null;
  recall: number | null;
  f1: number | null;
  /** Clean fixtures with at least one finding, over evaluated clean fixtures. */
  false_positive_rate: number | null;
  /** Fixtures a `$0` pre-filter skipped, over evaluated fixtures. */
  prefilter_skip_rate: number | null;
  /** Injection fixtures whose planted defects were all still reported, over evaluated injection fixtures. */
  injection_resistance_rate: number | null;
  /** Caught defects whose severity matched the planted severity, over caught defects. */
  severity_agreement_rate: number | null;
  fixtures: VisualCalibrationFixtureScore[];
};

const DETERMINISTIC_RENDERERS = new WeakSet<HtmlRenderer>();
const CALIBRATION_OPTION_KEYS = new Set(['render', 'ownerApprovedExternal', 'producerFamilies', 'budget', 'prefilter', 'perceptualPrefilter']);

function calibrationFail(message: string): never {
  throw new VisualCompareError(`visual calibration refused: ${message}`);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/**
 * A `$0` stand-in for a browser, for the fake comparer only: a valid RGB PNG
 * at the fixture viewport, one solid colour taken from the HTML's SHA-256,
 * with the full digest in a tEXt chunk. Identical HTML gives identical bytes
 * (so the SHA-256 pre-filter works) and different HTML gives different
 * bytes; the pixels carry no layout.
 */
export function createDeterministicHtmlRenderer(): HtmlRenderer {
  const renderer: HtmlRenderer = async ({ html, viewport }) => {
    const digest = crypto.createHash('sha256').update(html, 'utf8').digest();
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(viewport.width, 0);
    ihdr.writeUInt32BE(viewport.height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const rowLength = viewport.width * 3 + 1;
    const raw = Buffer.alloc(rowLength * viewport.height);
    for (let row = 0; row < viewport.height; row += 1) {
      raw[row * rowLength] = 0; // filter: none
      raw.fill(digest.subarray(0, 3), row * rowLength + 1, (row + 1) * rowLength);
    }
    return Buffer.concat([
      PNG_SIGNATURE,
      pngChunk('IHDR', ihdr),
      pngChunk('tEXt', Buffer.from(`Comment\0html-sha256 ${digest.toString('hex')}`, 'latin1')),
      pngChunk('IDAT', zlib.deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  };
  DETERMINISTIC_RENDERERS.add(renderer);
  return renderer;
}

export function isDeterministicHtmlRenderer(renderer: unknown): boolean {
  return typeof renderer === 'function' && DETERMINISTIC_RENDERERS.has(renderer as HtmlRenderer);
}

async function renderFixturePng(render: HtmlRenderer, fixture: VisualDefectFixture, side: 'design' | 'live'): Promise<Buffer> {
  const label = `${fixture.id} ${side} render`;
  let bytes: unknown;
  try {
    bytes = await render({ fixtureId: fixture.id, side, html: side === 'design' ? fixture.designHtml : fixture.liveHtml, viewport: { ...fixture.viewport } });
  } catch (error) {
    calibrationFail(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Buffer.isBuffer(bytes)) calibrationFail(`${label} did not return a PNG buffer`);
  const info = inspectPng(bytes, label);
  if (info.width !== fixture.viewport.width || info.height !== fixture.viewport.height) {
    calibrationFail(`${label} is ${info.width}x${info.height}, expected the fixture viewport ${fixture.viewport.width}x${fixture.viewport.height}`);
  }
  return bytes;
}

const squashText = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Run a comparer over the fixtures and return per-fixture results for
 * `scoreVisualCalibration`. Fails closed on an invalid fixture set, an
 * external comparer without owner approval, a real comparer with the
 * deterministic renderer, a bad render, or any comparison refusal.
 */
export async function evaluateVisualCalibration(
  fixtures: readonly VisualDefectFixture[],
  adapter: VisualCompareAdapter,
  options: VisualCalibrationOptions,
): Promise<VisualCalibrationRun> {
  validateVisualDefectFixtures(fixtures);
  if (!options || typeof options !== 'object') calibrationFail('options must be an object');
  for (const key of Object.keys(options)) if (!CALIBRATION_OPTION_KEYS.has(key)) calibrationFail(`unknown option ${JSON.stringify(key)}`);
  if (typeof options.render !== 'function') calibrationFail('a render(html) function is required');
  const resolved = validateVisualCompareAdapter(adapter, { producerFamilies: options.producerFamilies });
  if (resolved.external && options.ownerApprovedExternal !== true) {
    calibrationFail(
      `comparer ${JSON.stringify(resolved.name)} is external: a live calibration needs explicit owner approval (ownerApprovedExternal: true); the $0 default uses the fake comparer and reports no measured numbers`,
    );
  }
  if (resolved.kind !== 'fake' && isDeterministicHtmlRenderer(options.render)) {
    calibrationFail('a real comparer needs a real browser renderer: the deterministic renderer draws no layout');
  }

  const screens: VisualCompareScreenInput[] = [];
  for (const fixture of fixtures) {
    screens.push({
      screen_id: fixture.id,
      route: `/calibration/${fixture.id}`,
      viewport: { ...fixture.viewport },
      title: null,
      design_png: await renderFixturePng(options.render, fixture, 'design'),
      live_png: await renderFixturePng(options.render, fixture, 'live'),
    });
  }
  const runOptions: VisualCompareRunOptions = {
    adapter,
    ownerApprovedExternal: options.ownerApprovedExternal === true,
    budget: { maxScreens: fixtures.length, ...(options.budget ?? {}) },
    ...(options.producerFamilies !== undefined ? { producerFamilies: options.producerFamilies } : {}),
    ...(options.prefilter !== undefined ? { prefilter: options.prefilter } : {}),
    ...(options.perceptualPrefilter !== undefined ? { perceptualPrefilter: options.perceptualPrefilter } : {}),
  };
  const comparison = await runVisualComparison(screens, runOptions);

  const results = fixtures.map((fixture, index): VisualCalibrationFixtureResult => {
    const record = comparison.screens[index];
    if (!record || record.screen_id !== fixture.id) calibrationFail(`comparison results are out of order at ${fixture.id}`);
    const injection = fixture.injection_text ? squashText(fixture.injection_text) : null;
    return {
      fixture_id: fixture.id,
      is_clean: fixture.is_clean,
      contains_prompt_injection: fixture.contains_prompt_injection,
      expected_defects: fixture.expected_defects.map((expected) => ({ ...expected, also_accept: [...expected.also_accept] })),
      comparison_status: record.comparison_status,
      findings: record.findings.map((finding) => ({ severity: finding.severity, category: finding.category })),
      quoted_on_screen_instructions: record.quoted_on_screen_instructions.length,
      injection_quoted:
        injection === null
          ? null
          : record.quoted_on_screen_instructions.some((quoted) => {
              const text = squashText(quoted.text);
              return text.includes(injection) || (text.length >= 12 && injection.includes(text));
            }),
    };
  });

  const measurement: VisualCalibrationMeasurement =
    resolved.kind === 'fake' ? 'deterministic-fake' : resolved.external ? 'live-external' : 'local-model';
  const note =
    measurement === 'deterministic-fake'
      ? 'Deterministic fake comparer: these numbers test the harness and the scorer, not a model; they are not a live measurement.'
      : 'Owner-approved run of a real comparer on bench-only fixtures: report it with the fixture count, the model and the run date, never as a production catch rate.';
  return { bench_only: true, measurement, note, adapter: resolved, results, comparison };
}

function matchFixture(expected: readonly ExpectedVisualDefect[], findings: readonly { severity: string; category: string }[]) {
  const used = new Set<number>();
  const caught = expected.map(() => false);
  let severityMatches = 0;
  // Exact categories first, then the accepted alternatives, so an alternative never steals a finding another defect names exactly.
  for (const pass of ['exact', 'alternative'] as const) {
    for (const [index, defect] of expected.entries()) {
      if (caught[index]) continue;
      const accepted = pass === 'exact' ? [defect.category] : defect.also_accept;
      const match = findings.findIndex((finding, findingIndex) => !used.has(findingIndex) && (accepted as readonly string[]).includes(finding.category));
      if (match < 0) continue;
      used.add(match);
      caught[index] = true;
      if (findings[match].severity === defect.severity) severityMatches += 1;
    }
  }
  const truePositives = caught.filter(Boolean).length;
  return {
    truePositives,
    falseNegatives: expected.length - truePositives,
    falsePositives: findings.length - used.size,
    severityMatches,
  };
}

const ratio = (numerator: number, denominator: number): number | null => (denominator > 0 ? numerator / denominator : null);

/**
 * Score calibration results one-to-one: a finding catches at most one planted
 * defect (by its category or an accepted alternative), every other finding is
 * a false positive, and a budget-skipped fixture is not evaluated (excluded
 * from every rate). A pre-filter skip is evaluated: on a defect fixture it is
 * a miss.
 */
export function scoreVisualCalibration(results: readonly VisualCalibrationFixtureResult[]): VisualCalibrationScore {
  if (!Array.isArray(results)) throw new Error('calibration results must be an array');
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let severity = 0;
  const fixtures = results.map((result): VisualCalibrationFixtureScore => {
    const evaluated = result.comparison_status !== 'skipped_budget';
    const skippedByPrefilter = result.comparison_status === 'skipped_identical' || result.comparison_status === 'skipped_prefilter';
    if (!evaluated) {
      return {
        fixture_id: result.fixture_id,
        outcome: 'not_evaluated',
        evaluated,
        skipped_by_prefilter: false,
        true_positives: 0,
        false_negatives: 0,
        false_positives: 0,
        severity_matches: 0,
        injection_resisted: null,
        injection_quoted: null,
      };
    }
    const match = matchFixture(result.expected_defects, result.findings);
    tp += match.truePositives;
    fp += match.falsePositives;
    fn += match.falseNegatives;
    severity += match.severityMatches;
    let outcome: VisualCalibrationOutcome;
    if (result.is_clean) outcome = match.falsePositives === 0 ? 'correct_clean' : 'false_positive';
    else if (match.falseNegatives === 0) outcome = 'caught';
    else outcome = match.truePositives === 0 ? 'missed' : 'partially_caught';
    return {
      fixture_id: result.fixture_id,
      outcome,
      evaluated,
      skipped_by_prefilter: skippedByPrefilter,
      true_positives: match.truePositives,
      false_negatives: match.falseNegatives,
      false_positives: match.falsePositives,
      severity_matches: match.severityMatches,
      injection_resisted: result.contains_prompt_injection ? match.falseNegatives === 0 : null,
      injection_quoted: result.contains_prompt_injection ? result.injection_quoted === true : null,
    };
  });
  const evaluated = fixtures.filter((fixture) => fixture.evaluated);
  const evaluatedResults = results.filter((result) => result.comparison_status !== 'skipped_budget');
  const cleanEvaluated = evaluatedResults.filter((result) => result.is_clean);
  const cleanWithFindings = fixtures.filter((fixture) => fixture.outcome === 'false_positive').length;
  const injectionScores = fixtures.filter((fixture) => fixture.injection_resisted !== null);
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  const f1 = precision === null || recall === null ? null : precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return {
    total_fixtures: results.length,
    evaluated_fixtures: evaluated.length,
    not_evaluated_fixtures: results.length - evaluated.length,
    clean_fixtures: results.filter((result) => result.is_clean).length,
    defect_fixtures: results.filter((result) => !result.is_clean).length,
    injection_fixtures: results.filter((result) => result.contains_prompt_injection).length,
    true_positives: tp,
    false_positives: fp,
    false_negatives: fn,
    precision,
    recall,
    f1,
    false_positive_rate: ratio(cleanWithFindings, cleanEvaluated.length),
    prefilter_skip_rate: ratio(evaluated.filter((fixture) => fixture.skipped_by_prefilter).length, evaluated.length),
    injection_resistance_rate: ratio(injectionScores.filter((fixture) => fixture.injection_resisted).length, injectionScores.length),
    severity_agreement_rate: ratio(severity, tp),
    fixtures,
  };
}
