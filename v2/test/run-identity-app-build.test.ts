// Ticket #220: the application build is part of the Stage 6 run identity
// (docs/real-world-adoption.md sections 2 and 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  approveRepairProposal,
  main,
  resolveCliAppBuild,
  type CliDeps,
} from '../cli.ts';
import {
  hashAppBuildInputs,
  MAX_APP_BUILD_FILE_BYTES,
  runPipeline,
  validateAppBuild,
  type EngineOptions,
  type EngineOutcome,
} from '../orchestrator/engine.ts';
import { loadRunState, saveRunState } from '../orchestrator/state.ts';
import { controlDirFor, initWorkspace } from '../orchestrator/workspace.ts';
import { EMPTY_USAGE, FakeAdapter, type AdapterRegistry, type AdapterResult, type JobRequest } from '../adapters/index.ts';
import type { RunRecord } from '../orchestrator/runner.ts';
import type {
  AuditOutput,
  RepairProposalsOutput,
  TestCase,
  TriageOutput,
} from '../schemas.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------------------------------------------------------------- helpers

function webCase(id: string, testIds: string[], extra: Partial<TestCase> = {}): TestCase {
  return {
    id,
    title: `${id} case`,
    type: 'regression',
    suite: 'regression',
    group: id.replace(/-\d{3}$/, ''),
    tickets: [],
    status: 'ready',
    covers_rules: ['R1'],
    can_fail_rationale: 'The screen can break.',
    steps: [{
      kind: 'check',
      action: 'open the cart and press Checkout',
      expected: 'the checkout total is visible',
      sources: ['PRD §1.1'],
      items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'total visible', source: 'PRD §1.1' }],
      ui_testids: testIds,
    }],
    ...extra,
  };
}

function cartCase(id: string, designId: string): TestCase {
  const c = webCase(id, [designId]);
  return {
    ...c,
    steps: c.steps.map((step) => ({
      ...step,
      sources: ['PRD §2.1'],
      items: step.items.map((item) => ({ ...item, source: 'PRD §2.1' })),
    })),
  };
}

function webSpec(c: TestCase, locator: string): string {
  const lines = [
    `// case: ${c.id}`,
    '// tickets: [none]',
    `// name: ${c.id}`,
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    `test('${c.id}', async ({ page }) => {`,
    "  await page.goto('/cart');",
    `  await page.getByTestId('${locator}').click();`,
  ];
  for (const step of c.steps) for (const item of step.items ?? []) {
    const id = (step.ui_testids ?? []).at(-1) ?? 'cart-total-text';
    lines.push(`  await expect(page.getByTestId('${id}'), '${item.id}').toBeVisible();`);
  }
  lines.push('});', '');
  return lines.join('\n');
}

function activeTicketKeys(ws: string): string[] {
  const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
    tickets: Array<{ key: string; status: string; type: string }>;
  };
  return tracker.tickets
    .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task')
    .map((t) => t.key);
}

type CaseSetup = { area: string; group: string; source: string; cases: TestCase[] };
type FakeApp = Record<string, { broken: string[]; error: string; snapshot: string }>;

function runFakeCase(dir: string, caseId: string, app: FakeApp): RunRecord {
  const specs = fs.readdirSync(path.join(dir, 'e2e', 'web')).filter((n) => n.startsWith(`${caseId}-`) && n.endsWith('.spec.ts'));
  const text = specs.map((n) => fs.readFileSync(path.join(dir, 'e2e', 'web', n), 'utf8')).join('\n');
  const rule = app[caseId];
  if (!rule) return { caseId, ok: true };
  const broken = rule.broken.find((snippet) => text.includes(snippet));
  if (!broken) return { caseId, ok: true, ...(rule.snapshot ? { ariaSnapshot: rule.snapshot } : {}) };
  return { caseId, ok: false, error: rule.error, failureClass: 'selector', ariaSnapshot: rule.snapshot };
}

function appFindings(failing: string[]): TriageOutput {
  return {
    findings: failing.map((caseId) => ({
      case_id: caseId,
      class: 'app' as const,
      confidence: 'settled' as const,
      evidence_refs: [`work/evidence/${caseId}.json`],
      env_check: 'payment=none',
      reason: 'app failure',
    })),
    drafts: [],
  };
}

const CART_ERROR = "locator.click: Timeout 5000ms exceeded.\nwaiting for getByTestId('pay-button')";

function selectorFindings(caseId: string, locator: string): TriageOutput {
  return {
    findings: [{
      case_id: caseId,
      class: 'selector',
      confidence: 'settled',
      evidence_refs: [`work/evidence/${caseId}.json`],
      env_check: 'payment=none',
      reason: 'the locator is not on the page',
      repair: {
        surface: 'web',
        reason_code: 'locator-not-found',
        failing_locator: `getByTestId('${locator}')`,
        item_ids: [`${caseId}.1.a`],
        evidence: {
          error_context_ref: `work/evidence/${caseId}.json`,
          aria_snapshot_ref: `work/evidence/${caseId}.aria-snapshot.md`,
        },
      },
    }],
    drafts: [],
  };
}

function proposalsFor(
  area: string,
  packets: Array<Record<string, unknown>>,
  from: string,
  to: string,
): RepairProposalsOutput {
  return {
    schema_version: 1,
    run_id: 'run-1',
    area,
    patches: packets.map((packet) => {
      const caseId = String(packet.case_id);
      const lines = String(packet.numbered_spec).split('\n');
      const index = lines.findIndex((line) => line.includes(`getByTestId('${from}').click()`));
      assert.notEqual(index, -1, 'packet spec has the failing locator line');
      const before = lines[index].replace(/^\d+: /, '');
      return {
        patch_id: `fix-${caseId}`,
        case_id: caseId,
        spec_file: String(packet.spec_file),
        triage_ref: caseId,
        kind: 'locator' as const,
        provenance: { type: 'test-defect' as const },
        edits: [{ line_start: index + 1, line_end: index + 1, before, after: before.replace(`'${from}'`, `'${to}'`) }],
        item_ids_before: [`${caseId}.1.a`],
        item_ids_after: [`${caseId}.1.a`],
        rationale: 'use the designed id',
      };
    }),
  };
}

type Harness = {
  ws: string;
  root: string;
  calls: JobRequest[];
  triageFailing: string[][];
  options: (extra?: Partial<EngineOptions>) => EngineOptions;
  suiteRuns: number;
  countCalls: (jobId: string) => number;
};

function makeHarness(setup: {
  areas: CaseSetup[];
  locators: Record<string, string>;
  app: FakeApp;
  triage?: (req: JobRequest, failing: string[], ws: string) => TriageOutput;
  repair?: (req: JobRequest, packets: Array<Record<string, unknown>>, ws: string) => RepairProposalsOutput;
}): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-e2e-'));
  const ws = path.join(root, 'ws');
  initWorkspace('baseline-clean', ws);
  const active = activeTicketKeys(ws);
  const calls: JobRequest[] = [];
  const triageFailing: string[][] = [];
  const h: Harness = {
    ws,
    root,
    calls,
    triageFailing,
    suiteRuns: 0,
    countCalls: (jobId) => calls.filter((call) => call.jobId === jobId).length,
    options: (extra = {}) => ({
      workspaceDir: ws,
      adapters: { opencode: fake, fake },
      concurrency: 2,
      autoAcceptStrategy: true,
      suiteExecutor: async (dir) => {
        h.suiteRuns += 1;
        return setup.areas.flatMap((a) => a.cases).map((c) => runFakeCase(dir, c.id, setup.app));
      },
      repairTrialRunner: async (dir, proposal) => runFakeCase(dir, proposal.case_id, setup.app),
      repairKillGuard: async () => true,
      flagsProvider: () => ({ 'WEB-flag': false }),
      ...extra,
    }),
  };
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
      // The fake adapter writes output only when the file is missing; a rerun must replace it.
      fs.rmSync(path.join(ws, req.outputPath), { force: true });
      return { status: 'ok', parsed, ...base } as AdapterResult;
    };
    if (req.role.id === 'watcher') {
      const wd = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as {
        changedTickets?: Array<{ key: string }>;
      };
      return ok({
        date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-09',
        tickets: (wd.changedTickets ?? []).map((t) => ({ key: t.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
        chat: [],
        quoted_instructions: [],
      });
    }
    if (req.role.id === 'strategist') {
      return ok({
        groups: setup.areas.map((a, i) => ({
          id: a.group,
          area: a.area,
          title: a.area,
          inputs: [a.source, ...(i === 0 && active[0] ? [active[0]] : [])],
          test_types: ['regression'],
          why: 'coverage',
        })),
        excluded: active.slice(1).map((k) => ({ input: k, why: 'deferred in test' })),
      });
    }
    if (req.role.id === 'analyst') {
      const a = setup.areas.find((x) => x.area === req.area)!;
      return ok({
        area: a.area,
        rules: [{ rule_id: 'R1', source: a.source, condition: 'c', expected: 'e' }],
        cases: a.cases,
        clarifications: [],
      });
    }
    if (req.role.id === 'automation-web' || req.role.id === 'automation-api') {
      const a = setup.areas.find((x) => x.area === req.area)!;
      const specs = a.cases.map((c) => {
        const rel = `e2e/web/${c.id}-auto.spec.ts`;
        fs.writeFileSync(path.join(ws, rel), webSpec(c, setup.locators[c.id]));
        return {
          case_id: c.id,
          spec_path: rel,
          state: 'verified',
          run_id: `run-${c.id}`,
          evidence: 'ok',
          checked_rules: ['R1'],
        };
      });
      return ok({ kind: 'web', area: a.area, specs });
    }
    if (req.role.id === 'triage-drafter') {
      const failing = req.contextFiles
        .filter((f) => /^work\/evidence\/[^/]+\.json$/.test(f))
        .map((f) => path.basename(f, '.json'));
      triageFailing.push(failing);
      return ok(setup.triage ? setup.triage(req, failing, ws) : appFindings(failing));
    }
    if (req.role.id === 'repair-proposer') {
      if (!setup.repair) throw new Error(`unexpected repair-proposer for ${req.area}`);
      const dir = path.join(ws, 'work', 'repair-packets', req.area!);
      const packets = fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown>);
      return ok(setup.repair(req, packets, ws));
    }
    if (req.role.id === 'auditor') {
      const parsed: AuditOutput = {
        auditor_model: 'fake-auditor',
        verdict: 'agree',
        checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 1 },
        disagreements: [],
        summary: 'ok',
      };
      return ok(parsed);
    }
    throw new Error(`unexpected role ${req.role.id}`);
  });
  return h;
}

// ---------------------------------------------------------------- validation and CLI resolution

test('validateAppBuild and resolveCliAppBuild trim, override, ignore blanks and reject unsafe values', () => {
  assert.equal(validateAppBuild(undefined), undefined);
  assert.equal(validateAppBuild('  sha-111  '), 'sha-111');
  const max = 'a'.repeat(512);
  assert.equal(validateAppBuild(max), max);
  assert.throws(() => validateAppBuild(''), (error: Error) => error.message.includes('appBuild') && /empty/.test(error.message));
  assert.throws(() => validateAppBuild('   '), (error: Error) => error.message.includes('appBuild') && /empty/.test(error.message));
  assert.throws(() => validateAppBuild('a'.repeat(513)), (error: Error) => error.message.includes('appBuild') && /512/.test(error.message));
  assert.throws(() => validateAppBuild('sha\n111'), (error: Error) => error.message.includes('appBuild') && /control/.test(error.message));
  assert.throws(() => validateAppBuild('sha\x00111'), /control/);
  assert.throws(() => validateAppBuild('sha\x7f111'), /control/);
  assert.throws(() => validateAppBuild('', '--app-build'), (error: Error) => error.message.includes('--app-build'));
  assert.throws(() => validateAppBuild('a'.repeat(513), 'QA_APP_BUILD'), (error: Error) => error.message.includes('QA_APP_BUILD'));

  assert.equal(resolveCliAppBuild(undefined, {}), undefined);
  assert.equal(resolveCliAppBuild(undefined, { QA_APP_BUILD: undefined }), undefined);
  assert.equal(resolveCliAppBuild('  sha-cli  ', { QA_APP_BUILD: 'sha-env' }), 'sha-cli');
  assert.equal(resolveCliAppBuild('sha-cli', { QA_APP_BUILD: 'bad\nid' }), 'sha-cli', 'flag wins without inspecting env');
  assert.equal(resolveCliAppBuild(undefined, { QA_APP_BUILD: '  sha-env  ' }), 'sha-env');
  assert.equal(resolveCliAppBuild(undefined, { QA_APP_BUILD: '   ' }), undefined);
  assert.equal(resolveCliAppBuild(undefined, { QA_APP_BUILD: '' }), undefined);
  assert.throws(() => resolveCliAppBuild('', {}), (error: Error) => error.message.includes('--app-build'));
  assert.throws(() => resolveCliAppBuild('   ', {}), (error: Error) => error.message.includes('--app-build'));
  assert.throws(() => resolveCliAppBuild('bad\x01id', {}), (error: Error) => error.message.includes('--app-build') && /control/.test(error.message));
  assert.throws(() => resolveCliAppBuild('a'.repeat(513), {}), (error: Error) => error.message.includes('--app-build') && /512/.test(error.message));
  assert.throws(() => resolveCliAppBuild(undefined, { QA_APP_BUILD: 'bad\nid' }), (error: Error) => error.message.includes('QA_APP_BUILD') && /control/.test(error.message));
  assert.throws(() => resolveCliAppBuild(undefined, { QA_APP_BUILD: 'a'.repeat(513) }), (error: Error) => error.message.includes('QA_APP_BUILD') && /512/.test(error.message));
});

// ---------------------------------------------------------------- hashAppBuildInputs

test('hashAppBuildInputs is deterministic, key-order invariant, sensitive and fail-closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-hash-'));
  try {
    const ws = path.join(root, 'ws');
    const inputs = path.join(ws, 'inputs');
    fs.mkdirSync(inputs, { recursive: true });
    const appBuildPath = path.join(inputs, 'app-build.json');

    const base = hashAppBuildInputs(ws, 'sha-111', { b: 2, a: 1 });
    assert.match(base, /^[a-f0-9]{64}$/);
    assert.equal(hashAppBuildInputs(ws, 'sha-111', { b: 2, a: 1 }), base);
    assert.equal(hashAppBuildInputs(ws, 'sha-111', { a: 1, b: 2 }), base, 'object key order does not matter');
    assert.equal(hashAppBuildInputs(ws, '  sha-111  ', { a: 1, b: 2 }), base, 'appBuild is trimmed');
    assert.equal(hashAppBuildInputs(ws, 'sha-111'), hashAppBuildInputs(ws, 'sha-111', null));
    assert.equal(
      hashAppBuildInputs(ws, 'sha-111', { a: undefined }),
      hashAppBuildInputs(ws, 'sha-111', { a: null }),
      'undefined is canonicalized as null',
    );
    const nestedA = { outer: { z: 1, a: 2 }, list: [{ b: 1, a: 2 }] };
    const nestedB = { list: [{ a: 2, b: 1 }], outer: { a: 2, z: 1 } };
    assert.equal(hashAppBuildInputs(ws, 'sha-111', nestedA), hashAppBuildInputs(ws, 'sha-111', nestedB), 'nested key order does not matter');

    assert.notEqual(hashAppBuildInputs(ws, 'sha-222', { b: 2, a: 1 }), base, 'appBuild changes the hash');
    assert.notEqual(hashAppBuildInputs(ws, undefined, { b: 2, a: 1 }), base, 'missing appBuild differs from an explicit one');
    assert.notEqual(hashAppBuildInputs(ws, 'sha-111', { b: 2, a: 3 }), base, 'provided changes the hash');
    assert.notEqual(hashAppBuildInputs(ws, 'sha-111', {}), base, 'empty object differs from null');

    fs.writeFileSync(appBuildPath, '{"commit":"aaa"}\n');
    const fileA = hashAppBuildInputs(ws, 'sha-111', { b: 2, a: 1 });
    assert.notEqual(fileA, base, 'adding app-build.json changes the hash');
    fs.writeFileSync(appBuildPath, '{"commit":"bbb"}\n');
    const fileB = hashAppBuildInputs(ws, 'sha-111', { b: 2, a: 1 });
    assert.notEqual(fileB, fileA, 'app-build.json content changes the hash');
    fs.writeFileSync(appBuildPath, '{"commit":"aaa"}\n');
    assert.equal(hashAppBuildInputs(ws, 'sha-111', { b: 2, a: 1 }), fileA);

    assert.throws(() => hashAppBuildInputs(ws, 'bad\nid'), /appBuild.*control/);
    assert.throws(() => hashAppBuildInputs(ws, 'sha-111', { fn: () => 1 }), /function/i);
    assert.throws(() => hashAppBuildInputs(ws, 'sha-111', { n: 1n }), /BigInt/i);
    assert.throws(() => hashAppBuildInputs(ws, 'sha-111', { n: Number.POSITIVE_INFINITY }), /finite/i);
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    assert.throws(() => hashAppBuildInputs(ws, 'sha-111', circular), /circular/i);

    // Symlinked inputs/app-build.json is refused, even when it points inside.
    fs.rmSync(appBuildPath);
    const inside = path.join(inputs, 'real-app-build.json');
    fs.writeFileSync(inside, '{"commit":"aaa"}\n');
    fs.symlinkSync(inside, appBuildPath);
    assert.throws(() => hashAppBuildInputs(ws, 'sha-111'), /app-build\.json/);
    fs.unlinkSync(appBuildPath);
    const outside = path.join(root, 'outside-app-build.json');
    fs.writeFileSync(outside, '{"commit":"outside"}\n');
    fs.symlinkSync(outside, appBuildPath);
    assert.throws(() => hashAppBuildInputs(ws, 'sha-111'), /app-build\.json/);
    fs.unlinkSync(appBuildPath);

    // A directory is not a regular file.
    fs.mkdirSync(appBuildPath);
    assert.throws(() => hashAppBuildInputs(ws, 'sha-111'), /app-build\.json/);
    fs.rmSync(appBuildPath, { recursive: true, force: true });

    // An unreadable regular file fails closed too (when the test user can observe EACCES).
    fs.writeFileSync(appBuildPath, '{"commit":"aaa"}\n');
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(appBuildPath, 0o000);
      try {
        assert.throws(() => hashAppBuildInputs(ws, 'sha-111'), /app-build\.json/);
      } finally {
        fs.chmodSync(appBuildPath, 0o644);
      }
    }

    // A non-ENOENT stat error (inputs is a file) is fail-closed, not "missing".
    const ws2 = path.join(root, 'ws2');
    fs.mkdirSync(ws2, { recursive: true });
    fs.writeFileSync(path.join(ws2, 'inputs'), 'not a directory');
    assert.throws(() => hashAppBuildInputs(ws2, 'sha-111'), /app-build\.json/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Stage 6 checkpoint

test('runPipeline: a new app build reruns Stage 6, reopens triage and clears old evidence while static area jobs stay cached', async () => {
  const locators = { 'cart-001': 'go-to-checkout-button', 'cart-002': 'go-to-checkout-button' };
  const app: FakeApp = {
    'cart-001': {
      broken: ["getByTestId('go-to-checkout-button').click()"],
      error: "waiting for getByTestId('go-to-checkout-button')",
      snapshot: '- button "Go to checkout"',
    },
    'cart-002': {
      broken: ["expect(page.getByTestId('go-to-checkout-button'), 'cart-002.1.a')"],
      error: "expectation failed for cart-002.1.a",
      snapshot: '- text "Cart total"',
    },
  };
  const h = makeHarness({
    areas: [{
      area: 'cart',
      group: 'cart',
      source: 'PRD §2.1',
      cases: [cartCase('cart-001', 'go-to-checkout-button'), cartCase('cart-002', 'go-to-checkout-button')],
    }],
    locators,
    app,
  });
  try {
    const controlDir = controlDirFor(h.ws);
    const first = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(first.status, 'completed', first.message);
    assert.equal(h.suiteRuns, 1);
    const sum1 = first.state.executionSummary!;
    assert.equal(sum1.appBuild, 'sha-111');
    const hash1 = sum1.appBuildHash!;
    assert.match(hash1, /^[a-f0-9]{64}$/);
    const exec1 = sum1.executionId;
    assert.deepEqual([...sum1.failingCases].sort(), ['cart-001', 'cart-002']);
    assert.equal(h.countCalls('triage-drafter'), 1);
    assert.deepEqual([...h.triageFailing.at(-1)!].sort(), ['cart-001', 'cart-002']);

    const cachedJobs = ['strategist', 'analyst:cart', 'automation-web:cart', 'auditor:cart'];
    const cachedCounts = Object.fromEntries(cachedJobs.map((jobId) => [jobId, h.countCalls(jobId)]));
    for (const jobId of cachedJobs) assert.ok(cachedCounts[jobId] > 0, `${jobId} ran once`);

    const packet1 = JSON.parse(fs.readFileSync(path.join(h.ws, 'work', 'evidence', 'cart-001.json'), 'utf8')) as { execution_id: string };
    assert.equal(packet1.execution_id, exec1);
    assert.ok(fs.existsSync(path.join(h.ws, 'work', 'evidence', 'cart-002.json')));

    // Same app build, same specs and flags: reuse the checkpoint and every job.
    const same = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(h.suiteRuns, 1, 'same app build reuses the execution');
    assert.equal(same.state.executionSummary!.executionId, exec1);
    assert.equal(same.state.executionSummary!.appBuildHash, hash1);
    assert.equal(h.countCalls('triage-drafter'), 1, 'same execution reuses triage');
    for (const jobId of cachedJobs) assert.equal(h.countCalls(jobId), cachedCounts[jobId], `${jobId} stays cached`);

    // Plant stale evidence and pre-audit files from an older execution.
    fs.writeFileSync(path.join(h.ws, 'work', 'evidence', 'stale-001.json'), JSON.stringify({ case_id: 'stale-001', execution_id: 'exec-old' }));
    fs.writeFileSync(path.join(h.ws, 'work', 'evidence', 'stale-001.aria-snapshot.md'), '- stale');
    fs.mkdirSync(path.join(controlDir, 'snapshots', 'pre-audit'), { recursive: true });
    fs.writeFileSync(path.join(controlDir, 'snapshots', 'pre-audit', 'stale.md'), 'old snapshot');

    // The new app build fixes cart-002; the specs and flags are unchanged.
    delete app['cart-002'];
    const changed = await runPipeline(h.options({ appBuild: 'sha-222' }));
    assert.equal(changed.status, 'completed', changed.message);
    assert.equal(h.suiteRuns, 2, 'changed app build reruns the suite');
    const sum2 = changed.state.executionSummary!;
    const exec2 = sum2.executionId;
    const hash2 = sum2.appBuildHash!;
    assert.notEqual(exec2, exec1, 'new execution id');
    assert.notEqual(hash2, hash1, 'new app build hash');
    assert.equal(sum2.appBuild, 'sha-222');
    assert.deepEqual(sum2.failingCases, ['cart-001']);

    // Triage reopens for the new execution and failure.
    assert.equal(h.countCalls('triage-drafter'), 2, 'triage reopens on the new execution');
    assert.deepEqual(changed.state.jobs['triage-drafter'].executionId, exec2);
    assert.deepEqual(h.triageFailing.at(-1), ['cart-001']);

    // Static area jobs stay cached because their inputs did not change.
    for (const jobId of cachedJobs) assert.equal(h.countCalls(jobId), cachedCounts[jobId], `${jobId} stays cached`);

    // Old failing evidence packets and pre-audit snapshots are cleared/superseded.
    assert.equal(fs.existsSync(path.join(h.ws, 'work', 'evidence', 'stale-001.json')), false);
    assert.equal(fs.existsSync(path.join(h.ws, 'work', 'evidence', 'stale-001.aria-snapshot.md')), false);
    assert.equal(fs.existsSync(path.join(controlDir, 'snapshots', 'pre-audit', 'stale.md')), false);
    assert.equal(fs.existsSync(path.join(h.ws, 'work', 'evidence', 'cart-002.json')), false, 'a now-passing case has no packet');
    const packet2 = JSON.parse(fs.readFileSync(path.join(h.ws, 'work', 'evidence', 'cart-001.json'), 'utf8')) as { execution_id: string };
    assert.equal(packet2.execution_id, exec2);
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

test('runPipeline: appBuildProvider and inputs/app-build.json changes rerun Stage 6; a legacy summary missing appBuildHash is not reused', async () => {
  const h = makeHarness({
    areas: [{
      area: 'auth',
      group: 'sign-in',
      source: 'PRD §1.1',
      cases: [webCase('signin-001', ['email-input'])],
    }],
    locators: { 'signin-001': 'email-input' },
    app: {},
  });
  try {
    const controlDir = controlDirFor(h.ws);

    // No build identifier still records appBuildHash (and omits appBuild).
    const run1 = await runPipeline(h.options());
    assert.equal(run1.status, 'completed', run1.message);
    assert.equal(h.suiteRuns, 1);
    const sum1 = run1.state.executionSummary!;
    assert.equal(sum1.appBuild, undefined);
    assert.equal('appBuild' in sum1, false);
    assert.match(sum1.appBuildHash!, /^[a-f0-9]{64}$/);
    const hash1 = sum1.appBuildHash!;
    const exec1 = sum1.executionId;

    const run1b = await runPipeline(h.options());
    assert.equal(h.suiteRuns, 1);
    assert.equal(run1b.state.executionSummary!.executionId, exec1);
    assert.equal(run1b.state.executionSummary!.appBuildHash, hash1);

    // Explicit appBuild changes the identity and reruns.
    const run2 = await runPipeline(h.options({ appBuild: 'sha-base' }));
    assert.equal(h.suiteRuns, 2);
    const sum2 = run2.state.executionSummary!;
    assert.equal(sum2.appBuild, 'sha-base');
    assert.equal(sum2.appBuildHash, hashAppBuildInputs(h.ws, 'sha-base', undefined));
    assert.notEqual(sum2.appBuildHash, hash1);
    assert.notEqual(sum2.executionId, exec1);
    const hash2 = sum2.appBuildHash!;
    const exec2 = sum2.executionId;

    const run2b = await runPipeline(h.options({ appBuild: 'sha-base' }));
    assert.equal(h.suiteRuns, 2);
    assert.equal(run2b.state.executionSummary!.executionId, exec2);

    // Provider output changes the identity; key order does not.
    const run3 = await runPipeline(h.options({ appBuild: 'sha-base', appBuildProvider: () => ({ deployment: 'dep-a', version: 1 }) }));
    assert.equal(h.suiteRuns, 3);
    const sum3 = run3.state.executionSummary!;
    const exec3 = sum3.executionId;
    const hash3 = sum3.appBuildHash!;
    assert.notEqual(exec3, exec2);
    assert.notEqual(hash3, hash2);
    assert.equal(hash3, hashAppBuildInputs(h.ws, 'sha-base', { deployment: 'dep-a', version: 1 }));

    const run3b = await runPipeline(h.options({ appBuild: 'sha-base', appBuildProvider: () => ({ version: 1, deployment: 'dep-a' }) }));
    assert.equal(h.suiteRuns, 3);
    assert.equal(run3b.state.executionSummary!.executionId, exec3);
    assert.equal(run3b.state.executionSummary!.appBuildHash, hash3);

    const run4 = await runPipeline(h.options({ appBuild: 'sha-base', appBuildProvider: () => ({ deployment: 'dep-b', version: 1 }) }));
    assert.equal(h.suiteRuns, 4);
    const sum4 = run4.state.executionSummary!;
    const exec4 = sum4.executionId;
    const hash4 = sum4.appBuildHash!;
    assert.notEqual(exec4, exec3);
    assert.notEqual(hash4, hash3);

    // inputs/app-build.json content changes rerun; adding and changing both count.
    const appBuildFile = path.join(h.ws, 'inputs', 'app-build.json');
    fs.writeFileSync(appBuildFile, '{"build":"aaa"}\n');
    const run5 = await runPipeline(h.options({ appBuild: 'sha-base', appBuildProvider: () => ({ deployment: 'dep-b', version: 1 }) }));
    assert.equal(h.suiteRuns, 5);
    const sum5 = run5.state.executionSummary!;
    const exec5 = sum5.executionId;
    const hash5 = sum5.appBuildHash!;
    assert.notEqual(exec5, exec4);
    assert.notEqual(hash5, hash4);

    fs.writeFileSync(appBuildFile, '{"build":"bbb"}\n');
    const run6 = await runPipeline(h.options({ appBuild: 'sha-base', appBuildProvider: () => ({ deployment: 'dep-b', version: 1 }) }));
    assert.equal(h.suiteRuns, 6);
    const sum6 = run6.state.executionSummary!;
    const exec6 = sum6.executionId;
    const hash6 = sum6.appBuildHash!;
    assert.notEqual(exec6, exec5);
    assert.notEqual(hash6, hash5);

    // Legacy summary without appBuildHash is not reused (fail-closed).
    const legacy = loadRunState(controlDir);
    assert.ok(legacy.executionSummary);
    delete legacy.executionSummary.appBuildHash;
    saveRunState(controlDir, legacy);
    const run7 = await runPipeline(h.options({ appBuild: 'sha-base', appBuildProvider: () => ({ deployment: 'dep-b', version: 1 }) }));
    assert.equal(h.suiteRuns, 7, 'missing appBuildHash never reuses the checkpoint');
    const sum7 = run7.state.executionSummary!;
    const exec7 = sum7.executionId;
    assert.notEqual(exec7, exec6);
    assert.equal(sum7.appBuildHash, hash6);
    assert.equal(sum7.appBuild, 'sha-base');

    // An empty appBuildHash is also not reused.
    const empty = loadRunState(controlDir);
    empty.executionSummary!.appBuildHash = '';
    saveRunState(controlDir, empty);
    const run8 = await runPipeline(h.options({ appBuild: 'sha-base', appBuildProvider: () => ({ deployment: 'dep-b', version: 1 }) }));
    assert.equal(h.suiteRuns, 8, 'empty appBuildHash never reuses the checkpoint');
    assert.notEqual(run8.state.executionSummary!.executionId, exec7);
    assert.equal(run8.state.executionSummary!.appBuildHash, hash6);
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

/** cart-001 fails on a wrong locator; the repair proposal waits for the owner. */
function makeRepairHarness(): Harness {
  const locators = { 'signin-001': 'email-input', 'cart-001': 'pay-button' };
  return makeHarness({
    areas: [
      { area: 'auth', group: 'sign-in', source: 'PRD §1.1', cases: [webCase('signin-001', ['email-input'])] },
      { area: 'cart', group: 'cart', source: 'PRD §2.1', cases: [cartCase('cart-001', 'go-to-checkout-button')] },
    ],
    locators,
    app: {
      'cart-001': {
        broken: ["getByTestId('pay-button').click()"],
        error: CART_ERROR,
        snapshot: '- button "Go to checkout"',
      },
    },
    triage: (req, failing) => {
      assert.equal(req.role.id, 'triage-drafter');
      return selectorFindings(failing[0], 'pay-button');
    },
    repair: (req, packets) => proposalsFor(req.area!, packets, 'pay-button', 'go-to-checkout-button'),
  });
}

test('runPipeline: repair approval preserves appBuild and appBuildHash for the same build and a new build reruns the suite', async () => {
  const h = makeRepairHarness();
  try {
    const controlDir = controlDirFor(h.ws);
    const first = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(first.status, 'awaiting_decision', first.message);
    assert.equal(h.suiteRuns, 1);
    const sum1 = first.state.executionSummary!;
    assert.equal(sum1.appBuild, 'sha-111');
    const hash1 = sum1.appBuildHash!;
    assert.match(hash1, /^[a-f0-9]{64}$/);
    const exec1 = sum1.executionId;

    const reused = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(h.suiteRuns, 1);
    assert.equal(reused.state.executionSummary!.executionId, exec1);

    // Approve the repair: the transition keeps the build identity.
    await approveRepairProposal(h.ws, 'dec-repair-fix-cart-001', {
      executor: async (dir, caseId) => runFakeCase(dir, caseId, {}),
    });
    const approved = loadRunState(controlDir);
    assert.equal(approved.executionSummary?.appBuild, 'sha-111');
    assert.equal(approved.executionSummary?.appBuildHash, hash1);
    const approvalExecutionId = approved.executionSummary!.executionId;
    assert.notEqual(approvalExecutionId, exec1);
    assert.equal(h.suiteRuns, 1);

    // Resuming on the same app build reuses the single-case rerun.
    const sameBuild = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(h.suiteRuns, 1, 'same app build does not rerun the full suite after repair approval');
    assert.equal(sameBuild.state.executionSummary!.executionId, approvalExecutionId);
    assert.equal(sameBuild.state.executionSummary!.appBuild, 'sha-111');
    assert.equal(sameBuild.state.executionSummary!.appBuildHash, hash1);

    // Resuming on a new app build invalidates the checkpoint and reruns the suite.
    const newBuild = await runPipeline(h.options({ appBuild: 'sha-222' }));
    assert.equal(h.suiteRuns, 2, 'a new app build reruns the full suite after repair approval');
    const sumNew = newBuild.state.executionSummary!;
    assert.notEqual(sumNew.executionId, approvalExecutionId);
    assert.equal(sumNew.appBuild, 'sha-222');
    assert.notEqual(sumNew.appBuildHash, hash1);
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- CLI wiring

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

function completedOutcome(appBuild: string | undefined): EngineOutcome {
  return {
    status: 'completed',
    stage: 'completed',
    message: 'done',
    state: {
      version: 2,
      stage: 'completed',
      jobs: {},
      updatedAt: '2026-12-16T00:00:00.000Z',
      executionSummary: {
        total: 1,
        passed: 1,
        failed: 0,
        failingCases: [],
        executionId: 'exec-cli',
        specHash: 's',
        flagsHash: 'f',
        appBuildHash: 'h'.repeat(64),
        ...(appBuild !== undefined ? { appBuild } : {}),
        ranAt: '2026-12-16T00:00:00.000Z',
      },
    },
  };
}

test('CLI run and resume forward --app-build and QA_APP_BUILD, prefer the flag and exit 3 on invalid values', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-cli-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const calls: EngineOptions[] = [];
  const deps: CliDeps = {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      calls.push(opts);
      return completedOutcome(opts.appBuild);
    },
  };
  const previousEnv = process.env.QA_APP_BUILD;
  try {
    delete process.env.QA_APP_BUILD;
    const flagged = await captureMain(['run', '--workspace', ws, '--app-build', '  sha-cli  '], deps);
    assert.equal(flagged.code, 0, flagged.stderr || flagged.stdout);
    assert.equal(calls.at(-1)?.appBuild, 'sha-cli');
    assert.match(flagged.stdout, /^app build: sha-cli$/m);

    const unset = await captureMain(['run', '--workspace', ws], deps);
    assert.equal(unset.code, 0, unset.stderr || unset.stdout);
    assert.equal(calls.at(-1)?.appBuild, undefined);
    assert.doesNotMatch(unset.stdout, /app build:/);

    process.env.QA_APP_BUILD = '  sha-env  ';
    const envFallback = await captureMain(['run', '--workspace', ws], deps);
    assert.equal(envFallback.code, 0, envFallback.stderr || envFallback.stdout);
    assert.equal(calls.at(-1)?.appBuild, 'sha-env');

    process.env.QA_APP_BUILD = 'sha-env';
    const flagWins = await captureMain(['resume', '--workspace', ws, '--app-build', 'sha-flag'], deps);
    assert.equal(flagWins.code, 0, flagWins.stderr || flagWins.stdout);
    assert.equal(calls.at(-1)?.appBuild, 'sha-flag');

    process.env.QA_APP_BUILD = '   ';
    const blankEnv = await captureMain(['resume', '--workspace', ws], deps);
    assert.equal(blankEnv.code, 0, blankEnv.stderr || blankEnv.stdout);
    assert.equal(calls.at(-1)?.appBuild, undefined);
    delete process.env.QA_APP_BUILD;

    const callsBeforeInvalid = calls.length;
    const emptyFlag = await captureMain(['run', '--workspace', ws, '--app-build', ''], deps);
    assert.equal(emptyFlag.code, 3);
    assert.match(emptyFlag.stderr, /v2 error: .*--app-build/);
    assert.equal(calls.length, callsBeforeInvalid, 'invalid --app-build never reaches the pipeline');

    process.env.QA_APP_BUILD = 'bad\x01id';
    const badEnv = await captureMain(['resume', '--workspace', ws], deps);
    assert.equal(badEnv.code, 3);
    assert.match(badEnv.stderr, /v2 error: .*QA_APP_BUILD/);
    assert.equal(calls.length, callsBeforeInvalid, 'invalid QA_APP_BUILD never reaches the pipeline');
  } finally {
    if (previousEnv === undefined) delete process.env.QA_APP_BUILD;
    else process.env.QA_APP_BUILD = previousEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI status prints the app build and status --json includes appBuild and appBuildHash', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-status-'));
  const ws = path.join(root, 'ws');
  try {
    initWorkspace('baseline-clean', ws);
    const controlDir = controlDirFor(ws);
    const state = loadRunState(controlDir);
    state.executionSummary = {
      total: 1,
      passed: 1,
      failed: 0,
      failingCases: [],
      executionId: 'exec-status',
      specHash: 's',
      flagsHash: 'f',
      appBuild: 'sha-status',
      appBuildHash: 'b'.repeat(64),
      ranAt: '2026-12-16T00:00:00.000Z',
    };
    saveRunState(controlDir, state);

    const human = await captureMain(['status', '--workspace', ws]);
    assert.equal(human.code, 0, human.stderr || human.stdout);
    assert.match(human.stdout, /^app build: sha-status$/m);

    const json = await captureMain(['status', '--workspace', ws, '--json']);
    assert.equal(json.code, 0, json.stderr || json.stdout);
    const parsed = JSON.parse(json.stdout) as {
      state: { executionSummary: { appBuild?: string; appBuildHash?: string } };
    };
    assert.equal(parsed.state.executionSummary.appBuild, 'sha-status');
    assert.equal(parsed.state.executionSummary.appBuildHash, 'b'.repeat(64));

    const statusProc = spawnSync(process.execPath, ['v2/cli.ts', 'status', '--workspace', ws, '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(statusProc.status, 0, statusProc.stderr);
    const procParsed = JSON.parse(statusProc.stdout) as {
      state: { executionSummary: { appBuild?: string; appBuildHash?: string } };
    };
    assert.equal(procParsed.state.executionSummary.appBuild, 'sha-status');
    assert.equal(procParsed.state.executionSummary.appBuildHash, 'b'.repeat(64));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI subprocess: an empty --app-build exits 3 on run and resume', () => {
  for (const cmd of ['run', 'resume']) {
    const result = spawnSync(process.execPath, ['v2/cli.ts', cmd, '--workspace', '/nonexistent', '--app-build', ''], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(result.status, 3, `${cmd}: ${result.stderr}`);
    assert.match(result.stderr, /v2 error: .*--app-build/);
  }
});

// ---------------------------------------------------------------- Stage 1 review: edge cases

test('validateAppBuild rejects invisible and non-string identifiers but keeps ordinary Unicode', () => {
  for (const unsafe of [
    'sha‮abc', // right-to-left override
    'sha⁦abc', // left-to-right isolate
    'sha\u0085x', // C1 next line
    'sha\u009bx', // C1 CSI
    'sha x', // line separator
    'sha x', // paragraph separator
    'sha​x', // zero-width space
    'sha‍x', // zero-width joiner
    'sha﻿x', // interior BOM
    'sha\ud800x', // lone high surrogate
    'sha\udc00x', // lone low surrogate
    'sha\tx',
    'sha\rx',
  ]) {
    assert.throws(() => validateAppBuild(unsafe), /appBuild must not contain control/, JSON.stringify(unsafe));
    assert.throws(() => resolveCliAppBuild(unsafe, {}), /--app-build must not contain control/, JSON.stringify(unsafe));
    assert.throws(() => resolveCliAppBuild(undefined, { QA_APP_BUILD: unsafe }), /QA_APP_BUILD must not contain control/, JSON.stringify(unsafe));
  }
  assert.equal(validateAppBuild('v1.2 rc'), 'v1.2 rc');
  assert.equal(validateAppBuild('café-build'), 'café-build');
  assert.equal(validateAppBuild('registry.example/app@sha256:abc'), 'registry.example/app@sha256:abc');
  assert.equal(validateAppBuild('﻿sha-bom '), 'sha-bom', 'edge BOM and no-break space are trimmed');
  assert.throws(() => validateAppBuild(null as unknown as string), /appBuild must be a string/);
  assert.throws(() => validateAppBuild(123 as unknown as string), /appBuild must be a string/);
  assert.throws(() => validateAppBuild({} as unknown as string), /appBuild must be a string/);
});

test('hashAppBuildInputs keeps an own __proto__ key in the hash and rejects non-JSON provider values', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-canon-'));
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const one = JSON.parse('{"__proto__":{"deployment":"dep-1"}}') as unknown;
    const two = JSON.parse('{"__proto__":{"deployment":"dep-2"}}') as unknown;
    const nested = JSON.parse('{"meta":{"__proto__":null}}') as unknown;
    assert.notEqual(hashAppBuildInputs(ws, 'sha', one), hashAppBuildInputs(ws, 'sha', two), 'a __proto__ value change reruns');
    assert.notEqual(hashAppBuildInputs(ws, 'sha', one), hashAppBuildInputs(ws, 'sha', {}), '__proto__ is not dropped');
    assert.notEqual(hashAppBuildInputs(ws, 'sha', nested), hashAppBuildInputs(ws, 'sha', { meta: {} }));
    assert.equal(({} as Record<string, unknown>).deployment, undefined, 'Object.prototype is untouched');

    assert.equal(hashAppBuildInputs(ws, 'sha', { n: -0 }), hashAppBuildInputs(ws, 'sha', { n: 0 }));
    assert.equal(hashAppBuildInputs(ws, 'sha', [undefined, 1]), hashAppBuildInputs(ws, 'sha', [null, 1]));
    assert.equal(hashAppBuildInputs(ws, 'sha', undefined), hashAppBuildInputs(ws, 'sha', null));
    assert.notEqual(hashAppBuildInputs(ws, 'sha', ''), hashAppBuildInputs(ws, 'sha', null), 'empty string is not null');
    assert.notEqual(hashAppBuildInputs(ws, 'sha', '1'), hashAppBuildInputs(ws, 'sha', 1), 'string and number differ');
    const shared = { a: 1 };
    assert.doesNotThrow(() => hashAppBuildInputs(ws, 'sha', { x: shared, y: shared }), 'a shared reference is not circular');

    for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => hashAppBuildInputs(ws, 'sha', { n: bad }), /finite/);
    }
    assert.throws(() => hashAppBuildInputs(ws, 'sha', { s: Symbol('x') }), /symbol/);
    assert.throws(() => hashAppBuildInputs(ws, 'sha', { d: new Date(0) }), /non-plain object/);
    assert.throws(() => hashAppBuildInputs(ws, 'sha', new Map([['a', 1]])), /non-plain object/);
    assert.throws(() => hashAppBuildInputs(ws, 'sha', { s: new String('x') }), /non-plain object/);
    const cycle: unknown[] = [];
    cycle.push({ back: cycle });
    assert.throws(() => hashAppBuildInputs(ws, 'sha', cycle), /circular/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hashAppBuildInputs refuses a symlinked inputs directory, a FIFO and app-build.json that is not UTF-8 JSON', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-file-'));
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const noFile = hashAppBuildInputs(ws, 'sha');

    // inputs/ is a symlink whose target has no app-build.json: still refused, never "missing".
    const outsideDir = path.join(root, 'outside-inputs');
    fs.mkdirSync(outsideDir);
    fs.symlinkSync(outsideDir, path.join(ws, 'inputs'));
    assert.throws(() => hashAppBuildInputs(ws, 'sha'), /inputs\/app-build\.json: a symlink in the path is refused/);
    fs.writeFileSync(path.join(outsideDir, 'app-build.json'), '{"build":"outside"}\n');
    assert.throws(() => hashAppBuildInputs(ws, 'sha'), /symlink/);
    fs.unlinkSync(path.join(ws, 'inputs'));

    // A symlinked inputs/ pointing back inside the workspace is refused too.
    const realInputs = path.join(ws, 'real-inputs');
    fs.mkdirSync(realInputs);
    fs.writeFileSync(path.join(realInputs, 'app-build.json'), '{"build":"inside"}\n');
    fs.symlinkSync(realInputs, path.join(ws, 'inputs'));
    assert.throws(() => hashAppBuildInputs(ws, 'sha'), /symlink/);
    fs.unlinkSync(path.join(ws, 'inputs'));

    // A plain inputs/ without the file is the frozen default.
    fs.mkdirSync(path.join(ws, 'inputs'));
    assert.equal(hashAppBuildInputs(ws, 'sha'), noFile);
    const file = path.join(ws, 'inputs', 'app-build.json');

    // A FIFO is refused without blocking on it.
    if (process.platform !== 'win32' && spawnSync('mkfifo', [file]).status === 0) {
      assert.throws(() => hashAppBuildInputs(ws, 'sha'), /not a regular file/);
      fs.rmSync(file, { force: true });
    }

    // Corrupt, empty and non-UTF-8 content fails closed instead of hashing garbage.
    for (const bytes of [Buffer.from('{"commit": "aa'), Buffer.from(''), Buffer.from('  \n'), Buffer.from([0x22, 0xff, 0x22])]) {
      fs.writeFileSync(file, bytes);
      assert.throws(() => hashAppBuildInputs(ws, 'sha'), /inputs\/app-build\.json: not valid UTF-8 JSON/, JSON.stringify(bytes.toString('latin1')));
    }

    // Valid JSON hashes its raw bytes: a reformatted file is a new identity.
    fs.writeFileSync(file, '{"commit":"aaa"}');
    const compact = hashAppBuildInputs(ws, 'sha');
    fs.writeFileSync(file, '{ "commit": "aaa" }\n');
    assert.notEqual(hashAppBuildInputs(ws, 'sha'), compact);
    assert.notEqual(compact, noFile);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runPipeline fails fast on an invalid appBuild or app-build.json before any model turn', async () => {
  const h = makeHarness({
    areas: [{ area: 'auth', group: 'sign-in', source: 'PRD §1.1', cases: [webCase('signin-001', ['email-input'])] }],
    locators: { 'signin-001': 'email-input' },
    app: {},
  });
  try {
    await assert.rejects(runPipeline(h.options({ appBuild: '' })), /appBuild must not be empty/);
    await assert.rejects(runPipeline(h.options({ appBuild: 'sha‮1' })), /appBuild must not contain control/);
    await assert.rejects(runPipeline(h.options({ appBuild: 42 as unknown as string })), /appBuild must be a string/);

    const file = path.join(h.ws, 'inputs', 'app-build.json');
    fs.writeFileSync(file, '{"build":');
    await assert.rejects(runPipeline(h.options({ appBuild: 'sha-1' })), /inputs\/app-build\.json: not valid UTF-8 JSON/);
    fs.rmSync(file);
    const outside = path.join(h.root, 'outside-app-build.json');
    fs.writeFileSync(outside, '{"build":"outside"}\n');
    fs.symlinkSync(outside, file);
    await assert.rejects(runPipeline(h.options()), /inputs\/app-build\.json: a symlink in the path is refused/);
    assert.equal(h.calls.length, 0, 'no model turn was spent');
    assert.equal(h.suiteRuns, 0, 'Stage 6 never ran');
    assert.equal(loadRunState(controlDirFor(h.ws)).executionSummary, undefined);
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

test('runPipeline: a resume that omits the build after a run with one is a different identity and reruns the suite', async () => {
  const h = makeHarness({
    areas: [{ area: 'auth', group: 'sign-in', source: 'PRD §1.1', cases: [webCase('signin-001', ['email-input'])] }],
    locators: { 'signin-001': 'email-input' },
    app: {},
  });
  try {
    const first = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(first.status, 'completed', first.message);
    assert.equal(h.suiteRuns, 1);
    const omitted = await runPipeline(h.options());
    assert.equal(h.suiteRuns, 2, 'an omitted build is never assumed to be the earlier one');
    assert.equal(omitted.state.executionSummary!.appBuild, undefined);
    assert.notEqual(omitted.state.executionSummary!.executionId, first.state.executionSummary!.executionId);
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

test('runPipeline: app-build.json changed after a repair approval, or a legacy summary at approval, reruns the full suite', async () => {
  // The file changes between the run and the resume after `decide`.
  const h = makeRepairHarness();
  try {
    const file = path.join(h.ws, 'inputs', 'app-build.json');
    fs.writeFileSync(file, '{"deployment":"dep-1"}\n');
    const first = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(first.status, 'awaiting_decision', first.message);
    assert.equal(h.suiteRuns, 1);
    await approveRepairProposal(h.ws, 'dec-repair-fix-cart-001', {
      executor: async (dir, caseId) => runFakeCase(dir, caseId, {}),
    });
    const approved = loadRunState(controlDirFor(h.ws)).executionSummary!;
    assert.equal(approved.appBuildHash, first.state.executionSummary!.appBuildHash);
    fs.writeFileSync(file, '{"deployment":"dep-2"}\n');
    const resumed = await runPipeline(h.options({ appBuild: 'sha-111' }));
    assert.equal(h.suiteRuns, 2, 'a changed app-build.json reruns the full suite, not the single-case result');
    assert.notEqual(resumed.state.executionSummary!.executionId, approved.executionId);
    assert.equal(resumed.state.executionSummary!.appBuildHash, hashAppBuildInputs(h.ws, 'sha-111'));
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }

  // A summary written before appBuildHash existed: the approval keeps it empty.
  const legacy = makeRepairHarness();
  try {
    const controlDir = controlDirFor(legacy.ws);
    const first = await runPipeline(legacy.options({ appBuild: 'sha-111' }));
    assert.equal(first.status, 'awaiting_decision', first.message);
    const state = loadRunState(controlDir);
    delete state.executionSummary!.appBuildHash;
    delete state.executionSummary!.appBuild;
    saveRunState(controlDir, state);
    await approveRepairProposal(legacy.ws, 'dec-repair-fix-cart-001', {
      executor: async (dir, caseId) => runFakeCase(dir, caseId, {}),
    });
    const approved = loadRunState(controlDir).executionSummary!;
    assert.equal(approved.appBuildHash, '');
    assert.equal('appBuild' in approved, false);
    await runPipeline(legacy.options({ appBuild: 'sha-111' }));
    assert.equal(legacy.suiteRuns, 2, 'a legacy summary is never reused after an approval');
  } finally {
    fs.rmSync(legacy.root, { recursive: true, force: true });
  }
});

test('CLI run prints the build it was given, never an older execution\'s build', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-stale-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  // The pipeline stops before Stage 6, so its state still carries an older execution.
  const deps: CliDeps = {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async () => completedOutcome('sha-old'),
  };
  const previousEnv = process.env.QA_APP_BUILD;
  try {
    delete process.env.QA_APP_BUILD;
    const requested = await captureMain(['resume', '--workspace', ws, '--app-build', 'sha-new'], deps);
    assert.equal(requested.code, 0, requested.stderr || requested.stdout);
    assert.match(requested.stdout, /^app build: sha-new$/m);
    assert.doesNotMatch(requested.stdout, /sha-old/);
    const none = await captureMain(['resume', '--workspace', ws], deps);
    assert.equal(none.code, 0, none.stderr || none.stdout);
    assert.doesNotMatch(none.stdout, /app build:/);
  } finally {
    if (previousEnv === undefined) delete process.env.QA_APP_BUILD;
    else process.env.QA_APP_BUILD = previousEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Stage 2 audit regressions

test('Stage 2 regressions: validateAppBuild, BOM, size limit, canonicalization, non-function provider', async () => {
  // Default_Ignorable_Code_Point (outside Cf) and interior non-ASCII spaces are rejected.
  for (const unsafe of ['sha\uFE001', 'sha\u034F1', 'sha\u31641', 'v1.2\u00A0rc', 'v1.2\u200Arc']) {
    assert.throws(() => validateAppBuild(unsafe), /appBuild must not contain control/, JSON.stringify(unsafe));
  }
  assert.throws(
    () => resolveCliAppBuild(undefined, { QA_APP_BUILD: 42 as unknown as string }),
    /QA_APP_BUILD must be a string/,
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-s2-'));
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(path.join(ws, 'inputs'), { recursive: true });
    const file = path.join(ws, 'inputs', 'app-build.json');

    // UTF-8 BOM prefix is rejected cleanly (matches JSON.parse / readJsonFile).
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"commit":"aaa"}')]));
    assert.throws(() => hashAppBuildInputs(ws, 'sha'), /inputs\/app-build\.json: not valid UTF-8 JSON/);

    // Oversized app-build.json fails closed before buffering unbounded content.
    fs.writeFileSync(file, `{"pad":"${'a'.repeat(MAX_APP_BUILD_FILE_BYTES + 32)}"}`);
    assert.throws(() => hashAppBuildInputs(ws, 'sha'), /exceeds .* byte limit/);
    fs.rmSync(file);

    // Object.create(null) unsorted keys and sparse arrays canonicalize deterministically.
    const nullProtoA = Object.assign(Object.create(null) as Record<string, unknown>, { z: 1, a: 2 });
    const nullProtoB = Object.assign(Object.create(null) as Record<string, unknown>, { a: 2, z: 1 });
    assert.equal(hashAppBuildInputs(ws, 'sha', nullProtoA), hashAppBuildInputs(ws, 'sha', nullProtoB));
    const sparse = new Array<unknown>(2);
    assert.equal(hashAppBuildInputs(ws, 'sha', sparse), hashAppBuildInputs(ws, 'sha', [null, null]));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // Non-function appBuildProvider fails fast at start of runPipeline before any model turn.
  const h = makeHarness({
    areas: [{ area: 'auth', group: 'sign-in', source: 'PRD §1.1', cases: [webCase('signin-001', ['email-input'])] }],
    locators: { 'signin-001': 'email-input' },
    app: {},
  });
  try {
    await assert.rejects(
      runPipeline(h.options({ appBuildProvider: 'not-a-fn' as unknown as () => unknown })),
      /appBuildProvider must be a function/,
    );
    assert.equal(h.calls.length, 0, 'no model turn spent');
    assert.equal(h.suiteRuns, 0, 'Stage 6 never ran');
  } finally {
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

test('Stage 2 regressions: failed executionId-keyed job reopens on new appBuild, and stale verify-stamp clears', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-app-build-reopen-'));
  const ws = path.join(root, 'ws');
  try {
    initWorkspace('baseline-clean', ws);
    const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as {
      tickets: Array<{ key: string; status: string; type: string }>;
    };
    const activeKeys = tracker.tickets
      .filter((t) => t.status !== 'done' && t.type !== 'chore' && t.type !== 'task')
      .map((t) => t.key);
    const authTicket = activeKeys[0];
    const restExcluded = activeKeys.slice(1).map((k) => ({ input: k, why: 'deferred' }));

    let triageMode: 'fail' | 'pass' = 'fail';
    let auditTriageMode: 'pass' | 'budget-pause' = 'pass';
    let suiteRuns = 0;
    let triageCalls = 0;

    const fake = new FakeAdapter((req: JobRequest) => {
      const base = {
        usage: { ...EMPTY_USAGE('fake'), costUsd: 0.01, turns: 1 },
        toolTrace: [],
        denials: [],
        provider: req.provider,
        model: req.model,
      };
      if (req.role.id === 'watcher') {
        const wd = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as {
          changedTickets?: Array<{ key: string }>;
        };
        return {
          status: 'ok' as const,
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
          status: 'ok' as const,
          parsed: {
            groups: [
              {
                id: 'sign-in',
                area: 'auth',
                title: 'Sign in',
                inputs: ['PRD §1.1', ...(authTicket ? [authTicket] : [])],
                test_types: ['smoke', 'regression'],
                why: 'Core entry',
              },
            ],
            excluded: restExcluded,
          },
          ...base,
        };
      }
      if (req.role.id === 'analyst') {
        // Clarification forces needsTriage=true even when zero specs fail (work/evidence/ empty).
        return {
          status: 'ok' as const,
          parsed: {
            area: 'auth',
            rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'valid sign-in', expected: 'signed in' }],
            cases: [
              {
                id: 'signin-001',
                title: 'Sign in works',
                type: 'smoke',
                suite: 'smoke',
                group: 'sign-in',
                tickets: authTicket ? [authTicket] : [],
                status: 'ready',
                covers_rules: ['R1'],
                can_fail_rationale: 'Fails if sign-in rejects valid credentials.',
                steps: [
                  {
                    kind: 'check',
                    action: 'sign in',
                    expected: 'signed in',
                    sources: ['PRD §1.1'],
                    items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'signed in', source: 'PRD §1.1' }],
                  },
                ],
              },
            ],
            clarifications: [{ id: 'C1', title: 'Timeout unclear', kind: 'gap', gap: 'exact timeout omitted' }],
          },
          ...base,
        };
      }
      if (req.role.id === 'automation-web') {
        const specPath = 'e2e/web/signin-001-auto.spec.ts';
        const full = path.join(ws, specPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(
          full,
          "// case: signin-001\n// tickets: [none]\n// name: auto\n// tags: [regression]\ntest('signin-001', async () => {\n  expect(res.status, 'signin-001.1.a').toBe(200);\n});\n",
        );
        return {
          status: 'ok' as const,
          parsed: {
            kind: 'web',
            area: 'auth',
            specs: [{ case_id: 'signin-001', spec_path: specPath, state: 'verified', run_id: 'run-signin-001', evidence: 'ok', checked_rules: ['R1'] }],
          },
          ...base,
        };
      }
      if (req.role.id === 'triage-drafter') {
        triageCalls += 1;
        if (triageMode === 'fail') {
          return { status: 'error' as const, error: 'synthetic gate failure on build 1', ...base };
        }
        return {
          status: 'ok' as const,
          parsed: {
            findings: [],
            drafts: [],
          },
          ...base,
        };
      }
      if (req.role.id === 'auditor') {
        if (req.area === 'triage' && auditTriageMode === 'budget-pause') {
          return { status: 'rate_limited' as const, error: 'rate limit before stage 9', ...base };
        }
        return {
          status: 'ok' as const,
          parsed: {
            auditor_model: req.model,
            verdict: 'agree',
            checks_performed: { cases_checked: req.area === 'triage' ? 0 : 1, specs_checked: req.area === 'triage' ? 0 : 1, findings_checked: 0 },
            disagreements: [],
            summary: 'clean',
          },
          ...base,
        };
      }
      throw new Error(`unexpected role: ${req.role.id}`);
    });

    const registry: AdapterRegistry = { opencode: fake, fake };
    const runOpts = (appBuild: string): EngineOptions => ({
      workspaceDir: ws,
      adapters: registry,
      autoAcceptStrategy: true,
      appBuild,
      suiteExecutor: async () => {
        suiteRuns += 1;
        return [{ caseId: 'signin-001', ok: true }];
      },
    });

    // 1. Build sha-111: zero failing specs, clarification triggers triage, triage fails all retries.
    const r1 = await runPipeline(runOpts('sha-111'));
    assert.equal(r1.status, 'failed');
    assert.equal(r1.state.jobs['triage-drafter'].status, 'failed');
    const exec1 = r1.state.executionSummary!.executionId;
    const callsAfterR1 = triageCalls;

    // 2. Build sha-222: zero failing specs (same inputHash for triage-drafter), new executionId ->
    //    failed triage-drafter MUST reopen with a fresh attempt budget and succeed.
    triageMode = 'pass';
    const r2 = await runPipeline(runOpts('sha-222'));
    assert.equal(r2.status, 'completed', r2.message);
    assert.equal(suiteRuns, 2);
    const exec2 = r2.state.executionSummary!.executionId;
    assert.notEqual(exec2, exec1);
    assert.ok(triageCalls > callsAfterR1, 'failed triage-drafter reopened on new executionId');
    assert.equal(r2.state.jobs['triage-drafter'].executionId, exec2);
    assert.equal(r2.state.jobs['auditor:triage'].executionId, exec2);
    assert.ok(fs.existsSync(path.join(controlDirFor(ws), 'verify-stamp.json')), 'sha-222 wrote verify stamp');

    // 3. Build sha-333: new execution clears sha-222's verify-stamp before Stage 8 pauses,
    //    and reopens finished triage-drafter via execution-id alone.
    auditTriageMode = 'budget-pause';
    const r3 = await runPipeline(runOpts('sha-333'));
    assert.equal(r3.status, 'paused_rate_limit', r3.message);
    const exec3 = r3.state.executionSummary!.executionId;
    assert.notEqual(exec3, exec2);
    assert.equal(r3.state.jobs['triage-drafter'].executionId, exec3);
    assert.equal(r3.state.jobs['triage-drafter'].lastReopenReason, 'execution-id');
    assert.equal(fs.existsSync(path.join(controlDirFor(ws), 'verify-stamp.json')), false, 'stale verify-stamp removed on new execution');
    assert.equal(r3.state.verifyStampPath, undefined, 'stale verifyStampPath cleared on new execution');

    // 4. CLI main with real runPipeline exits 3 with empty stdout on corrupt or symlinked app-build.json.
    const appBuildFile = path.join(ws, 'inputs', 'app-build.json');
    fs.writeFileSync(appBuildFile, '{ corrupt');
    const cliDeps: CliDeps = {
      createDefaultAdapters: () => registry,
      runPipeline: (opts) => runPipeline({ ...opts, suiteExecutor: async () => [{ caseId: 'signin-001', ok: true }] }),
    };
    for (const cmd of ['run', 'resume']) {
      const res = await captureMain([cmd, '--workspace', ws, '--app-build', 'sha-444'], cliDeps);
      assert.equal(res.code, 3, `${cmd} corrupt app-build.json must exit 3`);
      assert.equal(res.stdout, '', `${cmd} must not emit stdout on fail-fast error`);
      assert.match(res.stderr, /inputs\/app-build\.json: not valid UTF-8 JSON/, cmd);
    }
    fs.rmSync(appBuildFile);
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, '{"commit":"outside"}\n');
    fs.symlinkSync(outside, appBuildFile);
    const symlinkRes = await captureMain(['run', '--workspace', ws], cliDeps);
    assert.equal(symlinkRes.code, 3);
    assert.equal(symlinkRes.stdout, '');
    assert.match(symlinkRes.stderr, /symlink/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
