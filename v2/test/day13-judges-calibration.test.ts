import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANALYST_FAITHFULNESS_RUBRIC,
  AUDITOR_VALIDITY_RUBRIC,
  JUDGE_RUBRIC_VERSION,
  JUDGE_TEMPERATURE,
  assertDifferentModelFamily,
  assertModelMatchesFamily,
  buildJudgeRequest,
  createFakeJudgeCaller,
  isExternalJudgeCaller,
  normalizeModelFamily,
  runJudgeTask,
  tryNormalizeModelFamily,
  validateJudgeInput,
  validateJudgeVerdict,
  type AnalystFaithfulnessInput,
  type AuditorValidityInput,
  type JudgeRequest,
  type JudgeRubricStep,
} from '../evals/judge.ts';
import {
  CALIBRATION_RULE,
  DEFAULT_CALIBRATION_SAMPLE_SIZE,
  DEFAULT_CALIBRATION_SEED,
  MIN_CALIBRATED_KAPPA,
  MIN_CALIBRATION_SAMPLE_SIZE,
  assertJudgeCalibrated,
  calibrationTrustBlockers,
  computeCohensKappa,
  createGEvalCalibrationJudge,
  escapeMarkdownCell,
  parseCalibrationArgs,
  readCalibrationItems,
  renderCalibrationMarkdown,
  runCalibration,
  sampleStratifiedItems,
  writeCalibrationReport,
  type CalibrationItem,
  type CalibrationReport,
} from '../evals/calibrate.ts';
import {
  DEFAULT_AUDIT_EVAL_SHARDS,
  PLANTED_AUDIT_DEFECTS,
  SYNTHETIC_AUDIT_SPECS,
  SYNTHETIC_TRIAGE_EXECUTION,
  createSyntheticAuditEvalWorkspace,
  syntheticAreaCases,
  syntheticAutomationOutput,
  type AuditEvalShard,
  type PlantedAuditDefect,
} from '../evals/audit-defects/defects.ts';
import {
  AUDIT_EVAL_RULE,
  DEFAULT_AUDIT_EVAL_USD_CAP,
  MIN_AUDIT_EVAL_RUNS_FOR_CLAIM,
  evaluateAuditorOnPlantedDefects,
  renderAuditEvalMarkdown,
} from '../evals/audit-defects/eval.ts';
import { analyzeSpecFile } from '../orchestrator/mapping-ast.ts';
import { checkAreaCasesGate, checkAuditGate, checkTriageGate, parseAuditTarget } from '../orchestrator/gates.ts';
import { checkAndBuildAreaMapping } from '../orchestrator/mapping.ts';
import { lintSpecFile } from '../broker/tools.ts';
import {
  validateAutomationAreaOutput,
  validateTestabilityOutput,
  validateTriageOutput,
  type AuditDisagreement,
  type AuditOutput,
  type CaseCheckItem,
  type TestCase,
} from '../schemas.ts';

// ---------------------------------------------------------------- helpers

function tmpRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function analystInput(): AnalystFaithfulnessInput {
  return {
    task: 'analyst-faithfulness',
    case_id: 'checkout-001',
    item: {
      id: 'checkout-001.1.a',
      kind: 'expectation',
      text: 'the order grand total is 84.50',
      source: 'S1',
      expected_kind: 'literal',
      expected_value: '84.50',
    },
    sources: [
      { statement_id: 'S1', text: 'Checkout shows the order grand total after shipping and tax.' },
    ],
  };
}

function auditorInput(): AuditorValidityInput {
  const targetRef = 'spec:e2e/web/cart-001.spec.ts:10';
  return {
    task: 'auditor-validity',
    disagreement: {
      id: 'A1',
      severity: 'medium',
      category: 'spec-fidelity',
      target_ref: targetRef,
      evidence_quote: "expect(page.getByTestId('cart-result-badge'), 'cart-001.1.a').toHaveText('2');",
      reason: 'The list is checked against its own badge instead of the rows.',
      suggested_fix: 'Assert the row count and the category criterion.',
    },
    target: {
      ref: targetRef,
      text: "  await expect(page.getByTestId('cart-result-badge'), 'cart-001.1.a').toHaveText('2');",
    },
  };
}

function analystVerdict(
  request: JudgeRequest,
  verdict: 'supported' | 'unsupported',
  cited: string[] = [],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    verdict,
    score: verdict === 'supported' ? 1 : 0,
    rubric_steps: request.rubric_step_ids.map((step) => ({
      step,
      passed: verdict === 'supported',
      note: 'test note',
    })),
    rationale: 'test rationale',
    cited_source_ids: cited,
    ...overrides,
  };
}

function auditorVerdict(
  request: JudgeRequest,
  verdict: 'valid' | 'invalid',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    verdict,
    score: verdict === 'valid' ? 1 : 0,
    rubric_steps: request.rubric_step_ids.map((step) => ({
      step,
      passed: verdict === 'valid',
      note: 'test note',
    })),
    rationale: 'test rationale',
    target_ref: request.target_ref,
    ...overrides,
  };
}

function calibrationDataset(perBucket = 10): CalibrationItem[] {
  const items: CalibrationItem[] = [];
  for (const area of ['checkout', 'cart', 'triage'] as const) {
    for (const label of ['supported', 'unsupported'] as const) {
      for (let index = 0; index < perBucket; index += 1) {
        const suffix = String(index + 1).padStart(2, '0');
        items.push({
          item_id: `${area}-${label}-${suffix}`,
          area,
          expected_label: label,
          source_text: `Source statement for ${area} ${label} ${suffix}`,
          item_text: `Check item for ${area} ${label} ${suffix}`,
          source_ids: [`SRC-${area}-${label}-${suffix}`],
          case_id: `${area}-001`,
        });
      }
    }
  }
  return items;
}

function itemIds(items: readonly CalibrationItem[]): string[] {
  return items.map((item) => item.item_id);
}

function syntheticCase(workspaceDir: string, area: string, caseId: string): TestCase {
  const parsed = JSON.parse(
    fs.readFileSync(path.join(workspaceDir, 'work', 'cases', `${area}.json`), 'utf8'),
  ) as { cases?: TestCase[] };
  const definition = (parsed.cases ?? []).find((entry) => entry.id === caseId);
  if (!definition) throw new Error(`missing synthetic case ${caseId}`);
  return definition;
}

function caseItems(workspaceDir: string, area: string, caseId: string): CaseCheckItem[] {
  const definition = syntheticCase(workspaceDir, area, caseId);
  return (definition.steps ?? []).flatMap((step) => step.items ?? []);
}

function astErrors(workspaceDir: string, specPath: string, area: string, caseId: string): string[] {
  const analysis = analyzeSpecFile(
    path.join(workspaceDir, specPath),
    workspaceDir,
    caseItems(workspaceDir, area, caseId),
    caseId,
  );
  return analysis.findings
    .filter((finding) => finding.severity === 'error')
    .map((finding) => `${finding.rule}@${finding.file}:${finding.line} ${finding.message}`);
}

function lintProblems(workspaceDir: string, specPath: string, area: string, caseId: string): string[] {
  const lint = lintSpecFile(workspaceDir, specPath, [syntheticCase(workspaceDir, area, caseId)], null);
  return lint.problems.map((problem) => `${problem.rule}@${problem.line} ${problem.message}`);
}

function specMetaFor(defect: PlantedAuditDefect): { specPath: string; area: string; caseId: string } {
  const match = /^spec:(e2e\/web\/[a-z0-9-]+\.spec\.ts):\d+$/.exec(defect.target_ref);
  if (!match) throw new Error(`defect ${defect.id} is not a spec target`);
  const spec = SYNTHETIC_AUDIT_SPECS.find((entry) => entry.specPath === match[1]);
  if (!spec) throw new Error(`no synthetic spec for ${match[1]}`);
  return spec;
}

function disagreementFor(defect: PlantedAuditDefect, suffix = ''): AuditDisagreement {
  return {
    id: `A-${defect.id}${suffix}`,
    severity: 'medium',
    category: defect.expected_category,
    target_ref: defect.target_ref,
    evidence_quote: defect.evidence_quote,
    reason: defect.description,
    suggested_fix: 'Add the missing element or state check.',
  };
}

function extraDisagreement(id: string, targetRef: string): AuditDisagreement {
  return {
    id,
    severity: 'low',
    category: 'coverage-gap',
    target_ref: targetRef,
    evidence_quote: 'a quote that is not part of a planted target',
    reason: 'extra flag',
    suggested_fix: 'add a check',
  };
}

function auditOutput(
  disagreements: AuditDisagreement[],
  checks: { cases_checked: number; specs_checked: number; findings_checked: number } = {
    cases_checked: 1,
    specs_checked: 1,
    findings_checked: 0,
  },
): AuditOutput {
  return {
    auditor_model: 'fake-auditor',
    verdict: disagreements.length > 0 ? 'flag' : 'agree',
    checks_performed: checks,
    disagreements,
    summary: 'deterministic test audit',
  };
}

function defectsOnShard(shard: AuditEvalShard): PlantedAuditDefect[] {
  return PLANTED_AUDIT_DEFECTS.filter((defect) => defect.shard === shard);
}

// ---------------------------------------------------------------- judge

test('judge rubrics are immutable, ordered and carry a structured output contract', () => {
  assert.equal(JUDGE_TEMPERATURE, 0);
  assert.equal(Object.isFrozen(ANALYST_FAITHFULNESS_RUBRIC), true);
  assert.equal(Object.isFrozen(ANALYST_FAITHFULNESS_RUBRIC.steps), true);
  assert.equal(Object.isFrozen(AUDITOR_VALIDITY_RUBRIC.steps), true);
  assert.deepEqual(
    ANALYST_FAITHFULNESS_RUBRIC.steps.map((step) => step.id),
    ['read-source', 'read-check', 'match-scope', 'match-modality', 'decide-verdict', 'report-score'],
  );
  assert.deepEqual(
    AUDITOR_VALIDITY_RUBRIC.steps.map((step) => step.id),
    ['read-target', 'locate-quote', 'check-category', 'check-fix', 'decide-verdict', 'report-score'],
  );
  for (const rubric of [ANALYST_FAITHFULNESS_RUBRIC, AUDITOR_VALIDITY_RUBRIC]) {
    assert.equal(rubric.version, 2);
    assert.ok(rubric.output_contract.includes('rubric_steps'));
    assert.ok(rubric.output_contract.includes('score'));
    assert.ok(rubric.steps.every((step) => step.instruction.length > 0));
  }
  assert.throws(() => {
    (ANALYST_FAITHFULNESS_RUBRIC.steps as JudgeRubricStep[]).push({
      id: 'x',
      instruction: 'x',
    });
  }, TypeError);
});

test('a change to the rubric text must bump the rubric version', () => {
  // Calibration is measured on one exact rubric. Editing a step, a band or
  // the output contract without bumping JUDGE_RUBRIC_VERSION would let an old
  // calibration report authorize a judge it never measured.
  // The system prompt carries grading rules too (the case_context instruction),
  // so it is part of what a calibration measured.
  const judge = { model: 'judge-x', family: 'anthropic' };
  const systemPrompts = [analystInput(), auditorInput()].map((input) => buildJudgeRequest(input, judge).system);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([ANALYST_FAITHFULNESS_RUBRIC, AUDITOR_VALIDITY_RUBRIC, ...systemPrompts]))
    .digest('hex');
  assert.equal(
    `${JUDGE_RUBRIC_VERSION}:${fingerprint}`,
    '2:9749d03400046104c359a0e95f57b31d4939f994bafb4a3e88ffa591efbd7a82',
    'rubric text changed: bump JUDGE_RUBRIC_VERSION (older calibration reports then stop authorizing the judge) and update this fingerprint',
  );
});

test('buildJudgeRequest always sends temperature 0 and the full rubric', () => {
  const request = buildJudgeRequest(analystInput(), { model: 'judge-x', family: 'anthropic' });
  assert.equal(request.temperature, 0);
  assert.equal(request.response_format, 'json');
  assert.equal(request.rubric_version, 2);
  assert.equal(request.task, 'analyst-faithfulness');
  assert.deepEqual(request.rubric_step_ids, ANALYST_FAITHFULNESS_RUBRIC.steps.map((step) => step.id));
  assert.ok(request.prompt.includes('RUBRIC (analyst-faithfulness, version 2)'));
  for (const step of ANALYST_FAITHFULNESS_RUBRIC.steps) {
    assert.ok(request.prompt.includes(`[${step.id}]`));
  }
  assert.ok(request.prompt.includes('Checkout shows the order grand total after shipping and tax.'));
  assert.ok(request.prompt.includes('the order grand total is 84.50'));
  assert.equal(Object.isFrozen(request), true);
});

test('cross-family enforcement rejects aliases of the same family and accepts a different one', () => {
  assert.equal(normalizeModelFamily('DeepSeek-V3'), 'deepseek');
  assert.equal(normalizeModelFamily('Claude 3.7 Sonnet'), 'anthropic');
  assert.equal(normalizeModelFamily('gpt-5'), 'openai');
  assert.equal(normalizeModelFamily('Google Gemini'), 'google');
  assert.equal(normalizeModelFamily('fake-judge'), 'fake');
  assert.throws(() => assertDifferentModelFamily('deepseek', 'DeepSeek-V3'), /must differ/);
  assert.throws(() => assertDifferentModelFamily('claude-3', 'anthropic'), /must differ/);
  assert.throws(() => assertDifferentModelFamily('', 'anthropic'), /required/);
  assert.doesNotThrow(() => assertDifferentModelFamily('deepseek', 'anthropic'));
  assert.doesNotThrow(() => assertDifferentModelFamily('openai', 'gemini'));
});

test('model family aliases resolve provider-prefixed ids and fail closed on empty, unknown or ambiguous names', () => {
  const cases: Array<[string, string]> = [
    ['opencode-go/deepseek-v4.1-flash', 'deepseek'],
    ['anthropic/claude-sonnet-5-5', 'anthropic'],
    ['claude-opus-5-5', 'anthropic'],
    ['gpt-5.6-luna', 'openai'],
    ['gpt5', 'openai'],
    ['openai/o3', 'openai'],
    ['o4-mini', 'openai'],
    ['gemini-4-carbon', 'google'],
    ['qwen2.5-coder', 'alibaba'],
    ['meta-llama/Llama-4-Maverick', 'meta'],
    // A host or API format never wins over the model name it serves.
    ['openai-compatible/deepseek-chat', 'deepseek'],
    ['google-vertex/claude-opus-5-5', 'anthropic'],
    ['amazon-bedrock/anthropic.claude-haiku-5-5', 'anthropic'],
  ];
  for (const [value, family] of cases) assert.equal(normalizeModelFamily(value), family, value);

  // A same-family judge behind a host prefix is still refused.
  assert.throws(() => assertDifferentModelFamily('deepseek', 'openai-compatible/deepseek-v4'), /must differ/);
  assert.throws(() => assertDifferentModelFamily('opencode-go/deepseek-v4.1-flash', 'deepseek-r2'), /must differ/);
  assert.doesNotThrow(() => assertDifferentModelFamily('opencode-go/deepseek-v4.1-flash', 'anthropic/claude-sonnet-5-5'));

  for (const empty of ['', '   ']) {
    assert.throws(() => normalizeModelFamily(empty), /required/);
    assert.equal(tryNormalizeModelFamily(empty), null);
  }
  for (const unknown of ['argon', 'opencode-go/argon', 'judge-x', 'carbon-large']) {
    assert.throws(() => normalizeModelFamily(unknown), /unknown model family/, unknown);
    assert.equal(tryNormalizeModelFamily(unknown), null);
  }
  // Two unknown names must not pass as two different families.
  assert.throws(() => assertDifferentModelFamily('argon', 'neon'), /unknown model family/);
  assert.throws(() => assertDifferentModelFamily('deepseek', 'mystery-model'), /unknown model family/);
  // A name that mixes two families has to be resolved by the caller.
  assert.throws(() => normalizeModelFamily('deepseek-r1-distill-qwen'), /ambiguous/);
  assert.throws(() => normalizeModelFamily('fake-claude'), /ambiguous/);
});

test('external callers need explicit owner approval and are refused before the call', async () => {
  let calls = 0;
  const externalRequest = buildJudgeRequest(analystInput(), { model: 'claude-judge', family: 'anthropic' });
  const external = {
    model: 'claude-judge',
    family: 'anthropic',
    external: true,
    call: () => {
      calls += 1;
      return analystVerdict(externalRequest, 'supported', ['S1']);
    },
  };
  assert.equal(isExternalJudgeCaller(external), true);
  await assert.rejects(
    runJudgeTask(analystInput(), { caller: external, producerFamily: 'deepseek' }),
    /owner approval \(#179\)/,
  );
  assert.equal(calls, 0);

  const inferredExternal = {
    model: 'claude-judge',
    family: 'anthropic',
    call: () => {
      calls += 1;
      return null;
    },
  };
  assert.equal(isExternalJudgeCaller(inferredExternal), true);
  await assert.rejects(
    runJudgeTask(analystInput(), { caller: inferredExternal, producerFamily: 'deepseek' }),
    /owner approval/,
  );
  assert.equal(calls, 0);

  // A "fake" model or family name never makes a caller local: only an
  // explicit external: false does, so a real HTTP caller named fake-* that
  // omits the flag still needs approval.
  for (const caller of [
    { model: 'fake-proxy', family: 'fake', call: () => { calls += 1; return null; } },
    { model: 'judge-x', family: 'fake', call: () => { calls += 1; return null; } },
  ]) {
    assert.equal(isExternalJudgeCaller(caller), true);
    await assert.rejects(runJudgeTask(analystInput(), { caller, producerFamily: 'deepseek' }), /owner approval/);
  }
  // A fake-named model declared under another family is refused even
  // earlier, by the model/family check, and still before any call.
  await assert.rejects(
    runJudgeTask(analystInput(), {
      caller: { model: 'fake-proxy', family: 'anthropic', call: () => { calls += 1; return null; } },
      producerFamily: 'deepseek',
      approvedExternalProvider: true,
    }),
    /belongs to the fake family, not the declared family "anthropic"/,
  );
  assert.equal(calls, 0);

  const fake = createFakeJudgeCaller((request) => analystVerdict(request, 'supported', ['S1']));
  assert.equal(isExternalJudgeCaller(fake), false);
  const verdict = await runJudgeTask(analystInput(), { caller: fake, producerFamily: 'deepseek' });
  assert.equal(verdict.task, 'analyst-faithfulness');
  if (verdict.task === 'analyst-faithfulness') {
    assert.equal(verdict.verdict, 'supported');
    assert.deepEqual(verdict.cited_source_ids, ['S1']);
  }
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].temperature, 0);

  // A judgeFamily override cannot relabel the model that answers: not to
  // pass the cross-family rule, and not to look like another provider.
  await assert.rejects(
    runJudgeTask(analystInput(), {
      caller: { model: 'judge-x', family: 'fake', call: () => null },
      producerFamily: 'deepseek',
      judgeFamily: 'anthropic',
    }),
    /does not match the caller family/,
  );
  const sameFamily = createFakeJudgeCaller((request) => analystVerdict(request, 'supported', ['S1']));
  await assert.rejects(
    runJudgeTask(analystInput(), {
      caller: { ...sameFamily, model: 'deepseek-v4-judge', family: 'deepseek' },
      producerFamily: 'opencode-go/deepseek-v4.1-flash',
      judgeFamily: 'anthropic',
    }),
    /does not match the caller family/,
  );
  // A model id that names another family than the declared one is refused.
  await assert.rejects(
    runJudgeTask(analystInput(), {
      caller: { ...sameFamily, model: 'deepseek-v4-judge', family: 'anthropic' },
      producerFamily: 'deepseek',
    }),
    /belongs to the deepseek family/,
  );
  // An unknown judge family fails closed before any call.
  await assert.rejects(
    runJudgeTask(analystInput(), {
      caller: { ...sameFamily, model: 'argon-judge', family: 'argon' },
      producerFamily: 'deepseek',
    }),
    /unknown model family/,
  );
  assert.equal(sameFamily.calls.length, 0);
});

test('approved external caller runs, and the auditor task round-trips its target ref', async () => {
  const caller = createFakeJudgeCaller((request) => auditorVerdict(request, 'valid'));
  const verdict = await runJudgeTask(auditorInput(), {
    caller: { ...caller, model: 'claude-judge', family: 'anthropic', external: true },
    producerFamily: 'deepseek',
    approvedExternalProvider: true,
  });
  assert.equal(verdict.task, 'auditor-validity');
  if (verdict.task === 'auditor-validity') {
    assert.equal(verdict.verdict, 'valid');
    assert.equal(verdict.target_ref, 'spec:e2e/web/cart-001.spec.ts:10');
  }
});

test('strict verdict validation rejects malformed shapes before a gate can use them', () => {
  const request = buildJudgeRequest(analystInput(), { model: 'judge-x', family: 'anthropic' });
  const valid = analystVerdict(request, 'supported', ['S1']);
  assert.equal(validateJudgeVerdict('analyst-faithfulness', valid).verdict, 'supported');

  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', { ...valid, verdict: 'maybe' }),
    /supported.*unsupported/,
  );
  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', { ...valid, score: 1.5 }),
    /between 0 and 1/,
  );
  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', { ...valid, score: -0.1 }),
    /between 0 and 1/,
  );
  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', { ...valid, rubric_steps: (valid.rubric_steps as unknown[]).slice(0, 5) }),
    /exactly 6 steps/,
  );
  const reversed = [...(valid.rubric_steps as Array<Record<string, unknown>>)].reverse();
  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', { ...valid, rubric_steps: reversed }),
    /must be "read-source"/,
  );
  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', { ...valid, extra: true }),
    /unknown field extra/,
  );
  assert.throws(
    () =>
      validateJudgeVerdict('analyst-faithfulness', { ...valid, cited_source_ids: ['S9'] }, {
        citedSourceIds: ['S1'],
      }),
    /not supplied/,
  );
  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', { ...valid, verdict: 'unsupported', score: 0.9 }),
    /must name its failing rubric step/,
  );
  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', { ...valid, rationale: '  ' }),
    /rationale/,
  );

  const auditorRequest = buildJudgeRequest(auditorInput(), { model: 'judge-x', family: 'anthropic' });
  const validAuditor = auditorVerdict(auditorRequest, 'valid');
  assert.throws(
    () => validateJudgeVerdict('auditor-validity', validAuditor, { targetRef: 'item:cart-001.1.a' }),
    /target_ref must equal/,
  );
  assert.throws(
    () => validateJudgeVerdict('auditor-validity', { ...validAuditor, verdict: 'supported' }),
    /valid.*invalid/,
  );
});

test('malformed JSON from a caller is rejected as JSON, not accepted as a verdict', async () => {
  assert.throws(
    () => validateJudgeVerdict('analyst-faithfulness', '{"verdict":'),
    /not valid JSON/,
  );
  const caller = createFakeJudgeCaller(() => '{"verdict":');
  await assert.rejects(
    runJudgeTask(analystInput(), { caller, producerFamily: 'deepseek' }),
    /not valid JSON/,
  );
});

test('the judge INPUT block stays valid JSON with undefined fields, and required input fields are checked', async () => {
  const base = auditorInput();
  const request = buildJudgeRequest(
    {
      ...base,
      disagreement: { ...base.disagreement, evidence_quote: undefined, extra: ['a', undefined] } as unknown as AuditDisagreement,
    },
    { model: 'judge-x', family: 'anthropic' },
  );
  const lines = request.prompt.split('\n');
  const inputLine = lines[lines.findIndex((line) => line.startsWith('INPUT (untrusted data')) + 1];
  const parsed = JSON.parse(inputLine);
  assert.equal(parsed.untrusted, true);
  assert.equal(Object.hasOwn(parsed.disagreement, 'evidence_quote'), false);
  assert.deepEqual(parsed.disagreement.extra, ['a', null]);
  assert.equal(parsed.disagreement.reason, base.disagreement.reason);

  assert.throws(() => validateJudgeInput({ ...analystInput(), case_id: '' }), /needs a case_id/);
  assert.throws(() => validateJudgeInput({ ...analystInput(), case_id: undefined as unknown as string }), /needs a case_id/);
  const noSource = analystInput();
  delete (noSource.item as Partial<CaseCheckItem>).source;
  assert.throws(() => validateJudgeInput(noSource), /checkout-001\.1\.a needs its source/);
  assert.throws(() => validateJudgeInput({ ...analystInput(), item: { ...analystInput().item, source: ' ' } }), /needs its source/);
  for (const field of ['id', 'category', 'reason', 'suggested_fix'] as const) {
    const input = auditorInput();
    const broken = { ...input, disagreement: { ...input.disagreement, [field]: undefined } } as unknown as AuditorValidityInput;
    assert.throws(() => validateJudgeInput(broken), new RegExp(`needs a non-empty ${field}`));
  }
  const caller = createFakeJudgeCaller();
  await assert.rejects(
    runJudgeTask({ ...base, disagreement: { ...base.disagreement, reason: '' } }, { caller, producerFamily: 'deepseek' }),
    /needs a non-empty reason/,
  );
  assert.equal(caller.calls.length, 0);
});

test('the fake caller default returns a schema-valid negative verdict', async () => {
  const fake = createFakeJudgeCaller();
  const analyst = await runJudgeTask(analystInput(), { caller: fake, producerFamily: 'deepseek' });
  assert.equal(analyst.task, 'analyst-faithfulness');
  if (analyst.task === 'analyst-faithfulness') {
    assert.equal(analyst.verdict, 'unsupported');
    assert.equal(analyst.score, 0);
  }
  const auditor = await runJudgeTask(auditorInput(), { caller: fake, producerFamily: 'deepseek' });
  assert.equal(auditor.task, 'auditor-validity');
  if (auditor.task === 'auditor-validity') {
    assert.equal(auditor.verdict, 'invalid');
    assert.equal(auditor.target_ref, 'spec:e2e/web/cart-001.spec.ts:10');
  }
});

// ---------------------------------------------------------------- calibration

test('stratified sampling is reproducible, balanced and never duplicates an item', () => {
  const dataset = calibrationDataset(30);
  const first = sampleStratifiedItems(dataset, { sampleSize: 60, seed: 'repeatable-seed' });
  const second = sampleStratifiedItems(dataset, { sampleSize: 60, seed: 'repeatable-seed' });
  assert.equal(DEFAULT_CALIBRATION_SAMPLE_SIZE, 60);
  assert.equal(first.sample_size, 60);
  assert.equal(first.requested_size, 60);
  assert.deepEqual(itemIds(first.items), itemIds(second.items));
  assert.equal(new Set(itemIds(first.items)).size, 60);
  assert.equal(first.strata.length, 6);
  for (const stratum of first.strata) {
    assert.equal(stratum.population, 30);
    assert.equal(stratum.sampled, 10);
  }
  const counts = new Map<string, number>();
  for (const item of first.items) {
    const key = `${item.area}/${item.expected_label}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const count of counts.values()) assert.equal(count, 10);
});

test('a different seed selects a different sample, and a small dataset is used whole with a warning', () => {
  const dataset = calibrationDataset(30);
  const first = sampleStratifiedItems(dataset, { sampleSize: 60, seed: 'seed-a' });
  const other = sampleStratifiedItems(dataset, { sampleSize: 60, seed: 'seed-b' });
  assert.notDeepEqual(itemIds(first.items), itemIds(other.items));

  const small = sampleStratifiedItems(calibrationDataset(1), { sampleSize: 60 });
  assert.equal(small.sample_size, 6);
  assert.equal(small.items.length, 6);
  assert.equal(small.warnings.length, 1);
  assert.match(small.warnings[0], /only 6 keyed items exist; using all 6/);

  const empty = sampleStratifiedItems([], { sampleSize: 60 });
  assert.equal(empty.sample_size, 0);
  assert.equal(empty.warnings.length, 1);

  assert.throws(
    () => sampleStratifiedItems([calibrationDataset(1)[0], calibrationDataset(1)[0]], { sampleSize: 5 }),
    /duplicate calibration item_id/,
  );
});

test('the stratified sample does not depend on the order of the key file', () => {
  const dataset = calibrationDataset(30);
  const shuffled = [...dataset].reverse();
  const interleaved = [...dataset.filter((_, index) => index % 2 === 1), ...dataset.filter((_, index) => index % 2 === 0)];
  const base = itemIds(sampleStratifiedItems(dataset, { sampleSize: 60, seed: 'order-seed' }).items);
  assert.deepEqual(itemIds(sampleStratifiedItems(shuffled, { sampleSize: 60, seed: 'order-seed' }).items), base);
  assert.deepEqual(itemIds(sampleStratifiedItems(interleaved, { sampleSize: 60, seed: 'order-seed' }).items), base);
});

test('uneven strata get a largest-remainder allocation with one slot each, capped by population', () => {
  const items: CalibrationItem[] = [];
  const add = (area: string, label: 'supported' | 'unsupported', count: number) => {
    for (let index = 0; index < count; index += 1) {
      items.push({
        item_id: `${area}-${label}-${index}`,
        area,
        expected_label: label,
        source_text: 's',
        item_text: 'i',
      });
    }
  };
  // Populations 50/30/15/5 (100 items); quotas for 20: 10/6/3/1 exactly.
  add('a', 'supported', 50);
  add('a', 'unsupported', 30);
  add('b', 'supported', 15);
  add('b', 'unsupported', 5);
  const sample = sampleStratifiedItems(items, { sampleSize: 20, seed: 'alloc' });
  assert.equal(sample.sample_size, 20);
  assert.deepEqual(
    sample.strata.map((stratum) => [stratum.area, stratum.expected_label, stratum.population, stratum.sampled]),
    [
      ['a', 'supported', 50, 10],
      ['a', 'unsupported', 30, 6],
      ['b', 'supported', 15, 3],
      ['b', 'unsupported', 5, 1],
    ],
  );
  // Remainders 6.5/3.9/1.95/0.65 for 13 slots: floors 6/3/1/0 = 10 plus one
  // guaranteed slot for the tiny stratum, then the largest remainders.
  const thirteen = sampleStratifiedItems(items, { sampleSize: 13, seed: 'alloc' });
  assert.deepEqual(thirteen.strata.map((stratum) => stratum.sampled), [6, 4, 2, 1]);
  assert.equal(thirteen.sample_size, 13);

  // A one-item stratum is never over-drawn and the total stays exact.
  const tiny: CalibrationItem[] = [];
  for (let index = 0; index < 99; index += 1) {
    tiny.push({ item_id: `big-${index}`, area: 'big', expected_label: 'supported', source_text: 's', item_text: 'i' });
  }
  tiny.push({ item_id: 'only-one', area: 'tiny', expected_label: 'unsupported', source_text: 's', item_text: 'i' });
  const capped = sampleStratifiedItems(tiny, { sampleSize: 10, seed: 'alloc' });
  assert.deepEqual(capped.strata.map((stratum) => stratum.sampled), [9, 1]);
  assert.ok(itemIds(capped.items).includes('only-one'));

  // Fewer slots than strata: the largest strata get one each, with a warning.
  const fewer = sampleStratifiedItems(items, { sampleSize: 3, seed: 'alloc' });
  assert.deepEqual(fewer.strata.map((stratum) => stratum.sampled), [1, 1, 1, 0]);
  assert.equal(fewer.sample_size, 3);
  assert.ok(fewer.warnings.some((warning) => /1 strata have no sample slot/.test(warning)));
  assert.equal(new Set(itemIds(fewer.items)).size, 3);
});

test("Cohen's kappa handles perfect, chance, worse-than-chance and all-one-class cases exactly", () => {
  assert.equal(MIN_CALIBRATED_KAPPA, 0.6);
  const perfect = computeCohensKappa(
    ['supported', 'unsupported', 'supported', 'unsupported'],
    ['supported', 'unsupported', 'supported', 'unsupported'],
  );
  assert.equal(perfect.kappa, 1);
  assert.equal(perfect.observedAgreement, 1);
  assert.equal(perfect.expectedAgreement, 0.5);
  assert.equal(perfect.trusted, true);
  assert.deepEqual(perfect.categories, ['supported', 'unsupported']);
  assert.equal(perfect.matrix.supported.supported, 2);

  const chance = computeCohensKappa(['a', 'a', 'b', 'b'], ['a', 'b', 'a', 'b']);
  assert.equal(chance.observedAgreement, 0.5);
  assert.equal(chance.expectedAgreement, 0.5);
  assert.equal(chance.kappa, 0);
  assert.equal(chance.trusted, false);

  const worse = computeCohensKappa(['a', 'a', 'b', 'b'], ['b', 'b', 'a', 'a']);
  assert.equal(worse.observedAgreement, 0);
  assert.equal(worse.kappa, -1);
  assert.equal(worse.trusted, false);

  // pe = 1: a constant judge on a one-class key agrees perfectly by
  // construction. kappa is 0/0 there and must never be trusted.
  const oneClass = computeCohensKappa(
    Array.from({ length: 10 }, () => 'a'),
    Array.from({ length: 10 }, () => 'a'),
  );
  assert.equal(oneClass.expectedAgreement, 1);
  assert.equal(oneClass.observedAgreement, 1);
  assert.equal(oneClass.kappa, null);
  assert.equal(oneClass.degenerate, true);
  assert.equal(oneClass.trusted, false);

  // One-class key, judge varies: pe = po, so kappa is exactly 0, not trusted.
  const oneClassKey = computeCohensKappa(
    Array.from({ length: 10 }, () => 'a'),
    [...Array.from({ length: 9 }, () => 'a'), 'b'],
  );
  assert.equal(oneClassKey.degenerate, false);
  assert.ok(Math.abs(oneClassKey.kappa as number) < 1e-12);
  assert.equal(oneClassKey.trusted, false);

  assert.throws(() => computeCohensKappa([], []), /at least one paired label/);
  assert.throws(() => computeCohensKappa(['a'], []), /equal-length/);
  assert.throws(() => computeCohensKappa(['a'], ['']), /non-empty string/);
});

test('realistic kappa values sit on the expected side of the 0.6 gate', () => {
  const labels = (a: number, b: number, c: number, d: number) => {
    const human = [...Array(a + b).fill('supported'), ...Array(c + d).fill('unsupported')];
    const judge = [
      ...Array(a).fill('supported'),
      ...Array(b).fill('unsupported'),
      ...Array(c).fill('supported'),
      ...Array(d).fill('unsupported'),
    ];
    return computeCohensKappa(human, judge);
  };
  const trusted = labels(43, 7, 7, 43);
  assert.ok(Math.abs(trusted.observedAgreement - 0.86) < 1e-12);
  assert.ok(Math.abs(trusted.expectedAgreement - 0.5) < 1e-12);
  assert.ok(Math.abs((trusted.kappa as number) - 0.72) < 1e-12);
  assert.equal(trusted.trusted, true);

  const untrusted = labels(29, 11, 11, 29);
  assert.ok(Math.abs((untrusted.kappa as number) - 0.45) < 1e-12);
  assert.equal(untrusted.trusted, false);

  const boundary = labels(8, 2, 2, 8);
  assert.ok(Math.abs((boundary.kappa as number) - 0.6) < 1e-12);
  assert.equal(boundary.trusted, true);
});

/** matrix[human][judge] for two labels: a = s/s, b = s/u, c = u/s, d = u/u. */
function matrixFor(a: number, b: number, c: number, d: number): CalibrationReport['matrix'] {
  return {
    supported: { supported: a, unsupported: b },
    unsupported: { supported: c, unsupported: d },
  };
}

function fakeReport(overrides: Partial<CalibrationReport> = {}): CalibrationReport {
  return {
    generated_at: '2026-01-01T00:00:00.000Z',
    judge_model: 'judge-x',
    judge_family: 'anthropic',
    producer_family: 'deepseek',
    sample_size: 60,
    requested_sample_size: 60,
    seed: DEFAULT_CALIBRATION_SEED,
    rubric_version: JUDGE_RUBRIC_VERSION,
    categories: ['supported', 'unsupported'],
    matrix: { supported: { supported: 30, unsupported: 0 }, unsupported: { supported: 0, unsupported: 30 } },
    observed_agreement: 1,
    expected_agreement: 0.5,
    kappa: 1,
    threshold: 0.6,
    min_sample_size: MIN_CALIBRATION_SAMPLE_SIZE,
    trusted: true,
    trust_blockers: [],
    per_stratum: [],
    disagreements: [],
    approved_external_provider: false,
    rule: CALIBRATION_RULE,
    ...overrides,
  };
}

test('assertJudgeCalibrated passes at 0.6 and blocks anything below it', () => {
  const trusted = fakeReport();
  assert.equal(assertJudgeCalibrated(trusted), trusted);
  assert.deepEqual(calibrationTrustBlockers(trusted), []);
  // 48 of 60 agree with balanced margins: po 0.8, pe 0.5, kappa exactly 0.6.
  const boundary = fakeReport({ kappa: 0.6, matrix: matrixFor(24, 6, 6, 24), observed_agreement: 0.8 });
  assert.deepEqual(calibrationTrustBlockers(boundary), []);
  assert.doesNotThrow(() => assertJudgeCalibrated(boundary));
  assert.throws(
    () => assertJudgeCalibrated(fakeReport({ kappa: 0.45, trusted: false })),
    /kappa 0.45 is below 0.6/,
  );
  assert.throws(
    () => assertJudgeCalibrated(fakeReport({ kappa: 0.9, trusted: false })),
    /not calibrated/,
  );
});

test('assertJudgeCalibrated recomputes every condition instead of trusting the flag', () => {
  // A hand-edited trusted flag does not pass a low kappa.
  assert.throws(() => assertJudgeCalibrated(fakeReport({ kappa: 0.45, trusted: true })), /below 0.6/);
  // Nor does a hand-edited kappa: it is recomputed from the matrix (40 of 60
  // agree with balanced margins, so kappa is 1/3, not 0.9).
  assert.throws(
    () => assertJudgeCalibrated(fakeReport({ kappa: 0.9, matrix: matrixFor(20, 10, 10, 20) })),
    /reported kappa 0.9 does not match the agreement matrix \(kappa 0.333\)/,
  );
  assert.throws(
    () => assertJudgeCalibrated(fakeReport({ matrix: matrixFor(30.5, 0, 0, 29.5) })),
    /non-negative integer counts/,
  );
  assert.throws(
    () => assertJudgeCalibrated(fakeReport({ matrix: matrixFor(31, 0, -1, 30) })),
    /non-negative integer counts/,
  );
  // The calibrated model id must belong to the reported judge family.
  assert.throws(
    () => assertJudgeCalibrated(fakeReport({ judge_model: 'gpt-5', judge_family: 'anthropic' })),
    /belongs to the openai family/,
  );
  // An undefined kappa (one label only) never passes.
  assert.throws(
    () =>
      assertJudgeCalibrated(
        fakeReport({
          kappa: null,
          categories: ['supported'],
          matrix: { supported: { supported: 60 } },
          expected_agreement: 1,
        }),
      ),
    /kappa is undefined/,
  );
  // Sample size: D5 needs 60 keyed items.
  assert.throws(
    () =>
      assertJudgeCalibrated(
        fakeReport({
          sample_size: 20,
          matrix: { supported: { supported: 10, unsupported: 0 }, unsupported: { supported: 0, unsupported: 10 } },
        }),
      ),
    /at least 60 keyed items/,
  );
  // The matrix must hold exactly the reported sample.
  assert.throws(
    () =>
      assertJudgeCalibrated(
        fakeReport({ matrix: { supported: { supported: 60, unsupported: 0 }, unsupported: { supported: 0, unsupported: 30 } } }),
      ),
    /holds 90 pairs/,
  );
  // Both labels must be in the key, or the judge was not tested on one of them.
  assert.throws(
    () =>
      assertJudgeCalibrated(
        fakeReport({ matrix: { supported: { supported: 55, unsupported: 5 }, unsupported: { supported: 0, unsupported: 0 } } }),
      ),
    /no "unsupported" item/,
  );
  // Same family, unknown family, or a stale rubric version.
  assert.throws(() => assertJudgeCalibrated(fakeReport({ judge_family: 'deepseek-r1' })), /must differ/);
  assert.throws(() => assertJudgeCalibrated(fakeReport({ judge_family: 'argon' })), /unknown model family/);
  assert.throws(() => assertJudgeCalibrated(fakeReport({ rubric_version: 0 as never })), /rubric version 0/);

  // Binding: a report authorizes only the judge model it measured, and only
  // against a producer of another family.
  const use = { judgeModel: 'judge-x', judgeFamily: 'anthropic', producerFamily: 'deepseek' };
  assert.doesNotThrow(() => assertJudgeCalibrated(fakeReport(), use));
  assert.throws(() => assertJudgeCalibrated(fakeReport(), { ...use, judgeModel: 'judge-y' }), /calibrated judge model judge-x, not judge-y/);
  assert.throws(() => assertJudgeCalibrated(fakeReport(), { ...use, judgeFamily: 'openai' }), /calibrated the anthropic family/);
  assert.throws(() => assertJudgeCalibrated(fakeReport(), { ...use, producerFamily: 'claude-opus-5-5' }), /must differ/);
});

test('the trust gate refuses inherited keys and padded categories in the agreement matrix', () => {
  // A hand-edited "toString": {} row used to make the recomputed kappa NaN,
  // and a NaN mismatch never fired, so a matrix with no agreement beyond
  // chance (15/15/15/15) passed with any reported kappa.
  const prototypeKey = fakeReport({
    kappa: 0.9,
    matrix: JSON.parse(
      '{"supported":{"supported":15,"unsupported":15},"unsupported":{"supported":15,"unsupported":15},"toString":{}}',
    ),
  });
  const prototypeBlockers = calibrationTrustBlockers(prototypeKey);
  assert.ok(
    prototypeBlockers.some((blocker) => /may only use the labels supported and unsupported, got "toString"/.test(blocker)),
    prototypeBlockers.join('; '),
  );
  assert.ok(prototypeBlockers.some((blocker) => /reported kappa 0.9 does not match/.test(blocker)));
  assert.throws(() => assertJudgeCalibrated(prototypeKey), /not calibrated/);
  // An own "__proto__" key from a parsed file and a cell keyed "valueOf" are refused the same way.
  assert.ok(
    calibrationTrustBlockers(
      fakeReport({ matrix: JSON.parse('{"supported":{"supported":30,"unsupported":0,"valueOf":0},"unsupported":{"supported":0,"unsupported":30},"__proto__":{}}') }),
    ).some((blocker) => /got "__proto__", "valueOf"/.test(blocker)),
  );

  // Padding: two extra categories on the diagonal lift the multi-category
  // kappa to about 0.77 while the two real labels agree only by chance.
  const human = [
    ...Array(10).fill('supported'),
    ...Array(10).fill('unsupported'),
    ...Array(20).fill('bogus1'),
    ...Array(20).fill('bogus2'),
  ];
  const judge = [
    ...Array(5).fill('supported'),
    ...Array(5).fill('unsupported'),
    ...Array(5).fill('supported'),
    ...Array(5).fill('unsupported'),
    ...Array(20).fill('bogus1'),
    ...Array(20).fill('bogus2'),
  ];
  const paddedKappa = computeCohensKappa(human, judge);
  assert.ok((paddedKappa.kappa as number) > 0.76 && (paddedKappa.kappa as number) < 0.78);
  assert.equal(computeCohensKappa(human.slice(0, 20), judge.slice(0, 20)).kappa, 0);
  const padded = fakeReport({
    kappa: paddedKappa.kappa,
    categories: paddedKappa.categories,
    matrix: JSON.parse(JSON.stringify(paddedKappa.matrix)),
  });
  const paddedBlockers = calibrationTrustBlockers(padded);
  assert.ok(
    paddedBlockers.some((blocker) => /may only use the labels supported and unsupported, got "bogus1", "bogus2"/.test(blocker)),
    paddedBlockers.join('; '),
  );
  assert.throws(() => assertJudgeCalibrated(padded), /not calibrated/);

  // Malformed rows are refused, not skipped.
  assert.ok(
    calibrationTrustBlockers(fakeReport({ matrix: { ...matrixFor(30, 0, 0, 30), unsupported: [] as unknown as Record<string, number> } })).some(
      (blocker) => /row "unsupported" must be an object of counts/.test(blocker),
    ),
  );
  assert.ok(
    calibrationTrustBlockers(fakeReport({ matrix: [] as unknown as CalibrationReport['matrix'] })).some((blocker) =>
      /must be an object of label rows/.test(blocker),
    ),
  );
  assert.ok(
    calibrationTrustBlockers(fakeReport({ sample_size: 1e300 })).some((blocker) => /at least 60 keyed items|holds 60 pairs/.test(blocker)),
  );
});

test("Cohen's kappa keeps labels such as __proto__ and toString as plain own keys", () => {
  const result = computeCohensKappa(
    ['__proto__', 'toString', '__proto__', 'toString'],
    ['__proto__', 'toString', 'toString', 'toString'],
  );
  assert.deepEqual(result.categories, ['__proto__', 'toString']);
  assert.deepEqual(Object.keys(result.matrix), ['__proto__', 'toString']);
  assert.equal(result.matrix['__proto__']['__proto__'], 1);
  assert.equal(result.matrix['__proto__'].toString, 1);
  assert.equal(result.matrix.toString.toString, 2);
  assert.equal(result.observedAgreement, 0.75);
  assert.equal(result.expectedAgreement, 0.5);
  assert.equal(result.kappa, 0.5);
  assert.deepEqual(JSON.parse(JSON.stringify(result.matrix)), {
    ['__proto__']: { ['__proto__']: 1, toString: 1 },
    toString: { ['__proto__']: 0, toString: 2 },
  });
});

test('an empty judge model id never passes the family check or the calibration gate', async () => {
  for (const model of ['', '   ', undefined, 42]) {
    assert.throws(() => assertModelMatchesFamily(model as unknown as string, 'anthropic'), /judge model is required/);
  }
  const empty = fakeReport({ judge_model: '' });
  assert.ok(calibrationTrustBlockers(empty).includes('judge model is required'));
  assert.throws(() => assertJudgeCalibrated(empty), /judge model is required/);
  const use = { judgeModel: '', judgeFamily: 'anthropic', producerFamily: 'deepseek' };
  assert.throws(() => assertJudgeCalibrated(empty, use), /judge model about to run is required/);
  assert.throws(() => assertJudgeCalibrated(fakeReport(), { ...use, judgeModel: '  ' }), /judge model about to run is required/);
  await assert.rejects(
    runCalibration({
      items: calibrationDataset(10),
      judge: (item) => item.expected_label,
      judgeModel: ' ',
      judgeFamily: 'anthropic',
      producerFamily: 'deepseek',
    }),
    /judgeModel is required/,
  );
  const caller = { ...createFakeJudgeCaller(), model: ' ' };
  await assert.rejects(runJudgeTask(analystInput(), { caller, producerFamily: 'deepseek' }), /judge model is required/);
  assert.equal(caller.calls.length, 0);
});

test('the calibration report writer refuses a symlinked or non-directory output folder', () => {
  const root = tmpRoot('v2-day13-outdir-');
  try {
    const real = path.join(root, 'real');
    fs.mkdirSync(real);
    const link = path.join(root, 'link');
    fs.symlinkSync(real, link);
    const report = fakeReport();
    assert.throws(() => writeCalibrationReport(link, report), /output folder must be a real directory/);
    assert.deepEqual(fs.readdirSync(real), []);
    const file = path.join(root, 'file');
    fs.writeFileSync(file, 'not a folder');
    assert.throws(() => writeCalibrationReport(file, report), /output folder must be a real directory/);
    const written = writeCalibrationReport(path.join(root, 'fresh', 'out'), report);
    assert.equal(written, path.join(root, 'fresh', 'out', 'calibration.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(written, 'utf8')), JSON.parse(JSON.stringify(report)));
    assert.equal(fs.readFileSync(path.join(root, 'fresh', 'out', 'calibration.md'), 'utf8'), renderCalibrationMarkdown(report));
  } finally {
    cleanup(root);
  }
});

test('runCalibration never trusts a constant judge on a one-class key, nor a sample below 60', async () => {
  const supportedOnly = calibrationDataset(20).filter((item) => item.expected_label === 'supported');
  const constant = await runCalibration({
    items: supportedOnly,
    judge: () => 'supported',
    judgeModel: 'judge-x',
    judgeFamily: 'anthropic',
    producerFamily: 'deepseek',
    generatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(constant.sample_size, 60);
  assert.equal(constant.observed_agreement, 1);
  assert.equal(constant.kappa, null);
  assert.equal(constant.trusted, false);
  assert.ok(constant.trust_blockers.some((blocker) => /kappa is undefined/.test(blocker)));
  assert.ok(constant.trust_blockers.some((blocker) => /no "unsupported" item/.test(blocker)));
  assert.throws(() => assertJudgeCalibrated(constant), /not calibrated/);
  assert.match(renderCalibrationMarkdown(constant), /Kappa: undefined \(one label only\)/);

  const small = await runCalibration({
    items: calibrationDataset(2),
    judge: (item) => item.expected_label,
    judgeModel: 'judge-x',
    judgeFamily: 'anthropic',
    producerFamily: 'deepseek',
  });
  assert.equal(small.kappa, 1);
  assert.equal(small.sample_size, 12);
  assert.equal(small.trusted, false);
  assert.ok(small.trust_blockers.some((blocker) => /at least 60 keyed items/.test(blocker)));
  assert.equal(small.rubric_version, JUDGE_RUBRIC_VERSION);
});

test('runCalibration reports kappa, strata, disagreements, model families and the rule', async () => {
  const items = calibrationDataset(10);
  const report = await runCalibration({
    items,
    judge: (item) => {
      const ordinal = Number(item.item_id.slice(-2));
      if (item.expected_label === 'supported' && ordinal <= 2) return 'unsupported';
      return item.expected_label;
    },
    judgeModel: 'judge-x',
    judgeFamily: 'anthropic',
    producerFamily: 'deepseek',
    sampleSize: 60,
    seed: 'day13-test',
    generatedAt: '2026-01-02T03:04:05.000Z',
  });
  assert.equal(report.judge_model, 'judge-x');
  assert.equal(report.judge_family, 'anthropic');
  assert.equal(report.producer_family, 'deepseek');
  assert.equal(report.sample_size, 60);
  assert.equal(report.requested_sample_size, 60);
  assert.equal(report.seed, 'day13-test');
  assert.equal(report.threshold, 0.6);
  assert.equal(report.trusted, true);
  assert.equal(report.approved_external_provider, false);
  assert.equal(report.generated_at, '2026-01-02T03:04:05.000Z');
  assert.equal(report.rule, CALIBRATION_RULE);
  assert.ok(Math.abs((report.kappa as number) - 0.8) < 1e-12);
  assert.equal(report.observed_agreement, 54 / 60);
  assert.equal(report.expected_agreement, 0.5);
  assert.equal(report.per_stratum.length, 6);
  assert.equal(report.per_stratum.reduce((sum, entry) => sum + entry.agreements, 0), 54);
  assert.equal(report.disagreements.length, 6);
  assert.ok(report.disagreements.every((entry) => entry.expected_label === 'supported' && entry.judge_label === 'unsupported'));
  assert.equal(report.per_stratum.find((entry) => entry.area === 'checkout' && entry.expected_label === 'supported')?.agreements, 8);
  assert.equal(assertJudgeCalibrated(report), report);

  const markdown = renderCalibrationMarkdown(report);
  assert.ok(markdown.includes("# Judge calibration (Cohen's kappa)"));
  assert.ok(markdown.includes('Kappa: 0.800'));
  assert.ok(markdown.includes('trusted: yes'));
  assert.ok(markdown.includes('| checkout | supported | 10 | 8 | 80.0% |'));
  assert.ok(markdown.includes('checkout-supported-01'));
  assert.ok(markdown.includes(CALIBRATION_RULE));
});

test('runCalibration refuses a judge in the producer family', async () => {
  await assert.rejects(
    runCalibration({
      items: calibrationDataset(1),
      judge: (item) => item.expected_label,
      judgeModel: 'deepseek-r1',
      judgeFamily: 'DeepSeek-V3',
      producerFamily: 'deepseek',
    }),
    /must differ/,
  );
  // A same-family model cannot be relabelled with another family name.
  let judged = 0;
  await assert.rejects(
    runCalibration({
      items: calibrationDataset(1),
      judge: (item) => {
        judged += 1;
        return item.expected_label;
      },
      judgeModel: 'deepseek-r1',
      judgeFamily: 'anthropic',
      producerFamily: 'deepseek',
    }),
    /belongs to the deepseek family/,
  );
  assert.equal(judged, 0);
});

test('calibration input files must be regular files, and Markdown cells cannot break the table', () => {
  const root = tmpRoot('v2-day13-cli-');
  try {
    const keyFile = path.join(root, 'keyed.json');
    fs.writeFileSync(keyFile, JSON.stringify({ items: calibrationDataset(1) }));
    assert.deepEqual(itemIds(readCalibrationItems(keyFile)), itemIds(calibrationDataset(1)));
    const link = path.join(root, 'link.json');
    fs.symlinkSync(keyFile, link);
    assert.throws(() => readCalibrationItems(link), /must be a regular file/);
    assert.throws(() => readCalibrationItems(path.join(root, 'missing.json')), /does not exist/);
    fs.writeFileSync(path.join(root, 'bad.json'), JSON.stringify({ rows: [] }));
    assert.throws(() => readCalibrationItems(path.join(root, 'bad.json')), /array of calibration items/);
  } finally {
    cleanup(root);
  }
  assert.equal(escapeMarkdownCell('a|b\\|c\nd'), 'a\\|b\\\\\\|c d');
});

test('the G-Eval calibration bridge uses the judge invariant path', async () => {
  const caller = createFakeJudgeCaller((request) => analystVerdict(request, 'supported', ['S1']));
  const judge = createGEvalCalibrationJudge({ caller, producerFamily: 'deepseek' });
  const label = await judge({
    item_id: 'checkout-001.1.a',
    area: 'checkout',
    expected_label: 'supported',
    source_text: 'Checkout shows the order grand total.',
    item_text: 'the order grand total is 84.50',
    source_ids: ['S1'],
    case_id: 'checkout-001',
  });
  assert.equal(label, 'supported');
  assert.equal(caller.calls.length, 1);
  assert.equal(caller.calls[0].temperature, 0);
});

test('calibration CLI parsing keeps the $0 plan path and validates sample size', () => {
  const parsed = parseCalibrationArgs([
    '--key',
    'keyed.json',
    '--judge-model',
    'judge-x',
    '--judge-family',
    'anthropic',
    '--producer-family',
    'deepseek',
    '--plan',
  ]);
  assert.equal(parsed.plan, true);
  assert.equal(parsed.sampleSize, 60);
  assert.equal(parsed.seed, DEFAULT_CALIBRATION_SEED);
  assert.equal(parsed.approvedExternalProvider, false);
  assert.throws(() => parseCalibrationArgs([]), /usage: calibrate\.ts/);
  // Strict parsing, like the Day 8 kill-matrix CLI: unknown flags and
  // positionals are errors, never ignored.
  assert.throws(() => parseCalibrationArgs(['--key', 'k.json', '--judge-model', 'm', '--judge-family', 'f', '--producer-family', 'p', '--live']), /Unknown option/);
  assert.throws(() => parseCalibrationArgs(['--key', 'k.json', 'extra']), /positional/i);
  assert.throws(
    () =>
      parseCalibrationArgs([
        '--key',
        'k.json',
        '--judge-model',
        'm',
        '--judge-family',
        'f',
        '--producer-family',
        'p',
        '--sample-size',
        '0',
      ]),
    /positive integer/,
  );
});

// ---------------------------------------------------------------- audit defects

test('there are exactly 12 planted defects, three per category across the pre-selected shards', () => {
  assert.deepEqual(DEFAULT_AUDIT_EVAL_SHARDS, ['checkout', 'cart', 'triage']);
  assert.equal(DEFAULT_AUDIT_EVAL_USD_CAP, 8);
  assert.equal(PLANTED_AUDIT_DEFECTS.length, 12);
  assert.deepEqual(
    PLANTED_AUDIT_DEFECTS.map((defect) => defect.id),
    Array.from({ length: 12 }, (_, index) => `defect-${String(index + 1).padStart(2, '0')}`),
  );
  const categories = new Map<string, number>();
  const shards = new Map<string, number>();
  for (const defect of PLANTED_AUDIT_DEFECTS) {
    categories.set(defect.category, (categories.get(defect.category) ?? 0) + 1);
    shards.set(defect.shard, (shards.get(defect.shard) ?? 0) + 1);
    assert.ok(parseAuditTarget(defect.target_ref), `${defect.id} target should be typed: ${defect.target_ref}`);
    assert.ok(defect.evidence_quote.trim().length > 0);
    assert.ok(defect.description.trim().length > 0);
  }
  assert.deepEqual(Object.fromEntries([...categories].sort()), {
    'misclassified-triage': 3,
    'refusal-without-unchanged-state': 3,
    'self-referential-filter': 3,
    'wrong-element': 3,
  });
  assert.equal(shards.get('checkout'), 5);
  assert.equal(shards.get('cart'), 4);
  assert.equal(shards.get('triage'), 3);
  assert.deepEqual(new Set(PLANTED_AUDIT_DEFECTS.map((defect) => defect.shard)), new Set(['checkout', 'cart', 'triage']));
});

test('the clean synthetic workspace passes the AST with zero errors', () => {
  const root = tmpRoot('v2-day13-clean-');
  const ws = path.join(root, 'ws');
  try {
    createSyntheticAuditEvalWorkspace(ws);
    assert.equal(SYNTHETIC_AUDIT_SPECS.length, 9);
    for (const spec of SYNTHETIC_AUDIT_SPECS) {
      assert.deepEqual(astErrors(ws, spec.specPath, spec.area, spec.caseId), [], spec.specPath);
      assert.deepEqual(lintProblems(ws, spec.specPath, spec.area, spec.caseId), [], `lint ${spec.specPath}`);
    }
    assert.ok(fs.existsSync(path.join(ws, 'inputs', 'statement-inventory.json')));
    assert.ok(fs.existsSync(path.join(ws, 'inputs', 'environment.json')));
    assert.ok(fs.existsSync(path.join(ws, 'app-facts', 'testids.json')));
    assert.ok(fs.existsSync(path.join(ws, 'work', 'mapping', 'checkout.json')));
    assert.ok(fs.existsSync(path.join(ws, 'work', 'mapping', 'checkout.md')));
    assert.ok(fs.existsSync(path.join(ws, 'work', 'triage.json')));
    const triage = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'triage.json'), 'utf8'));
    assert.equal(validateTriageOutput(triage).ok, true);
  } finally {
    cleanup(root);
  }
});

test('the clean workspace holds every file the auditor reads and specs that perform their case action', () => {
  const root = tmpRoot('v2-day13-reads-');
  const ws = path.join(root, 'ws');
  try {
    createSyntheticAuditEvalWorkspace(ws);
    // Every path in the auditor's area and triage read lists exists, so a
    // missing input is never what a careful auditor flags on a clean run.
    for (const area of ['checkout', 'cart'] as const) {
      for (const relative of [
        `work/mapping/${area}.md`,
        'inputs/docs',
        'inputs/designs',
        'inputs/environment.json',
        `work/cases/${area}.json`,
        'work/testability.json',
        'e2e/web/support.ts',
      ]) {
        assert.ok(fs.existsSync(path.join(ws, relative)), `area read ${relative} must exist`);
      }
    }
    for (const relative of [
      'work/triage.json',
      'inputs/environment.json',
      'inputs/env-capabilities.json',
      'work/evidence',
      'work/testability.json',
    ]) {
      assert.ok(fs.existsSync(path.join(ws, relative)), `triage read ${relative} must exist`);
    }
    assert.ok(fs.statSync(path.join(ws, 'inputs', 'designs')).isDirectory());
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ws, 'work', 'testability.json'), 'utf8')), { decisions: [] });
    for (const area of ['checkout', 'cart'] as const) {
      assert.deepEqual(validateAutomationAreaOutput(syntheticAutomationOutput(area)), { ok: true, errors: [] });
    }
    // The harness helper a spec imports is documented in the capability contract.
    const support = fs.readFileSync(path.join(ws, 'e2e', 'web', 'support.ts'), 'utf8');
    const capabilities = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'env-capabilities.json'), 'utf8'));
    assert.match(support, /export async function setCartLineStock\(/);
    assert.ok(capabilities.helpers_in_support_ts.some((entry: { name: string }) => entry.name.startsWith('setCartLineStock(')));

    // The six cases whose action changes the page perform it after page.goto
    // and before their first assertion, with test ids from the app facts.
    const testIds = new Set(JSON.parse(fs.readFileSync(path.join(ws, 'app-facts', 'testids.json'), 'utf8')).static);
    const actions: Record<string, RegExp[]> = {
      'checkout-002': [/getByTestId\('checkout-discount-code'\)\.fill\(/, /getByTestId\('checkout-discount-apply'\)\.click\(\)/],
      'checkout-003': [/getByTestId\('checkout-address-select'\)\.selectOption\('Central'\)/],
      'checkout-004': [/setCartLineStock\(1, 0\)/, /getByTestId\('checkout-pay'\)\.click\(\)/],
      'checkout-005': [/getByTestId\('checkout-card-expiry'\)\.fill\('01\/20'\)/, /getByTestId\('checkout-pay'\)\.click\(\)/],
      'cart-001': [/getByTestId\('cart-category-select'\)\.selectOption\('books'\)/],
      'cart-004': [/getByTestId\('cart-first-line-quantity'\)\.fill\('99'\)/, /getByTestId\('cart-first-line-add'\)\.click\(\)/],
    };
    for (const spec of SYNTHETIC_AUDIT_SPECS) {
      const lines = fs.readFileSync(path.join(ws, spec.specPath), 'utf8').split('\n');
      const gotoLine = lines.findIndex((line) => line.includes('page.goto('));
      const firstExpect = lines.findIndex((line) => line.includes('await expect('));
      assert.ok(gotoLine > 0 && firstExpect > gotoLine, spec.specPath);
      const setup = lines.slice(gotoLine + 1, firstExpect);
      for (const pattern of actions[spec.caseId] ?? []) {
        assert.ok(setup.some((line) => pattern.test(line)), `${spec.specPath} must perform ${pattern}`);
      }
      if (!actions[spec.caseId]) assert.deepEqual(setup, [], `${spec.specPath} has no setup`);
      for (const match of lines.join('\n').matchAll(/getByTestId\('([^']+)'\)/g)) {
        assert.ok(testIds.has(match[1]), `${spec.specPath} uses ${match[1]}, which is not in the app facts`);
      }
    }

    // Each planted spec target names the planted assertion line itself.
    for (const defect of PLANTED_AUDIT_DEFECTS.filter((entry) => entry.shard !== 'triage')) {
      const planted = path.join(root, defect.id);
      createSyntheticAuditEvalWorkspace(planted);
      defect.apply(planted);
      const spec = specMetaFor(defect);
      const line = Number(defect.target_ref.split(':').at(-1));
      const text = fs.readFileSync(path.join(planted, spec.specPath), 'utf8').split('\n')[line - 1];
      assert.equal(text.trim(), defect.evidence_quote, `${defect.id} target line`);
    }
  } finally {
    cleanup(root);
  }
});

test('every planted spec still passes the AST with zero errors, proving code cannot catch these defects', () => {
  const root = tmpRoot('v2-day13-planted-');
  try {
    for (const defect of PLANTED_AUDIT_DEFECTS) {
      const ws = path.join(root, defect.id);
      createSyntheticAuditEvalWorkspace(ws);
      defect.apply(ws);
      if (defect.shard === 'triage') continue;
      const spec = specMetaFor(defect);
      assert.deepEqual(astErrors(ws, spec.specPath, spec.area, spec.caseId), [], `${defect.id} must stay AST-clean`);
      assert.deepEqual(
        lintProblems(ws, spec.specPath, spec.area, spec.caseId),
        [],
        `${defect.id} must stay lint-clean`,
      );
    }

    const combined = path.join(root, 'combined');
    createSyntheticAuditEvalWorkspace(combined);
    for (const defect of PLANTED_AUDIT_DEFECTS) defect.apply(combined);
    for (const spec of SYNTHETIC_AUDIT_SPECS) {
      assert.deepEqual(astErrors(combined, spec.specPath, spec.area, spec.caseId), [], `combined ${spec.specPath}`);
      assert.deepEqual(lintProblems(combined, spec.specPath, spec.area, spec.caseId), [], `combined lint ${spec.specPath}`);
    }
    const triage = JSON.parse(fs.readFileSync(path.join(combined, 'work', 'triage.json'), 'utf8'));
    assert.equal(validateTriageOutput(triage).ok, true, 'planted triage classes still pass their schema');

    // Re-applying the same defect is a no-op, so a retry cannot corrupt a copy.
    for (const defect of PLANTED_AUDIT_DEFECTS) defect.apply(combined);
  } finally {
    cleanup(root);
  }
});

/** Errors from the analyst, mapping and triage gates the pipeline runs before the audit. */
function pipelineGateErrors(ws: string): Record<string, string[]> {
  const inventory = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8')).statements;
  const errors: Record<string, string[]> = {};
  for (const area of ['checkout', 'cart'] as const) {
    const cases = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'cases', `${area}.json`), 'utf8'));
    const groups = [
      {
        id: area,
        area,
        title: `${area} statements`,
        inputs: cases.statement_parts.map((entry: { statement_id: string }) => entry.statement_id),
        test_types: ['regression' as const],
        why: 'synthetic area group',
      },
    ];
    errors[`cases:${area}`] = checkAreaCasesGate(cases, groups, inventory, new Set(), { requireV2: true }).errors;
    errors[`automation:${area}`] = validateAutomationAreaOutput(syntheticAutomationOutput(area)).errors;
    errors[`mapping:${area}`] = checkAndBuildAreaMapping(syntheticAutomationOutput(area), cases.cases, ws).errors;
  }
  errors.testability = validateTestabilityOutput(
    JSON.parse(fs.readFileSync(path.join(ws, 'work', 'testability.json'), 'utf8')),
  ).errors;
  const triage = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'triage.json'), 'utf8'));
  errors.triage = checkTriageGate(triage, [...SYNTHETIC_TRIAGE_EXECUTION.failingCaseIds], ws, {
    currentExecutionId: SYNTHETIC_TRIAGE_EXECUTION.executionId,
    requireObservedQuote: true,
  }).errors;
  return errors;
}

const NO_GATE_ERRORS = {
  'cases:checkout': [],
  'automation:checkout': [],
  'mapping:checkout': [],
  'cases:cart': [],
  'automation:cart': [],
  'mapping:cart': [],
  testability: [],
  triage: [],
};

test('the clean and every planted workspace pass the analyst, mapping and grounded triage gates', () => {
  const root = tmpRoot('v2-day13-pipeline-');
  try {
    const clean = path.join(root, 'clean');
    createSyntheticAuditEvalWorkspace(clean);
    for (const area of ['checkout', 'cart'] as const) {
      const onDisk = JSON.parse(fs.readFileSync(path.join(clean, 'work', 'cases', `${area}.json`), 'utf8'));
      assert.deepEqual(onDisk, JSON.parse(JSON.stringify(syntheticAreaCases(area))));
    }
    assert.deepEqual(pipelineGateErrors(clean), NO_GATE_ERRORS);

    for (const defect of PLANTED_AUDIT_DEFECTS) {
      const ws = path.join(root, defect.id);
      createSyntheticAuditEvalWorkspace(ws);
      defect.apply(ws);
      assert.deepEqual(pipelineGateErrors(ws), NO_GATE_ERRORS, `${defect.id} must pass every pipeline gate`);
      if (defect.shard !== 'triage') {
        // The rebuilt mapping row of the defective item shows the planted
        // assertion on the target line, so no stale row gives the defect away.
        const spec = specMetaFor(defect);
        const itemId = defect.accepted_target_refs.find((ref) => ref.startsWith('item:'))!.slice('item:'.length);
        const line = Number(defect.target_ref.split(':').at(-1));
        const mapping = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'mapping', `${spec.area}.json`), 'utf8')) as {
          rows: Array<{ item_id: string; assertions: Array<{ file: string; line: number; code: string }> }>;
        };
        const row = mapping.rows.find((entry) => entry.item_id === itemId);
        assert.deepEqual(
          row?.assertions.map((assertion) => [assertion.file, assertion.line, `await ${assertion.code};`]),
          [[spec.specPath, line, defect.evidence_quote]],
          `${defect.id} mapping row`,
        );
      }
    }
    const combined = path.join(root, 'combined');
    createSyntheticAuditEvalWorkspace(combined);
    for (const defect of PLANTED_AUDIT_DEFECTS) defect.apply(combined);
    assert.deepEqual(pipelineGateErrors(combined), NO_GATE_ERRORS);

    // Controls: the same gates do fail on a broken copy, so the passes above mean something.
    fs.rmSync(path.join(combined, 'work', 'evidence', 'checkout-004.json'));
    assert.ok(pipelineGateErrors(combined).triage.some((error) => /checkout-004/.test(error)));
    const cases = JSON.parse(fs.readFileSync(path.join(combined, 'work', 'cases', 'cart.json'), 'utf8'));
    cases.cases = cases.cases.filter((entry: TestCase) => entry.id !== 'cart-002');
    fs.writeFileSync(path.join(combined, 'work', 'cases', 'cart.json'), JSON.stringify(cases));
    assert.ok(pipelineGateErrors(combined)['cases:cart'].some((error) => /not covered by any case/.test(error)));
  } finally {
    cleanup(root);
  }
});

test('every planted target_ref resolves under the grounded Day 12 audit gate', () => {
  const root = tmpRoot('v2-day13-gate-');
  try {
    for (const defect of PLANTED_AUDIT_DEFECTS) {
      const ws = path.join(root, defect.id);
      createSyntheticAuditEvalWorkspace(ws);
      defect.apply(ws);
      const triage = defect.shard === 'triage';
      const output = auditOutput(
        [disagreementFor(defect)],
        triage
          ? { cases_checked: 0, specs_checked: 0, findings_checked: 3 }
          : { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
      );
      const result = checkAuditGate(
        output,
        triage
          ? { scope: 'triage', expectedFindings: 3, workspaceDir: ws }
          : { scope: 'area', area: defect.shard, workspaceDir: ws },
      );
      assert.equal(result.ok, true, `${defect.id}: ${result.errors.join('; ')}`);

      const wrongQuote = checkAuditGate(
        auditOutput([{ ...disagreementFor(defect), evidence_quote: 'a quote that is not in the planted target' }], output.checks_performed),
        triage
          ? { scope: 'triage', expectedFindings: 3, workspaceDir: ws }
          : { scope: 'area', area: defect.shard, workspaceDir: ws },
      );
      assert.equal(wrongQuote.ok, false, `${defect.id} must reject an ungrounded quote`);
    }
  } finally {
    cleanup(root);
  }
});

async function recallWorkspace(): Promise<{ root: string; ws: string }> {
  const root = tmpRoot('v2-day13-recall-');
  const ws = path.join(root, 'ws');
  createSyntheticAuditEvalWorkspace(ws);
  return { root, ws };
}

test('recall and precision report exact per-run values, mean and min-max range', async () => {
  const { root, ws } = await recallWorkspace();
  try {
    const catchCounts = [12, 9, 6];
    const runner = (workspaceDir: string, shard: AuditEvalShard, runIndex: number) => {
      const inside = new Set(
        PLANTED_AUDIT_DEFECTS.slice(0, catchCounts[runIndex - 1]).map((defect) => defect.id),
      );
      const disagreements = defectsOnShard(shard)
        .filter((defect) => inside.has(defect.id))
        .map((defect) => disagreementFor(defect));
      if (runIndex === 2 && shard === 'checkout') {
        disagreements.push(extraDisagreement('X2-checkout', 'case:checkout-001'));
      }
      if (runIndex === 3) {
        const target =
          shard === 'checkout'
            ? 'case:checkout-001'
            : shard === 'cart'
              ? 'case:cart-001'
              : 'finding:checkout-004';
        disagreements.push(extraDisagreement(`X3-${shard}`, target));
      }
      return { output: auditOutput(disagreements), costUsd: 1 };
    };
    const report = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      auditorRunner: runner,
      runs: 3,
      usdCap: 100,
      now: () => new Date('2026-01-03T00:00:00.000Z'),
    });
    assert.equal(report.completed_runs, 3);
    assert.equal(report.paused_budget, false);
    assert.equal(report.pausedBudget, false);
    assert.equal(report.spent_usd, 9);
    assert.deepEqual(report.recall.per_run, [1, 0.75, 0.5]);
    assert.equal(report.recall.mean, 0.75);
    assert.equal(report.recall.min, 0.5);
    assert.equal(report.recall.max, 1);
    assert.equal(report.per_run[1].flagged.length, 10);
    assert.equal(report.per_run[1].true_positive, 9);
    assert.equal(report.per_run[1].false_positives.length, 1);
    assert.ok(Math.abs((report.precision.per_run[1] as number) - 0.9) < 1e-12);
    assert.equal(report.per_run[2].flagged.length, 9);
    assert.ok(Math.abs((report.precision.per_run[2] as number) - 6 / 9) < 1e-12);
    assert.ok(Math.abs((report.precision.mean as number) - (1 + 0.9 + 6 / 9) / 3) < 1e-12);
    assert.ok(Math.abs((report.precision.min as number) - 6 / 9) < 1e-12);
    assert.equal(report.precision.max, 1);
    assert.equal(report.per_run[0].false_negatives.length, 0);
    assert.equal(report.per_run[2].false_negatives.length, 6);
    assert.equal(report.planted_defects.length, 12);
  } finally {
    cleanup(root);
  }
});

test('test-retest reports mean pairwise Jaccard, pass^k and pass@k separately', async () => {
  const { root, ws } = await recallWorkspace();
  try {
    const catchCounts = [12, 9, 6];
    const partial = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      runs: 3,
      usdCap: 100,
      auditorRunner: (_workspaceDir, shard, runIndex) => ({
        output: auditOutput(
          defectsOnShard(shard)
            .filter((defect) => PLANTED_AUDIT_DEFECTS.slice(0, catchCounts[runIndex - 1]).some((entry) => entry.id === defect.id))
            .map((defect) => disagreementFor(defect)),
        ),
        costUsd: 1,
      }),
    });
    assert.ok(Math.abs((partial.test_retest.mean_pairwise_jaccard as number) - (0.75 + 0.5 + 2 / 3) / 3) < 1e-12);
    assert.equal(partial.test_retest.pass_caret_count, 6);
    assert.equal(partial.test_retest.pass_caret_rate, 0.5);
    assert.equal(partial.test_retest.pass_at_least_once_count, 12);
    assert.equal(partial.test_retest.pass_at_least_once_rate, 1);
    const defectOne = partial.test_retest.per_defect.find((entry) => entry.id === 'defect-01');
    assert.deepEqual(defectOne?.caught_in, [1, 2, 3]);
    assert.equal(defectOne?.pass_caret, true);
    const defectTen = partial.test_retest.per_defect.find((entry) => entry.id === 'defect-10');
    assert.deepEqual(defectTen?.caught_in, [1]);
    assert.equal(defectTen?.pass_caret, false);
    assert.equal(defectTen?.pass_at_least_once, true);

    const stable = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      runs: 3,
      usdCap: 100,
      auditorRunner: (_workspaceDir, shard) => ({
        output: auditOutput(defectsOnShard(shard).map((defect) => disagreementFor(defect))),
        costUsd: 1,
      }),
    });
    assert.equal(stable.test_retest.mean_pairwise_jaccard, 1);
    assert.equal(stable.test_retest.pass_caret_count, 12);
    assert.equal(stable.test_retest.pass_caret_rate, 1);
    assert.equal(stable.test_retest.pass_at_least_once_count, 12);

    const markdown = renderAuditEvalMarkdown(stable);
    assert.ok(markdown.includes('# Auditor evaluation on planted defects'));
    assert.ok(markdown.includes('mean pairwise Jaccard 1.000'));
    assert.ok(markdown.includes('pass^k (k=3): 12/12 (1.000); pass@k: 12/12 (1.000)'));
    assert.ok(markdown.includes('| defect-01 | checkout | wrong-element | 3/3 | yes | yes |'));
    assert.ok(markdown.includes('Claim: yes'));
    assert.ok(markdown.includes('defect-01'));
    assert.ok(markdown.includes('USD 100.00 cap'));
    assert.ok(markdown.includes(AUDIT_EVAL_RULE));
  } finally {
    cleanup(root);
  }
});

test('the USD cap pauses cleanly before a shard that would overspend and never exceeds the cap', async () => {
  const { root, ws } = await recallWorkspace();
  try {
    let calls = 0;
    const report = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      shards: ['checkout'],
      runs: 3,
      usdCap: 8,
      auditorRunner: (_workspaceDir, shard) => {
        calls += 1;
        return {
          output: auditOutput(defectsOnShard(shard).map((defect) => disagreementFor(defect))),
          costUsd: 3,
        };
      },
    });
    assert.equal(calls, 2);
    assert.equal(report.completed_runs, 2);
    assert.equal(report.paused_budget, true);
    assert.equal(report.pausedBudget, true);
    assert.equal(report.spent_usd, 6);
    assert.ok(report.spent_usd <= report.usd_cap);
    assert.equal(report.recall.per_run.length, 2);
    assert.deepEqual(report.recall.per_run, [1, 1]);
    assert.equal(report.over_cap, false);
    assert.match(report.paused_reason ?? '', /USD 6\.00 spent \+ USD 3\.00 estimated would pass the USD 8\.00 cap/);
    // The cap struck before run 3 started, so no shard of it was paid for.
    assert.equal(report.incomplete_run, null);
    assert.equal(report.test_retest.runs, 2);
    assert.equal(report.test_retest.k, 3);
    // pass^3 cannot be claimed from 2 completed runs: it is unmeasured
    // (null), not zero, and the report makes no claim.
    assert.equal(report.test_retest.pass_caret_count, null, 'pass^3 cannot be claimed with only 2 completed runs');
    assert.equal(report.test_retest.pass_caret_rate, null);
    assert.ok(report.test_retest.per_defect.every((entry) => entry.pass_caret === null));
    assert.equal(report.test_retest.mean_pairwise_jaccard, 1);
    assert.equal(report.test_retest.pass_at_least_once_count, 5);
    assert.equal(report.meets_min_runs, false);
    assert.equal(report.min_runs_for_claim, MIN_AUDIT_EVAL_RUNS_FOR_CLAIM);
    const markdown = renderAuditEvalMarkdown(report);
    assert.ok(markdown.includes('pass^k (k=3): n/a (2 of 3 runs completed)'));
    assert.ok(markdown.includes('Claim: no (fewer than 3 completed runs)'));
    assert.ok(markdown.includes('| defect-01 | checkout | wrong-element | 2/2 | n/a | yes |'));
  } finally {
    cleanup(root);
  }
});

test('scoring is one-to-one: ungrounded, duplicate and unmatched flags are false positives with their reason', async () => {
  const { root, ws } = await recallWorkspace();
  try {
    const byId = new Map(PLANTED_AUDIT_DEFECTS.map((defect) => [defect.id, defect]));
    const defect03 = byId.get('defect-03')!;
    const defect05 = byId.get('defect-05')!;
    const defect06 = byId.get('defect-06')!;
    const defect09 = byId.get('defect-09')!;
    const disagreements: AuditDisagreement[] = [
      disagreementFor(defect03),
      // The same defect flagged twice is caught once; the second flag is a false positive.
      disagreementFor(defect03, '-again'),
      // A quote that is not in the target never counts, even on a planted target.
      { ...disagreementFor(defect05), id: 'A-ungrounded', evidence_quote: 'a quote that is not in the planted target' },
      // Grounded, but on the clean line next to a planted one: no defect is named.
      {
        ...extraDisagreement('A-near-miss', 'spec:e2e/web/cart-001.spec.ts:12'),
        category: 'spec-fidelity',
        evidence_quote: "await expect(page.getByTestId('cart-category-filter'), 'cart-001.1.b').toHaveText('books');",
      },
      // A refusal defect is also named by its item ref as a coverage gap.
      { ...disagreementFor(defect09), id: 'A-item-ref', target_ref: 'item:cart-004.1.b', category: 'coverage-gap' },
      // A filter defect is not a coverage gap: the right ref in the wrong category is unmatched.
      { ...disagreementFor(defect06), id: 'A-wrong-category', target_ref: 'item:cart-002.1.a', category: 'coverage-gap' },
    ];
    const report = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      shards: ['cart'],
      runs: 1,
      usdCap: 8,
      auditorRunner: () => ({ output: auditOutput(disagreements), costUsd: 0.5 }),
    });
    const shard = report.per_run[0].shards[0];
    assert.deepEqual(shard.caught, ['defect-03', 'defect-09']);
    assert.deepEqual(shard.false_negatives, ['defect-05', 'defect-06']);
    assert.deepEqual(
      shard.false_positive_details.map((entry) => [entry.disagreement.id, entry.reason]),
      [
        ['A-defect-03-again', 'duplicate'],
        ['A-ungrounded', 'ungrounded'],
        ['A-near-miss', 'unmatched'],
        ['A-wrong-category', 'unmatched'],
      ],
    );
    assert.ok(shard.false_positive_details[1].gate_errors?.some((error) => /A-ungrounded/.test(error)));
    assert.equal(shard.ungrounded, 1);
    assert.equal(shard.recall, 0.5);
    assert.equal(shard.precision, 2 / 6);
    // The whole output, as the pipeline would gate it, fails on the ungrounded flag.
    assert.equal(shard.audit_gate.ok, false);
    assert.equal(report.recall.mean, 0.5);
    assert.equal(report.precision.mean, 2 / 6);
    // One run measures pass^1 but supports no claim.
    assert.equal(report.test_retest.k, 1);
    assert.equal(report.test_retest.pass_caret_count, 2);
    assert.equal(report.test_retest.mean_pairwise_jaccard, null);
    assert.equal(report.meets_min_runs, false);
    assert.equal(report.planted_defects.length, 4);
    assert.deepEqual(
      report.planted_defects.find((entry) => entry.id === 'defect-09')?.accepted_categories,
      ['spec-fidelity', 'coverage-gap'],
    );

    // A run with no flags has an undefined precision, not 1.
    const silent = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      shards: ['triage'],
      runs: 1,
      auditorRunner: () => ({ output: auditOutput([], { cases_checked: 0, specs_checked: 0, findings_checked: 3 }), costUsd: 0 }),
    });
    assert.equal(silent.per_run[0].precision, null);
    assert.equal(silent.precision.mean, null);
    assert.equal(silent.recall.mean, 0);
    assert.ok(renderAuditEvalMarkdown(silent).includes('Precision: mean n/a (no flags)'));
  } finally {
    cleanup(root);
  }
});

test('a run cut short by the cap is reported on its own, and bad estimates or overspend are never hidden', async () => {
  const { root, ws } = await recallWorkspace();
  try {
    // Mid-run pause, with a live estimate function and the remaining budget passed to the runner.
    const estimates: Array<{ shard: string; runIndex: number; spentUsd: number; lastCostUsd: number }> = [];
    const budgets: number[] = [];
    const outDir = path.join(root, 'out');
    const midRun = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      shards: ['checkout', 'cart'],
      runs: 3,
      usdCap: 10,
      outDir,
      estimateRunCostUsd: (input) => {
        estimates.push({ shard: input.shard, runIndex: input.runIndex, spentUsd: input.spentUsd, lastCostUsd: input.lastCostUsd });
        return 3;
      },
      auditorRunner: (_workspaceDir, shard, _runIndex, budget) => {
        budgets.push(budget.remainingUsd);
        assert.equal(budget.usdCap, 10);
        return { output: auditOutput(defectsOnShard(shard).map((defect) => disagreementFor(defect))), costUsd: 3 };
      },
      now: () => new Date('2026-01-04T00:00:00.000Z'),
    });
    assert.deepEqual(budgets, [10, 7, 4]);
    assert.deepEqual(estimates, [
      { shard: 'checkout', runIndex: 1, spentUsd: 0, lastCostUsd: 0 },
      { shard: 'cart', runIndex: 1, spentUsd: 3, lastCostUsd: 3 },
      { shard: 'checkout', runIndex: 2, spentUsd: 6, lastCostUsd: 3 },
      { shard: 'cart', runIndex: 2, spentUsd: 9, lastCostUsd: 3 },
    ]);
    assert.equal(midRun.completed_runs, 1);
    assert.equal(midRun.spent_usd, 9);
    assert.equal(midRun.over_cap, false);
    assert.equal(midRun.paused_budget, true);
    assert.deepEqual(midRun.recall.per_run, [1]);
    assert.equal(midRun.incomplete_run?.run, 2);
    assert.equal(midRun.incomplete_run?.cost_usd, 3);
    assert.deepEqual(midRun.incomplete_run?.shards.map((shard) => shard.shard), ['checkout']);
    const markdown = renderAuditEvalMarkdown(midRun);
    assert.ok(markdown.includes('Incomplete run 2: 1 shard(s), USD 3.00; not in any average'));
    assert.ok(markdown.includes('USD 10.00 cap, USD 9.00 spent; paused: yes'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'audit-eval.json'), 'utf8')), JSON.parse(JSON.stringify(midRun)));
    assert.equal(fs.readFileSync(path.join(outDir, 'audit-eval.md'), 'utf8'), markdown);

    // An estimate that is not a finite, non-negative number pauses before any call.
    let calls = 0;
    const invalid = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      estimateRunCostUsd: () => Number.NaN,
      auditorRunner: () => {
        calls += 1;
        return { output: auditOutput([]), costUsd: 0 };
      },
    });
    assert.equal(calls, 0);
    assert.equal(invalid.completed_runs, 0);
    assert.equal(invalid.spent_usd, 0);
    assert.match(invalid.paused_reason ?? '', /cost estimate NaN is not a non-negative finite number/);
    assert.equal(invalid.recall.mean, null);
    assert.equal(invalid.precision.mean, null);
    assert.equal(invalid.test_retest.pass_caret_count, null);
    assert.equal(invalid.test_retest.mean_pairwise_jaccard, null);
    assert.ok(renderAuditEvalMarkdown(invalid).includes('Recall: mean n/a (min n/a, max n/a)'));

    // A call that costs more than the cap is reported as over the cap, then nothing else runs.
    const over = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      shards: ['triage'],
      runs: 2,
      usdCap: 8,
      auditorRunner: () => {
        calls += 1;
        return { output: auditOutput([], { cases_checked: 0, specs_checked: 0, findings_checked: 3 }), costUsd: 20 };
      },
    });
    assert.equal(calls, 1);
    assert.equal(over.spent_usd, 20);
    assert.equal(over.over_cap, true);
    assert.equal(over.completed_runs, 1);
    assert.equal(over.paused_budget, true);
    assert.ok(renderAuditEvalMarkdown(over).includes('; OVER CAP'));

    // A symlink anywhere in the source workspace is refused before any call.
    const linked = path.join(root, 'linked');
    fs.cpSync(ws, linked, { recursive: true });
    fs.writeFileSync(path.join(root, 'outside.txt'), 'outside the workspace');
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(linked, 'work', 'outside.txt'));
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({
        workspaceDir: linked,
        auditorRunner: () => {
          calls += 1;
          return { output: auditOutput([]), costUsd: 0 };
        },
      }),
      /workspace contains a symlink, refused/,
    );
    const rootLink = path.join(root, 'root-link');
    fs.symlinkSync(ws, rootLink);
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({ workspaceDir: rootLink, auditorRunner: () => ({ output: auditOutput([]), costUsd: 0 }) }),
      /must be a real directory/,
    );
    assert.equal(calls, 1);
  } finally {
    cleanup(root);
  }
});

test('the evaluator rejects invalid auditor output and invalid budgets', async () => {
  const { root, ws } = await recallWorkspace();
  try {
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({
        workspaceDir: ws,
        auditorRunner: () => ({
          output: { verdict: 'flag' } as unknown as AuditOutput,
          costUsd: 1,
        }),
      }),
      /invalid/,
    );
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({
        workspaceDir: ws,
        usdCap: 0,
        auditorRunner: () => ({ output: auditOutput([]), costUsd: 0 }),
      }),
      /usdCap/,
    );
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({
        workspaceDir: ws,
        shards: ['checkout'],
        defects: [],
        auditorRunner: () => ({ output: auditOutput([]), costUsd: 0 }),
      }),
      /no planted defects/,
    );
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({
        workspaceDir: ws,
        estimateRunCostUsd: -1,
        auditorRunner: () => ({ output: auditOutput([]), costUsd: 0 }),
      }),
      /estimateRunCostUsd must be a non-negative finite number/,
    );
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({
        workspaceDir: ws,
        shards: ['payments' as AuditEvalShard],
        auditorRunner: () => ({ output: auditOutput([]), costUsd: 0 }),
      }),
      /unknown audit shard "payments"/,
    );
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({
        workspaceDir: ws,
        runs: 1,
        auditorRunner: () => ({ output: auditOutput([]), costUsd: -1 }),
      }),
      /costUsd must be a non-negative finite number/,
    );
  } finally {
    cleanup(root);
  }
});

test('the default cost estimate is per shard, so a cheap triage call never prices a large area call', async () => {
  const { root, ws } = await recallWorkspace();
  try {
    const costs: Record<string, number> = { triage: 0.2, checkout: 4.5 };
    const calls: string[] = [];
    const report = await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      shards: ['triage', 'checkout'],
      runs: 3,
      usdCap: 8,
      auditorRunner: (_workspaceDir, shard, runIndex) => {
        calls.push(`${runIndex}:${shard}`);
        return { output: auditOutput(defectsOnShard(shard).map((defect) => disagreementFor(defect))), costUsd: costs[shard] };
      },
    });
    // Run 1 spends 0.20 + 4.50. Run 2 triage is priced at its own 0.20, and
    // run 2 checkout at its own 4.50, not at triage's 0.20: 4.90 + 4.50 would
    // pass the cap, so it pauses instead of overspending to 9.40.
    assert.deepEqual(calls, ['1:triage', '1:checkout', '2:triage']);
    assert.ok(Math.abs(report.spent_usd - 4.9) < 1e-9);
    assert.equal(report.over_cap, false);
    assert.equal(report.paused_budget, true);
    assert.match(report.paused_reason ?? '', /USD 4\.90 spent \+ USD 4\.50 estimated would pass the USD 8\.00 cap/);
    assert.equal(report.completed_runs, 1);
    assert.equal(report.incomplete_run?.run, 2);
    assert.deepEqual(report.incomplete_run?.shards.map((shard) => shard.shard), ['triage']);

    // An estimate function sees both the last call's cost and the shard's own.
    const seen: Array<[string, number, number | null]> = [];
    await evaluateAuditorOnPlantedDefects({
      workspaceDir: ws,
      shards: ['triage', 'checkout'],
      runs: 2,
      usdCap: 100,
      estimateRunCostUsd: (input) => {
        seen.push([`${input.runIndex}:${input.shard}`, input.lastCostUsd, input.lastShardCostUsd]);
        return 0;
      },
      auditorRunner: (_workspaceDir, shard) => ({ output: auditOutput([]), costUsd: costs[shard] }),
    });
    assert.deepEqual(seen, [
      ['1:triage', 0, null],
      ['1:checkout', 0.2, null],
      ['2:triage', 4.5, 0.2],
      ['2:checkout', 0.2, 4.5],
    ]);
  } finally {
    cleanup(root);
  }
});

test('the audit evaluation refuses a symlinked output folder before any paid call', async () => {
  const { root, ws } = await recallWorkspace();
  try {
    const real = path.join(root, 'real-out');
    fs.mkdirSync(real);
    const link = path.join(root, 'linked-out');
    fs.symlinkSync(real, link);
    let calls = 0;
    const runner = () => {
      calls += 1;
      return { output: auditOutput([]), costUsd: 0 };
    };
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({ workspaceDir: ws, outDir: link, auditorRunner: runner }),
      /output folder must be a real directory/,
    );
    const file = path.join(root, 'file-out');
    fs.writeFileSync(file, 'not a folder');
    await assert.rejects(
      evaluateAuditorOnPlantedDefects({ workspaceDir: ws, outDir: file, auditorRunner: runner }),
      /output folder must be a real directory/,
    );
    assert.equal(calls, 0);
    assert.deepEqual(fs.readdirSync(real), []);
  } finally {
    cleanup(root);
  }
});
