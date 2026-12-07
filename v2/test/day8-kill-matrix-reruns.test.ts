import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildEvidencePackets,
  executeIsolatedWebCase,
  rerunFailingCases,
  type RunRecord,
} from '../orchestrator/runner.ts';
import { initWorkspace } from '../orchestrator/workspace.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import { checkTriageGate } from '../orchestrator/gates.ts';
import { FakeAdapter, EMPTY_USAGE, type JobRequest } from '../adapters/index.ts';
import {
  FROZEN_BENCHMARK_BUGS,
  parseKillMatrixArgs,
  runKillMatrix,
  type FlagController,
  type IntegrationModeController,
} from '../evals/kill-matrix.ts';

function workspace(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'e2e', 'web'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'results'), { recursive: true });
  return dir;
}

function spec(caseId: string): string {
  return [
    `// case: ${caseId}`,
    '// tickets: []',
    `// name: ${caseId}`,
    '// tags: [regression]',
    '',
  ].join('\n');
}

test('reruns prove intermittent failures without changing the original record or suite counts', async () => {
  const ws = workspace('day8-rerun-intermittent-');
  try {
    const original: RunRecord = { caseId: 'cart-001', ok: false, error: 'Error A: expected 10 received 9' };
    const attempts = await rerunFailingCases(ws, [original], {
      executor: async () => ({ caseId: original.caseId, ok: true }),
    });
    assert.deepEqual(attempts['cart-001'], [{ ok: true, failure_class: null, first_error_line: null }]);
    assert.equal(original.ok, false);
    assert.equal(original.error, 'Error A: expected 10 received 9');

    const result = buildEvidencePackets(ws, [original], [], [], attempts);
    const packet = JSON.parse(fs.readFileSync(path.join(ws, result.evidencePackets['cart-001']), 'utf8'));
    assert.equal(result.total, 1);
    assert.equal(result.failed, 1);
    assert.deepEqual(result.failingCases, ['cart-001']);
    assert.equal(packet.run_record.ok, false);
    assert.equal(packet.reproducibility, 'intermittent');
    assert.deepEqual(packet.reruns, attempts['cart-001']);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('persistent reruns retain both changed errors and failure classes', async () => {
  const ws = workspace('day8-rerun-persistent-');
  try {
    const original: RunRecord = {
      caseId: 'cart-003',
      ok: false,
      error: 'Error A: expected 10 received 9\n  at spec.ts:12',
    };
    const rerunErrors = [
      { caseId: original.caseId, ok: false, failureClass: 'driver', error: 'Error B: timeout waiting for button\n  at spec.ts:8' },
      { caseId: original.caseId, ok: false, failureClass: 'env', error: 'Error C: network reset' },
    ];
    const attempts = await rerunFailingCases(ws, [original], {
      executor: async () => rerunErrors.shift()!,
    });
    assert.deepEqual(attempts['cart-003'], [
      { ok: false, failure_class: 'driver', first_error_line: 'Error B: timeout waiting for button' },
      { ok: false, failure_class: 'env', first_error_line: 'Error C: network reset' },
    ]);
    const result = buildEvidencePackets(ws, [original], [], [], attempts);
    const packet = JSON.parse(fs.readFileSync(path.join(ws, result.evidencePackets['cart-003']), 'utf8'));
    assert.equal(packet.reproducibility, 'persistent');
    assert.equal(packet.run_record.error, original.error);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('clean records do not invoke isolated reruns', async () => {
  const ws = workspace('day8-rerun-clean-');
  try {
    let calls = 0;
    const result = await rerunFailingCases(ws, [{ caseId: 'cart-001', ok: true }], {
      executor: async () => {
        calls++;
        return { caseId: 'cart-001', ok: true };
      },
    });
    assert.deepEqual(result, {});
    assert.equal(calls, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('kill matrix excludes clean noise, scores mutations, writes both reports, and restores flags', async () => {
  const ws = workspace('day8-kill-matrix-');
  for (const id of ['cart-001', 'cart-003', 'flaky-001']) {
    fs.writeFileSync(path.join(ws, 'e2e', 'web', `${id}.spec.ts`), spec(id));
  }
  const bugIds = ['WEB-cart-badge-stale', 'WEB-quantity-zero-swallowed', 'WEB-not-killed'];
  let state: Record<string, boolean> = Object.fromEntries([...bugIds, 'OTHER-flag'].map((id) => [id, false]));
  state['OTHER-flag'] = true;
  const original = { ...state };
  let cleanFlakyRuns = 0;
  const flags: FlagController = {
    getFlags: () => ({ ...state }),
    setFlags: (on, off) => {
      for (const id of off) state[id] = false;
      for (const id of on) state[id] = true;
    },
  };
  try {
    const report = await runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      repeatClean: 3,
      flagController: flags,
      registry: bugIds.map((id) => ({ id, kind: 'bug', surface: 'web', summary: id })),
      caseRunner: async (caseId) => {
        const active = Object.entries(state).find(([, enabled]) => enabled)?.[0];
        if (!active) {
          if (caseId === 'flaky-001' && cleanFlakyRuns++ === 0) return { caseId, ok: false, error: 'clean noise' };
          return { caseId, ok: true };
        }
        if (active === bugIds[0] && caseId === 'cart-001') return { caseId, ok: false, error: 'badge' };
        if (active === bugIds[1] && caseId === 'cart-003') return { caseId, ok: false, error: 'quantity' };
        if (active === bugIds[2] && caseId === 'flaky-001') return { caseId, ok: false, error: 'noise' };
        return { caseId, ok: true };
      },
    });
    assert.deepEqual(report.flaky_excluded, ['flaky-001']);
    assert.deepEqual(report.stable_cases, ['cart-001', 'cart-003']);
    assert.equal(report.kill_rate, 2 / 3);
    assert.deepEqual(report.per_surface.web, { total: 3, killed: 2, kill_rate: 2 / 3 });
    assert.deepEqual(report.rows.find((row) => row.bug_id === bugIds[0])?.killed_by, ['cart-001']);
    assert.deepEqual(report.rows.find((row) => row.bug_id === bugIds[1])?.killed_by, ['cart-003']);
    assert.deepEqual(report.rows.find((row) => row.bug_id === bugIds[2])?.killed_by, []);
    assert.ok(fs.existsSync(path.join(ws, 'work', 'eval', 'kill-matrix.json')));
    assert.ok(fs.existsSync(path.join(ws, 'work', 'eval', 'kill-matrix.md')));
    assert.deepEqual(state, original);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('kill matrix restores flags when a mutation case throws', async () => {
  const ws = workspace('day8-kill-matrix-restore-');
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'cart-001.spec.ts'), spec('cart-001'));
  let state = { 'WEB-bug': true, 'OTHER-flag': false };
  const original = { ...state };
  try {
    await assert.rejects(() => runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      repeatClean: 1,
      flagController: {
        getFlags: () => ({ ...state }),
        setFlags: (on, off) => {
          for (const id of off) state[id] = false;
          for (const id of on) state[id] = true;
        },
      },
      registry: [{ id: 'WEB-bug', kind: 'bug', surface: 'web', summary: 'bug' }],
      caseRunner: async (caseId) => {
        if (state['WEB-bug']) throw new Error('injected runner failure');
        return { caseId, ok: true };
      },
    }));
    assert.deepEqual(state, original);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('isolated broker runner returns a structured failure for a missing flow and closes cleanly', async () => {
  const ws = workspace('day8-broker-smoke-');
  try {
    const result = await executeIsolatedWebCase(ws, 'missing-001');
    assert.equal(result.caseId, 'missing-001');
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /no result|no-test/i);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('kill matrix ignores non-flag registry entries when toggling flags and renders multi-flaky markdown cleanly', async () => {
  const ws = workspace('day8-kill-matrix-flags-');
  for (const id of ['cart-001', 'flaky-a', 'flaky-b']) {
    fs.writeFileSync(path.join(ws, 'e2e', 'web', `${id}.spec.ts`), spec(id));
  }
  const backendFlags = new Set(['WEB-cart-badge-stale']);
  const state: Record<string, boolean> = { 'WEB-cart-badge-stale': false };
  const flags: FlagController = {
    getFlags: () => ({ ...state }),
    setFlags: (on, off) => {
      for (const id of [...on, ...off]) {
        if (!backendFlags.has(id)) throw new Error(`HTTP 400 unknown flag: ${id}`);
      }
      for (const id of off) state[id] = false;
      for (const id of on) state[id] = true;
    },
  };
  try {
    const report = await runKillMatrix({
      workspaceDir: ws,
      surfaces: ['web'],
      repeatClean: 1,
      flagController: flags,
      registry: [
        { id: 'WEB-cart-badge-stale', kind: 'bug', surface: 'web', summary: 'web bug' },
        { id: 'CHG-rename-button', kind: 'change', surface: 'web', summary: 'non-flag change' },
      ],
      caseRunner: async (caseId) => {
        if (caseId.startsWith('flaky-')) return { caseId, ok: false, error: 'flaky clean' };
        if (state['WEB-cart-badge-stale'] && caseId === 'cart-001') return { caseId, ok: false, error: 'killed' };
        return { caseId, ok: true };
      },
    });
    assert.deepEqual(report.flaky_excluded, ['flaky-a', 'flaky-b']);
    assert.equal(report.kill_rate, 1);
    const md = fs.readFileSync(path.join(ws, 'work', 'eval', 'kill-matrix.md'), 'utf8');
    assert.match(md, /- flaky-a\n- flaky-b\n/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('runPipeline keeps intermittent failing cases failing and forces triage-drafter to cover them', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'day8-pipeline-intermittent-'));
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  let triageAttempts = 0;
  let rerunCalls = 0;

  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  const activeKeys = tracker.tickets
    .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task')
    .map((t) => t.key);

  const fake = new FakeAdapter((req: JobRequest) => {
    const base = { usage: { ...EMPTY_USAGE('fake'), costUsd: 0.01, turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    if (req.role.id === 'watcher') {
      const wd = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as {
        changedTickets?: Array<{ key: string }>;
      };
      return {
        status: 'ok',
        parsed: {
          date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-09',
          tickets: (wd.changedTickets ?? []).map((t) => ({ key: t.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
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
              inputs: ['PRD §1.1', ...(activeKeys[0] ? [activeKeys[0]] : [])],
              test_types: ['regression'],
              why: 'auth coverage',
            },
          ],
          excluded: activeKeys.slice(1).map((k) => ({ input: k, why: 'deferred in test' })),
        },
        ...base,
      };
    }
    if (req.role.id === 'analyst') {
      return {
        status: 'ok',
        parsed: {
          area: 'auth',
          rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'sign in', expected: 'succeeds' }],
          cases: [
            {
              id: 'signin-001',
              title: 'Sign in succeeds',
              type: 'regression',
              suite: 'regression',
              group: 'sign-in',
              tickets: [],
              status: 'ready',
              covers_rules: ['R1'],
              can_fail_rationale: 'fails when sign-in breaks',
              steps: [
                {
                  kind: 'check',
                  action: 'sign in',
                  expected: 'ok',
                  sources: ['PRD §1.1'],
                  items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'signed in', source: 'PRD §1.1' }],
                },
              ],
            },
          ],
          clarifications: [],
        },
        ...base,
      };
    }
    if (req.role.id === 'automation-web') {
      const specRel = 'e2e/web/signin-001-auto.spec.ts';
      fs.writeFileSync(
        path.join(ws, specRel),
        `// case: signin-001\n// tickets: [none]\n// name: signin\n// tags: [regression]\ntest('signin-001', async () => {\n  expect(res.status, 'signin-001.1.a').toBe(200);\n});\n`,
      );
      return {
        status: 'ok',
        parsed: {
          kind: 'web',
          area: 'auth',
          specs: [{ case_id: 'signin-001', spec_path: specRel, state: 'verified', evidence: 'ok', checked_rules: ['R1'] }],
        },
        ...base,
      };
    }
    if (req.role.id === 'triage-drafter') {
      triageAttempts += 1;
      if (triageAttempts === 1) {
        // Attempt 1 omits the intermittent failing case — gate MUST reject it!
        return { status: 'ok', parsed: { findings: [], drafts: [] }, ...base };
      }
      return {
        status: 'ok',
        parsed: {
          findings: [
            {
              case_id: 'signin-001',
              class: 'app',
              confidence: 'settled',
              evidence_refs: ['work/evidence/signin-001.json'],
              env_check: 'payment=none',
              reason: 'Intermittent race condition observed on first run.',
            },
          ],
          drafts: [],
        },
        ...base,
      };
    }
    return {
      status: 'ok',
      parsed: {
        auditor_model: req.model,
        verdict: 'agree',
        checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 1 },
        disagreements: [],
        summary: 'ok',
      },
      ...base,
    };
  });

  try {
    const res = await runPipeline({
      workspaceDir: ws,
      adapters: { opencode: fake, fake },
      autoAcceptStrategy: true,
      suiteExecutor: async () => [{ caseId: 'signin-001', ok: false, error: 'Race failure on first run', failureClass: 'app' }],
      caseRerunExecutor: async (_dir, caseId) => {
        rerunCalls += 1;
        return { caseId, ok: true };
      },
    });
    assert.equal(res.status, 'completed', res.message);
    assert.equal(rerunCalls, 1);
    assert.equal(triageAttempts, 2, 'triage-drafter must wake and retry when intermittent case is omitted');
    assert.equal(res.state.executionSummary?.failed, 1);
    assert.deepEqual(res.state.executionSummary?.failingCases, ['signin-001']);
    const packet = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'evidence', 'signin-001.json'), 'utf8'));
    assert.equal(packet.run_record.ok, false);
    assert.equal(packet.reproducibility, 'intermittent');
    assert.deepEqual(packet.reruns, [{ ok: true, failure_class: null, first_error_line: null }]);
    assert.equal(checkTriageGate({ findings: [], drafts: [] }, ['signin-001'], ws).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('kill matrix excludes frozen benchmark bug by default, resets/restores integration modes, escapes markdown pipes, and parses CLI strictly', async () => {
  assert.equal(FROZEN_BENCHMARK_BUGS.has('BE-order-visible-to-others'), true);
  assert.throws(() => parseKillMatrixArgs(['--workspace', '/tmp/ws', '--surface', 'web']));
  const parsed = parseKillMatrixArgs([
    '--workspace=/tmp/ws',
    '--surfaces=be,web',
    '--repeat-clean=2',
    '--api-url=http://127.0.0.1:4110',
    '--web-url=http://127.0.0.1:5174',
    '--include-benchmark-bug',
  ]);
  assert.equal(parsed.workspaceDir, '/tmp/ws');
  assert.deepEqual(parsed.surfaces, ['be', 'web']);
  assert.equal(parsed.repeatClean, 2);
  assert.equal(parsed.apiUrl, 'http://127.0.0.1:4110');
  assert.equal(parsed.webUrl, 'http://127.0.0.1:5174');
  assert.equal(parsed.includeBenchmarkBug, true);

  const ws = workspace('day8-frozen-bench-');
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'cart-001.spec.ts'), spec('cart-001'));
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'flaky-pipe.spec.ts'), spec('flaky-pipe'));
  const flagState: Record<string, boolean> = {
    'BE-rounding-error': false,
    'BE-order-visible-to-others': false,
  };
  const modeState: Record<'payment' | 'sellers' | 'shipping', string> = {
    payment: 'outage',
    sellers: 'none',
    shipping: 'delayed-scans',
  };
  const observedModesDuringRun: string[] = [];
  const flags: FlagController = {
    getFlags: () => ({ ...flagState }),
    setFlags: (on, off) => {
      for (const id of off) flagState[id] = false;
      for (const id of on) flagState[id] = true;
    },
  };
  const modes: IntegrationModeController = {
    getModes: () => ({ ...modeState }),
    setModes: (next) => {
      if (next.payment) modeState.payment = next.payment;
      if (next.sellers) modeState.sellers = next.sellers;
      if (next.shipping) modeState.shipping = next.shipping;
    },
  };
  const registry = [
    { id: 'BE-rounding-error', kind: 'bug', surface: 'be', summary: 'rounding' },
    { id: 'BE-order-visible-to-others', kind: 'bug', surface: 'be', summary: 'frozen benchmark bug' },
  ];
  try {
    const defaultReport = await runKillMatrix({
      workspaceDir: ws,
      surfaces: ['be'],
      repeatClean: 1,
      flagController: flags,
      modeController: modes,
      registry,
      caseRunner: async (caseId) => {
        observedModesDuringRun.push(`${modeState.payment}/${modeState.shipping}`);
        if (caseId === 'flaky-pipe') return { caseId, ok: false, error: 'expected A | B' };
        if (flagState['BE-rounding-error']) return { caseId, ok: false, error: 'killed rounding' };
        return { caseId, ok: true };
      },
    });
    assert.deepEqual(defaultReport.rows.map((r) => r.bug_id), ['BE-rounding-error']);
    assert.ok(observedModesDuringRun.every((m) => m === 'none/none'), 'integration modes must be reset to none during run');
    assert.equal(modeState.payment, 'outage', 'original payment mode must be restored');
    assert.equal(modeState.shipping, 'delayed-scans', 'original shipping mode must be restored');
    const md = fs.readFileSync(path.join(ws, 'work', 'eval', 'kill-matrix.md'), 'utf8');
    assert.match(md, /expected A \\\| B/);

    const optInReport = await runKillMatrix({
      workspaceDir: ws,
      surfaces: ['be'],
      repeatClean: 1,
      includeBenchmarkBug: true,
      flagController: flags,
      modeController: modes,
      registry,
      caseRunner: async (caseId) => ({ caseId, ok: true }),
    });
    assert.deepEqual(optInReport.rows.map((r) => r.bug_id), ['BE-order-visible-to-others', 'BE-rounding-error']);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('isolated broker runner writes to its own results dir, forwards stack URLs, and never touches workspace results/runs.jsonl', async () => {
  const ws = workspace('day8-isolated-results-');
  const runsFile = path.join(ws, 'results', 'runs.jsonl');
  const sentinel = `${JSON.stringify({ caseId: 'cart-001', ok: false, error: 'original failure' })}\n`;
  fs.writeFileSync(runsFile, sentinel);
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'cart-001.spec.ts'), spec('cart-001'));
  // A stand-in runner CLI: it runs in the real runner jail and appends one
  // record to $MOCK_RESULTS_DIR/runs.jsonl, the way the live runner does.
  fs.mkdirSync(path.join(ws, 'runner', 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'runner', 'src', 'cli.ts'), [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const dir = process.env.MOCK_RESULTS_DIR;',
    'const record = {',
    "  caseId: 'cart-001', ok: true, batchId: 'isolated-marker', resultsDir: dir, pwOut: process.env.PW_OUTPUT_DIR,",
    '  apiUrl: process.env.API_URL, bePort: process.env.BE_PORT, webUrl: process.env.WEB_URL, webPort: process.env.WEB_PORT,',
    '};',
    "fs.appendFileSync(path.join(dir, 'runs.jsonl'), JSON.stringify(record) + '\\n');",
    "console.log('PASS  cart-001');",
    '',
  ].join('\n'));
  try {
    const record = await executeIsolatedWebCase(ws, 'cart-001', {
      apiUrl: 'http://127.0.0.1:4110',
      webUrl: 'http://127.0.0.1:5174',
    }) as RunRecord & Record<string, unknown>;
    assert.equal(record.ok, true, String(record.error));
    assert.equal(record.batchId, 'isolated-marker', 'the record must come from the isolated runs.jsonl');
    const isolatedDir = String(record.resultsDir);
    assert.ok(!path.resolve(isolatedDir).startsWith(path.resolve(ws)), 'isolated results must live outside the workspace');
    assert.equal(record.pwOut, path.join(isolatedDir, 'pw-output'));
    assert.deepEqual(
      [record.apiUrl, record.bePort, record.webUrl, record.webPort],
      ['http://127.0.0.1:4110', '4110', 'http://127.0.0.1:5174', '5174'],
    );
    assert.equal(fs.existsSync(isolatedDir), false, 'close() must remove the isolated results dir');
    assert.equal(fs.readFileSync(runsFile, 'utf8'), sentinel);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('reruns record a thrown executor as a failed attempt and rerun a duplicated case once', async () => {
  const ws = workspace('day8-rerun-throw-');
  try {
    const calls: string[] = [];
    const attempts = await rerunFailingCases(ws, [
      { caseId: 'cart-001', ok: false, error: 'first' },
      { caseId: 'cart-001', ok: false, error: 'first again' },
    ], {
      maxReruns: 2,
      executor: async (_dir, caseId) => {
        calls.push(caseId);
        throw new Error('broker unreachable\nstack');
      },
    });
    assert.deepEqual(calls, ['cart-001', 'cart-001']);
    assert.deepEqual(attempts, {
      'cart-001': [
        { ok: false, failure_class: null, first_error_line: 'broker unreachable' },
        { ok: false, failure_class: null, first_error_line: 'broker unreachable' },
      ],
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('kill matrix restores integration modes even when the flag restore fails, and keeps the run error', async () => {
  const ws = workspace('day8-kill-matrix-restore-order-');
  fs.writeFileSync(path.join(ws, 'e2e', 'web', 'cart-001.spec.ts'), spec('cart-001'));
  const modeState: Record<string, string> = { payment: 'outage', shipping: 'delayed-scans' };
  let restoring = false;
  try {
    await assert.rejects(
      () => runKillMatrix({
        workspaceDir: ws,
        surfaces: ['web'],
        repeatClean: 1,
        flagController: {
          getFlags: () => ({ 'WEB-bug': false }),
          setFlags: (on) => {
            if (restoring) throw new Error('POST /admin/flags failed with HTTP 500');
            if (on.includes('WEB-bug')) restoring = true;
          },
        },
        modeController: {
          getModes: () => ({ ...modeState }),
          setModes: (next) => { Object.assign(modeState, next); },
        },
        registry: [{ id: 'WEB-bug', kind: 'bug', surface: 'web', summary: 'bug' }],
        caseRunner: async (caseId) => {
          if (restoring) throw new Error('injected runner failure');
          return { caseId, ok: true };
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.match(error.message, /could not restore.*HTTP 500.*run failed first: injected runner failure/);
        return true;
      },
    );
    assert.deepEqual(modeState, { payment: 'outage', shipping: 'delayed-scans' });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('kill matrix CLI rejects a missing workspace and a repeat count that is not a positive integer', () => {
  assert.throws(() => parseKillMatrixArgs(['--surfaces', 'web']), /usage/);
  for (const bad of ['0', '-1', '1.5', 'NaN', 'abc', '0x10', '1e1', '']) {
    assert.throws(() => parseKillMatrixArgs(['--workspace', '/tmp/ws', `--repeat-clean=${bad}`]), /positive integer/, bad);
  }
  assert.equal(parseKillMatrixArgs(['--workspace', '/tmp/ws']).repeatClean, 3);
  assert.equal(parseKillMatrixArgs(['--workspace', '/tmp/ws', '--repeat-clean', '12']).repeatClean, 12);
});
