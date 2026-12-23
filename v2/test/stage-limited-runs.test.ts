// Ticket #217: stage-limited runs with upstream staleness detection
// (docs/real-world-adoption.md section 1 "Two loops" and "Roles are modular",
// section 3 "Stage-limited runs").
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  RUN_STAGES,
  diffSourceHashes,
  expectedPipelineStageFor,
  resolveStageRange,
  snapshotSourceHashes,
  stageIndex,
  type RunStage,
} from '../orchestrator/stages.ts';
import {
  EXIT_CODES,
  resolvePipelineExitCode,
} from '../exit-codes.ts';
import { decideItem, getApprovedStrategy, loadInbox, upsertDecision } from '../inbox.ts';
import { ROUTE_FINDING } from '../orchestrator/repair.ts';
import { main, type CliDeps } from '../cli.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from '../orchestrator/engine.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { EMPTY_USAGE, FakeAdapter, type AdapterRegistry, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import type { TestCase } from '../schemas.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------------------------------------------------------------- helpers

async function captureMain(argv: string[], deps: CliDeps = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    const code = await main(argv, deps);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function activeTicketKeys(ws: string): string[] {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  return tracker.tickets
    .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task')
    .map((t) => t.key);
}

function specFor(c: TestCase, kind: 'api' | 'web'): string {
  const items = c.steps.flatMap((step) => step.items ?? []);
  assert.ok(items.length > 0, `${c.id} has a check item`);
  const assertions = items.map((item) => (kind === 'web'
    ? `  await expect(page.getByTestId('email-input'), '${item.id}').toBeVisible();`
    : `  expect(res.status, '${item.id}').toBe(200);`));
  return [
    `// case: ${c.id}`,
    '// tickets: [none]',
    `// name: ${c.id}-${kind}`,
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    `test('${c.id}', async () => {`,
    "  const page = { getByTestId: (_id: string) => ({}) };",
    "  const res = { status: 200 };",
    ...assertions,
    '});',
    '',
  ].join('\n');
}

type Fixture = {
  failCases?: string[];
  missingTestId?: boolean;
  triageRepair?: boolean;
  /** signin-001 reaches the missing test id through an earlier step: the judge asks for flow verification. */
  flowVerification?: boolean;
};

type Harness = {
  root: string;
  ws: string;
  fake: FakeAdapter;
  adapters: AdapterRegistry;
  calls: JobRequest[];
  readonly suiteRuns: number;
  setFailing: (caseIds: string[]) => void;
  options: (extra?: Partial<EngineOptions>) => EngineOptions;
  cliDeps: () => CliDeps;
  countRole: (role: string) => number;
  countJob: (jobId: string) => number;
};

function makeHarness(fixture: Fixture = {}): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-stage-limited-'));
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const active = activeTicketKeys(ws);
  const ticket = active[0];
  const excluded = active.slice(1).map((key) => ({ input: key, why: 'deferred in stage test' }));
  const webTestIds = fixture.missingTestId ? ['missing-testid'] : ['email-input'];
  const signinSteps: TestCase['steps'] = fixture.flowVerification
    ? [
        {
          kind: 'check',
          action: 'open the sign-in screen',
          expected: 'the sign-in form is visible',
          sources: ['PRD §1.1'],
          items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'form visible', source: 'PRD §1.1' }],
          ui_testids: ['email-input'],
        },
        {
          kind: 'check',
          action: 'submit the sign-in form',
          expected: 'the session panel is visible',
          sources: ['PRD §1.1'],
          items: [{ id: 'signin-001.2.a', kind: 'expectation', text: 'session panel visible', source: 'PRD §1.1' }],
          ui_testids: ['missing-testid'],
        },
      ]
    : [{
        kind: 'check',
        action: 'open the sign-in screen',
        expected: 'the sign-in form is visible',
        sources: ['PRD §1.1'],
        items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'form visible', source: 'PRD §1.1' }],
        ui_testids: webTestIds,
      }];
  const cases: TestCase[] = [
    {
      id: 'signin-001',
      title: 'Sign in works',
      type: 'regression',
      suite: 'regression',
      group: 'sign-in',
      tickets: ticket ? [ticket] : [],
      status: 'ready',
      covers_rules: ['R1'],
      can_fail_rationale: 'Sign-in screen can break.',
      steps: signinSteps,
    },
    {
      id: 'authapi-001',
      title: 'Sign-in API works',
      type: 'api',
      suite: 'regression',
      group: 'sign-in',
      tickets: ticket ? [ticket] : [],
      status: 'ready',
      covers_rules: ['R1'],
      can_fail_rationale: 'The sign-in endpoint can reject valid credentials.',
      steps: [{
        kind: 'check',
        action: 'call the sign-in API',
        expected: 'the session is created',
        sources: ['PRD §1.1'],
        items: [{ id: 'authapi-001.1.a', kind: 'expectation', text: '200 response', source: 'PRD §1.1' }],
      }],
    },
  ];
  let failing = new Set(fixture.failCases ?? []);
  const failError = fixture.flowVerification
    ? "expect(locator).toBeVisible() failed\nwaiting for getByTestId('missing-testid')"
    : "locator.click: Timeout 5000ms exceeded.\nwaiting for getByTestId('email-input')";
  const calls: JobRequest[] = [];
  let suiteRuns = 0;

  const baseOptions = (): EngineOptions => ({
    workspaceDir: ws,
    adapters,
    concurrency: 2,
    autoAcceptStrategy: true,
    flagsProvider: () => ({ 'WEB-flag': false }),
    suiteExecutor: async () => {
      suiteRuns += 1;
      return cases.map((c) => (failing.has(c.id)
        ? {
            caseId: c.id,
            ok: false,
            error: failError,
            failureClass: 'selector' as const,
            ariaSnapshot: '- button "Sign in"',
          }
        : { caseId: c.id, ok: true }));
    },
    repairTrialRunner: async () => ({ ok: true }),
    repairKillGuard: async () => true,
  });

  const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
    calls.push(req);
    const base = {
      usage: { ...EMPTY_USAGE('fake'), costUsd: 0, turns: 1 },
      toolTrace: [],
      denials: [],
      provider: req.provider,
      model: req.model,
    };
    const ok = (parsed: unknown): AdapterResult => {
      fs.rmSync(path.join(ws, req.outputPath), { force: true });
      return { status: 'ok', parsed, ...base } as AdapterResult;
    };
    if (req.role.id === 'watcher') {
      const watchFile = path.join(ws, req.contextFiles[0]);
      const wd = fs.existsSync(watchFile)
        ? JSON.parse(fs.readFileSync(watchFile, 'utf8')) as {
            tickets?: Array<{ key: string }>;
            changedTickets?: Array<{ key: string }>;
          }
        : {};
      const items = new Map<string, { key: string }>();
      for (const t of [...(wd.tickets ?? []), ...(wd.changedTickets ?? [])]) items.set(t.key, t);
      return ok({
        date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-16',
        tickets: [...items.values()].map((t) => ({ key: t.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
        chat: [],
        quoted_instructions: [],
      });
    }
    if (req.role.id === 'strategist') {
      return ok({
        groups: [{
          id: 'sign-in',
          area: 'auth',
          title: 'Sign in',
          inputs: ['PRD §1.1', ...(ticket ? [ticket] : [])],
          test_types: ['regression'],
          why: 'Core entry path',
        }],
        excluded,
      });
    }
    if (req.role.id === 'analyst') {
      return ok({
        area: 'auth',
        rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'valid sign-in', expected: 'signed in' }],
        cases,
        clarifications: [],
      });
    }
    if (req.role.id === 'testability-judge' && req.outputPath === 'work/testability-post-flow.json') {
      const evidence = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'missing-testids-post-flow-evidence.json'), 'utf8')) as {
        missing: Array<{ test_id: string; cases: string[]; execution_id: string; post_flow_snapshot_ref: string }>;
      };
      return ok({
        decisions: evidence.missing.map((m) => ({
          test_id: m.test_id,
          screen: 'sign-in',
          route: '/sign-in',
          blocks_cases: m.cases,
          verdict: 'testid-request',
          page_text_evidence: 'button "Sign in"',
          reason: 'The flow reached the step and the element has no data-testid.',
          post_flow_snapshot_ref: m.post_flow_snapshot_ref,
          execution_id: m.execution_id,
        })),
      });
    }
    if (req.role.id === 'testability-judge' && fixture.flowVerification) {
      return ok({
        decisions: [{
          test_id: 'missing-testid',
          screen: 'sign-in',
          route: '/sign-in',
          blocks_cases: ['signin-001'],
          verdict: 'needs-flow-verification',
          page_text_evidence: 'Sign in form is visible on the screen.',
          reason: 'The session panel appears only after submitting the form.',
        }],
      });
    }
    if (req.role.id === 'testability-judge') {
      return ok({
        decisions: [{
          test_id: 'missing-testid',
          screen: 'sign-in',
          route: '/sign-in',
          blocks_cases: ['signin-001'],
          verdict: 'testid-request',
          page_text_evidence: 'Sign in form is visible on the screen.',
          reason: 'The form carries no data-testid.',
        }],
      });
    }
    if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
      const kind = req.role.id === 'automation-api' ? 'api' : 'web';
      const areaCases = cases.filter((c) => (kind === 'api' ? c.type === 'api' : c.type !== 'api'));
      const specs = areaCases.map((c) => {
        const rel = `e2e/web/${c.id}-auto.spec.ts`;
        fs.mkdirSync(path.join(ws, 'e2e', 'web'), { recursive: true });
        fs.writeFileSync(path.join(ws, rel), specFor(c, kind));
        return {
          case_id: c.id,
          spec_path: rel,
          state: 'verified',
          run_id: `run-${c.id}`,
          evidence: 'passed live',
          checked_rules: ['R1'],
        };
      });
      return ok({ kind, area: req.area, specs });
    }
    if (req.role.id === 'triage-drafter') {
      const failingIds = req.contextFiles
        .filter((file) => /^work\/evidence\/[^/]+\.json$/.test(file))
        .map((file) => path.basename(file, '.json'));
      const findings = failingIds.map((caseId) => ({
        case_id: caseId,
        class: fixture.triageRepair ? 'selector' as const : 'app' as const,
        confidence: 'settled' as const,
        evidence_refs: fixture.triageRepair
          ? [`work/evidence/${caseId}.json`, `work/evidence/${caseId}.aria-snapshot.md`]
          : [`work/evidence/${caseId}.json`],
        env_check: 'payment=none',
        reason: fixture.triageRepair ? 'the locator is not on the page' : 'app failure',
        ...(fixture.triageRepair
          ? {
              repair: {
                surface: 'web' as const,
                reason_code: 'locator-not-found' as const,
                failing_locator: "getByTestId('email-input')",
                item_ids: [`${caseId}.1.a`],
                evidence: {
                  error_context_ref: `work/evidence/${caseId}.json`,
                  aria_snapshot_ref: `work/evidence/${caseId}.aria-snapshot.md`,
                },
              },
            }
          : {}),
      }));
      return ok({ findings, drafts: [] });
    }
    if (req.role.id === 'repair-proposer') {
      return ok({ schema_version: 1, run_id: 'run-1', area: req.area, patches: [] });
    }
    if (req.role.id === 'auditor') {
      return ok({
        auditor_model: req.model,
        verdict: 'agree',
        checks_performed: {
          cases_checked: 1,
          specs_checked: 1,
          findings_checked: req.area === 'triage' ? 1 : 0,
        },
        disagreements: [],
        summary: 'clean',
      });
    }
    throw new Error(`unexpected role in stage test: ${req.role.id}`);
  });
  const adapters: AdapterRegistry = { opencode: fake, fake };
  const h: Harness = {
    root,
    ws,
    fake,
    adapters,
    calls,
    get suiteRuns() {
      return suiteRuns;
    },
    setFailing: (caseIds) => {
      failing = new Set(caseIds);
    },
    options: (extra = {}) => ({ ...baseOptions(), ...extra }),
    cliDeps: () => ({
      createDefaultAdapters: () => adapters,
      runPipeline: (opts) => runPipeline({ ...baseOptions(), ...opts, workspaceDir: ws, adapters }),
    }),
    countRole: (role) => calls.filter((call) => call.role.id === role).length,
    countJob: (jobId) => calls.filter((call) => call.jobId === jobId).length,
  };
  return h;
}

function cleanupHarness(h: Harness): void {
  fs.rmSync(h.root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- stage-range resolution

test('resolveStageRange covers defaults, every role alias, loop presets and fail-closed conflicts', () => {
  assert.deepEqual(resolveStageRange({}), { from: 'watcher', to: 'verify', stoppedEarly: false });
  assert.deepEqual(RUN_STAGES, [
    'watcher', 'strategist', 'analyst', 'testability', 'automation',
    'execution', 'triage', 'repair', 'audit', 'verify',
  ]);
  for (const [index, stage] of RUN_STAGES.entries()) assert.equal(stageIndex(stage), index);

  const aliases: Array<[string, RunStage, 'api' | 'web' | undefined]> = [
    ['watcher', 'watcher', undefined],
    ['strategist', 'strategist', undefined],
    ['analyst', 'analyst', undefined],
    ['testability', 'testability', undefined],
    ['testability-judge', 'testability', undefined],
    ['automation', 'automation', undefined],
    ['automation-api', 'automation', 'api'],
    ['automation-web', 'automation', 'web'],
    ['execution', 'execution', undefined],
    ['triage', 'triage', undefined],
    ['triage-drafter', 'triage', undefined],
    ['repair', 'repair', undefined],
    ['repair-proposer', 'repair', undefined],
    ['audit', 'audit', undefined],
    ['auditor', 'audit', undefined],
    ['verify', 'verify', undefined],
  ];
  for (const [alias, stage, kind] of aliases) {
    const range = resolveStageRange({ only: alias });
    assert.equal(range.from, stage, alias);
    assert.equal(range.to, stage, alias);
    assert.equal(range.stoppedEarly, stage !== 'verify', alias);
    assert.equal(range.automationKind, kind, alias);
  }

  assert.deepEqual(resolveStageRange({ loop: 'authoring' }), {
    from: 'watcher', to: 'automation', stoppedEarly: true,
  });
  assert.deepEqual(resolveStageRange({ loop: 'execution' }), {
    from: 'execution', to: 'verify', stoppedEarly: false,
  });
  assert.deepEqual(resolveStageRange({ from: 'strategist', to: 'analyst' }), {
    from: 'strategist', to: 'analyst', stoppedEarly: true,
  });
  assert.deepEqual(resolveStageRange({ from: 'automation-api', to: 'automation-api' }), {
    from: 'automation', to: 'automation', stoppedEarly: true, automationKind: 'api',
  });
  assert.deepEqual(resolveStageRange({ from: 'automation-web', to: 'automation-web' }), {
    from: 'automation', to: 'automation', stoppedEarly: true, automationKind: 'web',
  });
  assert.deepEqual(resolveStageRange({ from: 'automation-api', to: 'automation' }), {
    from: 'automation', to: 'automation', stoppedEarly: true, automationKind: 'api',
  });
  assert.deepEqual(resolveStageRange({ from: 'analyst', to: 'automation-web' }), {
    from: 'analyst', to: 'automation', stoppedEarly: true, automationKind: 'web',
  });
  // Stage 6 runs every spec and Stage 8 maps every automation output: one
  // automation role alone cannot continue past Stage 5.
  for (const opts of [
    { from: 'automation-api', to: 'execution' },
    { from: 'automation-web' },
    { from: 'automation-web', to: 'verify' },
    { from: 'automation-api', to: 'audit' },
  ]) {
    assert.throws(() => resolveStageRange(opts), /runs one Stage 5 role only/, JSON.stringify(opts));
  }

  assert.throws(
    () => resolveStageRange({ from: 'automation', to: 'analyst' }),
    /invalid stage range/,
  );
  assert.throws(
    () => resolveStageRange({ from: 'automation-api', to: 'automation-web' }),
    /conflicting automation stages/,
  );
  assert.throws(
    () => resolveStageRange({ from: 'automation-web', to: 'automation-api' }),
    /conflicting automation stages/,
  );
  for (const [opts, pattern] of [
    [{ only: 'analyst', from: 'watcher' }, /--only cannot be combined/],
    [{ only: 'analyst', to: 'automation' }, /--only cannot be combined/],
    [{ only: 'analyst', loop: 'authoring' }, /--only cannot be combined/],
    [{ loop: 'authoring', from: 'watcher' }, /--loop cannot be combined/],
    [{ loop: 'execution', to: 'verify' }, /--loop cannot be combined/],
    [{ only: 'deployer' }, /unknown --only value "deployer".*watcher.*verify/],
    [{ from: 'nope' }, /unknown --from value "nope"/],
    [{ to: 'nope' }, /unknown --to value "nope"/],
    [{ loop: 'nightly' }, /unknown --loop value "nightly".*authoring.*execution/],
  ] as const) {
    assert.throws(() => resolveStageRange(opts), pattern, JSON.stringify(opts));
  }

  const expectedStages: Record<RunStage, string> = {
    watcher: 'watch_and_strategy',
    strategist: 'watch_and_strategy',
    analyst: 'analysis',
    testability: 'testability',
    automation: 'automation',
    execution: 'execution',
    triage: 'triage',
    repair: 'repair',
    audit: 'audit',
    verify: 'completed',
  };
  for (const stage of RUN_STAGES) assert.equal(expectedPipelineStageFor(stage), expectedStages[stage]);
});

test('snapshotSourceHashes and diffSourceHashes track files, directories, additions, removals and refusals', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-source-hashes-'));
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(path.join(ws, 'inputs', 'docs'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'prd.md'), 'line one\n');
    fs.writeFileSync(path.join(ws, 'inputs', 'single.json'), '{"a":1}\n');

    const contextFiles = ['inputs/docs/', 'inputs/single.json', 'inputs/absent.md'];
    const recorded = snapshotSourceHashes(ws, contextFiles);
    assert.deepEqual(Object.keys(recorded), ['inputs/docs/prd.md', 'inputs/single.json']);
    assert.match(recorded['inputs/docs/prd.md'], /^[a-f0-9]{64}$/);
    assert.equal(snapshotSourceHashes(ws, contextFiles)['inputs/docs/prd.md'], recorded['inputs/docs/prd.md']);
    assert.deepEqual(diffSourceHashes(ws, contextFiles, recorded), []);

    // Modify a file.
    fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'prd.md'), 'line one changed\n');
    assert.deepEqual(diffSourceHashes(ws, contextFiles, recorded), ['inputs/docs/prd.md']);

    // Add a file and a previously absent context file.
    fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'design.md'), 'design\n');
    fs.writeFileSync(path.join(ws, 'inputs', 'absent.md'), 'now here\n');
    assert.deepEqual(diffSourceHashes(ws, contextFiles, recorded), [
      'inputs/absent.md',
      'inputs/docs/design.md',
      'inputs/docs/prd.md',
    ]);

    // Remove a recorded file.
    fs.unlinkSync(path.join(ws, 'inputs', 'single.json'));
    assert.ok(diffSourceHashes(ws, contextFiles, recorded).includes('inputs/single.json'));

    // Replacing a recorded file with a symlink is refused and reported as changed.
    fs.writeFileSync(path.join(ws, 'inputs', 'single.json'), '{"a":1}\n');
    fs.rmSync(path.join(ws, 'inputs', 'single.json'));
    fs.symlinkSync(path.join(ws, 'inputs', 'docs', 'prd.md'), path.join(ws, 'inputs', 'single.json'));
    const fresh = snapshotSourceHashes(ws, contextFiles);
    assert.equal('inputs/single.json' in fresh, false, 'symlinks are not hashed');
    assert.ok(diffSourceHashes(ws, contextFiles, recorded).includes('inputs/single.json'));
    assert.ok(diffSourceHashes(ws, contextFiles, { 'inputs/single.json': recorded['inputs/single.json'] }).includes('inputs/single.json'));

    // A symlink planted inside a context directory is refused, not silently skipped.
    fs.rmSync(path.join(ws, 'inputs', 'single.json'));
    fs.writeFileSync(path.join(ws, 'inputs', 'single.json'), '{"a":1}\n');
    fs.rmSync(path.join(ws, 'inputs', 'absent.md'));
    fs.rmSync(path.join(ws, 'inputs', 'docs', 'design.md'));
    fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'prd.md'), 'line one\n');
    assert.deepEqual(diffSourceHashes(ws, contextFiles, recorded), [], 'back to the recorded sources');
    fs.mkdirSync(path.join(ws, 'inputs', 'docs', 'nested'));
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(ws, 'inputs', 'docs', 'nested', 'planted.md'));
    fs.writeFileSync(path.join(root, 'outside.md'), 'outside the workspace\n');
    assert.equal('inputs/docs/nested/planted.md' in snapshotSourceHashes(ws, contextFiles), false);
    assert.deepEqual(diffSourceHashes(ws, contextFiles, recorded), ['inputs/docs/nested/planted.md']);
    fs.rmSync(path.join(ws, 'inputs', 'docs', 'nested'), { recursive: true });
    fs.symlinkSync(path.join(ws, 'inputs', 'docs'), path.join(ws, 'inputs', 'docs', 'loop'));
    assert.deepEqual(diffSourceHashes(ws, contextFiles, recorded), ['inputs/docs/loop'], 'a directory link is refused, never followed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- modular authoring workflow

test('modular authoring workflow: --from strategist --to analyst pauses at the strategy gate, resumes to analysis, then automation-web uses saved cases', async () => {
  const h = makeHarness();
  try {
    const deps = h.cliDeps();
    const first = await captureMain(['run', '--workspace', h.ws, '--from', 'strategist', '--to', 'analyst'], deps);
    assert.equal(first.code, EXIT_CODES.AWAITING_DECISION, first.stderr || first.stdout);
    assert.match(first.stdout, /exit code: 2 \(awaiting_strategy_decision\)/);
    assert.equal(h.countRole('strategist'), 1);
    assert.equal(h.countRole('analyst'), 0);
    assert.equal(h.countRole('watcher'), 0, 'starting at strategist skips the watcher');
    assert.equal(h.countRole('automation-api') + h.countRole('automation-web'), 0);
    assert.equal(h.suiteRuns, 0);

    decideItem(controlDirFor(h.ws), 'dec-strategy', 'approved', 'human:owner', 'looks good');
    const resumed = await captureMain(['resume', '--workspace', h.ws, '--from', 'strategist', '--to', 'analyst'], deps);
    assert.equal(resumed.code, EXIT_CODES.GREEN, resumed.stderr || resumed.stdout);
    assert.match(resumed.stdout, /status=completed stage=analysis/);
    assert.match(resumed.stdout, /exit code: 0 \(stage_range_completed\)/);
    assert.equal(h.countRole('strategist'), 1, 'strategist checkpoint is reused');
    assert.equal(h.countRole('analyst'), 1);
    assert.equal(h.countRole('automation-api') + h.countRole('automation-web'), 0);
    assert.equal(h.countRole('auditor') + h.countRole('triage-drafter'), 0);
    assert.equal(h.suiteRuns, 0);
    assert.ok(fs.existsSync(path.join(h.ws, 'work', 'cases', 'auth.json')));

    const automation = await captureMain(['run', '--workspace', h.ws, '--only', 'automation-web'], deps);
    assert.equal(automation.code, EXIT_CODES.GREEN, automation.stderr || automation.stdout);
    assert.match(automation.stdout, /status=completed stage=automation/);
    assert.match(automation.stdout, /exit code: 0 \(stage_range_completed\)/);
    assert.equal(h.countRole('automation-web'), 1);
    assert.equal(h.countRole('automation-api'), 0, 'automation-web only runs web shards');
    assert.equal(h.countRole('analyst'), 1, 'saved cases are reused without an analyst call');
    assert.equal(h.suiteRuns, 0);
    assert.ok(fs.existsSync(path.join(h.ws, 'e2e', 'web', 'signin-001-auto.spec.ts')));
    assert.equal(fs.existsSync(path.join(h.ws, 'e2e', 'web', 'authapi-001-auto.spec.ts')), false);

    const state = JSON.parse(fs.readFileSync(path.join(controlDirFor(h.ws), 'state.json'), 'utf8')) as {
      jobs: Record<string, { status: string; sourceHashes?: Record<string, string>; sourceContextFiles?: string[] }>;
    };
    assert.equal(state.jobs['analyst:auth'].status, 'done');
    assert.ok(state.jobs['analyst:auth'].sourceHashes?.['inputs/docs/prd.md']);
    assert.ok(state.jobs['analyst:auth'].sourceContextFiles?.includes('inputs/docs/'));
  } finally {
    cleanupHarness(h);
  }
});

// ---------------------------------------------------------------- standalone single-role calls

test('standalone --only calls each stage and role alias alone, stopping at its matching pipeline stage', async () => {
  const h = makeHarness();
  try {
    const runOnly = async (selector: string): Promise<EngineOutcome> => {
      const outcome = await runPipeline(h.options({ onlyStage: selector }));
      const exit = resolvePipelineExitCode(outcome, { workspaceDir: h.ws });
      if (selector === 'verify') {
        assert.equal(exit.code, EXIT_CODES.GREEN, `${selector}: ${outcome.message}`);
      } else {
        assert.equal(exit.code, EXIT_CODES.GREEN, `${selector}: ${exit.reason}`);
        assert.equal(exit.reason, 'stage_range_completed', selector);
      }
      assert.equal(outcome.stageRange?.from, outcome.stageRange?.to, selector);
      return outcome;
    };

    const watcher = await runOnly('watcher');
    assert.equal(watcher.status, 'completed');
    assert.equal(watcher.stage, 'watch_and_strategy');
    assert.match(watcher.message, /after watcher/);

    const strategist = await runOnly('strategist');
    assert.equal(strategist.status, 'completed');
    assert.equal(strategist.stage, 'watch_and_strategy');
    assert.match(strategist.message, /after strategist/);
    assert.equal(h.countRole('strategist'), 1);

    const analyst = await runOnly('analyst');
    assert.equal(analyst.status, 'completed');
    assert.equal(analyst.stage, 'analysis');
    assert.match(analyst.message, /after analyst/);
    assert.equal(h.countRole('analyst'), 1);

    const testability = await runOnly('testability-judge');
    assert.equal(testability.status, 'completed');
    assert.equal(testability.stage, 'testability');
    assert.match(testability.message, /after testability/);
    assert.equal(h.countRole('testability-judge'), 0, 'known test ids skip the judge');

    const automationApi = await runOnly('automation-api');
    assert.equal(automationApi.status, 'completed');
    assert.equal(automationApi.stage, 'automation');
    assert.match(automationApi.message, /after automation/);
    assert.equal(h.countRole('automation-api'), 1);
    assert.equal(h.countRole('automation-web'), 0);

    const automationWeb = await runOnly('automation-web');
    assert.equal(automationWeb.status, 'completed');
    assert.equal(automationWeb.stage, 'automation');
    assert.equal(h.countRole('automation-web'), 1);
    assert.equal(h.countRole('automation-api'), 1, 'automation-api is not rerun');

    const execution = await runOnly('execution');
    assert.equal(execution.status, 'completed');
    assert.equal(execution.stage, 'execution');
    assert.match(execution.message, /after execution/);
    assert.equal(h.suiteRuns, 1);
    assert.ok(execution.state.executionSummary?.executionId);

    const triage = await runOnly('triage-drafter');
    assert.equal(triage.status, 'completed');
    assert.equal(triage.stage, 'triage');
    assert.match(triage.message, /after triage/);
    assert.equal(h.countRole('triage-drafter'), 0, 'a clean execution needs no triage');

    const repair = await runOnly('repair-proposer');
    assert.equal(repair.status, 'completed');
    assert.equal(repair.stage, 'repair');
    assert.match(repair.message, /after repair/);
    assert.equal(h.countRole('repair-proposer'), 0, 'no triage repair requests');

    const audit = await runOnly('auditor');
    assert.equal(audit.status, 'completed');
    assert.equal(audit.stage, 'audit');
    assert.match(audit.message, /after audit/);
    assert.equal(h.countRole('auditor'), 1);

    const callsBeforeVerify = h.calls.length;
    const verify = await runOnly('verify');
    assert.equal(verify.status, 'completed');
    assert.equal(verify.stage, 'completed');
    assert.match(verify.message, /zero pending findings/);
    assert.equal(h.calls.length, callsBeforeVerify, 'verify makes no model calls');
    assert.equal(h.suiteRuns, 1, 'verify does not rerun the suite');
    assert.equal(h.countRole('watcher'), 0, 'the watcher was skipped in this workspace');
  } finally {
    cleanupHarness(h);
  }
});

test('--only testability-judge runs the judge when a test id is missing and stops after testability', async () => {
  const h = makeHarness({ missingTestId: true });
  try {
    const authored = await runPipeline(h.options({ fromStage: 'strategist', toStage: 'analyst' }));
    assert.equal(authored.status, 'completed', authored.message);
    const judge = await runPipeline(h.options({
      onlyStage: 'testability',
      pageTextCollector: async () => ({ 'missing-testid': 'Sign in form visible' }),
    }));
    assert.equal(judge.status, 'completed', judge.message);
    assert.equal(judge.stage, 'testability');
    assert.match(judge.message, /after testability/);
    assert.equal(h.countRole('testability-judge'), 1);
    assert.equal(resolvePipelineExitCode(judge, { workspaceDir: h.ws }).code, EXIT_CODES.GREEN);
    const decisions = JSON.parse(fs.readFileSync(path.join(h.ws, 'work', 'testability.json'), 'utf8')) as {
      decisions: Array<{ test_id: string; verdict: string }>;
    };
    assert.equal(decisions.decisions[0].test_id, 'missing-testid');
    assert.equal(decisions.decisions[0].verdict, 'testid-request');
  } finally {
    cleanupHarness(h);
  }
});

// ---------------------------------------------------------------- two loops

test('two loops: --loop authoring stops after Stage 5 with zero suite runs; --loop execution runs Stage 6 to Stage 9 with zero authoring calls', async () => {
  const h = makeHarness();
  try {
    const authoring = await runPipeline(h.options({ loop: 'authoring' }));
    assert.equal(authoring.status, 'completed', authoring.message);
    assert.equal(authoring.stage, 'automation');
    assert.match(authoring.message, /after automation/);
    assert.equal(authoring.stageRange?.from, 'watcher');
    assert.equal(authoring.stageRange?.to, 'automation');
    assert.equal(authoring.stageRange?.stoppedEarly, true);
    assert.equal(h.suiteRuns, 0, 'the authoring loop never runs the suite');
    const authoringExit = resolvePipelineExitCode(authoring, { workspaceDir: h.ws });
    assert.equal(authoringExit.code, EXIT_CODES.GREEN);
    assert.equal(authoringExit.reason, 'stage_range_completed');
    assert.equal(authoring.state.executionSummary, undefined);
    assert.equal(h.countRole('automation-api'), 1);
    assert.equal(h.countRole('automation-web'), 1);

    const callsBeforeExecution = h.calls.length;
    const execution = await runPipeline(h.options({ loop: 'execution' }));
    assert.equal(execution.status, 'completed', execution.message);
    assert.equal(execution.stage, 'completed');
    assert.equal(execution.stageRange?.from, 'execution');
    assert.equal(execution.stageRange?.to, 'verify');
    assert.equal(execution.stageRange?.stoppedEarly, false);
    assert.equal(h.suiteRuns, 1);
    for (const role of ['watcher', 'strategist', 'analyst', 'testability-judge', 'automation-api', 'automation-web']) {
      assert.equal(h.calls.slice(callsBeforeExecution).filter((call) => call.role.id === role).length, 0, `${role} is not called in the execution loop`);
    }
    assert.ok(execution.state.jobs['auditor:auth'], 'the execution loop still audits');
    assert.equal(resolvePipelineExitCode(execution, { workspaceDir: h.ws }).code, EXIT_CODES.GREEN);
  } finally {
    cleanupHarness(h);
  }
});

test('--only execution exits 1 when a test fails, and failing runs can be triaged, repaired, audited and verified alone', async () => {
  const h = makeHarness({ failCases: ['signin-001'], triageRepair: true });
  try {
    const authoring = await runPipeline(h.options({ loop: 'authoring' }));
    assert.equal(authoring.status, 'completed', authoring.message);

    const execution = await runPipeline(h.options({ onlyStage: 'execution' }));
    assert.equal(execution.status, 'completed', execution.message);
    assert.equal(execution.stage, 'execution');
    assert.match(execution.message, /after execution/);
    assert.equal(h.suiteRuns, 1);
    const executionExit = resolvePipelineExitCode(execution, { workspaceDir: h.ws });
    assert.equal(executionExit.code, EXIT_CODES.FAILURE);
    assert.equal(executionExit.reason, 'failing_tests');
    assert.deepEqual(execution.state.executionSummary?.failingCases, ['signin-001']);

    const triage = await runPipeline(h.options({ onlyStage: 'triage-drafter' }));
    assert.equal(triage.status, 'completed', triage.message);
    assert.equal(triage.stage, 'triage');
    assert.equal(h.countRole('triage-drafter'), 1);
    const triageExit = resolvePipelineExitCode(triage, { workspaceDir: h.ws });
    assert.equal(triageExit.code, EXIT_CODES.FAILURE, 'stopping at a post-execution stage still reports failing tests');

    const repair = await runPipeline(h.options({ onlyStage: 'repair-proposer' }));
    assert.equal(repair.status, 'completed', repair.message);
    assert.equal(repair.stage, 'repair');
    assert.equal(h.countRole('repair-proposer'), 1);
    assert.ok(fs.existsSync(path.join(h.ws, 'work', 'repair-packets', 'auth', 'signin-001.json')));

    const audit = await runPipeline(h.options({ onlyStage: 'auditor' }));
    assert.equal(audit.status, 'completed', audit.message);
    assert.equal(audit.stage, 'audit');
    assert.ok(h.countRole('auditor') >= 1);
    assert.ok(fs.existsSync(path.join(h.ws, 'work', 'audit.json')));

    const verify = await runPipeline(h.options({ onlyStage: 'verify' }));
    assert.equal(verify.status, 'completed', verify.message);
    assert.equal(verify.stage, 'completed');
    assert.match(verify.message, /zero pending findings/);
    assert.equal(resolvePipelineExitCode(verify, { workspaceDir: h.ws }).code, EXIT_CODES.FAILURE);
    assert.equal(resolvePipelineExitCode(verify, { workspaceDir: h.ws }).reason, 'failing_tests');

    // A range that stops before Stage 6 never reports the failing tests of an
    // earlier execution.
    const analyst = await runPipeline(h.options({ onlyStage: 'analyst' }));
    assert.equal(analyst.status, 'completed', analyst.message);
    assert.ok(analyst.state.executionSummary?.failed, 'the earlier execution still failed');
    assert.equal(resolvePipelineExitCode(analyst, { workspaceDir: h.ws }).code, EXIT_CODES.GREEN);
    assert.equal(resolvePipelineExitCode(analyst, { workspaceDir: h.ws }).reason, 'stage_range_completed');
  } finally {
    cleanupHarness(h);
  }
});

// ---------------------------------------------------------------- stale inputs and prerequisites

test('stale upstream authoring sources fail closed before any automation call and exit 3', async () => {
  const h = makeHarness();
  try {
    const authored = await runPipeline(h.options({ fromStage: 'strategist', toStage: 'analyst' }));
    assert.equal(authored.status, 'completed', authored.message);
    assert.equal(h.countRole('analyst'), 1);
    const automationBefore = h.countRole('automation-api') + h.countRole('automation-web');

    const prd = path.join(h.ws, 'inputs', 'docs', 'prd.md');
    fs.appendFileSync(prd, '\nA changed requirement.\n');

    const stale = await runPipeline(h.options({ fromStage: 'automation', toStage: 'automation' }));
    assert.equal(stale.status, 'failed');
    assert.ok(stale.staleInputs && stale.staleInputs.length > 0);
    const analystReport = stale.staleInputs.find((item) => item.jobId === 'analyst:auth');
    assert.ok(analystReport, `missing analyst:auth report: ${JSON.stringify(stale.staleInputs)}`);
    assert.equal(analystReport.stage, 'analyst');
    assert.equal(analystReport.outputPath, 'work/cases/auth.json');
    assert.deepEqual(analystReport.changedSources, ['inputs/docs/prd.md']);
    assert.match(analystReport.reason, /inputs\/docs\/prd\.md/);
    assert.match(stale.message, /stale upstream inputs/);
    assert.equal(h.countRole('automation-api') + h.countRole('automation-web'), automationBefore, 'no automation model call on stale inputs');
    const exit = resolvePipelineExitCode(stale, { workspaceDir: h.ws });
    assert.equal(exit.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(exit.reason, 'stale_inputs');

    const cli = await captureMain(['run', '--workspace', h.ws, '--from', 'automation', '--to', 'automation'], h.cliDeps());
    assert.equal(cli.code, EXIT_CODES.INFRA_OR_PAUSED, cli.stderr || cli.stdout);
    assert.match(cli.stdout, /exit code: 3 \(stale_inputs\)/);
    assert.match(cli.stderr, /stale input: stage=analyst job=analyst:auth/);
    assert.match(cli.stderr, /inputs\/docs\/prd\.md/);
    assert.equal(h.countRole('automation-api') + h.countRole('automation-web'), automationBefore, 'CLI stale failure makes no automation call');
  } finally {
    cleanupHarness(h);
  }
});

test('stale Stage 6 execution fails closed when a spec or the application build changes, naming execution', async () => {
  const h = makeHarness();
  try {
    const authoring = await runPipeline(h.options({ loop: 'authoring' }));
    assert.equal(authoring.status, 'completed', authoring.message);
    const execution = await runPipeline(h.options({ onlyStage: 'execution', appBuild: 'sha-111' }));
    assert.equal(execution.status, 'completed', execution.message);
    assert.equal(execution.state.executionSummary?.appBuild, 'sha-111');
    assert.equal(h.suiteRuns, 1);

    const staleBuild = await runPipeline(h.options({ fromStage: 'triage', appBuild: 'sha-222' }));
    assert.equal(staleBuild.status, 'failed');
    const buildReport = staleBuild.staleInputs?.find((item) => item.stage === 'execution');
    assert.ok(buildReport, JSON.stringify(staleBuild.staleInputs));
    assert.equal(buildReport.jobId, 'execution');
    assert.equal(buildReport.outputPath, 'state.json');
    assert.ok(buildReport.changedSources.includes('app-build'));
    assert.equal(resolvePipelineExitCode(staleBuild, { workspaceDir: h.ws }).code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(resolvePipelineExitCode(staleBuild, { workspaceDir: h.ws }).reason, 'stale_inputs');
    assert.equal(h.countRole('triage-drafter'), 0, 'stale execution makes no triage call');

    const spec = path.join(h.ws, 'e2e', 'web', 'signin-001-auto.spec.ts');
    fs.appendFileSync(spec, '\n// changed spec\n');
    const staleSpec = await runPipeline(h.options({ fromStage: 'audit', appBuild: 'sha-111' }));
    assert.equal(staleSpec.status, 'failed');
    const specReport = staleSpec.staleInputs?.find((item) => item.stage === 'execution');
    assert.ok(specReport, JSON.stringify(staleSpec.staleInputs));
    assert.ok(specReport.changedSources.includes('specs'));
    assert.equal(resolvePipelineExitCode(staleSpec, { workspaceDir: h.ws }).code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(h.countRole('auditor'), 0, 'stale execution makes no auditor call');

    // A changed spec is not a stale authoring input: the execution loop runs
    // a new execution of the committed specs instead of failing.
    const executionLoop = await runPipeline(h.options({ loop: 'execution', appBuild: 'sha-111' }));
    assert.equal(executionLoop.status, 'completed', executionLoop.message);
    assert.equal(executionLoop.staleInputs, undefined);
    assert.equal(h.suiteRuns, 2, 'the changed spec runs in a new execution');
    assert.notEqual(executionLoop.state.executionSummary?.executionId, execution.state.executionSummary?.executionId);
  } finally {
    cleanupHarness(h);
  }
});

test('missing prerequisites fail closed with zero model calls', async () => {
  const h1 = makeHarness();
  try {
    const noStrategy = await runPipeline(h1.options({ fromStage: 'analyst', toStage: 'analyst' }));
    assert.equal(noStrategy.status, 'failed');
    assert.match(noStrategy.message, /cannot start at analyst: stale upstream inputs: dec-strategy: no approved strategy in Decision Inbox/);
    assert.deepEqual(noStrategy.staleInputs?.map((item) => [item.stage, item.jobId]), [['strategist', 'dec-strategy']]);
    assert.equal(resolvePipelineExitCode(noStrategy, { workspaceDir: h1.ws }).reason, 'stale_inputs');
    assert.equal(h1.calls.length, 0, 'no model turn before the prerequisite check');
  } finally {
    cleanupHarness(h1);
  }

  const h2 = makeHarness();
  try {
    const strategist = await runPipeline(h2.options({ onlyStage: 'strategist' }));
    assert.equal(strategist.status, 'completed', strategist.message);
    assert.equal(h2.calls.length, 1);
    assert.equal(fs.existsSync(path.join(h2.ws, 'work', 'cases', 'auth.json')), false);

    const missingCases = await runPipeline(h2.options({ fromStage: 'automation', toStage: 'automation' }));
    assert.equal(missingCases.status, 'failed');
    assert.match(missingCases.message, /cannot start at automation: stale upstream inputs: /);
    assert.match(missingCases.message, /saved area cases for auth: work\/cases\/auth\.json is missing/);
    const reasons = missingCases.staleInputs?.map((item) => `${item.jobId}: ${item.reason}`) ?? [];
    assert.ok(reasons.includes('analyst:auth: analyst:auth has no completed run in this workspace'), JSON.stringify(reasons));
    assert.equal(h2.calls.length, 1, 'no automation model call without saved cases');
    // A missing prerequisite is reported like a stale input: exit 3, not a test failure.
    assert.equal(resolvePipelineExitCode(missingCases, { workspaceDir: h2.ws }).code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(resolvePipelineExitCode(missingCases, { workspaceDir: h2.ws }).reason, 'stale_inputs');
  } finally {
    cleanupHarness(h2);
  }
});

// ---------------------------------------------------------------- upstream checks follow the current inputs

function editState(ws: string, edit: (state: { jobs: Record<string, Record<string, unknown>> }) => void): void {
  const file = path.join(controlDirFor(ws), 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs: Record<string, Record<string, unknown>> };
  edit(state);
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
}

test('upstream checks cover the jobs the current inputs need: orphan records never block, unfinished jobs fail closed', async () => {
  const h = makeHarness();
  try {
    const authoring = await runPipeline(h.options({ loop: 'authoring' }));
    assert.equal(authoring.status, 'completed', authoring.message);

    // Records left by an area or shard the strategy no longer has, whose
    // sources have since changed, are not upstream of anything.
    editState(h.ws, (state) => {
      state.jobs['automation-web:legacy'] = {
        ...state.jobs['automation-web:auth'],
        jobId: 'automation-web:legacy',
        area: 'legacy',
        sourceContextFiles: ['work/cases/legacy.json'],
        sourceHashes: { 'work/cases/legacy.json': '0'.repeat(64) },
      };
      state.jobs['analyst:removed'] = {
        ...state.jobs['analyst:auth'],
        jobId: 'analyst:removed',
        area: 'removed',
        status: 'failed',
      };
    });
    const execution = await runPipeline(h.options({ loop: 'execution' }));
    assert.equal(execution.status, 'completed', execution.message);
    assert.equal(h.suiteRuns, 1);

    // An upstream job the current strategy needs but that did not finish is
    // never trusted, even when an output file is on disk.
    editState(h.ws, (state) => {
      state.jobs['analyst:auth'].status = 'failed';
    });
    const callsBefore = h.calls.length;
    const stale = await runPipeline(h.options({ loop: 'execution' }));
    assert.equal(stale.status, 'failed');
    const report = stale.staleInputs?.find((item) => item.jobId === 'analyst:auth');
    assert.match(report?.reason ?? '', /did not complete \(status failed\)/, JSON.stringify(stale.staleInputs));
    assert.equal(h.calls.length, callsBefore, 'no model call');
    assert.equal(h.suiteRuns, 1, 'no suite run on an unfinished upstream job');
    assert.equal(stale.state.stage, 'completed', 'a stale-input failure leaves the pipeline stage alone');
    assert.equal(resolvePipelineExitCode(stale, { workspaceDir: h.ws }).code, EXIT_CODES.INFRA_OR_PAUSED);
  } finally {
    cleanupHarness(h);
  }
});

test('a checkpoint saved before source hashes fails closed, and a full-run checkpoint reuse backfills the hashes', async () => {
  const h = makeHarness();
  try {
    const authoring = await runPipeline(h.options({ loop: 'authoring' }));
    assert.equal(authoring.status, 'completed', authoring.message);
    editState(h.ws, (state) => {
      for (const job of Object.values(state.jobs)) {
        delete job.sourceHashes;
        delete job.sourceContextFiles;
      }
    });
    const legacy = await runPipeline(h.options({ loop: 'execution' }));
    assert.equal(legacy.status, 'failed');
    const jobs = (legacy.staleInputs ?? []).map((item) => item.jobId).sort();
    assert.deepEqual(jobs, ['analyst:auth', 'automation-api:auth', 'automation-web:auth', 'strategist', 'watcher']);
    for (const item of legacy.staleInputs ?? []) assert.match(item.reason, /no recorded source hashes/);
    assert.equal(h.suiteRuns, 0);

    const callsBefore = h.calls.length;
    const again = await runPipeline(h.options({ loop: 'authoring' }));
    assert.equal(again.status, 'completed', again.message);
    assert.equal(h.calls.length, callsBefore, 'every authoring job is a checkpoint hit');
    for (const jobId of ['strategist', 'analyst:auth', 'automation-api:auth', 'automation-web:auth']) {
      assert.ok(again.state.jobs[jobId].sourceHashes, `${jobId} hashes backfilled`);
    }
    const execution = await runPipeline(h.options({ loop: 'execution' }));
    assert.equal(execution.status, 'completed', execution.message);
  } finally {
    cleanupHarness(h);
  }
});

test('an edited approved strategy makes the saved cases stale even though no source file changed', async () => {
  const h = makeHarness();
  try {
    const authoring = await runPipeline(h.options({ loop: 'authoring' }));
    assert.equal(authoring.status, 'completed', authoring.message);
    const controlDir = controlDirFor(h.ws);
    const approved = getApprovedStrategy(controlDir);
    assert.ok(approved);
    const edited = { ...approved, groups: approved.groups.map((g) => ({ ...g, why: `${g.why} (owner narrowed the scope)` })) };
    decideItem(controlDir, 'dec-strategy', 'edited', 'human:owner', 'narrowed', edited);

    const stale = await runPipeline(h.options({ loop: 'execution' }));
    assert.equal(stale.status, 'failed');
    const report = stale.staleInputs?.find((item) => item.jobId === 'analyst:auth');
    assert.ok(report, JSON.stringify(stale.staleInputs));
    assert.deepEqual(report.changedSources, ['approved-strategy']);
    assert.equal(h.suiteRuns, 0, 'cases written for the old strategy are never executed');
  } finally {
    cleanupHarness(h);
  }
});

test('the watcher skip records its packet hash, so a packet that later has watch items is stale', async () => {
  const h = makeHarness();
  try {
    const watcher = await runPipeline(h.options({ onlyStage: 'watcher' }));
    assert.equal(watcher.status, 'completed', watcher.message);
    const record = watcher.state.jobs['watcher'];
    assert.equal(record.status, 'skipped');
    const packetPath = record.sourceContextFiles?.[0];
    assert.ok(packetPath && record.sourceHashes?.[packetPath], 'the skipped watcher records its packet hash');

    const strategist = await runPipeline(h.options({ onlyStage: 'strategist' }));
    assert.equal(strategist.status, 'completed', strategist.message);

    const packet = JSON.parse(fs.readFileSync(path.join(h.ws, packetPath), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(h.ws, packetPath), JSON.stringify({ ...packet, changedTickets: [{ key: 'NEW-1' }] }, null, 2));
    const callsBefore = h.calls.length;
    const stale = await runPipeline(h.options({ onlyStage: 'strategist' }));
    assert.equal(stale.status, 'failed');
    assert.deepEqual(stale.staleInputs?.map((item) => [item.stage, item.jobId, item.changedSources]), [['watcher', 'watcher', [packetPath]]]);
    assert.equal(h.calls.length, callsBefore);
  } finally {
    cleanupHarness(h);
  }
});

test('flow verification: a skipped Stage 4 restores the pre-flow answer, so Stage 5 reuses its checkpoint and Stage 6b settles each new execution', async () => {
  const h = makeHarness({ flowVerification: true, failCases: ['signin-001'] });
  const pageTextCollector = async () => ({ 'missing-testid': 'Sign in form visible' });
  const testabilityFile = path.join(h.ws, 'work', 'testability.json');
  const readDecisions = () => (JSON.parse(fs.readFileSync(testabilityFile, 'utf8')) as {
    decisions: Array<{ verdict: string; stage?: string; execution_id?: string }>;
  }).decisions;
  try {
    const first = await runPipeline(h.options({ toStage: 'execution', appBuild: 'sha-111', pageTextCollector }));
    assert.equal(first.status, 'completed', first.message);
    const firstExecution = first.state.executionSummary?.executionId;
    assert.ok(firstExecution);
    assert.equal(h.countJob('testability-judge:post-flow'), 1);
    assert.deepEqual(readDecisions().map((d) => [d.verdict, d.stage, d.execution_id]), [['testid-request', 'post-flow', firstExecution]]);

    // A stale-input failure writes nothing back.
    const settledText = fs.readFileSync(testabilityFile, 'utf8');
    const prd = path.join(h.ws, 'inputs', 'docs', 'prd.md');
    const prdText = fs.readFileSync(prd, 'utf8');
    fs.appendFileSync(prd, '\nChanged.\n');
    const stale = await runPipeline(h.options({ onlyStage: 'execution', appBuild: 'sha-222', pageTextCollector }));
    assert.equal(stale.status, 'failed');
    assert.equal(fs.readFileSync(testabilityFile, 'utf8'), settledText, 'the settled view is untouched');
    fs.writeFileSync(prd, prdText);

    // Stage 5 alone sees the judge's pre-flow answer, exactly as after Stage 4.
    const automationCalls = h.countRole('automation-api') + h.countRole('automation-web');
    const automation = await runPipeline(h.options({ fromStage: 'automation', toStage: 'automation', pageTextCollector }));
    assert.equal(automation.status, 'completed', automation.message);
    assert.equal(h.countRole('automation-api') + h.countRole('automation-web'), automationCalls, 'the automation checkpoint is reused');
    assert.deepEqual(readDecisions().map((d) => d.verdict), ['needs-flow-verification']);

    // A new build: Stage 6 alone runs a new execution and settles it again.
    const second = await runPipeline(h.options({ onlyStage: 'execution', appBuild: 'sha-222', pageTextCollector }));
    assert.equal(second.status, 'completed', second.message);
    const secondExecution = second.state.executionSummary?.executionId;
    assert.ok(secondExecution && secondExecution !== firstExecution);
    assert.equal(h.suiteRuns, 2);
    assert.equal(h.countJob('testability-judge:post-flow'), 2, 'the post-flow judge settles the new execution');
    assert.deepEqual(readDecisions().map((d) => [d.verdict, d.stage, d.execution_id]), [['testid-request', 'post-flow', secondExecution]]);
  } finally {
    cleanupHarness(h);
  }
});

test('triage skipped for a green execution is stale once a later execution fails', async () => {
  const h = makeHarness();
  try {
    assert.equal((await runPipeline(h.options({ loop: 'authoring' }))).status, 'completed');
    assert.equal((await runPipeline(h.options({ onlyStage: 'execution', appBuild: 'sha-111' }))).status, 'completed');
    const triage = await runPipeline(h.options({ onlyStage: 'triage', appBuild: 'sha-111' }));
    assert.equal(triage.status, 'completed', triage.message);
    assert.equal(triage.state.jobs['triage-drafter'].status, 'skipped');

    h.setFailing(['signin-001']);
    const failing = await runPipeline(h.options({ onlyStage: 'execution', appBuild: 'sha-222' }));
    assert.equal(failing.status, 'completed', failing.message);
    assert.deepEqual(failing.state.executionSummary?.failingCases, ['signin-001']);

    const callsBefore = h.calls.length;
    const stale = await runPipeline(h.options({ fromStage: 'repair', appBuild: 'sha-222' }));
    assert.equal(stale.status, 'failed');
    const report = stale.staleInputs?.find((item) => item.jobId === 'triage-drafter');
    assert.match(report?.reason ?? '', /was skipped, but the current inputs need it/, JSON.stringify(stale.staleInputs));
    assert.equal(h.calls.length, callsBefore, 'no repair or audit call on an empty triage');
    assert.equal(resolvePipelineExitCode(stale, { workspaceDir: h.ws }).reason, 'stale_inputs');

    const fixed = await runPipeline(h.options({ fromStage: 'triage', appBuild: 'sha-222' }));
    assert.equal(fixed.status, 'completed', fixed.message);
    assert.equal(h.countRole('triage-drafter'), 1);
    assert.equal(resolvePipelineExitCode(fixed, { workspaceDir: h.ws }).reason, 'failing_tests');
  } finally {
    cleanupHarness(h);
  }
});

test('--only verify keeps the repair items this execution raised (findings included) and supersedes the rest', async () => {
  const h = makeHarness({ failCases: ['signin-001'], triageRepair: true });
  try {
    assert.equal((await runPipeline(h.options({ loop: 'authoring' }))).status, 'completed');
    for (const stage of ['execution', 'triage', 'repair', 'audit']) {
      const outcome = await runPipeline(h.options({ onlyStage: stage }));
      assert.equal(outcome.status, 'completed', `${stage}: ${outcome.message}`);
    }
    const controlDir = controlDirFor(h.ws);
    const evaluatedPath = path.join(controlDir, 'repair', 'auth.evaluated.json');
    const evaluated = JSON.parse(fs.readFileSync(evaluatedPath, 'utf8')) as { execution_id: string; patches: unknown[] };
    // What Stage 7b records for a patch stopped as an unannounced app change.
    const patch = {
      patch_id: 'fix-signin-001',
      case_id: 'signin-001',
      spec_file: 'e2e/web/signin-001-auto.spec.ts',
      triage_ref: 'work/triage.json',
      kind: 'locator',
      provenance: { type: 'test-defect' },
      edits: [],
      item_ids_before: ['signin-001.1.a'],
      item_ids_after: ['signin-001.1.a'],
      rationale: 'locator moved',
      decision: 'stopped-by-checks',
      rejection_reasons: [`the app changed (email-input) without an announcement in work/watch.json; ${ROUTE_FINDING}`],
    };
    fs.writeFileSync(evaluatedPath, JSON.stringify({ ...evaluated, patches: [patch] }, null, 2));
    upsertDecision(controlDir, { id: 'dec-repair-fix-signin-001', stage: 'findings', kind: 'repair-proposal', title: 'Stopped repair fix-signin-001 (signin-001)', payload: patch });
    upsertDecision(controlDir, { id: 'dec-repair-finding-signin-001', stage: 'findings', kind: 'clarification', title: 'App changed without an announcement: signin-001', payload: { id: 'repair-finding-signin-001' } });
    upsertDecision(controlDir, { id: 'dec-repair-fix-old-case', stage: 'findings', kind: 'repair-proposal', title: 'Approve repair fix-old-case (old-case)', payload: { patch_id: 'fix-old-case' } });

    const callsBefore = h.calls.length;
    const verify = await runPipeline(h.options({ onlyStage: 'verify' }));
    assert.equal(verify.status, 'awaiting_decision', verify.message);
    assert.equal(h.calls.length, callsBefore, 'verify makes no model call');
    const status = new Map(loadInbox(controlDir).items.map((item) => [item.id, item.status]));
    assert.equal(status.get('dec-repair-fix-signin-001'), 'pending');
    assert.equal(status.get('dec-repair-finding-signin-001'), 'pending', 'the unannounced-app-change finding stays active');
    assert.equal(status.get('dec-repair-fix-old-case'), 'superseded', 'an item this execution did not raise is superseded');
  } finally {
    cleanupHarness(h);
  }
});

// ---------------------------------------------------------------- CLI wiring

function completedOutcome(stage: EngineOutcome['stage'] = 'completed'): EngineOutcome {
  return {
    status: 'completed',
    stage,
    message: 'done',
    state: { version: 2, stage, jobs: {}, updatedAt: '2026-12-16T00:00:00.000Z' },
  };
}

test('CLI run/resume forward --from, --to, --only and --loop, and reject invalid combinations with exit 3', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-stage-cli-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const calls: EngineOptions[] = [];
  const deps: CliDeps = {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      calls.push(opts);
      return completedOutcome('completed');
    },
  };
  try {
    const fromTo = await captureMain(['run', '--workspace', ws, '--from', 'strategist', '--to', 'analyst'], deps);
    assert.equal(fromTo.code, EXIT_CODES.GREEN, fromTo.stderr || fromTo.stdout);
    assert.equal(calls.at(-1)?.fromStage, 'strategist');
    assert.equal(calls.at(-1)?.toStage, 'analyst');
    assert.equal(calls.at(-1)?.onlyStage, undefined);
    assert.equal(calls.at(-1)?.loop, undefined);

    const only = await captureMain(['resume', '--workspace', ws, '--only', 'automation-web'], deps);
    assert.equal(only.code, EXIT_CODES.GREEN, only.stderr || only.stdout);
    assert.equal(calls.at(-1)?.onlyStage, 'automation-web');
    assert.equal(calls.at(-1)?.fromStage, undefined);
    assert.equal(calls.at(-1)?.toStage, undefined);

    const loop = await captureMain(['run', '--workspace', ws, '--loop', 'execution'], deps);
    assert.equal(loop.code, EXIT_CODES.GREEN, loop.stderr || loop.stdout);
    assert.equal(calls.at(-1)?.loop, 'execution');

    const before = calls.length;
    for (const argv of [
      ['run', '--workspace', ws, '--only', 'analyst', '--from', 'watcher'],
      ['run', '--workspace', ws, '--loop', 'authoring', '--to', 'automation'],
      ['run', '--workspace', ws, '--from', 'automation', '--to', 'analyst'],
      ['resume', '--workspace', ws, '--only', 'deployer'],
      ['resume', '--workspace', ws, '--loop', 'nightly'],
      ['run', '--workspace', ws, '--from', 'automation-api', '--to', 'automation-web'],
      ['run', '--workspace', ws, '--from', 'automation-web'],
      ['resume', '--workspace', ws, '--from', 'automation-api', '--to', 'execution'],
    ]) {
      const invalid = await captureMain(argv, deps);
      assert.equal(invalid.code, EXIT_CODES.INFRA_OR_PAUSED, `${argv.join(' ')}: ${invalid.stderr || invalid.stdout}`);
      assert.match(invalid.stderr, /v2 error: /);
    }
    assert.equal(calls.length, before, 'invalid stage flags never reach the pipeline');

    // A stage-limited green outcome resolves to 0 (stage_range_completed).
    const stageLimited: EngineOutcome = {
      ...completedOutcome('analysis'),
      stageRange: resolveStageRange({ only: 'analyst' }),
    };
    assert.equal(resolvePipelineExitCode(stageLimited).code, EXIT_CODES.GREEN);
    assert.equal(resolvePipelineExitCode(stageLimited).reason, 'stage_range_completed');
    const inconsistent: EngineOutcome = {
      ...stageLimited,
      stage: 'automation',
    };
    assert.equal(resolvePipelineExitCode(inconsistent).code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.equal(resolvePipelineExitCode(inconsistent).reason, 'inconsistent_stage');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A split fake target for the pre-flight of a CLI subprocess. The child must be
// spawned asynchronously: these servers answer from this process.
async function startFakeTarget(): Promise<{ env: Record<string, string>; close: () => void }> {
  const listen = async (handler: http.RequestListener) => {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { server, port, url: `http://127.0.0.1:${port}` };
  };
  const api = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end('{}');
  });
  const web = await listen((req, res) => {
    const script = req.url === '/app.js';
    res.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html' });
    res.end(script ? `const api="${api.url}";` : '<script src="/app.js"></script>');
  });
  return {
    env: { API_URL: api.url, BE_PORT: String(api.port), WEB_URL: web.url, WEB_PORT: String(web.port) },
    close: () => {
      for (const { server } of [api, web]) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
}

async function spawnCli(argv: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ['v2/cli.ts', ...argv], { cwd: ROOT, env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += String(chunk)));
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { status, stdout, stderr };
}

test('CLI subprocess: invalid stage flags exit 3, stale inputs exit 3, and a stage-limited completion exits 0', async () => {
  for (const argv of [
    ['run', '--workspace', '/nonexistent', '--only', 'deployer'],
    ['run', '--workspace', '/nonexistent', '--from', 'automation', '--to', 'analyst'],
    ['resume', '--workspace', '/nonexistent', '--loop', 'nightly'],
    ['run', '--workspace', '/nonexistent', '--only', 'analyst', '--from', 'watcher'],
  ]) {
    const result = spawnSync(process.execPath, ['v2/cli.ts', ...argv], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(result.status, EXIT_CODES.INFRA_OR_PAUSED, `${argv.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /v2 error: /);
  }

  const h = makeHarness();
  try {
    const authored = await runPipeline(h.options({ fromStage: 'strategist', toStage: 'analyst' }));
    assert.equal(authored.status, 'completed', authored.message);
    assert.equal(h.countRole('analyst'), 1);

    // Stage-limited completion reuses the saved analyst output with no model call.
    const green = spawnSync(process.execPath, ['v2/cli.ts', 'run', '--workspace', h.ws, '--only', 'analyst'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(green.status, EXIT_CODES.GREEN, `${green.stdout}\n${green.stderr}`);
    assert.match(green.stdout, /status=completed stage=analysis/);
    assert.match(green.stdout, /exit code: 0 \(stage_range_completed\)/);
    assert.equal(h.countRole('analyst'), 1, 'the cached analyst job is reused');

    fs.appendFileSync(path.join(h.ws, 'inputs', 'docs', 'prd.md'), '\nChanged after analysis.\n');
    // This range touches the target, so its pre-flight needs one.
    const target = await startFakeTarget();
    const stale = await spawnCli(['run', '--workspace', h.ws, '--from', 'automation'], target.env).finally(target.close);
    assert.equal(stale.status, EXIT_CODES.INFRA_OR_PAUSED, `${stale.stdout}\n${stale.stderr}`);
    assert.match(stale.stdout, /exit code: 3 \(stale_inputs\)/);
    assert.match(stale.stderr, /stale input: stage=analyst job=analyst:auth/);
    assert.match(stale.stderr, /inputs\/docs\/prd\.md/);
    assert.equal(h.countRole('automation-api') + h.countRole('automation-web'), 0);
  } finally {
    cleanupHarness(h);
  }
});

// ---------------------------------------------------------------- Stage 2 audit regressions

test('Stage 2 regressions: prototype keys in resolveStageRange, traversal/blank context paths, watcher usage preserved', async () => {
  for (const protoKey of ['toString', 'constructor', 'valueOf', '__proto__']) {
    assert.throws(() => resolveStageRange({ only: protoKey }), /unknown --only/);
    assert.throws(() => resolveStageRange({ from: protoKey }), /unknown --from/);
    assert.throws(() => resolveStageRange({ to: protoKey }), /unknown --to/);
    assert.throws(() => resolveStageRange({ loop: protoKey }), /unknown --loop/);
  }
  assert.throws(
    () => resolveStageRange({ only: { toString: () => 'analyst' } as unknown as string }),
    /unknown --only/,
  );

  // Traversal before normalize and blank/non-string entries in sourceContextFiles fail closed as refused.
  const h = makeHarness();
  try {
    const refusedTraversal = diffSourceHashes(h.ws, ['inputs/../inputs/docs/prd.md'], {});
    assert.ok(refusedTraversal.includes('inputs/../inputs/docs/prd.md'), 'traversal segment rejected before normalize');
    const refusedBlank = diffSourceHashes(h.ws, ['   ', '' as string, 123 as unknown as string], {});
    assert.ok(refusedBlank.includes('<invalid-context-path>'), 'blank/non-string context path flagged as refused');

    // Watcher skip preserves historical usage from an earlier watcher run.
    assert.equal((await runPipeline(h.options({ onlyStage: 'watcher' }))).status, 'completed');
    editState(h.ws, (state) => {
      state.jobs['watcher'].attempts = 2;
      state.jobs['watcher'].usage = {
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        costUsd: 0.05,
        basis: 'api-equivalent',
        turns: 3,
        durationMs: 500,
      };
    });
    const skippedAgain = await runPipeline(h.options({ onlyStage: 'watcher' }));
    assert.equal(skippedAgain.status, 'completed');
    assert.equal(skippedAgain.state.jobs['watcher'].status, 'skipped');
    assert.equal(skippedAgain.state.jobs['watcher'].usage.inputTokens, 1200, 'prior watcher usage preserved');
    assert.equal(skippedAgain.state.jobs['watcher'].attempts, 2, 'prior watcher attempts preserved');
  } finally {
    cleanupHarness(h);
  }
});

test('Stage 2 regressions: flowVerification restores settled testability.json on skipped Stage 6 after --only automation', async () => {
  const h = makeHarness({ flowVerification: true, failCases: ['signin-001'] });
  const pageTextCollector = async () => ({ 'missing-testid': 'Sign in form visible' });
  try {
    const full = await runPipeline(h.options({ appBuild: 'sha-111', pageTextCollector }));
    assert.equal(full.status, 'awaiting_decision', full.message);

    // Cached --only automation writes preFlowOut back to work/testability.json.
    const auto = await runPipeline(h.options({ onlyStage: 'automation', appBuild: 'sha-111', pageTextCollector }));
    assert.equal(auto.status, 'completed', auto.message);

    // Subsequent --only verify (skipping Stage 6) restores settled work/testability.json and stays clean!
    const verify = await runPipeline(h.options({ onlyStage: 'verify', appBuild: 'sha-111', pageTextCollector }));
    assert.equal(verify.status, 'awaiting_decision', verify.message);
    assert.equal(verify.staleInputs, undefined);
    const onDisk = JSON.parse(fs.readFileSync(path.join(h.ws, 'work', 'testability.json'), 'utf8')) as {
      decisions: Array<{ verdict: string; stage?: string }>;
    };
    assert.deepEqual(onDisk.decisions.map((d) => [d.verdict, d.stage]), [['testid-request', 'post-flow']]);
  } finally {
    cleanupHarness(h);
  }
});

test('Stage 2 regressions: direct edits to upstream outputs, missing/symlinked specs, and --block-on-decision smoke-only with stage flags', async () => {
  // 1. Direct edits to work/cases, work/automation, work/audit.json, and deleted spec files fail closed.
  const h = makeHarness();
  try {
    const full = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(full.status, 'completed', full.message);

    // Direct tamper to work/audit.json caught by --only verify.
    const auditFile = path.join(h.ws, 'work', 'audit.json');
    const origAudit = fs.readFileSync(auditFile, 'utf8');
    const parsedAudit = JSON.parse(origAudit) as Record<string, unknown>;
    fs.writeFileSync(auditFile, JSON.stringify({ ...parsedAudit, summary: 'tampered' }, null, 2) + '\n');
    const tamperedAudit = await runPipeline(h.options({ onlyStage: 'verify', appBuild: 'sha-111' }));
    assert.equal(tamperedAudit.status, 'failed');
    assert.equal(resolvePipelineExitCode(tamperedAudit, { workspaceDir: h.ws }).code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.ok(tamperedAudit.staleInputs?.some((s) => s.outputPath === 'work/audit.json'));
    fs.writeFileSync(auditFile, origAudit);

    // Direct tamper to work/automation/web-auth.json caught by --loop execution.
    const autoWeb = path.join(h.ws, 'work', 'automation', 'web-auth.json');
    const origAutoWeb = fs.readFileSync(autoWeb, 'utf8');
    fs.writeFileSync(autoWeb, origAutoWeb + '\n');
    const tamperedAuto = await runPipeline(h.options({ loop: 'execution', appBuild: 'sha-111' }));
    assert.equal(tamperedAuto.status, 'failed');
    assert.ok(tamperedAuto.staleInputs?.some((s) => s.jobId === 'automation-web:auth' && s.changedSources.includes('work/automation/web-auth.json')));
    fs.writeFileSync(autoWeb, origAutoWeb);

    // Deleted automated spec file under e2e/web/ caught by --loop execution.
    const specFile = path.join(h.ws, 'e2e', 'web', 'signin-001-auto.spec.ts');
    const origSpec = fs.readFileSync(specFile, 'utf8');
    fs.rmSync(specFile);
    const missingSpec = await runPipeline(h.options({ loop: 'execution', appBuild: 'sha-111' }));
    assert.equal(missingSpec.status, 'failed');
    assert.ok(missingSpec.staleInputs?.some((s) => s.stage === 'automation' && s.changedSources.includes('e2e/web/signin-001-auto.spec.ts')));
    fs.writeFileSync(specFile, origSpec);

    // Direct tamper to work/cases/auth.json caught by --only automation.
    const casesFile = path.join(h.ws, 'work', 'cases', 'auth.json');
    const origCases = fs.readFileSync(casesFile, 'utf8');
    fs.writeFileSync(casesFile, origCases + '\n');
    const tamperedCases = await runPipeline(h.options({ onlyStage: 'automation', appBuild: 'sha-111' }));
    assert.equal(tamperedCases.status, 'failed');
    assert.ok(tamperedCases.staleInputs?.some((s) => s.jobId === 'analyst:auth' && s.changedSources.includes('work/cases/auth.json')));
    fs.writeFileSync(casesFile, origCases);
  } finally {
    cleanupHarness(h);
  }

  // 2. --block-on-decision smoke-only with --only strategist (unapproved -> 2) and --only verify (smoke -> 2).
  const h2 = makeHarness();
  try {
    const strat = await runPipeline(h2.options({ onlyStage: 'strategist', autoAcceptStrategy: false }));
    assert.equal(strat.status, 'awaiting_decision');
    assert.equal(resolvePipelineExitCode(strat, { workspaceDir: h2.ws, policy: 'smoke-only' }).code, EXIT_CODES.AWAITING_DECISION);
  } finally {
    cleanupHarness(h2);
  }
});
