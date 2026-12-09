import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadRolesManifest, validateRolesManifest, type RolesManifest } from '../roles.ts';
import { renderContractsMarkdown, checkContractsUpToDate } from '../contracts.ts';
import { initWorkspace, controlDirFor } from '../orchestrator/workspace.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import { FakeAdapter, EMPTY_USAGE, type AdapterRegistry, type AdapterUsage, type JobRequest } from '../adapters/index.ts';

function tmpWorkspace(prefix: string): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), 'workspace');
}

/**
 * A test-only manifest whose auditor is `api-capped`. The live manifest moves
 * every pipeline role to `subscription`, so the engine's USD pause, role-cap
 * and billing tests need their own api-capped role to stay covered; the
 * FinOps code is independent of which role carries the cap.
 */
function withApiCappedAuditor(manifest: RolesManifest, usdCap = 8): RolesManifest {
  const copy = structuredClone(manifest) as RolesManifest;
  copy.roles.auditor.billing = 'api-capped';
  copy.roles.auditor.usd_cap = usdCap;
  return copy;
}

function activeTicketKeys(ws: string): string[] {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs/tracker/all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  return tracker.tickets
    .filter((ticket) => ticket.status !== 'done' && ticket.type !== 'chore' && ticket.type !== 'task')
    .map((ticket) => ticket.key);
}

function fakeRegistry(
  ws: string,
  costUsd: number | ((req: JobRequest) => number) = 0.01,
  usageOverrides?: (req: JobRequest) => Partial<AdapterUsage>,
  includeMissingTestId = false,
): { fake: FakeAdapter; registry: AdapterRegistry } {
  const fake = new FakeAdapter((req: JobRequest) => {
    const usage = {
      ...EMPTY_USAGE('fake'),
      costUsd: typeof costUsd === 'function' ? costUsd(req) : costUsd,
      turns: 1,
      durationMs: 1,
      ...usageOverrides?.(req),
    };
    const base = { usage, toolTrace: [], denials: [], provider: req.provider, model: req.model };

    if (req.role.id === 'watcher') {
      const watch = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as {
        changedTickets?: Array<{ key: string }>;
      };
      return {
        status: 'ok',
        parsed: {
          date: req.contextFiles[0].match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '2026-03-09',
          tickets: (watch.changedTickets ?? []).map((ticket) => ({
            key: ticket.key,
            group: 'no-test-impact',
            summary: 'Observed',
            next_step: 'None',
          })),
          chat: [],
          quoted_instructions: [],
        },
        ...base,
      };
    }

    if (req.role.id === 'strategist') {
      return {
        status: 'ok',
        parsed: {
          groups: [
            {
              id: 'sign-in',
              area: 'auth',
              title: 'Sign in',
              inputs: ['PRD §1.1', 'API §1.1', ...activeTicketKeys(ws)],
              test_types: ['smoke', 'regression', 'api'],
              why: 'Core entry path',
            },
          ],
          excluded: [],
        },
        ...base,
      };
    }

    if (req.role.id === 'analyst') {
      return {
        status: 'ok',
        parsed: {
          area: 'auth',
          rules: [
            { rule_id: 'R-AUTH-1', source: 'PRD §1.1', condition: 'sign in', expected: 'signed in' },
            { rule_id: 'R-AUTH-2', source: 'API §1.1', condition: 'request code', expected: 'HTTP 200' },
          ],
          cases: [
            {
              id: 'signin-001',
              title: 'Sign in UI',
              type: 'smoke',
              suite: 'smoke',
              group: 'sign-in',
              tickets: [],
              status: 'ready',
              covers_rules: ['R-AUTH-1'],
              can_fail_rationale: 'Fails if sign-in does not complete',
              steps: [
                {
                  kind: 'check',
                  action: 'sign in',
                  expected: 'signed in',
                  sources: ['PRD §1.1'],
                  items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'signed-in email shown', source: 'PRD §1.1' }],
               ui_testids: [includeMissingTestId ? 'missing-day1-testid' : 'signed-in-email-text'],
                },
              ],
            },
            {
              id: 'signin-002',
              title: 'Request code API',
              type: 'api',
              suite: 'regression',
              group: 'sign-in',
              tickets: [],
              status: 'ready',
              covers_rules: ['R-AUTH-2'],
              can_fail_rationale: 'Fails if the code endpoint is unavailable',
              steps: [
                {
                  kind: 'check',
                  action: 'POST /otp/request',
                  expected: 'HTTP 200',
                  sources: ['API §1.1'],
                  items: [{ id: 'signin-002.1.a', kind: 'expectation', text: 'returns HTTP 200', source: 'API §1.1' }],
                },
              ],
            },
          ],
          clarifications: [],
        },
        ...base,
      };
    }

    if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
      const kind = req.role.id === 'automation-api' ? 'api' : 'web';
      const caseId = kind === 'api' ? 'signin-002' : 'signin-001';
      const itemId = kind === 'api' ? 'signin-002.1.a' : 'signin-001.1.a';
      const specPath = `e2e/web/${caseId}-auto.spec.ts`;
      fs.writeFileSync(
        path.join(ws, specPath),
        `// case: ${caseId}\n// tickets: [none]\n// name: day1\n// tags: [regression]\ntest('${caseId}', async () => {\n  expect(res.status, '${itemId}').toBe(200);\n});\n`,
      );
      return {
        status: 'ok',
        parsed: {
          kind,
          area: 'auth',
          specs: [
            {
              case_id: caseId,
              spec_path: specPath,
              state: 'verified',
              run_id: `run-${caseId}`,
              evidence: 'passed live',
              checked_rules: [kind === 'api' ? 'R-AUTH-2' : 'R-AUTH-1'],
            },
          ],
        },
        ...base,
      };
    }

    if (req.role.id === 'auditor') {
      return {
        status: 'ok',
        parsed: {
          auditor_model: 'fake-independent-auditor',
          verdict: 'agree',
          checks_performed: { cases_checked: req.area === 'triage' ? 0 : 2, specs_checked: req.area === 'triage' ? 0 : 2, findings_checked: req.area === 'triage' ? 1 : 0 },
          disagreements: [],
          summary: 'All deterministic checks agree.',
        },
        ...base,
      };
    }

    if (req.role.id === 'testability-judge') {
      const evidence = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as {
        missing: Array<{ test_id: string; cases: string[] }>;
      };
      return {
        status: 'ok',
        parsed: {
          decisions: evidence.missing.map((missing) => ({
            test_id: missing.test_id,
            screen: 'Sign in',
            route: '/login',
            blocks_cases: missing.cases,
            verdict: 'missing-feature-bug',
            page_text_evidence: 'The page renders without the requested test ID.',
            reason: 'The requested selector is absent from the rendered page.',
          })),
        },
        ...base,
      };
    }

    if (req.role.id === 'triage-drafter') {
      const evidencePath = req.contextFiles.find((file) => file.startsWith('work/evidence/'));
      const caseId = evidencePath?.match(/work\/evidence\/([^/]+)\.json$/)?.[1] ?? 'signin-001';
      return {
        status: 'ok',
        parsed: {
          findings: [
            {
              case_id: caseId,
              class: 'app',
              confidence: 'settled',
              evidence_refs: [evidencePath ?? `work/evidence/${caseId}.json`],
              env_check: 'Environment is healthy.',
              reason: 'The failing case indicates an application defect.',
            },
          ],
          drafts: [],
        },
        ...base,
      };
    }

    throw new Error(`unexpected fake role: ${req.role.id}`);
  });
  return { fake, registry: { opencode: fake, fake } };
}

const cleanSuite = async () => [
  { caseId: 'signin-001', ok: true },
  { caseId: 'signin-002', ok: true },
];

test('validateRolesManifest requires complete billing, budget, reads, and gate contracts', () => {
  const valid = loadRolesManifest();
  const cases: Array<[string, (raw: Record<string, unknown>) => void, string]> = [
    ['missing budget', (raw) => delete raw.budget, 'manifest.budget is required'],
    [
      'non-positive run cap',
      (raw) => ((raw.budget as Record<string, unknown>).run_usd_cap = 0),
      'run_usd_cap must be a positive finite number',
    ],
    [
      'missing API cap',
      (raw) => {
        const auditor = (raw.roles as Record<string, Record<string, unknown>>).auditor;
        auditor.billing = 'api-capped';
        delete auditor.usd_cap;
      },
      'api-capped roles require',
    ],
    [
      'invalid billing',
      (raw) => ((raw.roles as Record<string, Record<string, unknown>>).watcher.billing = 'api'),
      'invalid billing',
    ],
    [
      'missing reads',
      (raw) => delete (raw.roles as Record<string, Record<string, unknown>>).watcher.reads,
      'reads must be a non-empty',
    ],
    [
      'missing gate',
      (raw) => delete (raw.roles as Record<string, Record<string, unknown>>).watcher.gate,
      'gate is required',
    ],
  ];

  for (const [label, mutate, expected] of cases) {
    const raw = structuredClone(valid) as unknown as Record<string, unknown>;
    mutate(raw);
    const result = validateRolesManifest(raw);
    assert.equal(result.ok, false, label);
    assert.ok(result.errors.some((error) => error.includes(expected)), `${label}: ${result.errors.join('; ')}`);
  }
});

test('budget pause checkpoints and resumes without re-running a completed job', async () => {
  const ws = tmpWorkspace('v2-day1-budget-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { fake, registry } = fakeRegistry(ws);
    const base = loadRolesManifest();
    fs.writeFileSync(path.join(controlDirFor(ws), 'budget.json'), JSON.stringify({ run_usd_cap: 0.005 }));

    const first = await runPipeline({ workspaceDir: ws, adapters: registry, manifest: withApiCappedAuditor(base), autoAcceptStrategy: true, suiteExecutor: cleanSuite });
    assert.equal(first.status, 'paused_budget');
    assert.equal(first.state.jobs.watcher.status, 'skipped');
    assert.equal(first.state.stage, 'audit');
    assert.equal(first.state.jobs.strategist?.status, 'done');
    assert.deepEqual(first.state.effectiveBudget, {
      run_usd_cap: 0.005,
      role_token_cap: 5000000,
      job_turn_cap: 250,
      role_usd_caps: { auditor: 8 },
      source: 'budget-file',
    });
    assert.match(first.message, /run USD cap/i);
    assert.equal(fs.existsSync(path.join(controlDirFor(ws), 'state.json')), true);
    assert.equal(fake.calls.filter((call) => call.role.id === 'analyst').length, 1);

    const second = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      manifest: withApiCappedAuditor(base),
      budgetOverride: { run_usd_cap: 10 },
      autoAcceptStrategy: true,
      suiteExecutor: cleanSuite,
    });
    assert.equal(second.status, 'completed');
    assert.equal(second.state.pausedReason, null);
    assert.equal(second.state.jobs.strategist.status, 'done');
    assert.equal(fake.calls.filter((call) => call.role.id === 'strategist').length, 1);
    assert.equal(fake.calls.filter((call) => call.role.id === 'analyst').length, 1);
    assert.equal(second.state.effectiveBudget?.source, 'cli-override');
    assert.equal(second.state.effectiveBudget?.run_usd_cap, 10);
    assert.deepEqual(base.budget, { run_usd_cap: 10, role_token_cap: 5000000, job_turn_cap: 250 });
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('contracts are byte-for-byte generated and a hand edit is rejected', () => {
  const manifest = loadRolesManifest();
  const actualPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-day1-contracts-')), 'CONTRACTS.md');
  try {
    fs.writeFileSync(actualPath, renderContractsMarkdown(manifest));
    assert.deepEqual(checkContractsUpToDate(manifest, actualPath), {
      ok: true,
      expected: renderContractsMarkdown(manifest),
      actual: renderContractsMarkdown(manifest),
    });
    fs.appendFileSync(actualPath, '\nhand edit\n');
    const changed = checkContractsUpToDate(manifest, actualPath);
    assert.equal(changed.ok, false);
    assert.notEqual(changed.actual, changed.expected);
  } finally {
    fs.rmSync(path.dirname(actualPath), { recursive: true, force: true });
  }
});

test('baseline-clean fake adapter run completes without model calls', async () => {
  const ws = tmpWorkspace('v2-day1-e2e-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { registry } = fakeRegistry(ws);
    const result = await runPipeline({ workspaceDir: ws, adapters: registry, autoAcceptStrategy: true, suiteExecutor: cleanSuite });
    assert.equal(result.status, 'completed');
    assert.equal(result.state.stage, 'completed');
    assert.equal(result.state.jobs['analyst:auth'].status, 'done');
    assert.equal(result.state.jobs['auditor:auth'].status, 'done');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('full fake pipeline runs testability judge and triage drafter for a missing ID and a failing case', async () => {
  const ws = tmpWorkspace('v2-day1-full-fake-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { fake, registry } = fakeRegistry(ws, 0.01, undefined, true);
    const result = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      autoAcceptStrategy: true,
      suiteExecutor: async () => [
        { caseId: 'signin-001', ok: false },
        { caseId: 'signin-002', ok: true },
      ],
      pageTextCollector: async (_workspaceDir, missing) =>
        Object.fromEntries(missing.map((item) => [item.test_id, 'Sign in page'])),
    });
    assert.equal(result.status, 'completed', result.message);
    assert.equal(result.state.jobs['testability-judge']?.status, 'done');
    assert.equal(result.state.jobs['triage-drafter']?.status, 'done');
    assert.ok(fake.calls.some((call) => call.role.id === 'testability-judge'));
    assert.ok(fake.calls.some((call) => call.role.id === 'triage-drafter'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('resume cannot bypass a strategist role_token_cap until the control budget is raised', async () => {
  const ws = tmpWorkspace('v2-day1-resume-token-cap-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { fake, registry } = fakeRegistry(ws, 0.01, (req) => (req.role.id === 'strategist' ? { inputTokens: 1 } : {}));
    fs.writeFileSync(path.join(controlDirFor(ws), 'budget.json'), JSON.stringify({ role_token_cap: 1 }));

    const first = await runPipeline({ workspaceDir: ws, adapters: registry, autoAcceptStrategy: true, suiteExecutor: cleanSuite });
    assert.equal(first.status, 'paused_budget');
    assert.equal(first.state.jobs.strategist.status, 'done');

    const second = await runPipeline({ workspaceDir: ws, adapters: registry, autoAcceptStrategy: true, suiteExecutor: cleanSuite });
    assert.equal(second.status, 'paused_budget');
    assert.equal(second.state.jobs['analyst:auth'], undefined);
    assert.equal(fake.calls.filter((call) => call.role.id === 'analyst').length, 0);

    fs.writeFileSync(path.join(controlDirFor(ws), 'budget.json'), JSON.stringify({ role_token_cap: 5_000_000 }));
    const third = await runPipeline({ workspaceDir: ws, adapters: registry, autoAcceptStrategy: true, suiteExecutor: cleanSuite });
    assert.equal(third.status, 'completed', third.message);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('a successful gate at exactly job_turn_cap completes without a spurious budget pause', async () => {
  const ws = tmpWorkspace('v2-day1-turn-success-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { registry } = fakeRegistry(ws);
    const result = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      budgetOverride: { job_turn_cap: 1 },
      autoAcceptStrategy: true,
      suiteExecutor: cleanSuite,
    });
    assert.equal(result.status, 'completed', result.message);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('CLI strictly parses equals-form values and rejects unknown or dangling flags', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const parsed = spawnSync(process.execPath, ['v2/cli.ts', 'run', '--run-usd-cap=5', '--help'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(parsed.status, 0, parsed.stderr);

  const typo = spawnSync(process.execPath, ['v2/cli.ts', 'run', '--run-usd-caps', '1'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.notEqual(typo.status, 0);
  assert.match(typo.stderr, /unknown option|unrecognized option/i);

  const dangling = spawnSync(process.execPath, ['v2/cli.ts', 'run', '--run-usd-cap'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.notEqual(dangling.status, 0);
  assert.match(dangling.stderr, /missing argument|argument missing|requires an argument/i);
});

test('validateRolesManifest rejects usd_cap on subscription roles and non-integer token/turn caps', () => {
  const valid = loadRolesManifest();
  const cases: Array<[string, (raw: Record<string, unknown>) => void, string]> = [
    [
      'subscription with usd_cap',
      (raw) => ((raw.roles as Record<string, Record<string, unknown>>).watcher.usd_cap = 5),
      'usd_cap is only allowed for api-capped roles',
    ],
    [
      'fractional role_token_cap',
      (raw) => ((raw.budget as Record<string, unknown>).role_token_cap = 100.5),
      'role_token_cap must be a positive integer',
    ],
    [
      'fractional job_turn_cap',
      (raw) => ((raw.budget as Record<string, unknown>).job_turn_cap = 3.2),
      'job_turn_cap must be a positive integer',
    ],
  ];
  for (const [label, mutate, expected] of cases) {
    const raw = structuredClone(valid) as unknown as Record<string, unknown>;
    mutate(raw);
    const res = validateRolesManifest(raw);
    assert.equal(res.ok, false, label);
    assert.ok(res.errors.some((e) => e.includes(expected)), `${label}: ${res.errors.join('; ')}`);
  }
});

test('runPipeline refuses to start when programmatic opts.manifest lacks valid caps', async () => {
  const ws = tmpWorkspace('v2-day1-invalid-manifest-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const { fake, registry } = fakeRegistry(ws);
    const bad = structuredClone(loadRolesManifest()) as unknown as Record<string, unknown>;
    delete bad.budget;

    await assert.rejects(
      () =>
        runPipeline({
          workspaceDir: ws,
          adapters: registry,
          manifest: bad as unknown as RolesManifest,
          autoAcceptStrategy: true,
          suiteExecutor: cleanSuite,
        }),
      /invalid roles manifest/i,
    );
    assert.equal(fake.calls.length, 0, 'no adapter call should happen when manifest caps are invalid');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('multi-area runPool pauses cleanly on role_token_cap and auditor api-capped usd_cap without undefined holes', async () => {
  const ws = tmpWorkspace('v2-day1-pool-budget-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const fake = new FakeAdapter((req: JobRequest) => {
      const isAnalyst = req.role.id === 'analyst';
      const base = {
        usage: {
          ...EMPTY_USAGE('fake'),
          inputTokens: isAnalyst ? 100 : 10,
          outputTokens: isAnalyst ? 50 : 10,
          costUsd: req.role.id === 'auditor' ? 2.5 : 0.01,
          turns: 1,
          durationMs: 1,
        },
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
      };
      if (req.role.id === 'watcher') {
        const watch = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as { changedTickets?: Array<{ key: string }> };
        return {
          status: 'ok',
          parsed: {
            date: req.contextFiles[0].match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '2026-03-09',
            tickets: (watch.changedTickets ?? []).map((t) => ({ key: t.key, group: 'no-test-impact', summary: 'ok', next_step: 'none' })),
            chat: [],
            quoted_instructions: [],
          },
          ...base,
        };
      }
      if (req.role.id === 'strategist') {
        return {
          status: 'ok',
          parsed: {
            groups: [
              { id: 'sign-in', area: 'auth', title: 'Sign in', inputs: ['PRD §1.1', ...activeTicketKeys(ws)], test_types: ['smoke', 'regression'], why: 'core' },
              { id: 'catalog', area: 'catalog', title: 'Catalog', inputs: ['API §1.1'], test_types: ['api', 'regression'], why: 'api' },
            ],
            excluded: [],
          },
          ...base,
        };
      }
      if (req.role.id === 'analyst') {
        const isAuth = req.area === 'auth';
        const caseId = isAuth ? 'signin-001' : 'catalog-001';
        const ruleId = isAuth ? 'R-AUTH-1' : 'R-CAT-1';
        const source = isAuth ? 'PRD §1.1' : 'API §1.1';
        return {
          status: 'ok',
          parsed: {
            area: req.area,
            rules: [{ rule_id: ruleId, source, condition: 'c', expected: 'e' }],
            cases: [
              {
                id: caseId,
                title: caseId,
                type: isAuth ? 'smoke' : 'api',
                suite: isAuth ? 'smoke' : 'regression',
                group: isAuth ? 'sign-in' : 'catalog',
                tickets: [],
                status: 'ready',
                covers_rules: [ruleId],
                can_fail_rationale: 'fails when broken',
                steps: [
                  {
                    kind: 'check',
                    action: 'act',
                    expected: 'exp',
                    sources: [source],
                    items: [{ id: `${caseId}.1.a`, kind: 'expectation', text: 'check', source }],
                    ...(isAuth ? { ui_testids: ['signed-in-email-text'] } : {}),
                  },
                ],
              },
            ],
            clarifications: [],
          },
          ...base,
        };
      }
      if (req.role.id === 'automation-api' || req.role.id === 'automation-web') {
        const isApi = req.role.id === 'automation-api';
        const caseId = isApi ? 'catalog-001' : 'signin-001';
        const specPath = `e2e/web/${caseId}-auto.spec.ts`;
        fs.writeFileSync(
          path.join(ws, specPath),
          `// case: ${caseId}\n// tickets: [none]\n// name: day1\n// tags: [regression]\ntest('${caseId}', async () => {\n  expect(res.status, '${caseId}.1.a').toBe(200);\n});\n`,
        );
        return {
          status: 'ok',
          parsed: {
            kind: isApi ? 'api' : 'web',
            area: req.area,
            specs: [{ case_id: caseId, spec_path: specPath, state: 'verified', run_id: `run-${caseId}`, evidence: 'ok', checked_rules: [isApi ? 'R-CAT-1' : 'R-AUTH-1'] }],
          },
          ...base,
        };
      }
      if (req.role.id === 'auditor') {
        return {
          status: 'ok',
          parsed: {
            auditor_model: 'fake-auditor',
            verdict: 'agree',
            checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
            disagreements: [],
            summary: 'ok',
          },
          ...base,
        };
      }
      throw new Error(`unexpected role: ${req.role.id}`);
    });
    const registry: AdapterRegistry = { opencode: fake, fake };
    const suite = async () => [
      { caseId: 'signin-001', ok: true },
      { caseId: 'catalog-001', ok: true },
    ];

    // 1) Pause inside 2-area analysis runPool on role_token_cap (150 tokens for area 1 >= 120)
    const m1 = structuredClone(loadRolesManifest()) as RolesManifest;
    m1.budget.role_token_cap = 120;
    const r1 = await runPipeline({ workspaceDir: ws, adapters: registry, manifest: m1, concurrency: 1, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(r1.status, 'paused_budget', r1.message);
    assert.match(r1.message, /token cap reached/i);
    assert.equal(r1.state.jobs['analyst:auth'].status, 'done');
    assert.equal(r1.state.jobs['analyst:catalog'], undefined, 'second area should not start after runPool stops');

    // 2) Raise role_token_cap, set tight auditor api-capped usd_cap (2.0 < 2.5 per shard)
    const m2 = withApiCappedAuditor(loadRolesManifest(), 2.0);
    const r2 = await runPipeline({ workspaceDir: ws, adapters: registry, manifest: m2, concurrency: 1, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(r2.status, 'paused_budget', r2.message);
    assert.match(r2.message, /role auditor USD cap reached/i);
    assert.equal(fake.calls.filter((c) => c.jobId === 'analyst:auth').length, 1, 'already-done analyst:auth must not re-run');
    assert.equal(r2.state.jobs['auditor:auth'].status, 'done');
    assert.equal(r2.state.jobs['auditor:catalog'], undefined);

    // 3) Raise auditor usd_cap and resume cleanly to completion
    const m3 = withApiCappedAuditor(loadRolesManifest());
    const r3 = await runPipeline({ workspaceDir: ws, adapters: registry, manifest: m3, concurrency: 1, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(r3.status, 'completed', r3.message);
    assert.equal(r3.state.jobs['auditor:catalog'].status, 'done');
    assert.equal(fake.calls.filter((c) => c.jobId === 'auditor:auth').length, 1, 'already-done auditor:auth must not re-run');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('job_turn_cap pauses after gate rejection, archives attempt, preserves retry budget, and resumes cleanly', async () => {
  const ws = tmpWorkspace('v2-day1-turn-cap-');
  const parent = path.dirname(ws);
  try {
    initWorkspace('baseline-clean', ws);
    let strategistCalls = 0;
    const { fake: baseFake } = fakeRegistry(ws);
    const fake = new FakeAdapter(async (req: JobRequest) => {
      if (req.role.id === 'strategist' && strategistCalls === 0) {
        strategistCalls += 1;
        return {
          status: 'ok',
          parsed: { groups: [], excluded: [] }, // intentionally rejected by checkStrategyGate
          usage: { ...EMPTY_USAGE('fake'), turns: 5, costUsd: 0.01, durationMs: 1 },
          toolTrace: [],
          denials: [],
          provider: req.provider,
          model: req.model,
        };
      }
      if (req.role.id === 'strategist') strategistCalls += 1;
      return baseFake.run(req);
    });
    const registry: AdapterRegistry = { opencode: fake, fake };

    const m1 = structuredClone(loadRolesManifest()) as RolesManifest;
    m1.roles.strategist.max_retries = 0; // only 1 attempt allowed -> must preserve retry budget on pause!
    m1.budget.job_turn_cap = 5;
    const r1 = await runPipeline({ workspaceDir: ws, adapters: registry, manifest: m1, autoAcceptStrategy: true, suiteExecutor: cleanSuite });
    assert.equal(r1.status, 'paused_budget');
    assert.match(r1.message, /turn cap reached/i);
    assert.equal(r1.state.jobs.strategist.status, 'paused_budget');
    assert.equal(r1.state.jobs.strategist.attempts, 0, 'retry budget must be preserved for resume');
    assert.equal(
      fs.existsSync(path.join(controlDirFor(ws), 'attempts', 'strategist', 'attempt-1', 'meta.json')),
      true,
      'gate-rejected attempt must still be archived before pausing',
    );

    const m2 = structuredClone(loadRolesManifest()) as RolesManifest;
    m2.roles.strategist.max_retries = 0;
    m2.budget.job_turn_cap = 20;
    const r2 = await runPipeline({ workspaceDir: ws, adapters: registry, manifest: m2, autoAcceptStrategy: true, suiteExecutor: cleanSuite });
    assert.equal(r2.status, 'completed');
    assert.equal(r2.state.jobs.strategist.status, 'done');
    assert.equal(strategistCalls, 2);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('subscription nominal USD does not consume run cap, while api-capped USD does', async () => {
  const run = async (apiCost: number, manifest: RolesManifest = withApiCappedAuditor(loadRolesManifest())): Promise<string> => {
    const ws = tmpWorkspace('v2-day1-billing-');
    const parent = path.dirname(ws);
    try {
      initWorkspace('baseline-clean', ws);
      const { registry } = fakeRegistry(ws, (req) => (req.role.billing === 'api-capped' ? apiCost : 100));
      const result = await runPipeline({
        workspaceDir: ws,
        adapters: registry,
        manifest,
        budgetOverride: { run_usd_cap: 0.02 },
        autoAcceptStrategy: true,
        suiteExecutor: cleanSuite,
      });
      return result.status;
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  };

  assert.equal(await run(0.01), 'completed');
  assert.equal(await run(0.03), 'paused_budget');
  // The live manifest is fully subscription: the same nominal spend that
  // pauses an api-capped auditor never reaches the run USD cap.
  const live = loadRolesManifest();
  assert.ok(Object.values(live.roles).every((role) => role.billing === 'subscription'));
  assert.equal(await run(0.03, live), 'completed');
});

test('cache reads do not consume role token cap, while non-cache tokens do', async () => {
  const cachedWs = tmpWorkspace('v2-day1-cache-budget-');
  const cachedParent = path.dirname(cachedWs);
  try {
    initWorkspace('baseline-clean', cachedWs);
    const { registry } = fakeRegistry(cachedWs, 0.01, () => ({ cacheReadTokens: 10_000_000 }));
    const result = await runPipeline({
      workspaceDir: cachedWs,
      adapters: registry,
      budgetOverride: { role_token_cap: 1 },
      autoAcceptStrategy: true,
      suiteExecutor: cleanSuite,
    });
    assert.equal(result.status, 'completed');
  } finally {
    fs.rmSync(cachedParent, { recursive: true, force: true });
  }

  const tokenWs = tmpWorkspace('v2-day1-token-budget-');
  const tokenParent = path.dirname(tokenWs);
  try {
    initWorkspace('baseline-clean', tokenWs);
    const { registry } = fakeRegistry(tokenWs, 0.01, (req) => (req.role.id === 'strategist' ? { inputTokens: 2 } : {}));
    const result = await runPipeline({
      workspaceDir: tokenWs,
      adapters: registry,
      budgetOverride: { role_token_cap: 1 },
      autoAcceptStrategy: true,
      suiteExecutor: cleanSuite,
    });
    assert.equal(result.status, 'paused_budget');
    assert.match(result.message, /token cap reached/i);
  } finally {
    fs.rmSync(tokenParent, { recursive: true, force: true });
  }
});

test('v2/contracts.ts --check CLI exits 0 on generated CONTRACTS.md', () => {
  const r = spawnSync(process.execPath, ['v2/contracts.ts', '--check'], {
    cwd: path.resolve(import.meta.dirname, '../..'),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `expected exit 0, got ${r.status}: ${r.stderr || r.stdout}`);
  assert.match(r.stdout, /contracts check: OK/);
});
