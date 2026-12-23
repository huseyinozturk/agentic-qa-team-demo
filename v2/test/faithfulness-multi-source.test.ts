// Multi-source faithfulness (schema v3, judge rubric version 2): every cited
// statement reaches the judge, every scanned item is accounted for, and no
// calibration, label file or partial series from another rubric or sample is
// reused. All calls are fakes; nothing here reaches a provider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  JUDGE_RUBRIC_VERSION,
  createFakeJudgeCaller,
  judgeAnalystFaithfulness,
  validateJudgeInput,
  type JudgeRequest,
} from '../evals/judge.ts';
import {
  allocateQuotas,
  calibrationItemToJudgeInput,
  createGEvalCalibrationJudge,
  hashCalibrationKey,
  readCalibrationItems,
  readJudgeLabelFile,
  runCalibration,
  seededShuffle,
  type CalibrationItem,
} from '../evals/calibrate.ts';
import { buildCalibrationCandidates } from '../evals/build-calibration-key.ts';
import { parseLiveJudgeArgs, runLiveJudge, sampleHeldOutItems, type HeldOutDenominators } from '../evals/live-judge.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const JUDGE_MODEL = 'anthropic/claude-sonnet-5-5';

function tmpRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

type Item = Record<string, unknown>;

const STATEMENTS = [
  { id: 'S-RULE', file: 'docs/rules.md', text: 'A claim above 50 needs a receipt.' },
  { id: 'S-DATA', file: 'docs/seed.md', text: 'The seeded claim is 80.' },
  { id: 'S-OTHER', file: 'docs/other.md', text: 'The export button downloads a file.' },
  { id: 'S-EXTRA', file: 'docs/extra.md', text: 'A manager sees the team list.' },
  { id: 'S-LAST', file: 'docs/extra.md', text: 'The footer names the build.' },
];

/** One area file whose single case holds `checkItems` in a check step and `setupItems` in a setup step. */
function writeWorkspace(
  workspaceDir: string,
  input: { area?: string; schemaVersion?: number; checkItems?: unknown[]; setupItems?: unknown[]; statements?: typeof STATEMENTS },
): void {
  const area = input.area ?? 'claims';
  writeJson(path.join(workspaceDir, 'inputs', 'statement-inventory.json'), { statements: input.statements ?? STATEMENTS });
  writeJson(path.join(workspaceDir, 'work', 'cases', `${area}.json`), {
    schema_version: input.schemaVersion ?? 3,
    area,
    cases: [
      {
        id: `${area}-001`,
        title: 'large claim without a receipt',
        steps: [
          { kind: 'setup', action: 'seed one claim', items: input.setupItems ?? [] },
          { kind: 'check', action: 'submit the claim', items: input.checkItems ?? [] },
        ],
      },
    ],
  });
}

const TWO_SOURCE_ITEM: Item = {
  id: 'claims-001.2.a',
  kind: 'expectation',
  text: 'submitting the seeded 80 claim without a receipt is refused',
  sources: ['S-RULE', 'S-DATA'],
};

function judgeInputBlock(prompt: string): any {
  const lines = prompt.split('\n');
  return JSON.parse(lines[lines.findIndex((line) => line.startsWith('INPUT (')) + 1]);
}

function verdictFor(stepIds: readonly string[], supported: boolean, cited: string[]) {
  return {
    verdict: supported ? 'supported' : 'unsupported',
    score: supported ? 1 : 0,
    rubric_steps: stepIds.map((step) => ({ step, passed: supported, note: 'fake' })),
    rationale: 'fake',
    cited_source_ids: supported ? cited : [],
  };
}

const STEP_IDS = ['read-source', 'read-check', 'match-scope', 'match-modality', 'decide-verdict', 'report-score'];

/** A fake Messages API; `supported` decides each verdict from the INPUT block. */
function fakeFetch(supported: (input: any) => boolean = () => true) {
  const inputs: any[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
    const input = judgeInputBlock(body.messages[0].content);
    inputs.push(input);
    const cited = (input.cited_sources as Array<{ statement_id: string }>).map((source) => source.statement_id);
    return new Response(
      JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify(verdictFor(STEP_IDS, supported(input), cited)) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  return { fetchFn, inputs };
}

function calibrationReportFile(root: string, overrides: Record<string, unknown> = {}): string {
  const file = path.join(root, `calibration-${Object.values(overrides).join('-') || 'ok'}.json`);
  writeJson(file, {
    judge_model: JUDGE_MODEL,
    judge_family: 'anthropic',
    producer_family: 'deepseek',
    sample_size: 60,
    seed: 'day13-calibration-v1',
    rubric_version: JUDGE_RUBRIC_VERSION,
    matrix: { supported: { supported: 30, unsupported: 0 }, unsupported: { supported: 0, unsupported: 30 } },
    kappa: 1,
    trusted: true,
    ...overrides,
  });
  return file;
}

function heldOutCli(root: string, extra: string[] = [], outDir = path.join(root, 'out')) {
  return parseLiveJudgeArgs([
    '--mode', 'heldout', '--workspace', path.join(root, 'ws'), '--run-id', 'r1', '--out-dir', outDir,
    '--spend-log', path.join(root, 'spend.jsonl'), '--approved-external-provider', '--omit-temperature', ...extra,
  ]);
}

function bucketSum(d: HeldOutDenominators): number {
  return [
    d.check, d.precondition_setup, d.setup_unspecified, d.excluded_fixtures,
    d.unresolved_sources, d.malformed, d.duplicate_ids,
  ].reduce((sum, bucket) => sum + bucket.count, 0);
}

// ------------------------------------------------------------------ sources reach the judge

test('a two-source item reaches the judge with both statement texts, and both ids are required', async () => {
  const root = tmpRoot('v2-faith-two-source-');
  try {
    writeWorkspace(root, { checkItems: [TWO_SOURCE_ITEM] });
    const [entry] = sampleHeldOutItems(root, { runId: 'r1' }).items;
    assert.deepEqual(entry.sources, [
      { statement_id: 'S-RULE', text: 'A claim above 50 needs a receipt.' },
      { statement_id: 'S-DATA', text: 'The seeded claim is 80.' },
    ]);

    const caller = createFakeJudgeCaller((request: JudgeRequest) =>
      verdictFor(request.rubric_step_ids, true, ['S-RULE', 'S-DATA']),
    );
    const verdict = await judgeAnalystFaithfulness(
      { case_id: entry.case_id, item: entry.item, sources: entry.sources },
      { caller, producerFamily: 'deepseek' },
    );
    assert.deepEqual(verdict.cited_source_ids, ['S-RULE', 'S-DATA']);
    const input = judgeInputBlock(caller.calls[0].prompt);
    assert.deepEqual(input.cited_sources, entry.sources);
    assert.equal(input.check_item.source, 'S-RULE');
    assert.deepEqual(input.check_item.sources, ['S-RULE', 'S-DATA']);
    assert.match(caller.calls[0].system, /cited source statement\(s\), taken together/);
    assert.match(caller.calls[0].prompt, /No gap may be filled from outside them/);

    assert.throws(
      () => validateJudgeInput({ task: 'analyst-faithfulness', case_id: entry.case_id, item: entry.item, sources: [entry.sources[0]] }),
      /missing the text of cited source\(s\): S-DATA/,
    );
  } finally {
    cleanup(root);
  }
});

test('a single-source v2 sample keeps the same draw and the same check item payload', async () => {
  const root = tmpRoot('v2-faith-v2-same-');
  try {
    const items = Array.from({ length: 12 }, (_, index) => ({
      id: `claims-001.2.${String.fromCharCode(97 + index)}`,
      kind: 'expectation',
      text: `claim rule ${index}`,
      source: 'S-RULE',
    }));
    writeWorkspace(root, { schemaVersion: 2, checkItems: items });
    const sample = sampleHeldOutItems(root, { sampleSize: 5, seed: 'seed-a', runId: 'r1' });
    // The section 6.2 draw rebuilt from the shared primitives.
    const expected = seededShuffle(items.map((item) => item.id), 'seed-a:r1:claims')
      .slice(0, allocateQuotas([12], 5)[0])
      .sort();
    assert.deepEqual(sample.items.map((entry) => entry.item.id), expected);
    for (const entry of sample.items) {
      assert.deepEqual(entry.sources, [{ statement_id: 'S-RULE', text: STATEMENTS[0].text }]);
    }
    const caller = createFakeJudgeCaller();
    const [entry] = sample.items;
    await judgeAnalystFaithfulness(
      { case_id: entry.case_id, item: entry.item, sources: entry.sources },
      { caller, producerFamily: 'deepseek' },
    );
    assert.deepEqual(Object.keys(judgeInputBlock(caller.calls[0].prompt).check_item), [
      'derived_from', 'expected_kind', 'expected_value', 'id', 'kind', 'source', 'text',
    ]);
  } finally {
    cleanup(root);
  }
});

// ------------------------------------------------------------------ denominators

test('v3 fixtures are excluded, preconditions are sampled, and v2 setup items are setup_unspecified', () => {
  const root = tmpRoot('v2-faith-setup-');
  try {
    const setupItems = [
      { id: 'claims-001.1.a', kind: 'setup', setup_role: 'fixture', text: 'seed an 80 claim', sources: ['fixture:seed'] },
      { id: 'claims-001.1.b', kind: 'setup', setup_role: 'precondition', text: 'receipts are required', sources: ['S-RULE'] },
      { id: 'claims-001.1.c', kind: 'setup', text: 'the claim is 80', sources: ['S-DATA'] },
    ];
    writeWorkspace(root, { setupItems, checkItems: [TWO_SOURCE_ITEM] });
    const v3 = sampleHeldOutItems(root, { runId: 'r1' });
    assert.deepEqual(
      v3.items.map((entry) => [entry.item.id, entry.category, entry.step_kind]),
      [
        ['claims-001.1.b', 'precondition_setup', 'setup'],
        ['claims-001.1.c', 'setup_unspecified', 'setup'],
        ['claims-001.2.a', 'check', 'check'],
      ],
    );
    assert.equal(v3.denominators.population_total, 4);
    assert.equal(v3.denominators.eligible_total, 3);
    assert.deepEqual(v3.denominators.excluded_fixtures, { count: 1, share: 0.25 });
    assert.deepEqual(v3.denominators.precondition_setup, { count: 1, share: 0.25 });
    assert.deepEqual(v3.denominators.setup_unspecified, { count: 1, share: 0.25 });
    assert.deepEqual(v3.denominators.check, { count: 1, share: 0.25 });
    assert.equal(bucketSum(v3.denominators), 4);

    writeWorkspace(root, {
      schemaVersion: 2,
      setupItems: [{ id: 'claims-001.1.a', kind: 'setup', text: 'the claim is 80', source: 'S-DATA' }],
      // A setup item inside a check step: the item and step splits differ.
      checkItems: [{ id: 'claims-001.2.a', kind: 'setup', text: 'the claim is open', source: 'S-DATA' }],
    });
    const v2 = sampleHeldOutItems(root, { runId: 'r1' });
    assert.deepEqual(v2.denominators.setup_unspecified, { count: 2, share: 1 });
    assert.equal(v2.denominators.excluded_fixtures.count, 0);
    assert.deepEqual(v2.denominators.eligible_by_step_and_item_kind.step_setup, { item_expectation: 0, item_setup: 1 });
    assert.deepEqual(v2.denominators.eligible_by_step_and_item_kind.step_check, { item_expectation: 0, item_setup: 1 });
  } finally {
    cleanup(root);
  }
});

test('unresolved, malformed and duplicate items are counted, listed and reconciled with the population', async () => {
  const root = tmpRoot('v2-faith-denominators-');
  try {
    const checkItems = [
      { id: 'claims-001.2.a', kind: 'expectation', text: 'kept', sources: ['S-RULE'] },
      { id: 'claims-001.2.b', kind: 'expectation', text: 'half cited', sources: ['S-RULE', 'S-GONE'] },
      { id: 'claims-001.2.a', kind: 'expectation', text: 'duplicate', sources: ['S-RULE'] },
      { kind: 'expectation', text: 'no id', sources: ['S-RULE'] },
      { id: 'claims-001.2.c', kind: 'expectation', text: '  ', sources: ['S-RULE'] },
      { id: 'claims-001.2.d', kind: 'expectation', text: 'no source', sources: [] },
      { id: 'claims-001.2.e', text: 'no kind', sources: ['S-RULE'] },
      'not an item',
    ];
    writeWorkspace(path.join(root, 'ws'), { checkItems });
    fs.writeFileSync(path.join(root, 'ws', 'work', 'cases', 'broken.json'), '{');

    const sample = sampleHeldOutItems(path.join(root, 'ws'), { runId: 'r1' });
    assert.deepEqual(sample.items.map((entry) => entry.item.id), ['claims-001.2.a']);
    assert.deepEqual(sample.unresolved_items, [{ item_id: 'claims-001.2.b', area: 'claims', missing_sources: ['S-GONE'] }]);
    const d = sample.denominators;
    assert.equal(d.population_total, 8);
    assert.equal(d.check.count, 1);
    assert.equal(d.unresolved_sources.count, 1);
    assert.equal(d.duplicate_ids.count, 1);
    assert.equal(d.malformed.count, 5);
    assert.equal(bucketSum(d), d.population_total);
    assert.deepEqual(sample.unreadable_case_files, ['broken.json']);
    assert.ok(sample.warnings.some((warning) => warning.includes('S-GONE')));
    assert.ok(sample.warnings.some((warning) => warning.includes('5 malformed')));

    const fake = fakeFetch();
    await runLiveJudge(heldOutCli(root, ['--calibration', calibrationReportFile(root)]), {
      fetchFn: fake.fetchFn,
      apiKey: 'test-key',
    });
    assert.deepEqual(fake.inputs.map((input) => input.check_item.id), ['claims-001.2.a'], 'the half-cited item is never judged');
    const report = readJson(path.join(root, 'out', 'heldout-judge.json'));
    assert.deepEqual(report.unresolved_items, sample.unresolved_items);
    assert.deepEqual(report.denominators, sample.denominators);
    assert.deepEqual(report.excluded_fixtures, { count: 0, share: 0 });
  } finally {
    cleanup(root);
  }
});

test('the held-out report splits verdicts by item category and step kind', async () => {
  const root = tmpRoot('v2-faith-breakdown-');
  try {
    writeWorkspace(path.join(root, 'ws'), {
      setupItems: [
        { id: 'claims-001.1.a', kind: 'setup', setup_role: 'fixture', text: 'seed', sources: ['fixture:seed'] },
        { id: 'claims-001.1.b', kind: 'setup', setup_role: 'precondition', text: 'receipts are required', sources: ['S-RULE'] },
      ],
      checkItems: [TWO_SOURCE_ITEM],
    });
    const fake = fakeFetch((input) => input.check_item.kind === 'expectation');
    await runLiveJudge(heldOutCli(root, ['--calibration', calibrationReportFile(root)]), {
      fetchFn: fake.fetchFn,
      apiKey: 'test-key',
    });
    const report = readJson(path.join(root, 'out', 'heldout-judge.json'));
    assert.equal(report.rubric_version, JUDGE_RUBRIC_VERSION);
    assert.match(report.sample_hash, /^[0-9a-f]{64}$/);
    assert.equal(report.calibration.kappa, 1);
    assert.deepEqual(report.breakdown.by_category.check, {
      sampled: 1, judged: 1, supported: 1, unsupported: 0, supported_share: 1,
    });
    assert.deepEqual(report.breakdown.by_category.precondition_setup, {
      sampled: 1, judged: 1, supported: 0, unsupported: 1, supported_share: 0,
    });
    assert.equal(report.breakdown.by_category.setup_unspecified.supported_share, null);
    assert.equal(report.breakdown.by_step_kind.setup.judged, 1);
    assert.deepEqual(report.excluded_fixtures, { count: 1, share: 0.333333 });
    assert.deepEqual(report.verdicts[1].source_ids, ['S-RULE', 'S-DATA']);
  } finally {
    cleanup(root);
  }
});

// ------------------------------------------------------------------ gates

test('a live held-out run refuses a missing or version 1 calibration before any call', async () => {
  const root = tmpRoot('v2-faith-gate-');
  try {
    writeWorkspace(path.join(root, 'ws'), { checkItems: [TWO_SOURCE_ITEM] });
    const fake = fakeFetch();
    const deps = { fetchFn: fake.fetchFn, apiKey: 'test-key' };
    await assert.rejects(runLiveJudge(heldOutCli(root), deps), /without --calibration/);
    await assert.rejects(
      runLiveJudge(heldOutCli(root, ['--calibration', calibrationReportFile(root, { rubric_version: 1 })]), deps),
      /rubric version 1, the current rubric is version 2/,
    );
    await assert.rejects(
      runLiveJudge(heldOutCli(root, ['--calibration', calibrationReportFile(root, { judge_model: 'anthropic/claude-opus-5-5' })]), deps),
      /calibrated judge model anthropic\/claude-opus-5-5/,
    );
    await assert.rejects(
      runLiveJudge(heldOutCli(root, ['--dry-run', '--calibration', calibrationReportFile(root, { rubric_version: 1 })]), deps),
      /not calibrated/,
    );
    const plan = await runLiveJudge(heldOutCli(root, ['--dry-run']), deps);
    assert.ok((plan.warnings as string[]).some((warning) => warning.includes('no --calibration')));
    assert.equal(fake.inputs.length, 0);
    assert.ok(!fs.existsSync(path.join(root, 'out')));
    assert.throws(
      () => parseLiveJudgeArgs(['--mode', 'calibrate', '--key', 'k', '--out', 'o', '--calibration', 'c']),
      /only to --mode heldout/,
    );
  } finally {
    cleanup(root);
  }
});

test('--resume refuses verdicts from another rubric version or a changed sample, without a call', async () => {
  const root = tmpRoot('v2-faith-resume-');
  try {
    writeWorkspace(path.join(root, 'ws'), { checkItems: [TWO_SOURCE_ITEM] });
    const calibration = calibrationReportFile(root);
    const first = fakeFetch();
    const deps = (fake: ReturnType<typeof fakeFetch>) => ({ fetchFn: fake.fetchFn, apiKey: 'test-key' });
    await runLiveJudge(heldOutCli(root, ['--calibration', calibration]), deps(first));
    const output = path.join(root, 'out', 'heldout-judge.json');
    const original = readJson(output);
    const resume = heldOutCli(root, ['--calibration', calibration, '--resume']);

    const same = fakeFetch();
    await runLiveJudge(resume, deps(same));
    assert.equal(same.inputs.length, 0, 'a matching series is reused');

    const refused = fakeFetch();
    for (const stale of [{ ...original, rubric_version: 1 }, { ...original, rubric_version: undefined }]) {
      writeJson(output, stale);
      const before = fs.readFileSync(output, 'utf8');
      await assert.rejects(runLiveJudge(resume, deps(refused)), /--resume refuses to reuse.*rubric_version/);
      assert.equal(fs.readFileSync(output, 'utf8'), before);
    }
    writeJson(output, original);
    // Same ids and sample size, different evidence text.
    writeWorkspace(path.join(root, 'ws'), {
      checkItems: [TWO_SOURCE_ITEM],
      statements: STATEMENTS.map((statement) =>
        statement.id === 'S-DATA' ? { ...statement, text: 'The seeded claim is 20.' } : statement,
      ),
    });
    await assert.rejects(runLiveJudge(resume, deps(refused)), /sample_hash/);
    assert.equal(refused.inputs.length, 0);
  } finally {
    cleanup(root);
  }
});

function keyItem(index: number, label: 'supported' | 'unsupported'): CalibrationItem {
  return {
    item_id: `claims-${label}-${String(index).padStart(2, '0')}`,
    area: 'claims',
    expected_label: label,
    source_text: `statement ${index}`,
    item_text: `item ${index}`,
    source_ids: [`S${index}`],
  };
}

const DATASET: CalibrationItem[] = Array.from({ length: 30 }, (_, index) => [
  keyItem(index, 'supported'),
  keyItem(index, 'unsupported'),
]).flat();

function calibrateCli(args: string[]) {
  return spawnSync(process.execPath, [path.join(ROOT, 'v2', 'evals', 'calibrate.ts'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

test('calibrate.ts stamps a report with the label file version and blocks a legacy or mismatched file', async () => {
  const root = tmpRoot('v2-faith-labels-');
  try {
    const keyFile = path.join(root, 'key.json');
    writeJson(keyFile, { items: DATASET });
    const plain = Object.fromEntries(DATASET.map((item) => [item.item_id, item.expected_label]));
    const labelsFile = path.join(root, 'labels.json');
    const run = (content: unknown) => {
      writeJson(labelsFile, content);
      return calibrateCli([
        '--key', keyFile, '--judge-model', JUDGE_MODEL, '--judge-family', 'anthropic', '--producer-family', 'deepseek',
        '--judge-labels', labelsFile, '--out-dir', path.join(root, 'report'),
      ]);
    };
    const report = () => readJson(path.join(root, 'report', 'calibration.json'));

    // A perfect but unversioned (December-shaped) label file is stale.
    for (const legacy of [plain, DATASET.map((item) => ({ item_id: item.item_id, label: item.expected_label })), { labels: plain }]) {
      const result = run(legacy);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(report().rubric_version, 1);
      assert.equal(report().trusted, false);
      assert.match(report().trust_blockers.join('; '), /rubric version 1, the current rubric is version 2/);
    }

    const versioned = {
      rubric_version: JUDGE_RUBRIC_VERSION,
      judge_model: JUDGE_MODEL,
      key_hash: hashCalibrationKey(DATASET),
      labels: plain,
    };
    const ok = run(versioned);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(report().rubric_version, JUDGE_RUBRIC_VERSION);
    assert.equal(report().trusted, true);
    assert.equal(report().key_hash, versioned.key_hash);

    assert.match(run({ ...versioned, key_hash: 'other' }).stderr, /different key/);
    assert.match(run({ ...versioned, judge_model: 'anthropic/claude-opus-5-5' }).stderr, /produced by/);
    assert.match(run({ rubric_version: 2, labels: plain }).stderr, /also needs judge_model and key_hash/);

    const unversionedRun = await runCalibration({
      items: DATASET,
      judge: (item) => item.expected_label,
      judgeModel: JUDGE_MODEL,
      judgeFamily: 'anthropic',
      producerFamily: 'deepseek',
      rubricVersion: 1,
    });
    assert.equal(unversionedRun.rubric_version, 1);
    assert.equal(unversionedRun.trusted, false);
  } finally {
    cleanup(root);
  }
});

test('the key hash ignores order and notes and changes with any graded field', () => {
  const hash = hashCalibrationKey(DATASET);
  assert.equal(hashCalibrationKey([...DATASET].reverse().map((item) => ({ ...item, note: 'edited' }))), hash);
  for (const change of [
    { expected_label: 'unsupported' as const },
    { item_text: 'changed' },
    { source_text: 'changed' },
    { case_context: { case_title: 'changed' } },
  ]) {
    assert.notEqual(hashCalibrationKey([{ ...DATASET[0], ...change }, ...DATASET.slice(1)]), hash, JSON.stringify(change));
  }
});

// ------------------------------------------------------------------ calibration keys

test('a legacy single-source key loads and runs, and the bridge keeps case_context', async () => {
  const root = tmpRoot('v2-faith-legacy-key-');
  try {
    const keyFile = path.join(root, 'key.json');
    const legacy: CalibrationItem = {
      ...keyItem(1, 'supported'),
      case_id: 'claims-001',
      case_context: { case_title: 'large claim', step_kind: 'check', step_action: 'submit' },
    };
    writeJson(keyFile, [legacy]);
    const [item] = readCalibrationItems(keyFile);
    const caller = createFakeJudgeCaller((request: JudgeRequest) => verdictFor(request.rubric_step_ids, true, ['S1']));
    const warnings: string[] = [];
    const judge = createGEvalCalibrationJudge({
      caller,
      producerFamily: 'deepseek',
      onWarning: (message) => warnings.push(message),
    });
    assert.equal(await judge(item), 'supported');
    const input = judgeInputBlock(caller.calls[0].prompt);
    assert.deepEqual(input.case_context, legacy.case_context);
    assert.deepEqual(input.cited_sources, [{ statement_id: 'S1', text: 'statement 1' }]);
    assert.equal('sources' in input.check_item, false);
    assert.deepEqual(warnings, []);

    // One legacy text is never copied onto a second statement id.
    const several = calibrationItemToJudgeInput({ ...item, source_ids: ['S1', 'S2'] }, (message) => warnings.push(message));
    assert.deepEqual(several.sources, [{ statement_id: 'S1', text: 'statement 1' }]);
    assert.doesNotThrow(() => validateJudgeInput(several));
    assert.match(warnings.join(' '), /2 source_ids but one legacy source_text/);
  } finally {
    cleanup(root);
  }
});

test('key items with inconsistent sources are refused', () => {
  const root = tmpRoot('v2-faith-bad-key-');
  try {
    const keyFile = path.join(root, 'key.json');
    const base = { item_id: 'a', area: 'claims', expected_label: 'supported', item_text: 'x' };
    const source = { statement_id: 'S1', text: 'one' };
    for (const [fields, message] of [
      [{}, /source_text or items\[0\]\.sources\[\] is required/],
      [{ sources: [] }, /non-empty array/],
      [{ sources: [source, source] }, /duplicate statement_id/],
      [{ sources: [{ statement_id: 'S1', text: ' ' }] }, /needs a statement_id and text/],
      [{ sources: [source], source_ids: ['S2'] }, /source_ids must match/],
      [{ sources: [source], source_text: 'two' }, /differs from/],
    ] as const) {
      writeJson(keyFile, [{ ...base, ...fields }]);
      assert.throws(() => readCalibrationItems(keyFile), message);
    }
  } finally {
    cleanup(root);
  }
});

test('the key builder keeps every source, drops half-resolved items and mismatches all sources', () => {
  const root = tmpRoot('v2-faith-builder-');
  try {
    writeWorkspace(root, {
      checkItems: [
        TWO_SOURCE_ITEM,
        { id: 'claims-001.2.b', kind: 'expectation', text: 'half cited', sources: ['S-RULE', 'S-GONE'] },
      ],
    });
    const set = buildCalibrationCandidates(root, { count: 8, seed: 'seed-a' });
    assert.deepEqual(set.unresolved_items, [{ item_id: 'claims-001.2.b', missing_sources: ['S-GONE'] }]);
    assert.deepEqual(set.stats, { usable_items: 1, multi_source_items: 1, unresolved_items: 1 });
    assert.ok(!set.items.some((item) => item.item_id.startsWith('claims-001.2.b')));
    assert.ok(!set.warnings.some((warning) => warning.includes('no multi-source')));

    const supported = set.items.find((item) => item.expected_label === 'supported')!;
    assert.deepEqual(supported.sources, [
      { statement_id: 'S-RULE', text: STATEMENTS[0].text },
      { statement_id: 'S-DATA', text: STATEMENTS[1].text },
    ]);
    assert.deepEqual(supported.source_ids, ['S-RULE', 'S-DATA']);
    assert.equal(supported.source_text, undefined);

    const mismatched = set.items.find((item) => item.item_id.includes('mismatched-source'))!;
    assert.equal(mismatched.sources!.length, 2);
    for (const source of mismatched.sources!) {
      assert.ok(!['S-RULE', 'S-DATA'].includes(source.statement_id), source.statement_id);
      assert.equal(source.text, STATEMENTS.find((statement) => statement.id === source.statement_id)!.text);
    }
    assert.match(mismatched.note!, /source statements S-RULE, S-DATA replaced with .* seeded pick; item text unchanged/);

    // The written key is accepted by the calibration reader as it stands.
    const keyFile = path.join(root, 'key.json');
    writeJson(keyFile, set);
    assert.equal(readCalibrationItems(keyFile).length, set.items.length);

    writeWorkspace(root, { checkItems: [{ id: 'claims-001.2.a', kind: 'expectation', text: 'one', sources: ['S-RULE'] }] });
    const single = buildCalibrationCandidates(root, { count: 4, seed: 'seed-a' });
    assert.ok(single.warnings.some((warning) => warning.includes('no multi-source check item')));
    assert.equal(single.items.find((item) => item.expected_label === 'supported')!.source_text, STATEMENTS[0].text);
  } finally {
    cleanup(root);
  }
});

test('live calibration, calibrate.ts and the held-out gate chain together on multi-source items', async () => {
  const root = tmpRoot('v2-faith-chain-');
  try {
    writeWorkspace(path.join(root, 'ws'), { checkItems: [TWO_SOURCE_ITEM] });
    const keyFile = path.join(root, 'key.json');
    const items: CalibrationItem[] = DATASET.map((item, index) => ({
      item_id: item.item_id,
      area: item.area,
      expected_label: item.expected_label,
      item_text: item.item_text,
      sources: [
        { statement_id: `S${index}-a`, text: `first statement ${index}` },
        { statement_id: `S${index}-b`, text: `second statement ${index}` },
      ],
      case_context: { case_title: 'large claim' },
    }));
    writeJson(keyFile, { items });

    const labelsFile = path.join(root, 'labels.json');
    const labelled = new Map(items.map((item) => [item.item_id, item.expected_label]));
    const judge = fakeFetch((input) => labelled.get(input.check_item.id) === 'supported');
    await runLiveJudge(
      parseLiveJudgeArgs([
        '--mode', 'calibrate', '--key', keyFile, '--out', labelsFile, '--spend-log', path.join(root, 'cal-spend.jsonl'),
        '--approved-external-provider', '--omit-temperature',
      ]),
      { fetchFn: judge.fetchFn, apiKey: 'test-key' },
    );
    assert.equal(judge.inputs.length, 60);
    assert.equal(judge.inputs[0].cited_sources.length, 2);
    assert.deepEqual(judge.inputs[0].case_context, { case_title: 'large claim' });

    const written = readJson(labelsFile);
    assert.equal(written.rubric_version, JUDGE_RUBRIC_VERSION);
    assert.equal(written.judge_model, JUDGE_MODEL);
    assert.equal(written.key_hash, hashCalibrationKey(items));
    assert.match(written.sample_hash, /^[0-9a-f]{64}$/);
    assert.equal(readJudgeLabelFile(labelsFile).labels.size, 60);

    const scored = calibrateCli([
      '--key', keyFile, '--judge-model', JUDGE_MODEL, '--judge-family', 'anthropic', '--producer-family', 'deepseek',
      '--judge-labels', labelsFile, '--approved-external-provider', '--out-dir', path.join(root, 'report'),
    ]);
    assert.equal(scored.status, 0, scored.stderr);

    const wrongSeed = calibrateCli([
      '--key', keyFile, '--judge-model', JUDGE_MODEL, '--judge-family', 'anthropic', '--producer-family', 'deepseek',
      '--judge-labels', labelsFile, '--seed', 'other-seed', '--sample-size', '20', '--approved-external-provider',
      '--out-dir', path.join(root, 'report-wrong-seed'),
    ]);
    assert.notEqual(wrongSeed.status, 0);
    assert.match(wrongSeed.stderr, /sample_hash does not match/);

    const heldOut = fakeFetch();
    const result = await runLiveJudge(
      heldOutCli(root, ['--calibration', path.join(root, 'report', 'calibration.json')]),
      { fetchFn: heldOut.fetchFn, apiKey: 'test-key' },
    );
    assert.equal(result.complete, true);
    assert.equal(heldOut.inputs.length, 1);
  } finally {
    cleanup(root);
  }
});

test('malformed fixtures, duplicate fixture ids, and invalid v3 setup_role do not inflate excluded_fixtures', () => {
  const root = tmpRoot('v2-faith-fixture-order-');
  try {
    writeWorkspace(root, {
      setupItems: [
        { id: 'claims-001.1.a', kind: 'setup', setup_role: 'fixture', text: 'valid fixture', sources: ['fixture:seed'] },
        { id: 'claims-001.1.a', kind: 'setup', setup_role: 'fixture', text: 'duplicate fixture', sources: ['fixture:seed'] },
        { kind: 'setup', setup_role: 'fixture', text: 'fixture missing id', sources: ['fixture:seed'] },
        { id: 'claims-001.1.d', kind: 'setup', setup_role: 'bogus', text: 'invalid role', sources: ['S-RULE'] },
        ['array-not-item'],
      ],
      checkItems: [
        { id: 'claims-001.1.a', kind: 'expectation', text: 'collides with fixture id', sources: ['S-RULE'] },
        { id: 'claims-001.2.b', kind: 'expectation', setup_role: 'fixture', text: 'bad role on expectation', sources: ['S-RULE'] },
        TWO_SOURCE_ITEM,
      ],
    });
    const sample = sampleHeldOutItems(root, { runId: 'r1' });
    assert.deepEqual(sample.items.map((entry) => entry.item.id), ['claims-001.2.a']);
    assert.equal(sample.denominators.population_total, 8);
    assert.equal(sample.denominators.excluded_fixtures.count, 1);
    assert.equal(sample.denominators.duplicate_ids.count, 2);
    assert.equal(sample.denominators.malformed.count, 4);
    assert.equal(sample.denominators.check.count, 1);
    assert.equal(bucketSum(sample.denominators), 8);

    const key = buildCalibrationCandidates(root, { count: 4, seed: 'seed-a' });
    assert.ok(!key.items.some((item) => item.item_id === 'claims-001.1.a'));
    assert.ok(!key.items.some((item) => item.item_id === 'claims-001.1.d'));
    assert.ok(!key.items.some((item) => item.item_id === 'claims-001.2.b'));

    assert.throws(
      () => parseLiveJudgeArgs(['--mode', 'calibrate', '--key', 'k.json', '--out', 'o.json', '--resume']),
      /--resume applies only to --mode heldout/,
    );

    assert.throws(
      () =>
        validateJudgeInput({
          task: 'analyst-faithfulness',
          case_id: 'claims-001',
          item: { id: 'claims-001.2.a', kind: 'expectation', text: 'check', sources: ['S-RULE'] },
          sources: [
            { statement_id: 'S-RULE', text: 'rule text' },
            { statement_id: 'S-EXTRA', text: 'un-cited extra source' },
          ],
        }),
      /includes un-cited source\(s\): S-EXTRA/,
    );
  } finally {
    cleanup(root);
  }
});
