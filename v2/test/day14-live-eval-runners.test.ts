import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ExecutionBroker } from '../broker/server.ts';
import { runValidateOutput } from '../broker/validate-output.ts';
import { buildOpenCodePermissions, loadRolesManifest, validateRolesManifest } from '../roles.ts';
import { EMPTY_USAGE } from '../adapters/types.ts';
import type { AdapterResult, JobRequest } from '../adapters/types.ts';
import { checkTriageGate } from '../orchestrator/gates.ts';
import {
  DEFAULT_CALIBRATION_SEED,
  allocateQuotas,
  readCalibrationItems,
  readJudgeLabels,
  sampleStratifiedItems,
  type CalibrationItem,
} from '../evals/calibrate.ts';
import {
  DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE,
  DEFAULT_JUDGE_MAX_TOKENS,
  DEFAULT_JUDGE_SERIES_USD_CAP,
  JudgeBudgetExceededError,
  MINIMUM_JUDGE_CALL_ESTIMATE_USD,
  anthropicApiModelId,
  createAnthropicJudgeCaller,
  JUDGE_MODEL_PRICING_USD_PER_MILLION,
  estimateJudgeCallUsd,
  parseLiveJudgeArgs,
  pricingForJudgeModel,
  readJudgeSpendLog,
  runLiveJudge,
  sampleHeldOutItems,
  stripJsonFence,
} from '../evals/live-judge.ts';
import type { JudgeRequest } from '../evals/judge.ts';
import { JUDGE_RUBRIC_VERSION, judgeAnalystFaithfulness } from '../evals/judge.ts';
import {
  buildCalibrationCandidates,
  parseBuildCalibrationArgs,
  pathInsideRepository as calibrationKeyPathInsideRepository,
} from '../evals/build-calibration-key.ts';
import { pathInsideRepository as liveJudgePathInsideRepository } from '../evals/live-judge.ts';
import {
  AUDIT_EVAL_SPEND_FILE,
  DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP,
  EXPLORATORY_PAID_AUDITOR_MODEL,
  createOpenCodeAuditorRunner,
  parseAuditEvalArgs,
  pathInsideRepository,
  prepareSyntheticAuditWorkspace,
  runAuditEvalWithSpendLog,
  type OpenCodeAuditorRunRecord,
} from '../evals/audit-defects/run-live.ts';
import {
  SYNTHETIC_TRIAGE_EXECUTION,
  createSyntheticAuditEvalWorkspace,
  syntheticAreaCases,
} from '../evals/audit-defects/defects.ts';
import {
  DEFAULT_AUDIT_EVAL_USD_CAP,
  evaluateAuditorOnPlantedDefects,
} from '../evals/audit-defects/eval.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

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

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function runNode(script: string, args: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ANTHROPIC_API_KEY: '', ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A trusted calibration report for the pinned judge: a live held-out series refuses to start without one. */
function calibrationFile(root: string): string {
  const file = path.join(root, 'calibration.json');
  writeJson(file, {
    judge_model: 'anthropic/claude-sonnet-5-5',
    judge_family: 'anthropic',
    producer_family: 'deepseek',
    sample_size: 60,
    seed: DEFAULT_CALIBRATION_SEED,
    rubric_version: JUDGE_RUBRIC_VERSION,
    matrix: { supported: { supported: 30, unsupported: 0 }, unsupported: { supported: 0, unsupported: 30 } },
    kappa: 1,
    trusted: true,
  });
  return file;
}

// ------------------------------------------------------------------ manifests and prompts

test('the analyst timeout is raised without changing the global timeout, and validate_output is granted to the five JSON roles', () => {
  const manifest = loadRolesManifest();
  assert.equal(manifest.opencode_timeout_seconds, 900);
  assert.equal(manifest.roles.analyst.timeout_seconds, 1200);
  const granted = Object.entries(manifest.roles)
    .filter(([, role]) => role.mcp_tools.includes('validate_output'))
    .map(([id]) => id)
    .sort();
  assert.deepEqual(granted, ['analyst', 'auditor', 'repair-proposer', 'strategist', 'triage-drafter']);
  for (const role of ['watcher', 'testability-judge', 'automation-api', 'automation-web']) {
    assert.ok(!manifest.roles[role].mcp_tools.includes('validate_output'), `${role} must not receive validate_output`);
  }
  const permissions = buildOpenCodePermissions(manifest.roles.strategist, undefined).permission as Record<string, unknown>;
  assert.equal(permissions['qa-bench_validate_output'], 'allow');
  assert.equal(permissions['qa-bench_*'], 'deny');
  assert.equal(permissions.bash, 'deny');

  const manifestSource = fs.readFileSync(path.join(ROOT, 'v2', 'roles.yaml'), 'utf8');
  assert.match(manifestSource, /opencode_timeout_seconds: 900/);
  assert.match(manifestSource, /timeout_seconds: 1200/);
});

test('the security footer stays four lines and the protected prompt lines keep their numbers', () => {
  const prompts = fs.readFileSync(path.join(ROOT, 'v2', 'prompts.ts'), 'utf8').split('\n');
  // Lines 11-14 are the footer; line 14 is still one physical line.
  assert.equal(prompts[10], 'const SECURITY_FOOTER = `Rules:');
  assert.match(prompts[13], /validate_output/);
  assert.ok(prompts.slice(10, 14).every((line) => line.length > 0));
  assert.ok(!prompts[14].startsWith('- '), 'the footer must stay four lines');
  // The strategist guidance is appended in place, never on a new line.
  assert.match(prompts[60], /20-25 inputs/);
  // Protected target-app lines keep their exact line numbers and read from the profile.
  assert.match(prompts[1], /Target-app facts are supplied by the target profile/);
  assert.match(prompts[6], /byte-for-byte identical to the pre-profile prompts/);
  assert.match(prompts[65], /profilePromptFacts\(profile\)\.tracker_statuses/);
  assert.match(prompts[103], /profilePromptFacts\(profile\)\.analyst_service_note/);
  assert.match(prompts[152], /profilePromptFacts\(profile\)\.api_helper_line/);
  assert.match(prompts[153], /profilePromptFacts\(profile\)\.web_locator_line/);
  assert.match(prompts[174], /profilePromptFacts\(profile\)\.spec_forbidden_line/);
});

// ------------------------------------------------------------------ validate_output

type StrategistFixture = {
  workspaceDir: string;
  gateContext: Record<string, unknown>;
};

function strategistFixture(root: string): StrategistFixture {
  const statements = [{ id: 'PRD §1.1', file: 'docs/prd.md', text: 'The cart shows the selected category.' }];
  const tickets = [
    { key: 'TM-1', type: 'story', status: 'ready for test', sprint: 'S1', summary: 'cart filter' },
    { key: 'TM-2', type: 'bug', status: 'done', sprint: 'S1', summary: 'old bug' },
  ];
  writeJson(path.join(root, 'inputs', 'statement-inventory.json'), { statements });
  writeJson(path.join(root, 'inputs', 'tracker', 'all-tickets.json'), { active_sprints: ['S1'], tickets });
  writeJson(path.join(root, 'work', 'strategy.json'), {
    groups: [
      {
        id: 'cart',
        area: 'cart',
        title: 'Cart',
        inputs: ['PRD §1.1', 'TM-1'],
        test_types: ['smoke', 'regression'],
        why: 'the cart filter is in scope',
      },
    ],
    excluded: [],
  });
  return {
    workspaceDir: root,
    gateContext: { statements, tickets, active_sprints: ['S1'] },
  };
}

function strategistJob(fixture: StrategistFixture, overrides: Partial<Parameters<typeof runValidateOutput>[0]> = {}) {
  return {
    jobId: 'strategist',
    role: 'strategist',
    allowedTools: ['validate_output'],
    workspaceDir: fixture.workspaceDir,
    outputPath: 'work/strategy.json',
    gateContext: fixture.gateContext,
    ...overrides,
  };
}

test('validate_output runs the exact strategist gate on the pinned file and reports its errors', async () => {
  const root = tmpRoot('v2-day14-validate-strategist-');
  try {
    const fixture = strategistFixture(root);
    const okResult = await runValidateOutput(strategistJob(fixture));
    assert.deepEqual(okResult, { ok: true, errors: [], warnings: [] });

    // A missing in-scope ticket is the strategy gate's error, not a second implementation.
    fs.writeFileSync(
      path.join(root, 'work', 'strategy.json'),
      `${JSON.stringify({
        groups: [{ id: 'cart', area: 'cart', title: 'Cart', inputs: ['PRD §1.1'], test_types: ['regression'], why: 'x' }],
        excluded: [],
      }, null, 2)}\n`,
    );
    const failed = await runValidateOutput(strategistJob(fixture));
    assert.equal(failed.ok, false);
    assert.ok(failed.errors.some((error) => error.includes('TM-1')), failed.errors.join('; '));
  } finally {
    cleanup(root);
  }
});

test('validate_output refuses a symlink, a traversal and an absolute output path without leaking content', async () => {
  const root = tmpRoot('v2-day14-validate-isolation-');
  const outside = tmpRoot('v2-day14-validate-outside-');
  try {
    const fixture = strategistFixture(root);
    const secret = 'SECRET-OUTSIDE-CONTENT-MARKER';
    const outsideFile = path.join(outside, 'strategy.json');
    fs.writeFileSync(outsideFile, `${JSON.stringify({ groups: [], excluded: [], secret })}\n`);
    const output = path.join(root, 'work', 'strategy.json');
    fs.rmSync(output, { force: true });
    fs.symlinkSync(outsideFile, output);

    for (const [label, outputPath] of [
      ['symlink', 'work/strategy.json'],
      ['traversal', '../outside/strategy.json'],
      ['absolute', outsideFile],
    ] as const) {
      const result = await runValidateOutput(strategistJob(fixture, { outputPath }));
      assert.equal(result.ok, false, label);
      assert.ok(result.errors.length > 0, label);
      assert.ok(!result.errors.join(' ').includes(secret), `${label} leaked outside content`);
      assert.ok(
        result.errors.some((error) => /regular|refused|outside|symlink/i.test(error)),
        `${label}: ${result.errors.join('; ')}`,
      );
    }
  } finally {
    cleanup(root);
    cleanup(outside);
  }
});

test('validate_output is read-only and fails closed without pinned gate context', async () => {
  const root = tmpRoot('v2-day14-validate-readonly-');
  try {
    const fixture = strategistFixture(root);
    const before = fs.readFileSync(path.join(root, 'work', 'strategy.json'), 'utf8');
    const beforeEntries = fs.readdirSync(path.join(root, 'work')).sort();
    const result = await runValidateOutput(strategistJob(fixture));
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(path.join(root, 'work', 'strategy.json'), 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path.join(root, 'work')).sort(), beforeEntries);

    const noContext = await runValidateOutput(strategistJob(fixture, { gateContext: {} }));
    assert.equal(noContext.ok, false);
    assert.ok(noContext.errors.some((error) => error.includes('pinned no strategist gate context')));
  } finally {
    cleanup(root);
  }
});

test('validate_output runs the analyst and triage gates on the synthetic workspace', async () => {
  const root = tmpRoot('v2-day14-validate-analysis-');
  try {
    createSyntheticAuditEvalWorkspace(root);
    const inventory = JSON.parse(fs.readFileSync(path.join(root, 'inputs', 'statement-inventory.json'), 'utf8'))
      .statements as Array<{ id: string }>;
    const cases = syntheticAreaCases('checkout');
    const groups = [
      {
        id: 'checkout',
        area: 'checkout',
        title: 'checkout statements',
        inputs: (cases.statement_parts ?? []).map((entry) => entry.statement_id),
        test_types: ['regression'],
        why: 'synthetic area group',
      },
    ];
    const analyst = await runValidateOutput({
      jobId: 'analyst:checkout',
      role: 'analyst',
      area: 'checkout',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/cases/checkout.json',
      gateContext: { groups, statements: inventory, ticket_keys: [], require_v2: true },
    });
    assert.deepEqual(analyst.errors, []);
    assert.equal(analyst.ok, true);

    const failing = syntheticAreaCases('checkout');
    failing.cases = failing.cases.map((entry) => ({ ...entry, can_fail_rationale: '' }));
    fs.writeFileSync(path.join(root, 'work', 'cases', 'checkout.json'), `${JSON.stringify(failing, null, 2)}\n`);
    const rejected = await runValidateOutput({
      jobId: 'analyst:checkout',
      role: 'analyst',
      area: 'checkout',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/cases/checkout.json',
      gateContext: { groups, statements: inventory, ticket_keys: [], require_v2: true },
    });
    assert.equal(rejected.ok, false);
    assert.ok(rejected.errors.some((error) => error.includes('can_fail_rationale')), rejected.errors.join('; '));

    // The synthetic triage output passes the same gate the engine runs.
    fs.writeFileSync(path.join(root, 'work', 'cases', 'checkout.json'), `${JSON.stringify(syntheticAreaCases('checkout'), null, 2)}\n`);
    const triageExpected = checkTriageGate(
      JSON.parse(fs.readFileSync(path.join(root, 'work', 'triage.json'), 'utf8')),
      [...SYNTHETIC_TRIAGE_EXECUTION.failingCaseIds],
      root,
      {
        currentExecutionId: SYNTHETIC_TRIAGE_EXECUTION.executionId,
        requireObservedQuote: true,
      },
    );
    assert.deepEqual(triageExpected.errors, []);
    const triage = await runValidateOutput({
      jobId: 'triage-drafter',
      role: 'triage-drafter',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/triage.json',
      gateContext: {
        failed_cases: [...SYNTHETIC_TRIAGE_EXECUTION.failingCaseIds],
        current_execution_id: SYNTHETIC_TRIAGE_EXECUTION.executionId,
        require_observed_quote: true,
      },
    });
    assert.equal(triage.ok, true);
    assert.deepEqual(triage.errors, []);
  } finally {
    cleanup(root);
  }
});

test('validate_output covers the repair-proposer schema and the grounded auditor gate', async () => {
  const root = tmpRoot('v2-day14-validate-repair-audit-');
  try {
    createSyntheticAuditEvalWorkspace(root);
    const repairPath = path.join(root, 'work', 'repair-proposals', 'cart.json');
    writeJson(repairPath, { schema_version: 1, run_id: 'run-1', area: 'cart', patches: [] });
    const repairOk = await runValidateOutput({
      jobId: 'repair-proposer:cart',
      role: 'repair-proposer',
      area: 'cart',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/repair-proposals/cart.json',
      gateContext: { triage: { findings: [], drafts: [] }, allowed_cases: [], cases: {} },
    });
    assert.equal(repairOk.ok, true, repairOk.errors.join('; '));

    writeJson(repairPath, { schema_version: 1, run_id: 'run-1', area: 'cart', patches: [{ patch_id: 'bad' }] });
    const repairBad = await runValidateOutput({
      jobId: 'repair-proposer:cart',
      role: 'repair-proposer',
      area: 'cart',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/repair-proposals/cart.json',
      gateContext: { triage: { findings: [], drafts: [] }, allowed_cases: [], cases: {} },
    });
    assert.equal(repairBad.ok, false);
    assert.ok(repairBad.errors.some((error) => error.includes('patches[0]')), repairBad.errors.join('; '));

    const auditPath = path.join(root, 'work', 'audit', 'checkout.json');
    writeJson(auditPath, {
      auditor_model: 'fake-auditor',
      verdict: 'agree',
      checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
      disagreements: [],
      summary: 'clean',
    });
    const auditOk = await runValidateOutput({
      jobId: 'auditor:checkout',
      role: 'auditor',
      area: 'checkout',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/audit/checkout.json',
      gateContext: { scope: 'area', area: 'checkout' },
    });
    assert.equal(auditOk.ok, true, auditOk.errors.join('; '));

    writeJson(auditPath, {
      auditor_model: 'fake-auditor',
      verdict: 'flag',
      checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
      disagreements: [{
        id: 'A-ungrounded',
        target_ref: 'case:checkout-001',
        category: 'coverage-gap',
        reason: 'a missing check',
        suggested_fix: 'add it',
        evidence_quote: 'this quote is not in the target',
      }],
      summary: 'flag',
    });
    const auditBad = await runValidateOutput({
      jobId: 'auditor:checkout',
      role: 'auditor',
      area: 'checkout',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/audit/checkout.json',
      gateContext: { scope: 'area', area: 'checkout' },
    });
    assert.equal(auditBad.ok, false);
    assert.ok(auditBad.errors.length > 0);
  } finally {
    cleanup(root);
  }
});

test('validate_output stops an out-of-scope repair before reading its spec and applies the one-proposal-per-case rule', async () => {
  const root = tmpRoot('v2-day14-validate-repair-scope-');
  try {
    createSyntheticAuditEvalWorkspace(root);
    const triage = JSON.parse(fs.readFileSync(path.join(root, 'work', 'triage.json'), 'utf8')) as Record<string, unknown>;
    const specLines = fs.readFileSync(path.join(root, 'e2e', 'web', 'checkout-005.spec.ts'), 'utf8').split('\n');
    const patch = (patchId: string, caseId: string, specFile: string, before: string) => ({
      patch_id: patchId,
      case_id: caseId,
      spec_file: specFile,
      triage_ref: caseId,
      kind: 'locator',
      provenance: { type: 'test-defect' },
      edits: [{ line_start: 9, line_end: 9, before, after: `${before} ` }],
      item_ids_before: [`${caseId}.1.a`],
      item_ids_after: [`${caseId}.1.a`],
      rationale: 'probe',
    });
    const validate = async (patches: unknown[], extra: Record<string, unknown> = {}) => {
      writeJson(path.join(root, 'work', 'repair-proposals', 'checkout.json'), { schema_version: 1, run_id: 'run-1', area: 'checkout', patches });
      return runValidateOutput({
        jobId: 'repair-proposer:checkout',
        role: 'repair-proposer',
        area: 'checkout',
        allowedTools: ['validate_output'],
        workspaceDir: root,
        outputPath: 'work/repair-proposals/checkout.json',
        gateContext: {
          triage,
          allowed_cases: ['checkout-005'],
          cases: { 'checkout-005': { spec_file: 'e2e/web/checkout-005.spec.ts', items: [], test_ids: [], text: '' } },
          watch: null,
          ...extra,
        },
      });
    };

    // A case no packet asked about, naming another area's spec: one scope
    // error, and no line-by-line answer that would describe that spec.
    const foreign = await validate([patch('fix-foreign', 'cart-001', 'e2e/web/cart-001.spec.ts', 'GUESSED LINE')]);
    assert.equal(foreign.ok, false);
    assert.deepEqual(foreign.errors, ['fix-foreign: no repair packet asked about cart-001 in this area']);

    // An allowed case pointed at a spec that is not its own.
    const wrongSpec = await validate([patch('fix-spec', 'checkout-005', 'e2e/web/checkout-001.spec.ts', 'GUESSED LINE')]);
    assert.deepEqual(wrongSpec.errors, [
      'fix-spec: spec_file e2e/web/checkout-001.spec.ts is not the spec of checkout-005 (e2e/web/checkout-005.spec.ts)',
    ]);

    // Its own spec is read and checked; a second patch for the same case is
    // stopped exactly as the engine's D3 check 5 stops it.
    const own = await validate([
      patch('fix-a', 'checkout-005', 'e2e/web/checkout-005.spec.ts', specLines[8]),
      patch('fix-b', 'checkout-005', 'e2e/web/checkout-005.spec.ts', specLines[8]),
    ]);
    assert.equal(own.ok, false);
    assert.ok(!own.errors.some((error) => error.startsWith('fix-a: one proposal per case')), own.errors.join('; '));
    assert.ok(own.errors.includes('fix-b: one proposal per case per run; a second failure of checkout-005 is a finding'), own.errors.join('; '));

    const earlier = await validate(
      [patch('fix-c', 'checkout-005', 'e2e/web/checkout-005.spec.ts', specLines[8])],
      { proposed_earlier: ['checkout-005'] },
    );
    assert.ok(earlier.errors.includes('fix-c: one proposal per case per run; a second failure of checkout-005 is a finding'), earlier.errors.join('; '));

    // Missing pinned scope fails closed instead of reading any spec.
    writeJson(path.join(root, 'work', 'repair-proposals', 'checkout.json'), {
      schema_version: 1, run_id: 'run-1', area: 'checkout', patches: [patch('fix-d', 'checkout-005', 'e2e/web/checkout-005.spec.ts', specLines[8])],
    });
    const noScope = await runValidateOutput({
      jobId: 'repair-proposer:checkout',
      role: 'repair-proposer',
      area: 'checkout',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/repair-proposals/checkout.json',
      gateContext: { triage },
    });
    assert.equal(noScope.ok, false);
    assert.match(noScope.errors[0], /pinned no repair-proposer gate context/);
  } finally {
    cleanup(root);
  }
});

// ------------------------------------------------------------------ validate_output scope and symlink parity

/**
 * Every path an fs call touches while `fn` runs (string paths only). When a
 * write matches `snapshotOn`, the folder tree around it (from its e2e/ root)
 * is listed right after the write, so a bulk copy (`cpSync` copies natively,
 * past these wrappers) still shows up.
 */
async function recordFsPaths<T>(
  fn: () => Promise<T>,
  snapshotOn: (target: string) => boolean = () => false,
): Promise<{ value: T; touched: string[]; written: string[]; snapshots: string[][] }> {
  const touched: string[] = [];
  const written: string[] = [];
  const snapshots: string[][] = [];
  const mutableFs = fs as unknown as Record<string, unknown>;
  const names = ['readFileSync', 'existsSync', 'statSync', 'lstatSync', 'realpathSync', 'readdirSync', 'copyFileSync', 'cpSync', 'openSync', 'writeFileSync'];
  const originals = new Map(names.map((name) => [name, mutableFs[name]]));
  for (const name of names) {
    const original = originals.get(name) as (...args: unknown[]) => unknown;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      for (const arg of args.slice(0, name === 'copyFileSync' || name === 'cpSync' ? 2 : 1)) {
        if (typeof arg === 'string') {
          touched.push(path.resolve(arg));
          if (name === 'writeFileSync' || name === 'copyFileSync' || name === 'cpSync') written.push(path.resolve(arg));
        }
      }
      const value = original.apply(this, args);
      const target = typeof args[0] === 'string' ? path.resolve(args[0]) : null;
      if (name === 'writeFileSync' && target && snapshotOn(target)) {
        const e2eRoot = target.slice(0, target.lastIndexOf(`${path.sep}e2e${path.sep}`) + `${path.sep}e2e`.length);
        const list = originals.get('readdirSync') as (dir: string, options: { recursive: true }) => string[];
        snapshots.push(list(e2eRoot, { recursive: true }).map((entry) => String(entry).split(path.sep).join('/')).sort());
      }
      return value;
    };
    if (name === 'realpathSync') Object.assign(wrapped, { native: (original as unknown as { native: unknown }).native });
    mutableFs[name] = wrapped;
  }
  try {
    return { value: await fn(), touched, written, snapshots };
  } finally {
    for (const [name, original] of originals) mutableFs[name] = original;
  }
}

function underRoot(root: string, target: string): boolean {
  const roots = [path.resolve(root), fs.realpathSync(root)];
  return roots.some((candidate) => target === candidate || target.startsWith(`${candidate}${path.sep}`));
}

test('triage-drafter validate_output refuses symlinked evidence and out-of-scope refs with no existence or line-count oracle', async () => {
  const root = tmpRoot('v2-day14-validate-triage-scope-');
  const outside = tmpRoot('v2-day14-validate-triage-outside-');
  try {
    createSyntheticAuditEvalWorkspace(root);
    const triagePath = path.join(root, 'work', 'triage.json');
    const triage = JSON.parse(fs.readFileSync(triagePath, 'utf8')) as { findings: unknown[]; drafts: unknown[] };
    const statementId = (JSON.parse(fs.readFileSync(path.join(root, 'inputs', 'statement-inventory.json'), 'utf8')) as { statements: Array<{ id: string }> }).statements[0].id;
    const draft = (refs: string[], quote: string) => ({
      id: 'd-1', kind: 'bug', title: 'refused payment changed the cart', failing_cases: ['checkout-004'], violated_sources: [statementId],
      expected_behavior: 'the cart is unchanged', observed_symptom: 'the subtotal changed', observed_quote: quote, evidence_refs: refs, body: 'b',
    });
    const validate = async (refs: string[], quote: string) => {
      writeJson(triagePath, { ...triage, drafts: [draft(refs, quote)] });
      return runValidateOutput({
        jobId: 'triage-drafter',
        role: 'triage-drafter',
        allowedTools: ['validate_output'],
        workspaceDir: root,
        outputPath: 'work/triage.json',
        gateContext: {
          failed_cases: [...SYNTHETIC_TRIAGE_EXECUTION.failingCaseIds],
          current_execution_id: SYNTHETIC_TRIAGE_EXECUTION.executionId,
          require_observed_quote: true,
        },
      });
    };

    // Baseline: the case's own packet grounds the quote.
    const grounded = await validate(['work/evidence/checkout-004.json'], 'Received: "0.00"');
    assert.deepEqual(grounded.errors, []);

    // A symlink under work/evidence/ (to a workspace file or a host file), or
    // a symlinked folder segment, is never read: not as a file, not as a quote.
    const marker = 'LINKED-ONLY-QUOTE-MARKER the cart was emptied';
    fs.writeFileSync(path.join(outside, 'host.json'), JSON.stringify({ note: marker }));
    writeJson(path.join(root, 'work', 'cases', 'linked-target.json'), { note: marker });
    fs.symlinkSync(path.join(outside, 'host.json'), path.join(root, 'work', 'evidence', 'checkout-004.host.json'));
    fs.symlinkSync(path.join(root, 'work', 'cases', 'linked-target.json'), path.join(root, 'work', 'evidence', 'checkout-004.inside.json'));
    fs.symlinkSync(path.join(root, 'work', 'cases'), path.join(root, 'work', 'evidence', 'linked-dir'));
    for (const ref of ['work/evidence/checkout-004.host.json', 'work/evidence/checkout-004.inside.json', 'work/evidence/linked-dir/linked-target.json']) {
      const result = await validate(['work/evidence/checkout-004.json', ref], marker);
      assert.equal(result.ok, false, ref);
      assert.ok(result.errors.includes(`draft d-1 references non-existent evidence file: ${ref}`), `${ref}: ${result.errors.join('; ')}`);
      assert.ok(result.errors.some((error) => error.includes('observed_quote not found')), `${ref}: ${result.errors.join('; ')}`);
    }

    // Outside triage-drafter's reads, a reference gets one answer decided by
    // its spelling: an existing spec, a missing one and a line past the end
    // are indistinguishable, and so are other workspace areas.
    write(path.join(root, 'be', 'secret.ts'), 'export const BACKEND_ONLY = 1;\n');
    const outOfScope = [
      'e2e/web/checkout-004.spec.ts:1',
      'e2e/web/checkout-004.spec.ts:99999',
      'e2e/web/nonexistent-001.spec.ts:1',
      'e2e/web/foo.spec.ts:1',
      'be/secret.ts:1',
      'results/runs.jsonl',
      'inputs/docs/prd.md:1',
    ];
    const shapes = new Set<string>();
    for (const ref of outOfScope) {
      const result = await validate(['work/evidence/checkout-004.json', ref], 'Received: "0.00"');
      assert.equal(result.ok, false, ref);
      assert.equal(result.errors.length, 1, `${ref}: ${result.errors.join('; ')}`);
      assert.ok(result.errors[0].includes("not a case id, a check item id or a file in triage-drafter's reads"), result.errors[0]);
      shapes.add(result.errors[0].replace(ref, '<ref>'));
    }
    assert.equal(shapes.size, 1, [...shapes].join('\n'));
  } finally {
    cleanup(root);
    cleanup(outside);
  }
});

test('repair-proposer validate_output never copies or probes another area\'s spec or helper, and refuses a new import of one', async () => {
  const root = tmpRoot('v2-day14-validate-repair-imports-');
  try {
    createSyntheticAuditEvalWorkspace(root);
    write(path.join(root, 'e2e', 'web', 'cart-helper.ts'), 'export const CART_HELPER_ONLY = 1;\n');
    const triage = JSON.parse(fs.readFileSync(path.join(root, 'work', 'triage.json'), 'utf8')) as Record<string, unknown>;
    const specLines = fs.readFileSync(path.join(root, 'e2e', 'web', 'checkout-005.spec.ts'), 'utf8').split('\n');
    assert.equal(specLines[6], '', 'line 7 is the blank line after the imports');
    const validate = async (added: string) => {
      writeJson(path.join(root, 'work', 'repair-proposals', 'checkout.json'), {
        schema_version: 1, run_id: 'run-1', area: 'checkout',
        patches: [{
          patch_id: 'fix-import', case_id: 'checkout-005', spec_file: 'e2e/web/checkout-005.spec.ts', triage_ref: 'checkout-005',
          kind: 'wait', provenance: { type: 'test-defect' },
          edits: [{ line_start: 7, line_end: 7, before: specLines[6], after: added }],
          item_ids_before: ['checkout-005.1.a', 'checkout-005.1.b'], item_ids_after: ['checkout-005.1.a', 'checkout-005.1.b'],
          rationale: 'probe',
        }],
      });
      const analysisCopy = (target: string): boolean => target.endsWith(`${path.sep}e2e${path.sep}web${path.sep}checkout-005.spec.ts`) && !underRoot(root, target);
      return recordFsPaths(() => runValidateOutput({
        jobId: 'repair-proposer:checkout',
        role: 'repair-proposer',
        area: 'checkout',
        allowedTools: ['validate_output'],
        workspaceDir: root,
        outputPath: 'work/repair-proposals/checkout.json',
        gateContext: {
          triage,
          allowed_cases: ['checkout-005'],
          cases: { 'checkout-005': { spec_file: 'e2e/web/checkout-005.spec.ts', items: [], test_ids: [], text: '' } },
          watch: null,
        },
      }), analysisCopy);
    };
    const foreign = (target: string): boolean => /(?:^|\/)e2e\/web\/(?:cart-\d{3}\.spec\.ts|cart-helper\.ts)$/.test(target.split(path.sep).join('/'));

    for (const [added, specifier] of [
      ["import './cart-001.spec.ts';", './cart-001.spec.ts'],
      ["import { CART_HELPER_ONLY } from './cart-helper';", './cart-helper'],
    ] as const) {
      const { value: result, touched, written, snapshots } = await validate(added);
      assert.equal(result.ok, false, added);
      assert.ok(
        result.errors.includes(`fix-import: the patch adds an import of ${specifier}, which is neither a helper the original spec already loads nor the protected web harness`),
        `${added}: ${result.errors.join('; ')}`,
      );
      // The analysis copy ran (the patched spec was written to a temp folder)
      // and held only the spec, its harness and the lint configuration ...
      assert.ok(snapshots.length >= 2, `the original and the patched spec are analyzed in throwaway copies (${snapshots.length})`);
      for (const listing of snapshots) {
        assert.deepEqual(listing.filter((entry) => !['web', 'e2e.config.json', 'smoke-allowlist.json'].includes(entry)), ['web/checkout-005.spec.ts', 'web/support.ts']);
      }
      // ... but no foreign spec or helper was copied anywhere, and the workspace's were never opened or probed.
      assert.deepEqual(written.filter(foreign), [], `${added}: a foreign file was copied`);
      assert.deepEqual(touched.filter((target) => underRoot(root, target) && foreign(target)), [], `${added}: a foreign workspace file was probed`);
      assert.ok(!result.errors.join(' ').includes('CART_HELPER_ONLY = 1'), 'no foreign content leaks into the errors');
    }

    // The same answer whether the foreign file exists or not.
    const { value: missing } = await validate("import './cart-999.spec.ts';");
    assert.ok(missing.errors.includes('fix-import: the patch adds an import of ./cart-999.spec.ts, which is neither a helper the original spec already loads nor the protected web harness'), missing.errors.join('; '));
    // The protected harness stays importable.
    const { value: harness } = await validate("import { apiSignIn } from './support.ts';");
    assert.ok(!harness.errors.some((error) => error.includes('adds an import')), harness.errors.join('; '));
  } finally {
    cleanup(root);
  }
});

test('auditor area validate_output gives existing and nonexistent foreign case ids the same answer and never reads other areas\' cases', async () => {
  const root = tmpRoot('v2-day14-validate-audit-foreign-');
  try {
    createSyntheticAuditEvalWorkspace(root);
    const auditPath = path.join(root, 'work', 'audit', 'checkout.json');
    const validate = async (targetRef: string) => {
      writeJson(auditPath, {
        auditor_model: 'fake-auditor',
        verdict: 'flag',
        checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
        disagreements: [{ id: 'A-1', severity: 'low', category: 'coverage-gap', target_ref: targetRef, reason: 'r', suggested_fix: 'f', evidence_quote: 'a quote with enough words' }],
        summary: 'flag',
      });
      return recordFsPaths(() => runValidateOutput({
        jobId: 'auditor:checkout',
        role: 'auditor',
        area: 'checkout',
        allowedTools: ['validate_output'],
        workspaceDir: root,
        outputPath: 'work/audit/checkout.json',
        gateContext: { scope: 'area', area: 'checkout' },
      }));
    };
    assert.ok(fs.existsSync(path.join(root, 'work', 'cases', 'cart.json')), 'cart-001 exists in another area');
    for (const [existing, missing] of [['case:cart-001', 'case:cart-999'], ['item:cart-001.1.a', 'item:cart-999.1.a']]) {
      const { value: real, touched } = await validate(existing);
      const { value: fake } = await validate(missing);
      assert.deepEqual(real.errors, [`auditor disagreement A-1: target_ref ${existing} is outside area checkout`]);
      assert.deepEqual(fake.errors, [`auditor disagreement A-1: target_ref ${missing} is outside area checkout`]);
      assert.deepEqual(
        touched.filter((target) => underRoot(root, target) && /work\/(?:cases\/cart\.json|triage\.json)$/.test(target.split(path.sep).join('/'))),
        [],
        'an area shard reads only its own cases',
      );
    }
    // An own-area id that does not exist still says so.
    const { value: ownMissing } = await validate('case:checkout-999');
    assert.deepEqual(ownMissing.errors, ['auditor disagreement A-1: target_ref case:checkout-999 does not resolve to a case in work/cases/']);
  } finally {
    cleanup(root);
  }
});

async function brokerCall(
  base: string,
  token: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

test('the broker lists and serves validate_output only to its granted role and rejects agent-supplied paths', async () => {
  const root = tmpRoot('v2-day14-validate-broker-');
  const broker = new ExecutionBroker();
  try {
    const fixture = strategistFixture(root);
    const base = `http://127.0.0.1:${(await broker.listen()).port}`;
    const token = broker.registerJobToken({
      jobId: 'job-strategist',
      role: 'strategist',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/strategy.json',
      gateContext: fixture.gateContext,
    });
    const listed = await brokerCall(base, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = ((listed.json.result as { tools?: Array<{ name: string }> }).tools ?? []).map((tool) => tool.name);
    assert.deepEqual(tools, ['validate_output']);

    const okCall = await brokerCall(base, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'validate_output', arguments: {} },
    });
    const okResult = okCall.json.result as { structuredContent?: { ok?: boolean; errors?: string[] } };
    assert.equal(okResult.structuredContent?.ok, true, JSON.stringify(okCall.json));

    const pathArgument = await brokerCall(base, token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'validate_output', arguments: { path: '/etc/passwd' } },
    });
    assert.ok(String((pathArgument.json.error as { message?: string })?.message ?? '').includes('unknown argument'));

    const watcherToken = broker.registerJobToken({
      jobId: 'job-watcher',
      role: 'watcher',
      allowedTools: ['validate_output'],
      workspaceDir: root,
      outputPath: 'work/watch.json',
    });
    const forbidden = await brokerCall(base, watcherToken, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'validate_output', arguments: {} },
    });
    assert.equal(forbidden.status, 403);
  } finally {
    await broker.close();
    cleanup(root);
  }
});

// ------------------------------------------------------------------ held-out sampler

type HeldOutFixture = { areas: Record<string, number> };

function heldOutWorkspace(root: string, areas: Record<string, number>): HeldOutFixture {
  const statements = Object.keys(areas).flatMap((area) =>
    Array.from({ length: areas[area] }, (_, index) => ({
      id: `${area.toUpperCase()}-${index + 1}`,
      file: `docs/${area}.md`,
      text: `${area} statement ${index + 1}: the cart row is visible`,
    })),
  );
  writeJson(path.join(root, 'inputs', 'statement-inventory.json'), { statements });
  for (const [area, count] of Object.entries(areas)) {
    const cases = Array.from({ length: Math.ceil(count / 2) }, (_, caseIndex) => {
      const items = [];
      for (let index = 0; index < 2; index += 1) {
        const globalIndex = caseIndex * 2 + index;
        if (globalIndex >= count) break;
        items.push({
          id: `${area}-${String(caseIndex + 1).padStart(3, '0')}.1.${String.fromCharCode(97 + index)}`,
          kind: 'expectation',
          text: `${area} item ${globalIndex + 1}`,
          source: `${area.toUpperCase()}-${globalIndex + 1}`,
        });
      }
      return {
        id: `${area}-${String(caseIndex + 1).padStart(3, '0')}`,
        title: `${area} case ${caseIndex + 1}`,
        type: 'web',
        suite: 'regression',
        group: area,
        tickets: [],
        status: 'ready',
        covers_rules: [],
        can_fail_rationale: 'a changed filter would fail',
        steps: [{ kind: 'check', action: 'open', expected: 'visible', sources: [`${area.toUpperCase()}-1`], items }],
      };
    });
    writeJson(path.join(root, 'work', 'cases', `${area}.json`), { schema_version: 2, area, statement_parts: [], rules: [], cases, clarifications: [] });
  }
  return { areas };
}

test('the held-out sampler applies the section 6.2 allocation rule and stays deterministic', () => {
  const root = tmpRoot('v2-day14-heldout-');
  try {
    heldOutWorkspace(root, { alpha: 5, beta: 10, gamma: 40 });
    const sample = sampleHeldOutItems(root, { sampleSize: 10, seed: 'seed-a', runId: 'run-1' });
    assert.equal(sample.sample_size, 10);
    assert.equal(sample.requested_size, 10);
    assert.deepEqual(sample.strata, [
      { area: 'alpha', population: 5, sampled: 1 },
      { area: 'beta', population: 10, sampled: 2 },
      { area: 'gamma', population: 40, sampled: 7 },
    ]);
    assert.deepEqual(
      sample.items.map((entry) => entry.item.id),
      [...sample.items].map((entry) => entry.item.id).sort(),
      'fixed order by area, case id, item id',
    );
    for (const entry of sample.items) {
      assert.equal(entry.run_id, 'run-1');
      assert.equal(entry.sources.length, 1);
      assert.equal(entry.sources[0].statement_id, entry.item.source);
      assert.match(entry.sources[0].text, /cart row is visible/);
    }

    const again = sampleHeldOutItems(root, { sampleSize: 10, seed: 'seed-a', runId: 'run-1' });
    assert.deepEqual(again.items.map((entry) => entry.item.id), sample.items.map((entry) => entry.item.id));
    const otherSeed = sampleHeldOutItems(root, { sampleSize: 10, seed: 'seed-b', runId: 'run-1' });
    assert.notDeepEqual(otherSeed.items.map((entry) => entry.item.id), sample.items.map((entry) => entry.item.id));

    const census = sampleHeldOutItems(root, { sampleSize: DEFAULT_HELDOUT_JUDGE_SAMPLE_SIZE, seed: 'seed-a', runId: 'run-1' });
    assert.equal(census.sample_size, 55);
    assert.equal(census.items.length, 55);
    assert.ok(census.warnings.some((warning) => warning.includes('using all 55')));
  } finally {
    cleanup(root);
  }
});

test('the held-out sampler uses the calibration allocation rule, including ties and more areas than slots', () => {
  const root = tmpRoot('v2-day14-heldout-rule-');
  try {
    // alpha 6, beta 2, gamma 2, delta 2: S=5 leaves one remainder slot after
    // one per area; alpha wins it on remainder, and the same function decides
    // the calibration strata.
    heldOutWorkspace(root, { alpha: 6, beta: 2, delta: 2, gamma: 2 });
    const sample = sampleHeldOutItems(root, { sampleSize: 5, seed: 'seed-a', runId: 'run-1' });
    const areas = sample.strata.map((stratum) => stratum.area);
    assert.deepEqual(areas, ['alpha', 'beta', 'delta', 'gamma'], 'strata are alphabetical');
    assert.deepEqual(sample.strata.map((stratum) => stratum.sampled), allocateQuotas([6, 2, 2, 2], 5));
    assert.deepEqual(sample.strata.map((stratum) => stratum.sampled), [2, 1, 1, 1]);

    // Fewer slots than areas: the largest areas get one slot each, ties to
    // the alphabetically first, and a warning names the uncovered areas.
    const tight = sampleHeldOutItems(root, { sampleSize: 2, seed: 'seed-a', runId: 'run-1' });
    assert.deepEqual(tight.strata.map((stratum) => stratum.sampled), [1, 1, 0, 0]);
    assert.equal(tight.sample_size, 2);
    assert.ok(tight.warnings.some((warning) => warning.includes('2 areas have no sample slot')));

    // The per-area draw depends on the run id as well as the seed.
    const a = sampleHeldOutItems(root, { sampleSize: 5, seed: 'seed-a', runId: 'run-1' }).items.map((entry) => entry.item.id);
    const runs = ['run-2', 'run-3', 'run-4', 'run-5'].map((runId) =>
      sampleHeldOutItems(root, { sampleSize: 5, seed: 'seed-a', runId }).items.map((entry) => entry.item.id));
    assert.ok(runs.some((ids) => JSON.stringify(ids) !== JSON.stringify(a)), 'a different run id reshuffles the areas');
  } finally {
    cleanup(root);
  }
});

test('the held-out sampler fails closed on an invalid workspace', () => {
  assert.throws(() => sampleHeldOutItems(path.join(os.tmpdir(), 'v2-missing-heldout-workspace')), /does not exist/);
});

// ------------------------------------------------------------------ live judge caller

function judgeRequest(overrides: Partial<JudgeRequest> = {}): JudgeRequest {
  return {
    task: 'analyst-faithfulness',
    model: 'anthropic/claude-sonnet-5-5',
    judge_family: 'anthropic',
    temperature: 0,
    response_format: 'json',
    system: 'system',
    prompt: 'grade this',
    rubric_version: JUDGE_RUBRIC_VERSION,
    rubric_step_ids: ['read-source'],
    item_id: 'checkout-001.1.a',
    ...overrides,
  };
}

type FakeAnthropicResponse = {
  content: Array<{ type: string; text: string }>;
  input_tokens: number;
  output_tokens: number;
  stop_reason?: string;
  stop_details?: Record<string, unknown> | null;
};

function fakeAnthropicFetch(
  responses: FakeAnthropicResponse[] | ((body: Record<string, unknown>) => FakeAnthropicResponse),
): { fetchFn: typeof fetch; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let index = 0;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const response = typeof responses === 'function'
      ? responses(JSON.parse(String(init?.body)) as Record<string, unknown>)
      : responses[Math.min(index, responses.length - 1)];
    index += 1;
    return new Response(
      JSON.stringify({
        content: response.content,
        stop_reason: response.stop_reason ?? 'end_turn',
        stop_details: response.stop_details ?? null,
        usage: { input_tokens: response.input_tokens, output_tokens: response.output_tokens },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  return { fetchFn, calls };
}

/** A valid, fully passed analyst verdict that cites the item's own source. */
function supportedVerdictFetch(): ReturnType<typeof fakeAnthropicFetch> {
  return fakeAnthropicFetch((body) => {
    const prompt = String((body.messages as Array<{ content: string }>)[0].content).split('\n');
    const input = JSON.parse(prompt[prompt.findIndex((line) => line.startsWith('INPUT (')) + 1]) as {
      cited_sources: Array<{ statement_id: string }>;
    };
    const steps = ['read-source', 'read-check', 'match-scope', 'match-modality', 'decide-verdict', 'report-score']
      .map((step) => ({ step, passed: true, note: 'ok' }));
    const verdict = {
      verdict: 'supported',
      score: 1,
      rubric_steps: steps,
      rationale: 'the cited statement entails the check item',
      cited_source_ids: [input.cited_sources[0].statement_id],
    };
    return { content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`` }], input_tokens: 1000, output_tokens: 200 };
  });
}

test('the live judge caller refuses the unsendable temperature 0 before any request instead of hiding the deviation', () => {
  const root = tmpRoot('v2-day14-judge-temperature-');
  try {
    const { fetchFn, calls } = fakeAnthropicFetch([
      { content: [{ type: 'text', text: 'never' }], input_tokens: 1, output_tokens: 1 },
    ]);
    // Every pinned Anthropic judge model answers HTTP 400 to a non-default temperature.
    for (const model of Object.keys(JUDGE_MODEL_PRICING_USD_PER_MILLION)) {
      assert.throws(
        () => createAnthropicJudgeCaller({ apiKey: 'test-key', model: `anthropic/${model}`, spendLogPath: path.join(root, 'spend.jsonl'), fetchFn }),
        /rejects a non-default temperature.*--omit-temperature/,
        model,
      );
    }
    assert.equal(calls.length, 0);
    assert.ok(!fs.existsSync(path.join(root, 'spend.jsonl')));
  } finally {
    cleanup(root);
  }
});

test('the live judge caller sends the bare model id and pinned shape, and logs cost, tokens and the temperature actually sent', async () => {
  const root = tmpRoot('v2-day14-judge-caller-');
  try {
    const spendLog = path.join(root, 'spend.jsonl');
    const { fetchFn, calls } = fakeAnthropicFetch([
      { content: [{ type: 'text', text: '```json\n{"verdict":"supported"}\n```' }], input_tokens: 1000, output_tokens: 500 },
    ]);
    const caller = createAnthropicJudgeCaller({
      apiKey: 'test-key',
      spendLogPath: spendLog,
      fetchFn,
      usdCap: 6,
      omitTemperature: true,
      now: () => new Date('2026-12-10T00:00:00.000Z'),
    });
    assert.equal(caller.model, 'anthropic/claude-sonnet-5-5', 'the protocol id is still the calibrated judge id');
    const answer = await caller.call(judgeRequest());
    assert.equal(answer, '{"verdict":"supported"}', 'one fence around the whole answer is stripped');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, ['https:', '', 'api.anthropic.com', 'v1', 'messages'].join('/'));
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers['x-api-key'], 'test-key');
    assert.equal(headers['anthropic-version'], '2023-06-01');
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    // The Messages API knows only the bare id; `anthropic/` is OpenCode routing.
    assert.equal(body.model, 'claude-sonnet-5-5');
    assert.ok(!('temperature' in body));
    assert.deepEqual(body.thinking, { type: 'between_tools' });
    assert.ok(!('fallbacks' in body), 'no fallback model may answer for the calibrated judge');
    assert.equal(body.max_tokens, DEFAULT_JUDGE_MAX_TOKENS);
    assert.equal(body.system, 'system');
    assert.deepEqual(body.messages, [{ role: 'user', content: 'grade this' }]);

    const entries = readJudgeSpendLog(spendLog);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0], {
      ts: '2026-12-10T00:00:00.000Z',
      model: 'anthropic/claude-sonnet-5-5',
      task: 'analyst-faithfulness',
      item_id: 'checkout-001.1.a',
      input_tokens: 1000,
      output_tokens: 500,
      cost_usd: 0.007,
      cumulative_usd: 0.007,
      temperature_sent: null,
    });
    // Pinned list prices: Sonnet 5.5 $2/$10, Opus 5.5 $4/$20, Haiku 5.5 $0.10/$0.50 per million tokens.
    assert.equal(estimateJudgeCallUsd('anthropic/claude-sonnet-5-5', 1000, 500), 0.007);
    assert.deepEqual({ ...pricingForJudgeModel('claude-opus-5-5') }, { input: 4, output: 20 });
    assert.deepEqual({ ...pricingForJudgeModel('claude-haiku-5-5') }, { input: 0.1, output: 0.5 });
    assert.equal(anthropicApiModelId('anthropic/claude-sonnet-5-5'), 'claude-sonnet-5-5');
    assert.equal(anthropicApiModelId('claude-opus-5-5'), 'claude-opus-5-5');

    const opus = fakeAnthropicFetch([{ content: [{ type: 'text', text: '{}' }], input_tokens: 1, output_tokens: 1 }]);
    await createAnthropicJudgeCaller({
      apiKey: 'test-key',
      model: 'anthropic/claude-opus-5-5',
      spendLogPath: path.join(root, 'opus.jsonl'),
      fetchFn: opus.fetchFn,
      omitTemperature: true,
    }).call(judgeRequest({ model: 'anthropic/claude-opus-5-5' }));
    const opusBody = JSON.parse(String(opus.calls[0].init.body)) as Record<string, unknown>;
    assert.equal(opusBody.model, 'claude-opus-5-5');
    assert.ok(!('thinking' in opusBody), 'Opus 5.5 cannot turn thinking off');
    assert.deepEqual(opusBody.output_config, { effort: 'low' });

    assert.equal(stripJsonFence('{"a":1}'), '{"a":1}');
    assert.equal(stripJsonFence('```\n{"a":1}\n```'), '{"a":1}');
    assert.equal(stripJsonFence('note ```json\n{"a":1}\n```'), 'note ```json\n{"a":1}\n```', 'prose around a fence is not repaired');
  } finally {
    cleanup(root);
  }
});

test('the live judge caller logs a refused, truncated or empty answer before it fails', async () => {
  const root = tmpRoot('v2-day14-judge-stop-');
  try {
    const spendLog = path.join(root, 'spend.jsonl');
    const { fetchFn, calls } = fakeAnthropicFetch([
      { content: [], input_tokens: 400, output_tokens: 0, stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } },
      { content: [{ type: 'text', text: '{"verdict":' }], input_tokens: 400, output_tokens: 1024, stop_reason: 'max_tokens' },
      { content: [], input_tokens: 400, output_tokens: 3 },
    ]);
    const caller = createAnthropicJudgeCaller({ apiKey: 'test-key', spendLogPath: spendLog, fetchFn, omitTemperature: true });
    await assert.rejects(async () => { await caller.call(judgeRequest()); }, /refusal, category cyber/);
    await assert.rejects(async () => { await caller.call(judgeRequest()); }, /max_tokens 1024/);
    await assert.rejects(async () => { await caller.call(judgeRequest()); }, /no text content/);
    assert.equal(calls.length, 3);
    const entries = readJudgeSpendLog(spendLog);
    assert.deepEqual(entries.map((entry) => entry.output_tokens), [0, 1024, 3], 'every billed call reaches the spend log');
    assert.equal(entries[1].cost_usd, 0.01104);
  } finally {
    cleanup(root);
  }
});

test('the live judge caller enforces the hard cash cap before fetch and refuses malformed or linked logs', async () => {
  const root = tmpRoot('v2-day14-judge-cap-');
  const outside = tmpRoot('v2-day14-judge-link-');
  try {
    const spendLog = path.join(root, 'spend.jsonl');
    fs.writeFileSync(spendLog, `${JSON.stringify({ cost_usd: 0.04 })}\n`);
    const { fetchFn, calls } = fakeAnthropicFetch([
      { content: [{ type: 'text', text: 'never' }], input_tokens: 1, output_tokens: 1 },
    ]);
    const caller = createAnthropicJudgeCaller({ apiKey: 'test-key', spendLogPath: spendLog, fetchFn, usdCap: 0.05, omitTemperature: true });
    await assert.rejects(async () => {
      await caller.call(judgeRequest());
    }, (error: unknown) => {
      assert.ok(error instanceof JudgeBudgetExceededError);
      assert.equal(error.code, 'judge_budget_exceeded');
      assert.equal(error.spentUsd, 0.04);
      assert.equal(error.estimateUsd, 0.04);
      return true;
    });
    assert.equal(calls.length, 0, 'no fetch after the cap is reached');

    // The minimum reserve is applied even with an empty log.
    const emptyLog = path.join(root, 'empty.jsonl');
    const tiny = createAnthropicJudgeCaller({ apiKey: 'test-key', spendLogPath: emptyLog, fetchFn, usdCap: MINIMUM_JUDGE_CALL_ESTIMATE_USD / 2, omitTemperature: true });
    await assert.rejects(async () => {
      await tiny.call(judgeRequest());
    }, JudgeBudgetExceededError);
    assert.equal(calls.length, 0);
    assert.equal(DEFAULT_JUDGE_SERIES_USD_CAP, 6);

    const malformed = path.join(root, 'malformed.jsonl');
    fs.writeFileSync(malformed, 'not json\n');
    assert.throws(() => readJudgeSpendLog(malformed), /malformed/);

    const target = path.join(outside, 'target.jsonl');
    fs.writeFileSync(target, '');
    const link = path.join(root, 'link.jsonl');
    fs.symlinkSync(target, link);
    assert.throws(() => readJudgeSpendLog(link), /symlink/);
  } finally {
    cleanup(root);
    cleanup(outside);
  }
});

test('the live judge caller supports an omitted temperature and never reads OpenCode state', async () => {
  const root = tmpRoot('v2-day14-judge-omit-');
  try {
    const { fetchFn, calls } = fakeAnthropicFetch([
      { content: [{ type: 'text', text: 'ok' }], input_tokens: 10, output_tokens: 2 },
    ]);
    const caller = createAnthropicJudgeCaller({
      apiKey: 'test-key',
      spendLogPath: path.join(root, 'spend.jsonl'),
      fetchFn,
      omitTemperature: true,
    });
    await caller.call(judgeRequest());
    const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
    assert.ok(!('temperature' in body));
    const entries = readJudgeSpendLog(path.join(root, 'spend.jsonl'));
    assert.equal(entries[0].temperature_sent, null);

    const source = fs.readFileSync(path.join(ROOT, 'v2', 'evals', 'live-judge.ts'), 'utf8');
    assert.doesNotMatch(source, /opencode\.db/);
    assert.match(source, /process\.env\.ANTHROPIC_API_KEY/);
  } finally {
    cleanup(root);
  }
});

test('an external live caller is refused by the judge approval gate before any fetch', async () => {
  const root = tmpRoot('v2-day14-judge-approval-');
  try {
    const { fetchFn, calls } = fakeAnthropicFetch([
      { content: [{ type: 'text', text: 'ok' }], input_tokens: 1, output_tokens: 1 },
    ]);
    const caller = createAnthropicJudgeCaller({ apiKey: 'test-key', spendLogPath: path.join(root, 'spend.jsonl'), fetchFn, omitTemperature: true });
    assert.equal(caller.external, true);
    await assert.rejects(
      () =>
        judgeAnalystFaithfulness(
          {
            case_id: 'checkout-001',
            item: { id: 'checkout-001.1.a', kind: 'expectation', text: 'two rows are visible', source: 'PRD §1.1' },
            sources: [{ statement_id: 'PRD §1.1', text: 'two rows are visible' }],
          },
          { caller, producerFamily: 'deepseek' },
        ),
      /#179|approved/i,
    );
    assert.equal(calls.length, 0);
    assert.ok(!fs.existsSync(path.join(root, 'spend.jsonl')));
  } finally {
    cleanup(root);
  }
});

test('the live judge caller refuses to run without an API key', async () => {
  const root = tmpRoot('v2-day14-judge-key-');
  const previous = process.env.ANTHROPIC_API_KEY;
  try {
    delete process.env.ANTHROPIC_API_KEY;
    const { fetchFn, calls } = fakeAnthropicFetch([
      { content: [{ type: 'text', text: 'ok' }], input_tokens: 1, output_tokens: 1 },
    ]);
    const caller = createAnthropicJudgeCaller({ spendLogPath: path.join(root, 'spend.jsonl'), fetchFn, omitTemperature: true });
    await assert.rejects(async () => {
      await caller.call(judgeRequest());
    }, /ANTHROPIC_API_KEY/);
    assert.equal(calls.length, 0);
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
    cleanup(root);
  }
});

test('the live judge CLI plans a sample with --dry-run, refuses unapproved live calls, and refuses in-repo output', () => {
  const root = tmpRoot('v2-day14-judge-cli-');
  try {
    const keyFile = path.join(root, 'key.json');
    const items: CalibrationItem[] = Array.from({ length: 4 }, (_, index) => ({
      item_id: `item-${index + 1}`,
      area: index < 2 ? 'alpha' : 'beta',
      expected_label: index % 2 === 0 ? 'supported' : 'unsupported',
      source_text: 'the cart row is visible',
      item_text: `item ${index + 1}`,
    }));
    fs.writeFileSync(keyFile, `${JSON.stringify(items, null, 2)}\n`);
    const out = path.join(root, 'labels.json');
    const spendLog = path.join(root, 'spend.jsonl');
    const dry = runNode('v2/evals/live-judge.ts', [
      '--mode', 'calibrate', '--key', keyFile, '--out', out, '--spend-log', spendLog, '--sample-size', '4', '--dry-run',
    ]);
    assert.equal(dry.status, 0, dry.stderr);
    const plan = JSON.parse(dry.stdout) as { dry_run?: boolean; sample_size?: number };
    assert.equal(plan.dry_run, true);
    assert.equal(plan.sample_size, 4);
    assert.ok(!fs.existsSync(out));

    const unapproved = runNode('v2/evals/live-judge.ts', [
      '--mode', 'calibrate', '--key', keyFile, '--out', out, '--spend-log', spendLog,
    ]);
    assert.equal(unapproved.status, 1);
    assert.match(unapproved.stderr, /approved-external-provider/);
    assert.ok(!fs.existsSync(spendLog));

    // Approved, outside the repository, but the pinned judge cannot take
    // temperature 0: the run stops before any request and spends nothing.
    const noDeviation = runNode('v2/evals/live-judge.ts', [
      '--mode', 'calibrate', '--key', keyFile, '--out', out, '--spend-log', spendLog, '--sample-size', '4',
      '--approved-external-provider',
    ]);
    assert.equal(noDeviation.status, 1);
    assert.match(noDeviation.stderr, /rejects a non-default temperature.*--omit-temperature/);
    assert.ok(!fs.existsSync(spendLog));
    assert.ok(!fs.existsSync(out));
    const planWarnings = (JSON.parse(dry.stdout) as { warnings?: string[]; temperature_sent?: number | null });
    assert.equal(planWarnings.temperature_sent, 0);
    assert.ok(planWarnings.warnings?.some((warning) => warning.includes('--omit-temperature')));
    const omitPlan = runNode('v2/evals/live-judge.ts', [
      '--mode', 'calibrate', '--key', keyFile, '--out', out, '--spend-log', spendLog, '--sample-size', '4', '--dry-run', '--omit-temperature',
    ]);
    assert.equal(omitPlan.status, 0, omitPlan.stderr);
    const omitted = JSON.parse(omitPlan.stdout) as { warnings?: string[]; temperature_sent?: number | null };
    assert.equal(omitted.temperature_sent, null);
    assert.deepEqual(omitted.warnings, []);

    const inRepo = path.join(ROOT, 'v2', 'should-never-be-written.json');
    const refused = runNode('v2/evals/live-judge.ts', [
      '--mode', 'calibrate', '--key', keyFile, '--out', inRepo, '--spend-log', spendLog,
      '--approved-external-provider',
    ]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /outside the repository/);
    assert.ok(!fs.existsSync(inRepo));

    const heldoutRoot = path.join(root, 'heldout-ws');
    fs.mkdirSync(heldoutRoot);
    heldOutWorkspace(heldoutRoot, { alpha: 4, beta: 4 });
    const heldout = runNode('v2/evals/live-judge.ts', [
      '--mode', 'heldout', '--workspace', heldoutRoot, '--run-id', 'r1', '--out-dir', path.join(root, 'out'),
      '--spend-log', spendLog, '--sample-size', '6', '--dry-run',
    ]);
    assert.equal(heldout.status, 0, heldout.stderr);
    const heldoutPlan = JSON.parse(heldout.stdout) as { dry_run?: boolean; sample_size?: number; run_id?: string };
    assert.equal(heldoutPlan.dry_run, true);
    assert.equal(heldoutPlan.sample_size, 6);
    assert.equal(heldoutPlan.run_id, 'r1');
    assert.ok(!fs.existsSync(path.join(root, 'out')));

    assert.equal(
      parseLiveJudgeArgs(['--mode', 'heldout', '--workspace', heldoutRoot, '--run-id', 'r1', '--out-dir', path.join(root, 'out')]).sampleSize,
      60,
    );
    assert.equal(parseLiveJudgeArgs(['--mode', 'calibrate', '--key', keyFile, '--out', path.join(root, 'labels.json')]).seed, DEFAULT_CALIBRATION_SEED);
  } finally {
    cleanup(root);
  }
});

test('a live held-out series keeps paid verdicts when the cap stops it and reports the run incomplete', async () => {
  const root = tmpRoot('v2-day14-judge-partial-');
  try {
    const workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace);
    heldOutWorkspace(workspace, { alpha: 3, beta: 3 });
    const outDir = path.join(root, 'out');
    const spendLog = path.join(root, 'spend.jsonl');
    const args = (cap: string, log: string, out: string) => parseLiveJudgeArgs([
      '--mode', 'heldout', '--workspace', workspace, '--run-id', 'r1', '--out-dir', out, '--spend-log', log,
      '--usd-cap', cap, '--approved-external-provider', '--omit-temperature', '--calibration', calibrationFile(root),
    ]);
    // USD 0.004 per call against a 0.02 minimum estimate: the fourth call
    // would pass USD 0.03, so three of six items are judged.
    const first = supportedVerdictFetch();
    const partial = await runLiveJudge(args('0.03', spendLog, outDir), { fetchFn: first.fetchFn, apiKey: 'test-key' });
    assert.equal(first.calls.length, 3);
    assert.equal(partial.complete, false);
    assert.equal(partial.judged, 3);
    assert.equal(partial.budget_stopped, true);
    assert.match(String(partial.stopped_reason), /judge spend cap reached/);
    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'heldout-judge.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(report.complete, false);
    assert.equal(report.status, 'incomplete (3 of 6 items judged)');
    assert.equal((report.verdicts as unknown[]).length, 3);
    assert.equal(report.temperature_sent, null);
    assert.equal(readJudgeSpendLog(spendLog).length, 3);

    const second = supportedVerdictFetch();
    const full = await runLiveJudge(args('6', path.join(root, 'spend-full.jsonl'), path.join(root, 'out-full')), {
      fetchFn: second.fetchFn,
      apiKey: 'test-key',
    });
    assert.equal(full.complete, true);
    assert.equal(full.judged, 6);
    const fullReport = JSON.parse(fs.readFileSync(path.join(root, 'out-full', 'heldout-judge.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(fullReport.status, 'complete');
    for (const call of second.calls) {
      const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
      assert.equal(body.model, 'claude-sonnet-5-5');
    }
  } finally {
    cleanup(root);
  }
});

test('live calibration labels are read back by calibrate.ts', async () => {
  const root = tmpRoot('v2-day14-judge-calibrate-live-');
  try {
    const workspace = path.join(root, 'ws');
    createSyntheticAuditEvalWorkspace(workspace);
    const keyFile = path.join(root, 'key.json');
    fs.writeFileSync(keyFile, `${JSON.stringify(buildCalibrationCandidates(workspace, { count: 12, seed: 'live-seed' }), null, 2)}\n`);
    const labelsFile = path.join(root, 'labels.json');
    const { fetchFn, calls } = supportedVerdictFetch();
    const result = await runLiveJudge(parseLiveJudgeArgs([
      '--mode', 'calibrate', '--key', keyFile, '--out', labelsFile, '--spend-log', path.join(root, 'spend.jsonl'),
      '--sample-size', '8', '--seed', 'live-seed', '--approved-external-provider', '--omit-temperature',
    ]), { fetchFn, apiKey: 'test-key' });
    assert.equal(result.complete, true);
    assert.equal(calls.length, 8);
    const labels = readJudgeLabels(labelsFile);
    assert.equal(labels.size, 8);
    const sample = sampleStratifiedItems(readCalibrationItems(keyFile), { sampleSize: 8, seed: 'live-seed' });
    assert.deepEqual([...labels.keys()].sort(), sample.items.map((item) => item.item_id).sort());
  } finally {
    cleanup(root);
  }
});

// ------------------------------------------------------------------ calibration key

test('the calibration-key builder produces both labels with auditable perturbations and is deterministic', () => {
  const root = tmpRoot('v2-day14-calibration-key-');
  try {
    createSyntheticAuditEvalWorkspace(root);
    const first = buildCalibrationCandidates(root, { count: 60, seed: 'key-seed' });
    const again = buildCalibrationCandidates(root, { count: 60, seed: 'key-seed' });
    assert.equal(first.count, 60);
    assert.deepEqual(first.items.map((item) => item.item_id), again.items.map((item) => item.item_id));
    assert.deepEqual(new Set(first.items.map((item) => item.expected_label)), new Set(['supported', 'unsupported']));
    const ids = new Set(first.items.map((item) => item.item_id));
    assert.equal(ids.size, first.items.length);
    for (const item of first.items) {
      assert.ok(item.source_text.trim());
      assert.ok(item.item_text.trim());
      assert.ok(item.area);
    }
    const unsupported = first.items.filter((item) => item.expected_label === 'unsupported');
    assert.ok(unsupported.length >= 1);
    for (const item of unsupported) {
      assert.match(item.note ?? '', /^synthetic unsupported: /);
      assert.ok(['mismatched-source', 'inverted-modality', 'altered-boundary'].some((rule) => item.item_id.includes(rule)));
    }
    const inventory = JSON.parse(fs.readFileSync(path.join(root, 'inputs', 'statement-inventory.json'), 'utf8')) as {
      statements: Array<{ id: string; text: string }>;
    };
    const textById = new Map(inventory.statements.map((statement) => [statement.id, statement.text]));
    for (const item of unsupported.filter((entry) => entry.item_id.includes('mismatched-source'))) {
      assert.doesNotMatch(item.note ?? '', /different section/, 'the rule must say what it did, not what it hopes');
      assert.match(item.note ?? '', /seeded pick; item text unchanged; owner confirms/);
      const original = first.items.find((entry) => entry.item_id === item.item_id.replace(/~unsupported-.*$/, ''));
      if (original) assert.notEqual(item.source_text.trim(), original.source_text.trim());
      assert.equal(item.source_text, textById.get(item.source_ids![0]));
    }
    const sample = sampleStratifiedItems(first.items, { sampleSize: 60, seed: 'key-seed' });
    assert.equal(sample.sample_size, 60);
    assert.deepEqual(new Set(sample.items.map((item) => item.expected_label)), new Set(['supported', 'unsupported']));

    // A second run with a different seed rearranges the draw.
    const smallA = buildCalibrationCandidates(root, { count: 12, seed: 'seed-a' });
    const smallB = buildCalibrationCandidates(root, { count: 12, seed: 'seed-b' });
    assert.notDeepEqual(smallA.items.map((item) => item.item_id), smallB.items.map((item) => item.item_id));
  } finally {
    cleanup(root);
  }
});

test('the calibration-key CLI writes a reviewable file and never reads an answer key', () => {
  const root = tmpRoot('v2-day14-calibration-cli-');
  try {
    createSyntheticAuditEvalWorkspace(root);
    const out = path.join(root, 'key.json');
    const run = runNode('v2/evals/build-calibration-key.ts', [
      '--workspace', root, '--out', out, '--count', '60', '--seed', 'cli-seed',
    ]);
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(fs.readFileSync(out, 'utf8')) as {
      seed: string;
      count: number;
      items: CalibrationItem[];
    };
    assert.equal(parsed.seed, 'cli-seed');
    assert.equal(parsed.items.length, 60);
    assert.deepEqual(new Set(parsed.items.map((item) => item.expected_label)), new Set(['supported', 'unsupported']));

    // The key passes the calibration CLI's own validation and plans the
    // protocol sample with no warning (section 7.2's calibration command).
    const plan = runNode('v2/evals/calibrate.ts', [
      '--key', out, '--judge-model', 'anthropic/claude-sonnet-5-5', '--judge-family', 'anthropic',
      '--producer-family', 'deepseek', '--sample-size', '60', '--seed', 'cli-seed', '--plan',
    ]);
    assert.equal(plan.status, 0, plan.stderr);
    assert.equal(plan.stderr, '');
    const planned = JSON.parse(plan.stdout) as { plan: boolean; sample_size: number; warnings: string[]; strata: Array<{ expected_label: string }> };
    assert.equal(planned.plan, true);
    assert.equal(planned.sample_size, 60);
    assert.deepEqual(planned.warnings, []);
    assert.deepEqual(new Set(planned.strata.map((stratum) => stratum.expected_label)), new Set(['supported', 'unsupported']));

    const source = fs.readFileSync(path.join(ROOT, 'v2', 'evals', 'build-calibration-key.ts'), 'utf8');
    assert.doesNotMatch(source, /answer-key/);
    assert.doesNotMatch(source, /expected\.yaml/);
    assert.equal(parseBuildCalibrationArgs(['--workspace', root, '--out', out]).count, 80);
  } finally {
    cleanup(root);
  }
});

// ------------------------------------------------------------------ auditor runner

function fakeAdapterResult(parsed: unknown, costUsd = 0): AdapterResult {
  return {
    status: 'ok',
    parsed,
    usage: { ...EMPTY_USAGE('api-equivalent'), costUsd, inputTokens: 100, outputTokens: 20, turns: 1, durationMs: 5 },
    toolTrace: [],
    denials: [],
    provider: 'opencode',
    model: 'fake',
  };
}

const CLEAN_AUDIT = {
  auditor_model: 'fake-auditor',
  verdict: 'agree',
  checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 1 },
  disagreements: [],
  summary: 'clean synthetic run reviewed',
};

test('the OpenCode auditor runner reports primary cash as zero and records the API-equivalent cost separately', async () => {
  const root = tmpRoot('v2-day14-auditor-primary-');
  try {
    const requests: JobRequest[] = [];
    const manifest = loadRolesManifest();
    const runner = createOpenCodeAuditorRunner({
      arm: 'primary',
      manifest,
      adapter: {
        async run(request) {
          requests.push(request);
          return fakeAdapterResult(CLEAN_AUDIT, 0.42);
        },
      },
    });
    const result = await runner(root, 'checkout', 1, { remainingUsd: DEFAULT_AUDIT_EVAL_USD_CAP, usdCap: DEFAULT_AUDIT_EVAL_USD_CAP });
    assert.equal(result.costUsd, 0);
    assert.deepEqual(result.output, CLEAN_AUDIT);
    assert.equal(runner.records.length, 1);
    assert.equal(runner.records[0].cash_usd, 0);
    assert.equal(runner.records[0].api_equivalent_usd, 0.42);
    assert.equal(runner.role.model, manifest.roles.auditor.model);
    assert.equal(runner.role.billing, 'subscription');
    assert.equal(requests[0].workspaceDir, root);
    assert.equal(requests[0].controlDir, `${path.resolve(root)}.control`);
    assert.notEqual(path.dirname(requests[0].controlDir), path.resolve(root));
    assert.equal(requests[0].outputPath, 'work/audit/checkout.json');
    assert.match(requests[0].prompt, /Role: auditor/);
    assert.deepEqual(requests[0].gateContext, { scope: 'area', area: 'checkout', expected_findings: 0 });
  } finally {
    cleanup(root);
  }
});

test('the exploratory-paid auditor arm uses the anthropic model, bills real cash, and keeps its own USD 2.5 cap', async () => {
  const root = tmpRoot('v2-day14-auditor-paid-');
  try {
    const runner = createOpenCodeAuditorRunner({
      arm: 'exploratory-paid',
      adapter: { async run() { return fakeAdapterResult(CLEAN_AUDIT, 0.31); } },
    });
    // The engine expects findings plus drafts on the triage shard.
    writeJson(path.join(root, 'work', 'triage.json'), { findings: [{ case_id: 'cart-001' }], drafts: [{ id: 'd-1' }, { id: 'd-2' }] });
    const seen: JobRequest[] = [];
    const counting = createOpenCodeAuditorRunner({
      arm: 'exploratory-paid',
      adapter: { async run(request) { seen.push(request); return fakeAdapterResult(CLEAN_AUDIT, 0.01); } },
    });
    await counting(root, 'triage', 1, { remainingUsd: 1, usdCap: 1 });
    assert.deepEqual(seen[0].gateContext, { scope: 'triage', area: 'triage', expected_findings: 3 });
    const result = await runner(root, 'triage', 2, { remainingUsd: DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP, usdCap: DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP });
    assert.equal(result.costUsd, 0.31);
    assert.equal(runner.role.model, EXPLORATORY_PAID_AUDITOR_MODEL);
    assert.equal(runner.role.model_family, 'anthropic');
    assert.equal(runner.role.billing, 'api-capped');
    assert.equal(runner.role.usd_cap, DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP);
    assert.equal(runner.records[0].cash_usd, 0.31);
    assert.equal(runner.records[0].api_equivalent_usd, 0.31);
    assert.equal(DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP, 2.5);
  } finally {
    cleanup(root);
  }
});

test('the auditor evaluation runs through the harness with a fake adapter and a sibling control folder', async () => {
  const root = tmpRoot('v2-day14-auditor-harness-');
  const out = tmpRoot('v2-day14-auditor-harness-out-');
  try {
    const workspace = path.join(root, 'workspace');
    createSyntheticAuditEvalWorkspace(workspace);
    const seenControl: Array<{ workspace: string; control: string }> = [];
    const runner = createOpenCodeAuditorRunner({
      arm: 'primary',
      adapter: {
        async run(request) {
          seenControl.push({ workspace: request.workspaceDir, control: request.controlDir });
          return fakeAdapterResult(CLEAN_AUDIT, 0);
        },
      },
    });
    const report = await evaluateAuditorOnPlantedDefects({
      workspaceDir: workspace,
      shards: ['triage'],
      runs: 1,
      usdCap: DEFAULT_AUDIT_EVAL_USD_CAP,
      auditorRunner: runner,
      outDir: out,
      now: () => new Date('2026-12-10T00:00:00.000Z'),
    });
    assert.equal(report.completed_runs, 1);
    assert.equal(report.spent_usd, 0);
    assert.equal(report.meets_min_runs, false);
    assert.ok(fs.existsSync(path.join(out, 'audit-eval.json')));
    assert.equal(seenControl.length, 1);
    assert.equal(seenControl[0].control, `${path.resolve(seenControl[0].workspace)}.control`);
    assert.ok(!seenControl[0].control.startsWith(`${path.resolve(seenControl[0].workspace)}${path.sep}`));
  } finally {
    cleanup(root);
    cleanup(out);
  }
});

test('the auditor runner and CLI refuse repository paths and live calls without approval', () => {
  const root = tmpRoot('v2-day14-auditor-cli-');
  try {
    assert.equal(pathInsideRepository(ROOT), true);
    assert.equal(pathInsideRepository(root), false);
    assert.throws(() => prepareSyntheticAuditWorkspace(path.join(ROOT, 'v2', 'synthetic-ws')), /outside the repository/);

    const nonEmpty = path.join(root, 'non-empty');
    fs.mkdirSync(nonEmpty);
    fs.writeFileSync(path.join(nonEmpty, 'keep.txt'), 'keep');
    assert.throws(() => prepareSyntheticAuditWorkspace(nonEmpty), /must be empty/);
    assert.equal(fs.readFileSync(path.join(nonEmpty, 'keep.txt'), 'utf8'), 'keep');

    const workDir = path.join(root, 'work');
    const outDir = path.join(root, 'out');
    const refused = runNode('v2/evals/audit-defects/run-live.ts', [
      '--arm', 'primary', '--work-dir', workDir, '--out-dir', outDir,
    ]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /approved-external-provider/);
    assert.ok(!fs.existsSync(workDir));

    const dry = runNode('v2/evals/audit-defects/run-live.ts', ['--arm', 'exploratory-paid', '--dry-run']);
    assert.equal(dry.status, 0, dry.stderr);
    const plan = JSON.parse(dry.stdout) as { dry_run?: boolean; model?: string; usd_cap?: number; planned_calls?: number };
    assert.equal(plan.dry_run, true);
    assert.equal(plan.model, EXPLORATORY_PAID_AUDITOR_MODEL);
    assert.equal(plan.usd_cap, DEFAULT_EXPLORATORY_PAID_AUDIT_USD_CAP);
    assert.equal(plan.planned_calls, 3 * 3);

    assert.equal(parseAuditEvalArgs([]).arm, 'primary');
    assert.equal(parseAuditEvalArgs(['--arm', 'exploratory-paid', '--runs', '2']).runs, 2);
    assert.equal(parseAuditEvalArgs(['--dry-run']).dryRun, true);
  } finally {
    cleanup(root);
  }
});

test('the auditor runner records billed spend before it throws on a failed, timed-out or invalid call', async () => {
  const root = tmpRoot('v2-day14-auditor-fail-');
  try {
    const failures: Array<[string, AdapterResult, RegExp]> = [
      ['timeout', { ...fakeAdapterResult(undefined, 0.27), status: 'error', parsed: undefined, error: 'timed out after 900s' }, /failed: timed out after 900s/],
      ['rate limit', { ...fakeAdapterResult(undefined, 0.05), status: 'rate_limited', parsed: undefined }, /failed: adapter status rate_limited/],
      ['not an object', fakeAdapterResult('just text', 0.13), /returned no audit object/],
    ];
    for (const [label, response, message] of failures) {
      const seen: OpenCodeAuditorRunRecord[] = [];
      const runner = createOpenCodeAuditorRunner({
        arm: 'exploratory-paid',
        adapter: { async run() { return response; } },
        onRun: (record) => seen.push(record),
      });
      await assert.rejects(async () => runner(root, 'checkout', 1, { remainingUsd: 2.5, usdCap: 2.5 }), message, label);
      assert.equal(runner.records.length, 1, label);
      assert.equal(runner.records[0].cash_usd, response.usage.costUsd, label);
      assert.equal(runner.records[0].api_equivalent_usd, response.usage.costUsd, label);
      assert.match(runner.records[0].error ?? '', message, label);
      assert.deepEqual(seen, runner.records, `${label}: onRun sees the record before the throw`);
    }
    // The primary (subscription) arm never counts cash, even on a failure.
    const primary = createOpenCodeAuditorRunner({
      arm: 'primary',
      adapter: { async run() { return { ...fakeAdapterResult(undefined, 0.4), status: 'error', parsed: undefined, error: 'boom' }; } },
    });
    await assert.rejects(async () => primary(root, 'cart', 1, { remainingUsd: 5, usdCap: 5 }), /boom/);
    assert.equal(primary.records[0].cash_usd, 0);
    assert.equal(primary.records[0].api_equivalent_usd, 0.4);
  } finally {
    cleanup(root);
  }
});

test('a live auditor evaluation persists its spend log even when the harness throws on a failed paid call', async () => {
  const root = tmpRoot('v2-day14-auditor-spend-');
  const out = tmpRoot('v2-day14-auditor-spend-out-');
  try {
    const workspace = path.join(root, 'workspace');
    createSyntheticAuditEvalWorkspace(workspace);
    let calls = 0;
    const runner = createOpenCodeAuditorRunner({
      arm: 'exploratory-paid',
      adapter: {
        async run() {
          calls += 1;
          return calls === 1
            ? fakeAdapterResult(CLEAN_AUDIT, 0.11)
            : { ...fakeAdapterResult(undefined, 0.22), status: 'error', parsed: undefined, error: 'timed out after 900s' };
        },
      },
    });
    await assert.rejects(runAuditEvalWithSpendLog({ workspaceDir: workspace, outDir: out, runs: 1, runner }), /timed out after 900s/);
    const spend = JSON.parse(fs.readFileSync(path.join(out, AUDIT_EVAL_SPEND_FILE), 'utf8')) as {
      cash_spent_usd: number; calls: number; failed_calls: number; completed: boolean; error: string | null; records: OpenCodeAuditorRunRecord[];
    };
    assert.equal(spend.calls, 2);
    assert.equal(spend.failed_calls, 1);
    assert.equal(spend.cash_spent_usd, 0.33);
    assert.equal(spend.completed, false);
    assert.match(spend.error ?? '', /timed out after 900s/);
    assert.equal(spend.records[1].cash_usd, 0.22);
    assert.ok(!fs.existsSync(path.join(out, 'audit-eval.json')), 'no report for a run the harness stopped');
  } finally {
    cleanup(root);
    cleanup(out);
  }
});

test('pathInsideRepository refuses an outside path whose symlinked ancestor lands inside the repository', () => {
  const root = tmpRoot('v2-day14-repo-link-');
  const probe = path.join(ROOT, 'v2', 'test', 'day14-link-probe-must-not-exist');
  try {
    const link = path.join(root, 'into-repo');
    fs.symlinkSync(path.join(ROOT, 'v2', 'test'), link);
    const dangling = path.join(root, 'dangling');
    fs.symlinkSync(path.join(ROOT, 'v2', 'test', 'day14-not-created-yet'), dangling);
    const checks = [pathInsideRepository, liveJudgePathInsideRepository, calibrationKeyPathInsideRepository];
    for (const inside of checks) {
      assert.equal(inside(path.join(root, 'plain', 'out.json')), false, 'a plain outside path');
      assert.equal(inside(link), true, 'the link itself');
      assert.equal(inside(path.join(link, 'out.json')), true, 'a new file below the link');
      assert.equal(inside(path.join(link, 'new-dir', 'deeper', 'out.json')), true, 'missing folders below the link');
      assert.equal(inside(path.join(dangling, 'out.json')), true, 'a dangling link into the repository');
    }
    // Refused before any mkdir: nothing is created inside the repository.
    assert.throws(() => prepareSyntheticAuditWorkspace(path.join(link, 'day14-link-probe-must-not-exist')), /outside the repository/);
    assert.ok(!fs.existsSync(probe));
    const cli = runNode('v2/evals/build-calibration-key.ts', ['--workspace', root, '--out', path.join(link, 'day14-link-probe-must-not-exist', 'key.json')]);
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /outside the repository/);
    assert.ok(!fs.existsSync(probe));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
    cleanup(root);
  }
});

test('case_context flows from workspace cases through calibration key and held-out sampler into the judge prompt', async () => {
  const root = tmpRoot('v2-day14-case-context-');
  try {
    const ws = path.join(root, 'ws');
    heldOutWorkspace(ws, { cart: 2, checkout: 2 });
    const keySet = buildCalibrationCandidates(ws, { count: 4, seed: 'ctx-seed' });
    assert.ok(keySet.items.length >= 2);
    for (const item of keySet.items) {
      assert.ok(item.case_context?.case_title, `calibration item ${item.item_id} carries case_title`);
      assert.equal(item.case_context?.step_kind, 'check');
      assert.ok(item.case_context?.step_action, `calibration item ${item.item_id} carries step_action`);
    }
    const keyFile = path.join(root, 'key.json');
    writeJson(keyFile, keySet);
    const calOut = path.join(root, 'labels.json');
    const calSpend = path.join(root, 'cal-spend.jsonl');
    const calFake = supportedVerdictFetch();
    const calRes = await runLiveJudge(
      parseLiveJudgeArgs([
        '--mode', 'calibrate',
        '--key', keyFile,
        '--out', calOut,
        '--spend-log', calSpend,
        '--sample-size', '2',
        '--seed', 'ctx-seed',
        '--approved-external-provider',
        '--omit-temperature',
      ]),
      { fetchFn: calFake.fetchFn, apiKey: 'test-key' },
    );
    assert.equal(calRes.complete, true);
    assert.equal(calFake.calls.length, 2);
    for (const call of calFake.calls) {
      const body = JSON.parse(String(call.init.body)) as { system: string; messages: Array<{ content: string }> };
      assert.match(body.system, /case_context/);
      const promptLines = body.messages[0].content.split('\n');
      const input = JSON.parse(promptLines[promptLines.findIndex((line) => line.startsWith('INPUT (')) + 1]) as {
        case_context?: { case_title?: string; step_kind?: string; step_action?: string };
      };
      assert.ok(input.case_context?.case_title, 'calibrate INPUT contains case_title');
      assert.ok(input.case_context?.step_action, 'calibrate INPUT contains step_action');
    }

    const heldOut = path.join(root, 'heldout-out');
    const heldSpend = path.join(root, 'held-spend.jsonl');
    const heldFake = supportedVerdictFetch();
    const heldRes = await runLiveJudge(
      parseLiveJudgeArgs([
        '--mode', 'heldout',
        '--workspace', ws,
        '--run-id', 'ctx-r1',
        '--calibration', calibrationFile(root),
        '--out-dir', heldOut,
        '--spend-log', heldSpend,
        '--sample-size', '2',
        '--seed', 'ctx-seed',
        '--approved-external-provider',
        '--omit-temperature',
      ]),
      { fetchFn: heldFake.fetchFn, apiKey: 'test-key' },
    );
    assert.equal(heldRes.complete, true);
    assert.equal(heldFake.calls.length, 2);
    for (const call of heldFake.calls) {
      const body = JSON.parse(String(call.init.body)) as { messages: Array<{ content: string }> };
      const promptLines = body.messages[0].content.split('\n');
      const input = JSON.parse(promptLines[promptLines.findIndex((line) => line.startsWith('INPUT (')) + 1]) as {
        case_context?: { case_title?: string; step_kind?: string; step_action?: string };
      };
      assert.ok(input.case_context?.case_title, 'heldout INPUT contains case_title');
      assert.ok(input.case_context?.step_action, 'heldout INPUT contains step_action');
    }
  } finally {
    cleanup(root);
  }
});

test('runLiveJudge retries a single verdict consistency error once while logging both calls, and never retries budget or HTTP errors', async () => {
  const root = tmpRoot('v2-day14-judge-retry-');
  try {
    const ws = path.join(root, 'ws');
    heldOutWorkspace(ws, { cart: 1 });
    const spendPath = path.join(root, 'spend.jsonl');
    const outDir = path.join(root, 'out');
    const steps = ['read-source', 'read-check', 'match-scope', 'match-modality', 'decide-verdict', 'report-score']
      .map((step) => ({ step, passed: true, note: 'ok' }));
    let attempt = 0;
    const retryFake = fakeAnthropicFetch((body) => {
      attempt += 1;
      const promptLines = String((body.messages as Array<{ content: string }>)[0].content).split('\n');
      const input = JSON.parse(promptLines[promptLines.findIndex((line) => line.startsWith('INPUT (')) + 1]) as {
        cited_sources: Array<{ statement_id: string }>;
      };
      // Attempt 1 returns an inconsistent score (0.9 with verdict supported and all steps passed).
      const verdict = {
        verdict: 'supported',
        score: attempt === 1 ? 0.9 : 1,
        rubric_steps: steps,
        rationale: 'entailed under scenario condition',
        cited_source_ids: [input.cited_sources[0].statement_id],
      };
      return { content: [{ type: 'text', text: JSON.stringify(verdict) }], input_tokens: 1000, output_tokens: 200 };
    });
    const res = await runLiveJudge(
      parseLiveJudgeArgs([
        '--mode', 'heldout',
        '--workspace', ws,
        '--run-id', 'retry-r1',
        '--calibration', calibrationFile(root),
        '--out-dir', outDir,
        '--spend-log', spendPath,
        '--sample-size', '1',
        '--approved-external-provider',
        '--omit-temperature',
      ]),
      { fetchFn: retryFake.fetchFn, apiKey: 'test-key' },
    );
    assert.equal(res.complete, true);
    assert.equal(res.judged, 1);
    assert.equal(retryFake.calls.length, 2, 'retried once after verdict validation error');
    const secondPrompt = String((JSON.parse(String(retryFake.calls[1].init.body)).messages as Array<{ content: string }>)[0].content);
    assert.match(secondPrompt, /SCHEMA VALIDATION FEEDBACK/, 'retry prompt includes neutral schema validation feedback');
    assert.equal(readJudgeSpendLog(spendPath).length, 2, 'both initial and retry calls are logged in spend.jsonl');

    // --resume reuses already-judged verdicts without repeating calls.
    const resumeFake = supportedVerdictFetch();
    const resumed = await runLiveJudge(
      parseLiveJudgeArgs([
        '--mode', 'heldout',
        '--workspace', ws,
        '--run-id', 'retry-r1',
        '--calibration', calibrationFile(root),
        '--out-dir', outDir,
        '--spend-log', spendPath,
        '--sample-size', '1',
        '--approved-external-provider',
        '--omit-temperature',
        '--resume',
      ]),
      { fetchFn: resumeFake.fetchFn, apiKey: 'test-key' },
    );
    assert.equal(resumed.complete, true);
    assert.equal(resumeFake.calls.length, 0, '--resume skips already-judged items');

    // Persistent invalid verdicts still fail closed after 2 retries (3 total calls).
    const badSpend = path.join(root, 'bad-spend.jsonl');
    const alwaysBad = fakeAnthropicFetch([
      { content: [{ type: 'text', text: '{not json' }], input_tokens: 500, output_tokens: 50 },
    ]);
    const badRes = await runLiveJudge(
      parseLiveJudgeArgs([
        '--mode', 'heldout',
        '--workspace', ws,
        '--run-id', 'retry-r2',
        '--calibration', calibrationFile(root),
        '--out-dir', path.join(root, 'out-bad'),
        '--spend-log', badSpend,
        '--sample-size', '1',
        '--approved-external-provider',
        '--omit-temperature',
      ]),
      { fetchFn: alwaysBad.fetchFn, apiKey: 'test-key' },
    );
    assert.equal(badRes.complete, false);
    assert.equal(alwaysBad.calls.length, 3, 'stops after 2 retries on persistent bad JSON');

    // HTTP errors are never retried.
    let httpCalls = 0;
    const httpErrFetch = (async () => {
      httpCalls += 1;
      return new Response('{"error":{"message":"invalid x-api-key"}}', { status: 401 });
    }) as typeof fetch;
    const httpRes = await runLiveJudge(
      parseLiveJudgeArgs([
        '--mode', 'heldout',
        '--workspace', ws,
        '--run-id', 'retry-r3',
        '--calibration', calibrationFile(root),
        '--out-dir', path.join(root, 'out-http'),
        '--spend-log', path.join(root, 'http-spend.jsonl'),
        '--sample-size', '1',
        '--approved-external-provider',
        '--omit-temperature',
      ]),
      { fetchFn: httpErrFetch, apiKey: 'test-key' },
    );
    assert.equal(httpRes.complete, false);
    assert.equal(httpCalls, 1, 'HTTP 401 is never retried');
  } finally {
    cleanup(root);
  }
});
