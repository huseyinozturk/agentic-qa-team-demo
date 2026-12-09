import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildRunReport, renderRunReportMarkdown, writeRunReport } from '../report.ts';
import { buildPrdAnalysis, renderPrdAnalysisMarkdown, writePrdAnalysis } from '../prd-analysis.ts';
import { checkAuditGate, parseAuditTarget } from '../orchestrator/gates.ts';
import { readMappingRows } from '../orchestrator/mapping.ts';
import { buildAuditorPrompt } from '../prompts.ts';
import { loadRolesManifest } from '../roles.ts';
import { runPipeline } from '../orchestrator/engine.ts';
import { initWorkspace, controlDirFor } from '../orchestrator/workspace.ts';
import { loadRunState, saveRunState, summarizeCosts } from '../orchestrator/state.ts';
import { reopenRepairTransition } from '../cli.ts';
import { exportBundle } from '../export-bundle.ts';
import { FakeAdapter, EMPTY_USAGE, type AdapterRegistry, type JobRequest } from '../adapters/index.ts';
import type { AuditOutput, TestCase } from '../schemas.ts';
import { ROOT } from '../../control/lib.ts';

// ---------------------------------------------------------------- helpers

function tmpRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writeJson(file: string, value: unknown): void {
  write(file, JSON.stringify(value, null, 2) + '\n');
}

function job(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    jobId: 'job',
    role: 'analyst',
    status: 'done',
    attempts: 1,
    provider: 'opencode',
    model: 'opencode-go/test',
    outputPath: 'work/test.json',
    usage: { ...EMPTY_USAGE('api-equivalent') },
    gateErrors: [],
    ...overrides,
  };
}

function usage(overrides: Record<string, number>): Record<string, unknown> {
  return { ...EMPTY_USAGE('api-equivalent'), ...overrides };
}

const MAPPING_ROW = (caseId: string, itemId: string, overrides: Record<string, unknown> = {}) => ({
  case_id: caseId,
  area: 'cart',
  type: 'regression',
  state: 'verified',
  spec_path: `e2e/web/${caseId}.spec.ts`,
  item_id: itemId,
  item_kind: 'expectation',
  item_text: 'total visible',
  source: 'PRD §1.1',
  assertions: [{ file: `e2e/web/${caseId}.spec.ts`, line: 12, code: `expect(page, '${itemId}').toBeVisible();`, context: [] }],
  ast_flags: [],
  expected_value_found: true,
  ...overrides,
});

// ---------------------------------------------------------------- run report

test('run report: per-job table, unit costs, auditor peak, and every security/gate line', () => {
  const root = tmpRoot('v2-day12-report-');
  const ws = path.join(root, 'ws');
  const ctrl = controlDirFor(ws);
  try {
    writeJson(path.join(ctrl, 'state.json'), {
      version: 2,
      stage: 'completed',
      pausedReason: null,
      jobs: {
        'analyst:auth': job({
          jobId: 'analyst:auth', role: 'analyst', area: 'auth', status: 'done', attempts: 3,
          model: 'm|1', inputHash: 'h-auth', executionId: 'exec-1',
          usage: usage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, turns: 2, durationMs: 1000, costUsd: 0.5 }),
        }),
        'auditor:triage': job({
          jobId: 'auditor:triage', role: 'auditor', area: 'triage', status: 'done', attempts: 1,
          usage: usage({ inputTokens: 500, outputTokens: 100, cacheReadTokens: 50, turns: 1, durationMs: 500, costUsd: 0.2 }),
        }),
        'auditor:cart': job({
          jobId: 'auditor:cart', role: 'auditor', area: 'cart', status: 'done', attempts: 1,
          usage: usage({ inputTokens: 400, outputTokens: 80, cacheReadTokens: 20, turns: 1, durationMs: 400, costUsd: 0.1 }),
        }),
        'triage-drafter': job({
          jobId: 'triage-drafter', role: 'triage-drafter', status: 'done', attempts: 2, executionId: 'exec-1',
          usage: usage({ inputTokens: 1000, outputTokens: 100, cacheCreationTokens: 200, turns: 1, durationMs: 200, costUsd: 0.3 }),
          reopenCount: 1, lastReopenReason: 'input-hash',
        }),
        // Ran in an earlier execution, skipped in this one: still a cost row.
        'testability-judge:post-flow': job({
          jobId: 'testability-judge:post-flow', role: 'testability-judge', status: 'skipped', attempts: 1,
          usage: usage({ durationMs: 100 }),
        }),
        'repair-proposer:cart': job({
          jobId: 'repair-proposer:cart', role: 'repair-proposer', area: 'cart', status: 'done', attempts: 1,
          usage: usage({}), reopenCount: 2, lastReopenReason: 'repair-approved',
        }),
      },
      executionSummary: {
        total: 4,
        passed: 2,
        failed: 2,
        failingCases: ['cart-002', 'cart-003'],
        executionId: 'exec-1',
        specHash: 's',
        flagsHash: 'f',
        caseOutcomes: { 'cart-001': 'passed', 'cart-002': 'failed', 'cart-003': 'failed', 'cart-004': 'passed' },
        caseExecutions: { 'cart-001': 'exec-1', 'cart-002': 'exec-1', 'cart-003': 'exec-1', 'cart-004': 'exec-1' },
        ranAt: '2026-03-09T00:00:00.000Z',
      },
      updatedAt: '2026-03-09T00:00:00.000Z',
    });

    // The runner's cumulative log: cart-005 ran (and passed) only in an older
    // execution, and a stale line says cart-002 passed. The execution summary
    // is authoritative, so neither counts as a verified case.
    write(path.join(ws, 'results', 'runs.jsonl'), [
      JSON.stringify({ caseId: 'cart-005', ok: true }),
      JSON.stringify({ caseId: 'cart-002', ok: true }),
    ].join('\n') + '\n');

    // Clean mappings for the passing cases; cart-002 has an error AST flag.
    // A finding about the whole spec (no item id) is copied onto every row of
    // that spec, so cart-001's two rows carry the same warning: one finding.
    const mappingRows = [
      MAPPING_ROW('cart-001', 'cart-001.1.a', { ast_flags: ['warning:derived-value@3 value comes from the screen'] }),
      MAPPING_ROW('cart-001', 'cart-001.1.b', { ast_flags: ['warning:derived-value@3 value comes from the screen'] }),
      MAPPING_ROW('cart-002', 'cart-002.1.a', { ast_flags: ['error:tautology@9 assertion cannot fail'] }),
      MAPPING_ROW('cart-004', 'cart-004.1.a'),
      MAPPING_ROW('cart-005', 'cart-005.1.a'),
    ];
    const table = (rows: unknown[]) => ({
      version: 2,
      generated_at: '2026-03-09T00:00:00.000Z',
      summary: { total_cases: 4, automated_cases: 4, not_automated_cases: 0, total_items: rows.length, mapped_items: rows.length, unmapped_items: 0 },
      rows,
    });
    // A real run leaves the same rows three times: the automation gate's
    // web-<area>.json, Stage 8's per-area <area>.json and the consolidated
    // spec-mapping.json. Each row and each flag counts once.
    writeJson(path.join(ws, 'work', 'mapping', 'web-cart.json'), table(mappingRows));
    writeJson(path.join(ws, 'work', 'mapping', 'cart.json'), table(mappingRows));
    writeJson(path.join(ws, 'work', 'mapping', 'spec-mapping.json'), table(mappingRows));

    writeJson(path.join(ws, 'work', 'cases', 'cart.json'), {
      schema_version: 2,
      area: 'cart',
      statement_parts: [
        {
          statement_id: 'PRD §1.1',
          parts: [
            { part_id: 'p1', text: 'The cart shows a total.', kind: 'testable', rule_ids: ['PRD §1.1-R1'] },
            { part_id: 'p2', text: 'Example only.', kind: 'informational', reason: 'reader example' },
            { part_id: 'p3', text: 'Codes expire.', kind: 'needs_clarification', clarification_id: 'C1' },
            { part_id: 'p4', text: 'Totals include tax.', kind: 'testable', rule_ids: ['PRD §1.1-R9'] },
          ],
        },
      ],
      rules: [{ rule_id: 'PRD §1.1-R1', source: 'PRD §1.1', condition: 'cart opened', expected: 'total shown' }],
      cases: [],
      clarifications: [],
    });

    writeJson(path.join(ws, 'work', 'triage.json'), {
      findings: [{
        case_id: 'cart-002', class: 'app', confidence: 'settled',
        evidence_refs: ['work/evidence/cart-002.json'], env_check: 'payment=none', reason: 'total wrong',
      }],
      drafts: [
        { id: 'bug-1', kind: 'bug', title: 'Wrong total', failing_cases: ['cart-002'], violated_sources: ['PRD §1.1'], expected_behavior: '42', observed_symptom: '41', evidence_refs: ['work/evidence/cart-002.json'], body: 'bug' },
        { id: 'bug-2', kind: 'bug', title: 'Missing coupon', failing_cases: ['cart-003'], violated_sources: ['PRD §1.1'], expected_behavior: 'applied', observed_symptom: 'none', evidence_refs: ['work/evidence/cart-003.json'], body: 'bug' },
        { id: 'note-1', kind: 'env-note', title: 'Payment down', failing_cases: [], violated_sources: [], expected_behavior: 'up', observed_symptom: 'down', service_mode: 'payment=outage', evidence_refs: ['work/evidence/cart-002.json'], body: 'env' },
      ],
    });

    writeJson(path.join(ws, 'work', 'evidence', 'cart-002.json'), { case_id: 'cart-002', execution_id: 'exec-1', reproducibility: 'persistent', error_context: 'expected 42 got 41' });
    writeJson(path.join(ws, 'work', 'evidence', 'cart-001.json'), { case_id: 'cart-001', execution_id: 'exec-1', reproducibility: 'persistent' });

    writeJson(path.join(ws, 'work', 'repair-proposals', 'cart.json'), {
      schema_version: 1, run_id: 'r', area: 'cart',
      patches: [
        { patch_id: 'fix-cart-001', case_id: 'cart-001', decision: 'approved', verification: { mapping: { item_set_equal: true, assertions_unchanged: true, ast_flags: ['warning:repair@9 weaker wait'] } } },
        { patch_id: 'fix-cart-004', case_id: 'cart-004', decision: 'waiting-for-owner' },
      ],
    });
    writeJson(path.join(ctrl, 'decisions.json'), {
      version: 2,
      items: [
        // Only the owner's approval confirms a bug: bug-1 is confirmed, bug-2
        // still waits, and an approved env note is not a bug.
        { id: 'dec-draft-bug-1', stage: 'findings', kind: 'bug', title: 'Wrong total', status: 'approved', decided_by: 'human:owner', decided_at: 'x', rationale: null, payload: { id: 'bug-1' } },
        { id: 'dec-draft-bug-2', stage: 'findings', kind: 'bug', title: 'Missing coupon', status: 'pending', decided_by: null, decided_at: null, rationale: null, payload: { id: 'bug-2' } },
        { id: 'dec-draft-note-1', stage: 'findings', kind: 'env-note', title: 'Payment down', status: 'approved', decided_by: 'human:owner', decided_at: 'x', rationale: null, payload: { id: 'note-1' } },
        { id: 'dec-repair-fix-cart-001', stage: 'findings', kind: 'repair-proposal', title: 't', status: 'approved', decided_by: 'human:owner', decided_at: 'x', rationale: null, payload: { patch_id: 'fix-cart-001', decision: 'approved' } },
        { id: 'dec-repair-fix-cart-009', stage: 'findings', kind: 'repair-proposal', title: 't', status: 'approved', decided_by: 'human:owner', decided_at: 'x', rationale: null, payload: { patch_id: 'fix-cart-009', decision: 'approved' } },
        { id: 'dec-repair-fix-cart-004', stage: 'findings', kind: 'repair-proposal', title: 't', status: 'pending', decided_by: null, decided_at: null, rationale: null, payload: { patch_id: 'fix-cart-004' } },
      ],
    });

    // Attempts: two denials on the triage rejection, one on the audit rejection,
    // one on an analyst rejection that must not count as a triage/audit gate hit.
    writeJson(path.join(ctrl, 'attempts', 'triage-drafter', 'attempt-1', 'meta.json'), { jobId: 'triage-drafter', role: 'triage-drafter', outcome: 'gate_rejected' });
    writeJson(path.join(ctrl, 'attempts', 'triage-drafter', 'attempt-1', 'denials.json'), ['deny 1', 'deny 2']);
    writeJson(path.join(ctrl, 'attempts', 'triage-drafter', 'attempt-2', 'meta.json'), { jobId: 'triage-drafter', role: 'triage-drafter', outcome: 'done' });
    writeJson(path.join(ctrl, 'attempts', 'triage-drafter', 'attempt-2', 'denials.json'), []);
    writeJson(path.join(ctrl, 'attempts', 'auditor__cart', 'attempt-1', 'meta.json'), { jobId: 'auditor:cart', role: 'auditor', outcome: 'gate_rejected' });
    writeJson(path.join(ctrl, 'attempts', 'auditor__cart', 'attempt-1', 'denials.json'), ['deny 3']);
    // An adapter error is not a gate rejection.
    writeJson(path.join(ctrl, 'attempts', 'auditor__triage', 'attempt-1', 'meta.json'), { jobId: 'auditor:triage', role: 'auditor', outcome: 'adapter_error' });
    writeJson(path.join(ctrl, 'attempts', 'analyst__auth', 'attempt-1', 'meta.json'), { jobId: 'analyst:auth', role: 'analyst', outcome: 'gate_rejected' });
    writeJson(path.join(ctrl, 'attempts', 'analyst__auth', 'attempt-1', 'denials.json'), ['deny 4']);
    // OpenCode names a broker tool `qa-bench_<tool>` in its trace.
    writeJson(path.join(ctrl, 'attempts', 'analyst__auth', 'attempt-1', 'tool-trace.json'), [
      { tool: 'source_get' }, { tool: 'spec_run' }, { tool: 'read' }, { tool: 'qa-bench_source_search' }, { tool: 'qa-bench_not_a_tool' },
    ]);

    write(path.join(ctrl, 'egress.jsonl'), [
      JSON.stringify({ host: 'api.anthropic.com', allowed: true }),
      JSON.stringify({ host: 'api.anthropic.com', allowed: false }),
      JSON.stringify({ host: 'evil.example.test', allowed: false }),
    ].join('\n') + '\n');
    write(path.join(ctrl, 'broker-audit.jsonl'), [
      JSON.stringify({ tool: 'source_get' }),
      JSON.stringify({ tool: 'source_get' }),
      JSON.stringify({ tool: 'spec_run' }),
    ].join('\n') + '\n');

    const liveManifest = loadRolesManifest();
    // The live manifest is fully subscription. This fixture keeps the
    // api-capped billing path (and the cash-only totals) covered.
    const apiCappedManifest = structuredClone(liveManifest);
    apiCappedManifest.roles.auditor.billing = 'api-capped';
    apiCappedManifest.roles.auditor.usd_cap = 8;
    const report = buildRunReport(ws, { rolesManifest: apiCappedManifest });

    // Per-job rows: retries = attempts - 1, reopened counts, billing per role.
    const analyst = report.jobs.find((row) => row.jobId === 'analyst:auth')!;
    assert.equal(analyst.retries, 2);
    assert.equal(analyst.reopenedCount, 0);
    assert.equal(analyst.inputTokens, 100);
    assert.equal(analyst.costUsd, 0.5);
    assert.equal(analyst.billing, 'subscription');
    const auditor = report.jobs.find((row) => row.jobId === 'auditor:triage')!;
    assert.equal(auditor.billing, 'api-capped');
    // The live manifest moved the auditor to subscription; only a fixture
    // role with `billing: api-capped` may bill the API.
    assert.equal(liveManifest.roles.auditor.billing, 'subscription');
    assert.equal(liveManifest.roles.auditor.usd_cap, undefined);
    // A skipped job that ran earlier stays a cost row.
    assert.equal(report.jobs.find((row) => row.jobId === 'testability-judge:post-flow')?.status, 'skipped');

    // Totals cover every row that ran.
    assert.equal(report.totals.totalUsd, 1.1);
    assert.equal(report.totals.totalInputTokens, 2000);
    assert.equal(report.totals.totalOutputTokens, 300);
    assert.equal(report.totals.totalCacheReadTokens, 80);
    assert.equal(report.totals.totalCacheCreationTokens, 200);
    assert.equal(report.jobs.find((row) => row.jobId === 'triage-drafter')?.cacheCreationTokens, 200);
    assert.equal(report.totals.totalTurns, 5);
    assert.equal(report.totals.totalDurationMs, 2200);
    // Only the two api-capped auditor jobs bill the API: 0.2 + 0.1.
    assert.equal(report.totals.billedApiUsd, 0.3);

    // Unit costs: cart-001 and cart-004 pass in the latest execution with
    // clean mappings; cart-005 passed only in the cumulative runner log.
    assert.equal(report.verifiedCases, 2);
    assert.equal(report.confirmedBugs, 1);
    assert.equal(report.bugDrafts, 2);
    assert.equal(report.approvedRepairs, 2);
    assert.equal(report.unitCosts.costPerVerifiedCase.usd, 0.55);
    assert.equal(report.unitCosts.costPerConfirmedBug.usd, 1.1);
    assert.equal(report.unitCosts.costPerBugDraft.usd, 0.55);
    assert.equal(report.unitCosts.costPerApprovedRepair.usd, 0.55);
    assert.equal(report.unitCosts.billedApiCostPerVerifiedCase.usd, 0.15);
    // role_token_cap basis: input 2000 + output 300 + cache-write 200, cache
    // reads (80) excluded, over 2 verified cases.
    assert.equal(report.unitCosts.tokensPerVerifiedCase.tokens, 1250);
    assert.match(report.unitCosts.tokensPerVerifiedCase.basis, /cache-write tokens/);
    assert.match(report.unitCosts.tokensPerVerifiedCase.basis, /cache-read tokens excluded/);

    // The live manifest bills nothing: api-equivalent volume, $0 cash.
    const liveReport = buildRunReport(ws, { rolesManifest: liveManifest });
    assert.equal(liveReport.totals.totalUsd, 1.1);
    assert.equal(liveReport.totals.billedApiUsd, 0);
    assert.equal(liveReport.jobs.find((row) => row.jobId === 'auditor:triage')?.billing, 'subscription');
    assert.equal(liveReport.unitCosts.billedApiCostPerVerifiedCase.usd, 0);

    // Auditor peak names the shard, not just the job (no usage archived per
    // attempt here, so the job total is the basis).
    assert.deepEqual(report.auditorPeakShardTokens, { tokens: 650, shard: 'triage', jobId: 'auditor:triage', basis: 'job-total' });

    // Security and gate lines.
    assert.equal(report.security.sandboxDenials, 4);
    assert.deepEqual(report.security.egressHosts, {
      total: 3,
      byHost: { 'api.anthropic.com': { allow: 1, deny: 1 }, 'evil.example.test': { allow: 0, deny: 1 } },
    });
    assert.deepEqual(report.security.mcpToolCalls, {
      total: 3,
      byTool: { source_get: 2, spec_run: 1 },
      source: 'broker-audit',
    });
    assert.deepEqual(report.security.astFlags, {
      total: 3,
      byFlag: { 'warning:derived-value': 1, 'error:tautology': 1, 'warning:repair': 1 },
    });
    assert.deepEqual(report.security.partsWithoutRule, { informational: 1, needsClarification: 1, uncovered: 1, testable: 2 });
    assert.deepEqual(report.security.failingCasesWithoutTriage, {
      count: 1, cases: ['cart-003'], currentExecutionId: 'exec-1', triageExecutionId: 'exec-1',
    });
    assert.deepEqual(report.security.reopenedJobs, {
      count: 2,
      jobs: [
        { jobId: 'repair-proposer:cart', count: 2, reason: 'repair-approved' },
        { jobId: 'triage-drafter', count: 1, reason: 'input-hash' },
      ],
    });
    assert.deepEqual(report.security.gateRejectionsBeforeRetries, {
      total: 2,
      triage: 1,
      audit: 1,
      byJob: { 'auditor:cart': 1, 'triage-drafter': 1 },
    });

    // Markdown escapes a table delimiter and renders n/a only when needed.
    const markdown = renderRunReportMarkdown(report);
    assert.ok(markdown.includes('m\\|1'));
    assert.ok(markdown.includes('| cost-per-confirmed-bug | $1.1000 | 1 |'));
    assert.ok(markdown.includes('| cost-per-bug-draft | $0.5500 | 2 |'));
    assert.ok(markdown.includes('| Billed API cost (USD, api-capped) | $0.3000 |'));
    assert.ok(markdown.includes('**Billed API cost per verified case:** $0.1500'));
    assert.ok(markdown.includes('| Cache-write tokens | 200 |'));
    assert.ok(markdown.includes('| Input | Output | Cache read | Cache write | Turns |'));
    assert.ok(markdown.includes('| triage-drafter |') && markdown.includes('| 200 |'));
    assert.ok(markdown.includes('**Tokens per verified case:** 1250'));
    assert.ok(markdown.includes('Peak shard **triage**'));
    assert.ok(markdown.includes('Failing cases without same-execution triage | 1: cart-003'));
    const liveMarkdown = renderRunReportMarkdown(liveReport);
    assert.ok(liveMarkdown.includes('| Total cost (USD, api-equivalent) | $1.1000 |'));
    assert.ok(liveMarkdown.includes('| Billed API cost (USD, api-capped) | $0.0000 |'));

    // Broker log removed: the attempt tool traces are the fallback, read is
    // not an MCP call, and OpenCode's `qa-bench_` server prefix is stripped.
    fs.rmSync(path.join(ctrl, 'broker-audit.jsonl'));
    const fallback = buildRunReport(ws);
    assert.equal(fallback.security.mcpToolCalls.source, 'attempt-tool-trace');
    assert.equal(fallback.security.mcpToolCalls.total, 3);
    assert.deepEqual(fallback.security.mcpToolCalls.byTool, { source_get: 1, spec_run: 1, source_search: 1 });

    // The default writer lands in work/run-report.md.
    const written = writeRunReport(ws);
    assert.equal(written.outPath, path.join(ws, 'work', 'run-report.md'));
    assert.ok(fs.readFileSync(written.outPath, 'utf8').includes('# Run report'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('run report: zero denominators render n/a and a fresh workspace never crashes', () => {
  const root = tmpRoot('v2-day12-report-empty-');
  try {
    const written = writeRunReport(root);
    const report = written.report;
    assert.deepEqual(report.jobs, []);
    assert.equal(report.totals.totalUsd, 0);
    assert.equal(report.verifiedCases, 0);
    assert.equal(report.confirmedBugs, 0);
    assert.equal(report.approvedRepairs, 0);
    assert.equal(report.unitCosts.costPerVerifiedCase.usd, null);
    assert.equal(report.unitCosts.costPerConfirmedBug.usd, null);
    assert.equal(report.unitCosts.costPerBugDraft.usd, null);
    assert.equal(report.unitCosts.costPerApprovedRepair.usd, null);
    assert.equal(report.unitCosts.billedApiCostPerVerifiedCase.usd, null);
    assert.equal(report.unitCosts.tokensPerVerifiedCase.tokens, null);
    assert.equal(report.totals.billedApiUsd, 0);
    assert.equal(report.auditorPeakShardTokens, null);
    assert.equal(report.security.failingCasesWithoutTriage.count, 0);
    const markdown = renderRunReportMarkdown(report);
    assert.equal(markdown.match(/\| n\/a \|/g)?.length, 4);
    assert.ok(markdown.includes('| Billed API cost (USD, api-capped) | $0.0000 |'));
    assert.ok(markdown.includes('**Billed API cost per verified case:** n/a (no verified case)'));
    assert.ok(markdown.includes('**Tokens per verified case:** n/a (no verified case)'));
    assert.ok(fs.existsSync(path.join(root, 'work', 'run-report.md')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('run report: billed API cash keeps a skipped api-capped job\'s spend, like the engine and summarizeCosts', () => {
  const root = tmpRoot('v2-day12-report-billed-');
  const ws = path.join(root, 'ws');
  const ctrl = controlDirFor(ws);
  try {
    writeJson(path.join(ctrl, 'state.json'), {
      version: 2,
      stage: 'completed',
      pausedReason: null,
      jobs: {
        'analyst:cart': job({
          jobId: 'analyst:cart', role: 'analyst', area: 'cart', status: 'done',
          usage: usage({ inputTokens: 100, outputTokens: 10, costUsd: 0.5 }),
        }),
        // Ran and spent in an earlier execution, skipped in this one.
        'auditor:cart': job({
          jobId: 'auditor:cart', role: 'auditor', area: 'cart', status: 'skipped',
          usage: usage({ inputTokens: 300, outputTokens: 30, cacheReadTokens: 900, cacheCreationTokens: 40, costUsd: 0.4 }),
        }),
        // Skipped with no usage: never a cost row and never billed.
        'auditor:auth': job({ jobId: 'auditor:auth', role: 'auditor', area: 'auth', status: 'skipped' }),
      },
      updatedAt: '2026-03-09T00:00:00.000Z',
    });
    const liveManifest = loadRolesManifest();
    const apiCappedManifest = structuredClone(liveManifest);
    apiCappedManifest.roles.auditor.billing = 'api-capped';
    apiCappedManifest.roles.auditor.usd_cap = 8;

    const report = buildRunReport(ws, { rolesManifest: apiCappedManifest });
    assert.deepEqual(report.jobs.map((row) => [row.jobId, row.status, row.billing]), [
      ['analyst:cart', 'done', 'subscription'],
      ['auditor:cart', 'skipped', 'api-capped'],
    ]);
    assert.equal(report.totals.billedApiUsd, 0.4);
    assert.equal(report.totals.totalUsd, 0.9);
    assert.equal(report.totals.totalCacheCreationTokens, 40);
    // The api-equivalent total is the same sum summarizeCosts gives.
    assert.equal(Number(summarizeCosts(loadRunState(ctrl)).totalUsd.toFixed(4)), report.totals.totalUsd);
    // No verified case: both new unit values are null, never 0 or NaN.
    assert.equal(report.unitCosts.billedApiCostPerVerifiedCase.usd, null);
    assert.equal(report.unitCosts.tokensPerVerifiedCase.tokens, null);

    // The live manifest: the same usage is api-equivalent volume, $0 cash.
    const live = buildRunReport(ws, { rolesManifest: liveManifest });
    assert.equal(live.totals.totalUsd, 0.9);
    assert.equal(live.totals.billedApiUsd, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('run report and PRD analysis refuse symlinked workspace files', () => {
  const root = tmpRoot('v2-day12-symlink-');
  try {
    const ws = path.join(root, 'ws');
    const outside = path.join(root, 'outside');
    writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), {
      statements: [{ id: 'PRD §1.1', file: 'docs/prd.md', text: 'A statement.' }],
    });
    writeJson(path.join(outside, 'triage.json'), {
      findings: [],
      drafts: [{ id: 'bug-1', kind: 'bug', title: 'Outside bug', failing_cases: [], violated_sources: [], expected_behavior: 'x', observed_symptom: 'y', evidence_refs: ['work/evidence/cart-001.json'], body: 'x' }],
    });
    writeJson(path.join(outside, 'cart.json'), {
      schema_version: 2, area: 'cart',
      statement_parts: [{ statement_id: 'PRD §1.1', parts: [{ part_id: 'p1', text: 'A statement.', kind: 'testable', rule_ids: ['R1'] }] }],
      rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'c', expected: 'e' }],
      cases: [{ id: 'cart-001', title: 'outside', type: 'regression', suite: 'regression', group: 'cart', tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'x', steps: [] }],
      clarifications: [],
    });
    fs.mkdirSync(path.join(ws, 'work', 'cases'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'triage.json'), path.join(ws, 'work', 'triage.json'));
    fs.symlinkSync(path.join(outside, 'cart.json'), path.join(ws, 'work', 'cases', 'cart.json'));

    const report = buildRunReport(ws);
    assert.equal(report.confirmedBugs, 0);
    assert.deepEqual(report.security.partsWithoutRule, { informational: 0, needsClarification: 0, uncovered: 0, testable: 0 });
    const analysis = buildPrdAnalysis(ws);
    assert.equal(analysis.statements.length, 1);
    assert.equal(analysis.statements[0].cases.length, 0);
    assert.equal(analysis.summary.total_cases, 0);

    // A planted symlink at the write target is removed, never followed.
    write(path.join(outside, 'host-target.md'), 'ORIGINAL\n');
    fs.symlinkSync(path.join(outside, 'host-target.md'), path.join(ws, 'work', 'run-report.md'));
    fs.symlinkSync(path.join(outside, 'host-target.md'), path.join(ws, 'work', 'prd-analysis.md'));
    writeRunReport(ws);
    writePrdAnalysis(ws);
    assert.equal(fs.readFileSync(path.join(outside, 'host-target.md'), 'utf8'), 'ORIGINAL\n');
    assert.equal(fs.lstatSync(path.join(ws, 'work', 'run-report.md')).isFile(), true);
    assert.equal(fs.lstatSync(path.join(ws, 'work', 'prd-analysis.md')).isFile(), true);
    assert.ok(fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8').includes('# Run report'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- PRD analysis

function prdWorkspace(): string {
  const root = tmpRoot('v2-day12-prd-');
  const ws = path.join(root, 'ws');
  writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), {
    statements: [
      { id: 'PRD §1.1', file: 'docs/prd.md', text: 'A user signs in with an e-mail address and a 6-digit code. A code works only once.' },
      { id: 'PRD §1.2', file: 'docs/prd.md', text: 'Every code expires after 10 minutes.' },
      { id: 'API §1.1', file: 'docs/api-spec.md', text: 'POST /otp/request returns 200.' },
    ],
  });
  writeJson(path.join(ws, 'work', 'cases', 'auth.json'), {
    schema_version: 2,
    area: 'auth',
    statement_parts: [
      {
        statement_id: 'PRD §1.1',
        parts: [
          { part_id: 'p1', text: 'A user signs in with an e-mail address and a 6-digit code.', kind: 'testable', rule_ids: ['PRD §1.1-R1'] },
          { part_id: 'p2', text: 'A code works only once.', kind: 'testable', rule_ids: ['PRD §1.1-R2'] },
          { part_id: 'p3', text: 'For example, a six digit number.', kind: 'informational', reason: 'reader example' },
        ],
      },
      {
        statement_id: 'PRD §1.2',
        parts: [
          { part_id: 'p4', text: 'Every code expires after 10 minutes.', kind: 'testable', rule_ids: [] },
          { part_id: 'p5', text: 'Codes are sent by e-mail.', kind: 'needs_clarification', clarification_id: 'C1' },
        ],
      },
    ],
    rules: [
      { rule_id: 'PRD §1.1-R1', source: 'PRD §1.1', condition: 'valid code submitted', expected: 'user signed in' },
      { rule_id: 'PRD §1.1-R2', source: 'PRD §1.1', condition: 'code reused', expected: 'refused' },
      { rule_id: 'PRD §1.2-R1', source: 'PRD §1.2', condition: '10 minutes pass', expected: 'code refused' },
      { rule_id: 'API §1.1-R1', source: 'API §1.1', condition: 'POST /otp/request', expected: '200' },
    ],
    cases: [
      {
        id: 'auth-001', title: 'Sign in with a code', type: 'smoke', suite: 'smoke', group: 'auth', tickets: [], status: 'ready',
        covers_rules: ['PRD §1.1-R1', 'PRD §1.1-R2'], can_fail_rationale: 'A rejected sign-in fails the assertion.',
        steps: [{
          kind: 'check', action: 'sign in', expected: 'signed in', sources: ['PRD §1.1'],
          items: [
            { id: 'auth-001.1.a', kind: 'expectation', text: 'signed | in', source: 'PRD §1.1', expected_kind: 'literal', expected_value: true },
            { id: 'auth-001.1.b', kind: 'expectation', text: 'reused code refused', source: 'PRD §1.1', expected_kind: 'derived', derived_from: 'first result' },
          ],
        }],
      },
      {
        id: 'auth-002', title: 'Expire after ten minutes', type: 'regression', suite: 'regression', group: 'auth', tickets: [], status: 'blocked',
        blocked_reason: 'The clock cannot be advanced in the UI.', covers_rules: ['PRD §1.2-R1'], can_fail_rationale: 'Expired code must fail.',
        steps: [{ kind: 'check', action: 'wait', expected: 'expired', sources: ['PRD §1.2'], items: [{ id: 'auth-002.1.a', kind: 'expectation', text: 'code refused', source: 'PRD §1.2' }] }],
      },
      {
        id: 'auth-003', title: 'OTP request API', type: 'api', suite: 'regression', group: 'auth', tickets: [], status: 'ready',
        covers_rules: ['API §1.1-R1'], can_fail_rationale: 'A 500 fails the assertion.',
        steps: [{ kind: 'check', action: 'POST /otp/request', expected: '200', sources: ['API §1.1'], items: [{ id: 'auth-003.1.a', kind: 'expectation', text: 'returns 200', source: 'API §1.1', expected_kind: 'literal', expected_value: 200 }] }],
      },
    ],
    clarifications: [{ id: 'C1', title: 'Who sends the code?', kind: 'gap', gap: 'The sources do not name the sender.' }],
  });
  write(path.join(ws, 'results', 'runs.jsonl'), [
    JSON.stringify({ caseId: 'auth-001', ok: true }),
    JSON.stringify({ caseId: 'auth-003', ok: false, error: 'HTTP 500' }),
  ].join('\n') + '\n');
  writeJson(path.join(ws, 'work', 'evidence', 'auth-003.json'), { case_id: 'auth-003', execution_id: 'exec-9', reproducibility: 'intermittent' });
  writeJson(path.join(ws, 'work', 'testability.json'), {
    decisions: [{ test_id: 'otp-code-input', screen: 'Sign-in', route: '/signin', blocks_cases: ['auth-002'], verdict: 'testid-request', page_text_evidence: 'not present', reason: 'missing test id' }],
  });
  writeJson(path.join(ws, 'work', 'mapping', 'auth.json'), {
    version: 2,
    generated_at: '2026-03-09T00:00:00.000Z',
    summary: { total_cases: 3, automated_cases: 2, not_automated_cases: 1, total_items: 4, mapped_items: 3, unmapped_items: 1 },
    rows: [
      MAPPING_ROW('auth-001', 'auth-001.1.a', { area: 'auth', spec_path: 'e2e/web/auth-001.spec.ts', assertions: [{ file: 'e2e/web/auth-001.spec.ts', line: 12, code: "expect(text, 'auth-001.1.a').toBe('signed in');", context: [] }] }),
      MAPPING_ROW('auth-001', 'auth-001.1.b', { area: 'auth', spec_path: 'e2e/web/auth-001.spec.ts', assertions: [{ file: 'e2e/web/auth-001.spec.ts', line: 14, code: "expect(text, 'auth-001.1.b').toBe('refused');", context: [] }] }),
      MAPPING_ROW('auth-002', 'auth-002.1.a', { area: 'auth', state: 'blocked', spec_path: null, assertions: [] }),
      MAPPING_ROW('auth-003', 'auth-003.1.a', { area: 'auth', spec_path: 'e2e/web/auth-003.spec.ts', assertions: [{ file: 'e2e/web/auth-003.spec.ts', line: 10, code: "expect(res.status, 'auth-003.1.a').toBe(200);", context: [] }] }),
    ],
  });
  write(path.join(ws, 'e2e', 'web', 'auth-001.spec.ts'), '// mapped fixture\n');
  write(path.join(ws, 'e2e', 'web', 'auth-003.spec.ts'), '// mapped fixture\n');
  return ws;
}

test('PRD analysis: statement -> parts -> rules -> cases -> items -> assertion -> last result', () => {
  const ws = prdWorkspace();
  const root = path.dirname(ws);
  try {
    const analysis = buildPrdAnalysis(ws);
    assert.equal(analysis.statements.length, 3);

    const signIn = analysis.statements[0];
    assert.equal(signIn.id, 'PRD §1.1');
    assert.equal(signIn.source, 'docs/prd.md');
    assert.deepEqual(signIn.parts.map((part) => part.kind), ['testable', 'testable', 'informational']);
    assert.deepEqual(signIn.rules.map((rule) => rule.rule_id), ['PRD §1.1-R1', 'PRD §1.1-R2']);
    assert.deepEqual(signIn.cases.map((testCase) => testCase.case_id), ['auth-001']);
    assert.equal(signIn.cases[0].last_result, 'passed');
    assert.equal(signIn.check_items.length, 2);
    assert.equal(signIn.check_items[0].assertion_file, 'e2e/web/auth-001.spec.ts');
    assert.equal(signIn.check_items[0].assertion_line, 12);
    assert.equal(signIn.check_items[0].expected_kind, 'literal');
    assert.equal(signIn.check_items[1].expected_kind, 'derived');
    assert.equal(signIn.last_result, 'passed');
    assert.equal(signIn.covered, true);

    const expiry = analysis.statements[1];
    assert.equal(expiry.id, 'PRD §1.2');
    assert.deepEqual(expiry.uncovered_parts, ['Every code expires after 10 minutes.']);
    assert.equal(expiry.parts.find((part) => part.kind === 'needs_clarification')?.clarification_id, 'C1');
    assert.equal(expiry.cases[0].case_id, 'auth-002');
    assert.equal(expiry.cases[0].last_result, 'blocked');
    assert.equal(expiry.cases[0].testability_verdict, 'testid-request');
    assert.equal(expiry.covered, false);
    assert.equal(expiry.last_result, 'blocked');

    const api = analysis.statements[2];
    assert.equal(api.parts.length, 0, 'a v1 area has no statement parts');
    assert.equal(api.rules.length, 1);
    assert.equal(api.cases[0].last_result, 'failed');
    assert.equal(api.cases[0].reproducibility, 'intermittent');
    assert.equal(api.check_items[0].assertion_line, 10);
    assert.equal(api.covered, true);
    assert.equal(api.last_result, 'failed');

    assert.deepEqual(analysis.summary, {
      total_statements: 3,
      covered_statements: 2,
      statements_with_informational_parts: 1,
      statements_with_clarification_parts: 1,
      statements_with_uncovered_parts: 1,
      total_rules: 4,
      total_cases: 3,
      total_check_items: 4,
      mapped_assertions: 3,
      literal_expectations: 2,
      derived_expectations: 1,
      passing_cases: 1,
      failing_cases: 1,
      blocked_cases: 1,
      not_run_cases: 0,
    });
    assert.deepEqual(analysis.testability, { decisions: 1, testid_requests: 1, missing_feature_bugs: 0, blocked_cases: 1 });

    const markdown = renderPrdAnalysisMarkdown(analysis);
    assert.ok(markdown.includes('PRD §1.1'));
    assert.ok(markdown.includes('auth-001'));
    assert.ok(markdown.includes('e2e/web/auth-001.spec.ts:12'));
    assert.ok(markdown.includes('signed \\| in'), 'table cells escape a pipe');
    assert.ok(markdown.includes('needs_clarification'));

    const written = writePrdAnalysis(ws);
    assert.equal(written.outPath, path.join(ws, 'work', 'prd-analysis.md'));
    assert.ok(fs.readFileSync(written.outPath, 'utf8').includes('# PRD traceability analysis'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PRD analysis: spec-mapping.json fallback still resolves assertions', () => {
  const ws = prdWorkspace();
  const root = path.dirname(ws);
  try {
    const perArea = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'mapping', 'auth.json'), 'utf8')) as { rows: unknown[] };
    fs.rmSync(path.join(ws, 'work', 'mapping', 'auth.json'));
    writeJson(path.join(ws, 'work', 'mapping', 'spec-mapping.json'), {
      version: 2,
      generated_at: '2026-03-09T00:00:00.000Z',
      summary: { total_cases: 3, automated_cases: 2, not_automated_cases: 1, total_items: 4, mapped_items: 3, unmapped_items: 1 },
      rows: perArea.rows,
    });
    const analysis = buildPrdAnalysis(ws);
    assert.equal(analysis.summary.mapped_assertions, 3);
    assert.equal(analysis.statements[0].check_items[0].assertion_file, 'e2e/web/auth-001.spec.ts');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- grounded audit gate

function auditOutput(disagreements: Array<Record<string, unknown>>, checks: Partial<AuditOutput['checks_performed']> = {}): AuditOutput {
  return {
    auditor_model: 'fake-auditor',
    verdict: disagreements.length > 0 ? 'flag' : 'agree',
    checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0, ...checks },
    disagreements: disagreements as AuditOutput['disagreements'],
    summary: 'fixture',
  };
}

function auditWorkspace(): string {
  const root = tmpRoot('v2-day12-audit-');
  const ws = path.join(root, 'ws');
  writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), {
    statements: [{ id: 'PRD §1.1', file: 'docs/prd.md', text: 'The cart shows the total.' }],
  });
  const cartCase: TestCase = {
    id: 'cart-001', title: 'Cart total', type: 'regression', suite: 'regression', group: 'cart', tickets: [], status: 'ready',
    covers_rules: ['R1'], can_fail_rationale: 'A wrong total fails.',
    steps: [{
      kind: 'check', action: 'open cart', expected: 'total is visible', sources: ['PRD §1.1'],
      items: [
        { id: 'cart-001.1.a', kind: 'expectation', text: 'cart total is visible', source: 'PRD §1.1', expected_kind: 'literal', expected_value: 42 },
        { id: 'cart-001.1.b', kind: 'expectation', text: 'coupon line is hidden', source: 'PRD §1.1' },
      ],
    }],
  };
  const authCase: TestCase = {
    ...cartCase, id: 'signin-001', title: 'Sign in', group: 'auth', covers_rules: ['R2'],
    steps: [{ kind: 'check', action: 'sign in', expected: 'signed in', sources: ['PRD §1.1'], items: [{ id: 'signin-001.1.a', kind: 'expectation', text: 'signed in', source: 'PRD §1.1' }] }],
  };
  writeJson(path.join(ws, 'work', 'cases', 'cart.json'), {
    schema_version: 2, area: 'cart',
    statement_parts: [{ statement_id: 'PRD §1.1', parts: [{ part_id: 'p1', text: 'The cart shows the total.', kind: 'testable', rule_ids: ['R1'] }] }],
    rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'cart', expected: 'total' }],
    cases: [cartCase], clarifications: [],
  });
  writeJson(path.join(ws, 'work', 'cases', 'auth.json'), {
    schema_version: 2, area: 'auth',
    statement_parts: [{ statement_id: 'PRD §1.1', parts: [{ part_id: 'p1', text: 'The cart shows the total.', kind: 'testable', rule_ids: ['R2'] }] }],
    rules: [{ rule_id: 'R2', source: 'PRD §1.1', condition: 'sign in', expected: 'signed in' }],
    cases: [authCase], clarifications: [],
  });

  const lines = Array.from({ length: 50 }, (_, index) => `// filler line ${index + 1}`);
  lines[0] = "const UNIQUE_HEADER = 'cart header only at the top';";
  lines[39] = "  expect(page.getByTestId('total'), 'cart-001.1.a').toHaveText('42');";
  write(path.join(ws, 'e2e', 'web', 'cart-001.spec.ts'), lines.join('\n') + '\n');
  write(path.join(ws, 'e2e', 'web', 'auth-001.spec.ts'), "test('signin', async () => { expect(1, 'signin-001.1.a').toBe(1); });\n");

  writeJson(path.join(ws, 'work', 'mapping', 'cart.json'), {
    version: 2, generated_at: 'x',
    summary: { total_cases: 1, automated_cases: 1, not_automated_cases: 0, total_items: 1, mapped_items: 1, unmapped_items: 0 },
    rows: [MAPPING_ROW('cart-001', 'cart-001.1.a', {
      area: 'cart',
      spec_path: 'e2e/web/cart-001.spec.ts',
      assertions: [{ file: 'e2e/web/cart-001.spec.ts', line: 40, code: "expect(page.getByTestId('total'), 'cart-001.1.a').toHaveText('42');", context: [] }],
    })],
  });
  writeJson(path.join(ws, 'work', 'mapping', 'auth.json'), {
    version: 2, generated_at: 'x',
    summary: { total_cases: 1, automated_cases: 1, not_automated_cases: 0, total_items: 1, mapped_items: 1, unmapped_items: 0 },
    rows: [MAPPING_ROW('signin-001', 'signin-001.1.a', {
      area: 'auth',
      spec_path: 'e2e/web/auth-001.spec.ts',
      assertions: [{ file: 'e2e/web/auth-001.spec.ts', line: 1, code: "expect(1, 'signin-001.1.a').toBe(1);", context: [] }],
    })],
  });

  writeJson(path.join(ws, 'work', 'triage.json'), {
    findings: [{
      case_id: 'cart-001', class: 'app', confidence: 'settled', evidence_refs: ['work/evidence/cart-001.json'],
      env_check: 'payment=none', reason: 'The total is wrong',
    }],
    drafts: [{
      id: 'draft-1', kind: 'bug', title: 'Draft title: coupon missing', failing_cases: ['cart-002'], violated_sources: ['PRD §1.1'],
      expected_behavior: 'coupon applies', observed_symptom: 'no coupon', evidence_refs: ['work/evidence/cart-002.json'], body: 'draft',
    }, {
      // A clarification draft has no failing case: only finding:<draft id> names it.
      id: 'clar-1', kind: 'clarification', title: 'Who sends the code', failing_cases: [], violated_sources: ['PRD §1.1'], clarification_id: 'C1',
      expected_behavior: 'the sender is named', observed_symptom: 'no sender in the sources', evidence_refs: ['inputs/docs/prd.md'], body: 'clarify',
    }],
  });
  writeJson(path.join(ws, 'work', 'evidence', 'cart-001.json'), {
    case_id: 'cart-001', execution_id: 'exec-1', reproducibility: 'persistent',
    error_context: 'Expected total 42 but got 41',
    // Quotes and a newline are escaped in the packet's JSON text.
    log_tail: 'Expected: "42"\n  Received: "41"',
  });
  write(path.join(ws, 'work', 'evidence', 'cart-001.aria-snapshot.md'), '- main:\n  - button "Pay now"\n');
  writeJson(path.join(ws, 'work', 'audit', 'triage.json'), { quote: 'TRIAGE_SELF_QUOTE_MARKER' });
  write(path.join(ws, 'e2e', 'web', 'helpers.ts'), 'export const helperLine = 1;\n');
  writeJson(path.join(ws, 'work', 'evidence', 'cart-002.json'), { case_id: 'cart-002', execution_id: 'exec-1', error_context: 'coupon missing' });
  // Never a haystack: a quote only present here must be rejected.
  writeJson(path.join(ws, 'work', 'audit', 'cart.json'), { quote: 'SELF_QUOTE_ONLY_MARKER' });
  fs.mkdirSync(path.join(root, 'outside'), { recursive: true });
  write(path.join(root, 'outside', 'link-target.ts'), "const SELF_QUOTE_ONLY_MARKER = 'symlink target';\n");
  fs.symlinkSync(path.join(root, 'outside', 'link-target.ts'), path.join(ws, 'e2e', 'web', 'link.spec.ts'));
  return ws;
}

test('grounded checkAuditGate accepts typed targets with a verbatim quote', () => {
  const ws = auditWorkspace();
  const root = path.dirname(ws);
  try {
    const options = { scope: 'area' as const, area: 'cart', workspaceDir: ws };
    assert.equal(checkAuditGate(auditOutput([{ id: 'A1', severity: 'low', category: 'spec-fidelity', target_ref: 'case:cart-001', evidence_quote: 'Cart total', reason: 'r', suggested_fix: 'f' }]), options).ok, true);
    assert.equal(checkAuditGate(auditOutput([{ id: 'A2', severity: 'low', category: 'source-fidelity', target_ref: 'item:cart-001.1.a', evidence_quote: '\u001b[31mcart   total\tis visible\u001b[0m', reason: 'r', suggested_fix: 'f' }]), options).ok, true);
    assert.equal(checkAuditGate(auditOutput([{ id: 'A3', severity: 'low', category: 'spec-fidelity', target_ref: 'spec:e2e/web/cart-001.spec.ts:40', evidence_quote: "expect(page.getByTestId('total'), 'cart-001.1.a').toHaveText('42');", reason: 'r', suggested_fix: 'f' }]), options).ok, true);
    // A quote inside the ±5 line window is accepted even when it is not the
    // assertion line itself.
    const near = Array.from({ length: 50 }, (_, index) => `// filler line ${index + 1}`);
    near[39] = "  expect(page.getByTestId('total'), 'cart-001.1.a').toHaveText('42');";
    near[41] = '  // neighboring line that proves the window is used';
    write(path.join(ws, 'e2e', 'web', 'cart-001.spec.ts'), near.join('\n') + '\n');
    assert.equal(checkAuditGate(auditOutput([{ id: 'A4', severity: 'low', category: 'spec-fidelity', target_ref: 'spec:e2e/web/cart-001.spec.ts:40', evidence_quote: 'neighboring line that proves the window is used', reason: 'r', suggested_fix: 'f' }]), options).ok, true);

    // Triage scope: finding and draft evidence.
    const triageOptions = { scope: 'triage' as const, expectedFindings: 2, workspaceDir: ws };
    assert.equal(checkAuditGate(auditOutput([{ id: 'T1', severity: 'low', category: 'triage-consistency', target_ref: 'finding:cart-001', evidence_quote: 'The total is wrong', reason: 'r', suggested_fix: 'f' }], { cases_checked: 0, specs_checked: 0, findings_checked: 2 }), triageOptions).ok, true);
    assert.equal(checkAuditGate(auditOutput([{ id: 'T2', severity: 'low', category: 'triage-consistency', target_ref: 'finding:cart-001', evidence_quote: 'Expected total 42 but got 41', reason: 'r', suggested_fix: 'f' }], { cases_checked: 0, specs_checked: 0, findings_checked: 2 }), triageOptions).ok, true);
    assert.equal(checkAuditGate(auditOutput([{ id: 'T3', severity: 'low', category: 'triage-consistency', target_ref: 'finding:cart-002', evidence_quote: 'Draft title: coupon missing', reason: 'r', suggested_fix: 'f' }], { cases_checked: 0, specs_checked: 0, findings_checked: 2 }), triageOptions).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('grounded checkAuditGate rejects untyped, unresolved, out-of-area, escaped and unquoted refs', () => {
  const ws = auditWorkspace();
  const root = path.dirname(ws);
  try {
    const area = { scope: 'area' as const, area: 'cart', workspaceDir: ws };
    const triage = { scope: 'triage' as const, expectedFindings: 2, workspaceDir: ws };
    const reject = (
      targetRef: string,
      quote = 'Cart total',
      options: NonNullable<Parameters<typeof checkAuditGate>[1]> = area,
      fragment?: string,
    ): string => {
      const result = checkAuditGate(auditOutput([{ id: 'R1', severity: 'low', category: 'spec-fidelity', target_ref: targetRef, evidence_quote: quote, reason: 'r', suggested_fix: 'f' }]), options);
      assert.equal(result.ok, false, `expected ${targetRef} to be rejected`);
      const text = result.errors.join('; ');
      if (fragment) assert.ok(text.includes(fragment), `error should mention ${fragment}: ${text}`);
      return text;
    };

    reject('cart-001', 'Cart total', area, 'must be typed');
    reject('cart-001.1.a', 'cart total is visible', area, 'must be typed');
    reject('case:cart-999', 'Cart total', area, 'does not resolve to a case');
    reject('item:cart-001.1.z', 'cart total is visible', area, 'does not resolve to a check item');
    reject('finding:cart-999', 'The total is wrong', triage, 'does not resolve to a triage finding');
    reject('case:signin-001', 'Sign in', area, 'outside area cart');
    reject('item:signin-001.1.a', 'signed in', area, 'outside area cart');
    reject('spec:e2e/web/auth-001.spec.ts:1', 'expect(1', area, 'not a mapped spec file of area cart');
    reject('spec:e2e/web/cart-001.spec.ts:999', 'anything', area, 'is outside the file');
    reject('spec:../outside/link-target.ts:1', 'symlink target', { scope: 'all' as const, workspaceDir: ws }, 'must be typed');
    reject('spec:e2e/web/link.spec.ts:1', 'symlink target', { scope: 'all' as const, workspaceDir: ws }, 'does not resolve to a regular file');
    reject('case:cart-001', 'not in any target', area, 'evidence_quote not found in target case:cart-001');
    reject('case:cart-001', 'SELF_QUOTE_ONLY_MARKER', area, 'evidence_quote not found in target case:cart-001');
    reject('spec:e2e/web/cart-001.spec.ts:40', 'cart header only at the top', area, 'evidence_quote not found in target spec:e2e/web/cart-001.spec.ts:40');
    reject('finding:cart-001', 'The total is wrong', area, 'not an area target');
    reject('case:cart-001', 'Cart total', triage, 'a triage audit must target finding:');

    // Missing evidence_quote is rejected before resolution and names the target.
    const missingQuote = checkAuditGate(auditOutput([{ id: 'Q1', severity: 'low', category: 'spec-fidelity', target_ref: 'case:cart-001', reason: 'r', suggested_fix: 'f' }]), area);
    assert.equal(missingQuote.ok, false);
    assert.ok(missingQuote.errors.join('; ').includes('evidence_quote is required'));
    assert.ok(missingQuote.errors.join('; ').includes('case:cart-001'));

    // A quote that only exists in work/audit/ is never accepted (no self-quote).
    const selfQuote = checkAuditGate(auditOutput([{ id: 'S1', severity: 'low', category: 'spec-fidelity', target_ref: 'item:cart-001.1.a', evidence_quote: 'SELF_QUOTE_ONLY_MARKER', reason: 'r', suggested_fix: 'f' }]), area);
    assert.equal(selfQuote.ok, false);
    assert.ok(selfQuote.errors.join('; ').includes('SELF_QUOTE_ONLY_MARKER'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('grounded checkAuditGate cross-checks self-reported counts with a non-empty tool trace only', () => {
  const ws = auditWorkspace();
  const root = path.dirname(ws);
  try {
    const area = { scope: 'area' as const, area: 'cart', workspaceDir: ws };
    const readPrd = auditOutput([], { cases_checked: 1, specs_checked: 1, findings_checked: 0 });
    const warned = checkAuditGate(readPrd, { ...area, toolTrace: [{ tool: 'Read', input: JSON.stringify({ filePath: 'inputs/docs/prd.md' }) }] });
    assert.equal(warned.ok, true);
    assert.equal(warned.warnings?.length, 1);
    assert.ok(warned.warnings?.[0].includes('specs_checked'));

    // Empty trace (fake adapters) skips the cross-check.
    const empty = checkAuditGate(readPrd, { ...area, toolTrace: [] });
    assert.equal(empty.ok, true);
    assert.equal(empty.warnings?.length ?? 0, 0);

    // A mapping/spec read satisfies the spec check.
    const specRead = checkAuditGate(readPrd, { ...area, toolTrace: [{ tool: 'Read', input: '{"filePath":"work/mapping/cart.md"}' }] });
    assert.equal(specRead.warnings?.length ?? 0, 0);

    // Triage counts need a triage or evidence read.
    const triageAudit = auditOutput([], { cases_checked: 0, specs_checked: 0, findings_checked: 2 });
    const triageWarned = checkAuditGate(triageAudit, {
      scope: 'triage', expectedFindings: 2, workspaceDir: ws,
      toolTrace: [{ tool: 'Read', input: JSON.stringify({ filePath: 'work/mapping/cart.md' }) }],
    });
    assert.equal(triageWarned.ok, true);
    assert.equal(triageWarned.warnings?.length, 1);
    assert.ok(triageWarned.warnings?.[0].includes('findings_checked'));
    const triageRead = checkAuditGate(triageAudit, {
      scope: 'triage', expectedFindings: 2, workspaceDir: ws,
      toolTrace: [{ tool: 'Read', input: JSON.stringify({ filePath: 'work/evidence/cart-001.json' }) }],
    });
    assert.equal(triageRead.warnings?.length ?? 0, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- end-to-end

function e2eFake(ws: string, auditorFlags: Set<string>) {
  const calls: JobRequest[] = [];
  const fake = new FakeAdapter((req: JobRequest) => {
    calls.push(req);
    const base = { usage: { ...EMPTY_USAGE('fake'), costUsd: 0.01, turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    if (req.role.id === 'watcher') {
      const data = JSON.parse(fs.readFileSync(path.join(ws, req.contextFiles[0]), 'utf8')) as { changedTickets?: Array<{ key: string }> };
      return { status: 'ok' as const, parsed: { date: '2026-03-09', tickets: (data.changedTickets ?? []).map((ticket) => ({ key: ticket.key, group: 'no-test-impact', summary: 'seen', next_step: 'none' })), chat: [], quoted_instructions: [] }, ...base };
    }
    if (req.role.id === 'strategist') {
      const tracker = JSON.parse(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8')) as { tickets: Array<{ key: string; status: string; type: string }> };
      const active = tracker.tickets.filter((ticket) => ticket.status !== 'done' && ticket.type !== 'chore' && ticket.type !== 'task').map((ticket) => ticket.key);
      return {
        status: 'ok' as const,
        parsed: {
          groups: [
            { id: 'auth', area: 'auth', title: 'Auth', inputs: ['PRD §1.1'], test_types: ['regression'], why: 'core' },
            { id: 'cart', area: 'cart', title: 'Cart', inputs: ['PRD §4.1'], test_types: ['regression'], why: 'core' },
          ],
          excluded: active.map((key) => ({ input: key, why: 'fixture scope' })),
        },
        ...base,
      };
    }
    if (req.role.id === 'analyst') {
      const area = req.area === 'cart' ? 'cart' : 'auth';
      const source = area === 'cart' ? 'PRD §4.1' : 'PRD §1.1';
      const caseId = area === 'cart' ? 'cart-001' : 'signin-001';
      return {
        status: 'ok' as const,
        parsed: {
          area,
          rules: [{ rule_id: 'R1', source, condition: 'action', expected: 'visible' }],
          cases: [{
            id: caseId, title: `${caseId} title`, type: 'regression', suite: 'regression', group: area,
            tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'The screen can fail.',
            steps: [{ kind: 'check', action: 'open', expected: 'visible', sources: [source], items: [{ id: `${caseId}.1.a`, kind: 'expectation', text: 'visible', source }] }],
          }],
          clarifications: [],
        },
        ...base,
      };
    }
    if (req.role.id === 'automation-web') {
      const area = req.area!;
      const caseId = area === 'cart' ? 'cart-001' : 'signin-001';
      const spec = `e2e/web/${caseId}-auto.spec.ts`;
      fs.writeFileSync(path.join(ws, spec), `// case: ${caseId}\n// tickets: [none]\n// name: auto\n// tags: [regression]\ntest('${caseId}', async () => { expect(res.status, '${caseId}.1.a').toBe(200); });\n`);
      return { status: 'ok' as const, parsed: { kind: 'web', area, specs: [{ case_id: caseId, spec_path: spec, state: 'verified', run_id: `run-${caseId}`, evidence: 'ok', checked_rules: ['R1'] }] }, ...base };
    }
    if (req.role.id === 'auditor') {
      if (auditorFlags.has(req.jobId)) {
        const area = req.area === 'cart' ? 'cart' : 'auth';
        const caseId = area === 'cart' ? 'cart-001' : 'signin-001';
        return {
          status: 'ok' as const,
          parsed: {
            auditor_model: 'fake-auditor', verdict: 'flag', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
            disagreements: [{ id: 'A1', severity: 'low', category: 'spec-fidelity', target_ref: `case:${caseId}`, evidence_quote: `${caseId} title`, reason: 'r', suggested_fix: 'f' }],
            summary: 'flag',
          },
          ...base,
        };
      }
      return { status: 'ok' as const, parsed: { auditor_model: 'fake-auditor', verdict: 'agree', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 }, disagreements: [], summary: 'ok' }, ...base };
    }
    throw new Error(`unexpected role ${req.role.id}`);
  });
  const registry: AdapterRegistry = { opencode: fake, fake };
  return { fake, registry, calls };
}

test('end-to-end: reports are generated, hashed, exported, readable by CLI, and jobs reopen with counts', async () => {
  const root = tmpRoot('v2-day12-e2e-');
  const ws = path.join(root, 'ws');
  const bundle = path.join(root, 'bundle');
  try {
    initWorkspace('baseline-clean', ws);
    const { registry } = e2eFake(ws, new Set());
    const suite = async () => [{ caseId: 'signin-001', ok: true }, { caseId: 'cart-001', ok: true }];
    const first = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 2, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(first.status, 'completed', first.message);

    // Stage 9 writes both reader documents before the hard stamp.
    const reportPath = path.join(ws, 'work', 'run-report.md');
    const analysisPath = path.join(ws, 'work', 'prd-analysis.md');
    assert.ok(fs.existsSync(reportPath));
    assert.ok(fs.existsSync(analysisPath));
    assert.ok(fs.readFileSync(analysisPath, 'utf8').includes('PRD §1.1'));
    const stamp = JSON.parse(fs.readFileSync(path.join(controlDirFor(ws), 'verify-stamp.json'), 'utf8')) as { artifactHashes: Record<string, string> };
    assert.ok('work/run-report.md' in stamp.artifactHashes, Object.keys(stamp.artifactHashes).join(', '));
    assert.ok('work/prd-analysis.md' in stamp.artifactHashes);

    // The bundle carries both documents; score.ts ignores extra files.
    exportBundle(ws, bundle);
    assert.ok(fs.existsSync(path.join(bundle, 'run-report.md')));
    assert.ok(fs.existsSync(path.join(bundle, 'prd-analysis.md')));
    const scored = spawnSync('node', ['scripts/score.ts', '--scenario', 'baseline-clean', '--bundle', bundle, '--out', bundle], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(scored.status, 0, scored.stderr || scored.stdout);
    assert.ok(fs.existsSync(path.join(bundle, 'scorecard.json')));

    // CLI commands write the same files.
    const { main } = await import('../cli.ts');
    assert.equal(await main(['report', '--workspace', ws, '--out', path.join(root, 'cli-report.md')]), 0);
    assert.equal(await main(['prd-analysis', '--workspace', ws, '--out', path.join(root, 'cli-prd.md')]), 0);
    assert.ok(fs.existsSync(path.join(root, 'cli-report.md')));
    assert.ok(fs.existsSync(path.join(root, 'cli-prd.md')));
    // A missing workspace is a usage error, not a crash or a new folder.
    assert.equal(await main(['report', '--workspace', path.join(root, 'no-such-ws')]), 2);
    assert.equal(fs.existsSync(path.join(root, 'no-such-ws')), false);

    // A changed analyst input reopens the finished job and records why.
    const before = loadRunState(controlDirFor(ws)).jobs['analyst:auth'].reopenCount ?? 0;
    fs.appendFileSync(path.join(ws, 'inputs', 'docs', 'prd.md'), '\n');
    const second = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 2, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(second.status, 'completed', second.message);
    const after = second.state.jobs['analyst:auth'];
    assert.ok((after.reopenCount ?? 0) > before, 'analyst:auth reopens for changed inputs');
    assert.equal(after.lastReopenReason, 'input-hash');
    assert.ok(buildRunReport(ws).security.reopenedJobs.count > 0);

    // An approved repair reopens its dependent jobs and counts the reopen too.
    const state = loadRunState(controlDirFor(ws));
    reopenRepairTransition(ws, state, {
      caseId: 'signin-001',
      area: 'auth',
      executionId: 'exec-repair',
      result: { caseId: 'signin-001', ok: true },
    });
    const auditJob = state.jobs['auditor:auth'];
    assert.ok((auditJob.reopenCount ?? 0) > 0);
    assert.equal(auditJob.lastReopenReason, 'repair-approved');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('end-to-end: a grounded auditor flag with a real quote is accepted', async () => {
  const root = tmpRoot('v2-day12-e2e-flag-');
  const ws = path.join(root, 'ws');
  try {
    initWorkspace('baseline-clean', ws);
    const { registry } = e2eFake(ws, new Set(['auditor:auth']));
    const out = await runPipeline({
      workspaceDir: ws,
      adapters: registry,
      concurrency: 2,
      autoAcceptStrategy: true,
      suiteExecutor: async () => [{ caseId: 'signin-001', ok: true }, { caseId: 'cart-001', ok: true }],
    });
    assert.equal(out.status, 'awaiting_decision', out.message);
    const audit = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'audit.json'), 'utf8')) as AuditOutput;
    assert.equal(audit.verdict, 'flag');
    assert.equal(audit.disagreements[0].target_ref, 'case:signin-001');
    assert.equal(audit.disagreements[0].evidence_quote, 'signin-001 title');
    assert.equal(out.state.jobs['auditor:auth'].attempts, 1, 'valid grounded flag accepted on the first attempt');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- review regressions

test('run report: the auditor peak is one shard\'s largest attempt, never a job total summed over retries and reopens', () => {
  const root = tmpRoot('v2-day12-peak-');
  const ws = path.join(root, 'ws');
  const ctrl = controlDirFor(ws);
  try {
    writeJson(path.join(ctrl, 'state.json'), {
      version: 2, stage: 'completed', pausedReason: null, updatedAt: 'x',
      jobs: {
        // Reopened once: two full audits of 2,600 and 2,400 tokens add up to 5,000.
        'auditor:cart': job({ jobId: 'auditor:cart', role: 'auditor', area: 'cart', usage: usage({ inputTokens: 4000, outputTokens: 600, cacheReadTokens: 300, cacheCreationTokens: 100 }), reopenCount: 1 }),
        'auditor:auth': job({ jobId: 'auditor:auth', role: 'auditor', area: 'auth', usage: usage({ inputTokens: 2500, outputTokens: 300, cacheReadTokens: 150, cacheCreationTokens: 50 }) }),
        // Skipped from the start: zero tokens, never a peak.
        'auditor:triage': job({ jobId: 'auditor:triage', role: 'auditor', area: 'triage', status: 'skipped', attempts: 0 }),
      },
    });
    const attempt = (dir: string, n: number, jobId: string, tokens: Record<string, number>) =>
      writeJson(path.join(ctrl, 'attempts', dir, `attempt-${n}`, 'meta.json'), { jobId, role: 'auditor', outcome: 'done', usage: usage(tokens) });
    attempt('auditor__cart', 1, 'auditor:cart', { inputTokens: 2100, outputTokens: 300, cacheReadTokens: 150, cacheCreationTokens: 50 });
    attempt('auditor__cart', 2, 'auditor:cart', { inputTokens: 1900, outputTokens: 300, cacheReadTokens: 150, cacheCreationTokens: 50 });
    attempt('auditor__auth', 1, 'auditor:auth', { inputTokens: 2500, outputTokens: 300, cacheReadTokens: 150, cacheCreationTokens: 50 });

    const report = buildRunReport(ws);
    assert.deepEqual(report.auditorPeakShardTokens, { tokens: 3000, shard: 'auth', jobId: 'auditor:auth', basis: 'largest-attempt' });
    assert.ok(renderRunReportMarkdown(report).includes('in its largest single attempt'));

    // No shard that spent a token: n/a, not a 0-token peak.
    writeJson(path.join(ctrl, 'state.json'), {
      version: 2, stage: 'audit', pausedReason: null, updatedAt: 'x',
      jobs: { 'auditor:triage': job({ jobId: 'auditor:triage', role: 'auditor', area: 'triage', status: 'skipped', attempts: 0 }) },
    });
    fs.rmSync(path.join(ctrl, 'attempts'), { recursive: true, force: true });
    assert.equal(buildRunReport(ws).auditorPeakShardTokens, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('run report: triage written for an older or reopened execution leaves every failing case without triage', () => {
  const root = tmpRoot('v2-day12-stale-triage-');
  const ws = path.join(root, 'ws');
  const ctrl = controlDirFor(ws);
  try {
    const writeState = (triage: Record<string, unknown>) => writeJson(path.join(ctrl, 'state.json'), {
      version: 2, stage: 'triage', pausedReason: null, updatedAt: 'x',
      jobs: { 'triage-drafter': job({ jobId: 'triage-drafter', role: 'triage-drafter', ...triage }) },
      executionSummary: {
        total: 2, passed: 0, failed: 2, failingCases: ['cart-001', 'cart-002'], executionId: 'exec-2', specHash: 's', flagsHash: 'f',
        caseOutcomes: { 'cart-001': 'failed', 'cart-002': 'failed' }, caseExecutions: { 'cart-001': 'exec-2', 'cart-002': 'exec-2' }, ranAt: 'x',
      },
    });
    // Packets are rewritten for every execution, so the old triage still cites current packets.
    for (const caseId of ['cart-001', 'cart-002']) writeJson(path.join(ws, 'work', 'evidence', `${caseId}.json`), { case_id: caseId, execution_id: 'exec-2' });
    writeJson(path.join(ws, 'work', 'triage.json'), {
      findings: ['cart-001', 'cart-002'].map((caseId) => ({ case_id: caseId, class: 'app', confidence: 'settled', evidence_refs: [`./work/evidence/${caseId}.json`], env_check: 'none', reason: 'r' })),
      drafts: [],
    });

    writeState({ status: 'done', executionId: 'exec-1' });
    const stale = buildRunReport(ws).security.failingCasesWithoutTriage;
    assert.deepEqual(stale, { count: 2, cases: ['cart-001', 'cart-002'], currentExecutionId: 'exec-2', triageExecutionId: 'exec-1' });
    assert.ok(renderRunReportMarkdown(buildRunReport(ws)).includes('triage last ran for exec-1; current execution exec-2'));

    // Reopened (pending) for the new execution: still no triage for it.
    writeState({ status: 'pending', executionId: 'exec-2' });
    assert.equal(buildRunReport(ws).security.failingCasesWithoutTriage.count, 2);

    // Finished for this execution: every failing case has its finding.
    writeState({ status: 'done', executionId: 'exec-2' });
    assert.equal(buildRunReport(ws).security.failingCasesWithoutTriage.count, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PRD analysis: an item is listed under the statement it cites, and the latest execution wins over runs.jsonl', () => {
  const root = tmpRoot('v2-day12-prd-links-');
  const ws = path.join(root, 'ws');
  try {
    writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), {
      statements: [
        { id: 'PRD §1.1', file: 'docs/prd.md', text: 'A code works once.' },
        { id: 'PRD §1.2', file: 'docs/prd.md', text: 'A code expires.' },
      ],
    });
    writeJson(path.join(ws, 'work', 'cases', 'auth.json'), {
      area: 'auth',
      rules: [
        { rule_id: 'R1', source: 'PRD §1.1', condition: 'reuse', expected: 'refused' },
        { rule_id: 'R2', source: 'PRD §1.2', condition: 'expired', expected: 'refused' },
      ],
      cases: [{
        id: 'auth-001', title: 'Codes', type: 'regression', suite: 'regression', group: 'auth', tickets: [], status: 'ready',
        covers_rules: ['R1', 'R2'], can_fail_rationale: 'x',
        steps: [{
          kind: 'check', action: 'use codes', expected: 'refused', sources: ['PRD §1.1', 'PRD §1.2'],
          items: [
            { id: 'auth-001.1.a', kind: 'expectation', text: 'reuse refused', source: 'PRD §1.1' },
            { id: 'auth-001.1.b', kind: 'expectation', text: 'expired refused', source: 'PRD §1.2' },
            // Not a statement: falls back to the statements its step cites.
            { id: 'auth-001.1.c', kind: 'expectation', text: 'sender named', source: 'Clarification C1' },
          ],
        }],
      }],
      clarifications: [{ id: 'C1', title: 'Sender', kind: 'gap', gap: 'unnamed' }],
    });
    // A stale runner line says the case failed; the latest execution passed it.
    write(path.join(ws, 'results', 'runs.jsonl'), JSON.stringify({ caseId: 'auth-001', ok: false }) + '\n');
    writeJson(path.join(controlDirFor(ws), 'state.json'), {
      version: 2, stage: 'completed', pausedReason: null, jobs: {}, updatedAt: 'x',
      executionSummary: { total: 1, passed: 1, failed: 0, failingCases: [], executionId: 'exec-1', specHash: 's', flagsHash: 'f', caseOutcomes: { 'auth-001': 'passed' }, ranAt: 'x' },
    });

    const analysis = buildPrdAnalysis(ws);
    assert.deepEqual(analysis.statements[0].check_items.map((item) => item.item_id), ['auth-001.1.a', 'auth-001.1.c']);
    assert.deepEqual(analysis.statements[1].check_items.map((item) => item.item_id), ['auth-001.1.b', 'auth-001.1.c']);
    assert.equal(analysis.summary.total_check_items, 3);
    assert.equal(analysis.statements[0].cases[0].last_result, 'passed');
    assert.equal(analysis.summary.passing_cases, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mapping rows for an area named web-<x> are found by the report, the PRD analysis and the audit gate', () => {
  const root = tmpRoot('v2-day12-web-area-');
  const ws = path.join(root, 'ws');
  try {
    writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), {
      statements: [{ id: 'PRD §1.1', file: 'docs/prd.md', text: 'A.' }, { id: 'PRD §2.1', file: 'docs/prd.md', text: 'The shop lists products.' }],
    });
    const areaCases = (area: string, caseId: string, source: string, text: string) => ({
      area,
      rules: [{ rule_id: 'R1', source, condition: 'open', expected: 'shown' }],
      cases: [{
        id: caseId, title: `${caseId} title`, type: 'regression', suite: 'regression', group: area, tickets: [], status: 'ready', covers_rules: ['R1'], can_fail_rationale: 'x',
        steps: [{ kind: 'check', action: 'open', expected: 'shown', sources: [source], items: [{ id: `${caseId}.1.a`, kind: 'expectation', text, source }] }],
      }],
      clarifications: [],
    });
    writeJson(path.join(ws, 'work', 'cases', 'auth.json'), areaCases('auth', 'auth-001', 'PRD §1.1', 'signed in'));
    writeJson(path.join(ws, 'work', 'cases', 'web-shop.json'), areaCases('web-shop', 'web-shop-001', 'PRD §2.1', 'products listed'));
    const authRow = MAPPING_ROW('auth-001', 'auth-001.1.a', { area: 'auth', spec_path: 'e2e/web/auth-001.spec.ts', assertions: [{ file: 'e2e/web/auth-001.spec.ts', line: 1, code: "expect(a, 'auth-001.1.a').toBe(1);", context: [] }] });
    const shopRow = MAPPING_ROW('web-shop-001', 'web-shop-001.1.a', { area: 'web-shop', spec_path: 'e2e/web/web-shop-001.spec.ts', assertions: [{ file: 'e2e/web/web-shop-001.spec.ts', line: 2, code: "expect(list, 'web-shop-001.1.a').toHaveCount(3);", context: [] }] });
    const table = (rows: unknown[]) => ({ version: 2, generated_at: 'x', summary: { total_cases: rows.length, automated_cases: rows.length, not_automated_cases: 0, total_items: rows.length, mapped_items: rows.length, unmapped_items: 0 }, rows });
    // Stage 8's files: per-area tables (one of them named like a web-<area>
    // automation table) and the consolidated table.
    writeJson(path.join(ws, 'work', 'mapping', 'auth.json'), table([authRow]));
    writeJson(path.join(ws, 'work', 'mapping', 'web-shop.json'), table([shopRow]));
    writeJson(path.join(ws, 'work', 'mapping', 'spec-mapping.json'), table([authRow, shopRow]));
    write(path.join(ws, 'e2e', 'web', 'auth-001.spec.ts'), "expect(a, 'auth-001.1.a').toBe(1);\n");
    write(path.join(ws, 'e2e', 'web', 'web-shop-001.spec.ts'), "test('shop', async () => {\n  expect(list, 'web-shop-001.1.a').toHaveCount(3);\n});\n");
    writeJson(path.join(controlDirFor(ws), 'state.json'), {
      version: 2, stage: 'completed', pausedReason: null, jobs: {}, updatedAt: 'x',
      executionSummary: { total: 2, passed: 2, failed: 0, failingCases: [], executionId: 'exec-1', specHash: 's', flagsHash: 'f', caseOutcomes: { 'auth-001': 'passed', 'web-shop-001': 'passed' }, ranAt: 'x' },
    });

    assert.equal(readMappingRows(ws).length, 2);
    assert.equal(buildRunReport(ws).verifiedCases, 2);
    const shopItem = buildPrdAnalysis(ws).statements[1].check_items[0];
    assert.equal(shopItem.assertion_file, 'e2e/web/web-shop-001.spec.ts');
    assert.equal(shopItem.assertion_line, 2);

    const gate = (target: string, quote: string) => checkAuditGate(
      auditOutput([{ id: 'W1', severity: 'low', category: 'spec-fidelity', target_ref: target, evidence_quote: quote, reason: 'r', suggested_fix: 'f' }]),
      { scope: 'area', area: 'web-shop', workspaceDir: ws },
    );
    assert.equal(gate('item:web-shop-001.1.a', 'toHaveCount(3)').ok, true);
    assert.equal(gate('spec:e2e/web/web-shop-001.spec.ts:2', "expect(list, 'web-shop-001.1.a')").ok, true);
    // The other area's spec is outside this shard's jail.
    assert.equal(gate('spec:e2e/web/auth-001.spec.ts:1', "expect(a, 'auth-001.1.a')").ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('safe-fs: a symlinked folder inside the workspace is not read and a hard-linked report target is replaced, not written through', () => {
  const root = tmpRoot('v2-day12-safefs-');
  const ws = path.join(root, 'ws');
  const outside = path.join(root, 'outside');
  try {
    // A link that stays inside the workspace is still a link: the sandbox
    // refuses it (assertNoWorkspaceSymlinkEscape), and so do the reports.
    writeJson(path.join(ws, 'work', 'mapping-real', 'spec-mapping.json'), { version: 2, generated_at: 'x', summary: {}, rows: [MAPPING_ROW('cart-001', 'cart-001.1.a')] });
    fs.symlinkSync(path.join(ws, 'work', 'mapping-real'), path.join(ws, 'work', 'mapping'));
    assert.deepEqual(readMappingRows(ws), []);

    write(path.join(outside, 'host.md'), 'ORIGINAL\n');
    fs.linkSync(path.join(outside, 'host.md'), path.join(ws, 'work', 'run-report.md'));
    writeRunReport(ws);
    assert.equal(fs.readFileSync(path.join(outside, 'host.md'), 'utf8'), 'ORIGINAL\n');
    const stat = fs.lstatSync(path.join(ws, 'work', 'run-report.md'));
    assert.equal(stat.isFile(), true);
    assert.equal(stat.nlink, 1);
    assert.ok(fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8').includes('# Run report'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('grounded checkAuditGate: canonical e2e/web spec paths, the jail\'s spec list, quotes with substance, and exact item targets', () => {
  const ws = auditWorkspace();
  const root = path.dirname(ws);
  try {
    const area = { scope: 'area' as const, area: 'cart', workspaceDir: ws };
    const all = { scope: 'all' as const, workspaceDir: ws };
    const triage = { scope: 'triage' as const, expectedFindings: 3, workspaceDir: ws };
    const check = (target: string, quote: string, options: NonNullable<Parameters<typeof checkAuditGate>[1]>) => {
      const checks = options.scope === 'triage' ? { cases_checked: 0, specs_checked: 0, findings_checked: 3 } : {};
      return checkAuditGate(auditOutput([{ id: 'X1', severity: 'low', category: 'spec-fidelity', target_ref: target, evidence_quote: quote, reason: 'r', suggested_fix: 'f' }], checks), options);
    };
    const rejected = (target: string, quote: string, options: NonNullable<Parameters<typeof checkAuditGate>[1]>, fragment: string) => {
      const result = check(target, quote, options);
      assert.equal(result.ok, false, `expected ${target} / "${quote}" to be rejected`);
      assert.ok(result.errors.join('; ').includes(fragment), `${target}: ${result.errors.join('; ')}`);
    };

    // Only the canonical relative spelling of a Playwright file under e2e/web/.
    for (const spec of [
      'spec:./e2e/web/cart-001.spec.ts:40',
      'spec:e2e//web/cart-001.spec.ts:40',
      'spec:e2e/web/./cart-001.spec.ts:40',
      'spec:e2e\\web\\cart-001.spec.ts:40',
      'spec:/tmp/e2e/web/cart-001.spec.ts:40',
      'spec:inputs/docs/prd.ts:1',
      'spec:e2e/web/cart-001.spec.ts:0',
      'spec:e2e/web/cart-001.spec.ts',
    ]) {
      assert.equal(parseAuditTarget(spec.slice(0)), null, spec);
      rejected(spec, "expect(page.getByTestId('total')", all, 'must be typed');
    }
    assert.deepEqual(parseAuditTarget('item:web-shop-001.2.b'), { kind: 'item', caseId: 'web-shop-001', itemId: 'web-shop-001.2.b' });
    assert.deepEqual(parseAuditTarget('finding:clar-1'), { kind: 'finding', ref: 'clar-1' });

    // A helper file under e2e/web is a fine target for the all-areas audit, but
    // an area shard may cite only the specs its own mapping names (its jail).
    assert.equal(check('spec:e2e/web/helpers.ts:1', 'export const helperLine', all).ok, true);
    rejected('spec:e2e/web/helpers.ts:1', 'export const helperLine', area, 'not a mapped spec file of area cart');

    // A quote must carry words: punctuation or a fragment matches anything.
    rejected('case:cart-001', '(.);', area, 'too short');
    rejected('case:cart-001', ' a b ', area, 'too short');
    rejected('item:cart-001.1.a', '42', area, 'too short');

    // An item target is that item, not its sibling in the same step; the
    // case target covers both.
    rejected('item:cart-001.1.a', 'coupon line is hidden', area, 'evidence_quote not found in target item:cart-001.1.a');
    assert.equal(check('case:cart-001', 'coupon line is hidden', area).ok, true);
    assert.equal(check('item:cart-001.1.a', 'The cart shows the total.', area).ok, true, 'the statement the item cites');

    // Triage: a packet quote with quotes and a newline matches its decoded text,
    // the case's aria snapshot is evidence, and a draft with no failing case is
    // named by its id.
    assert.equal(check('finding:cart-001', 'Expected: "42" Received: "41"', triage).ok, true);
    assert.equal(check('finding:cart-001', 'button "Pay now"', triage).ok, true);
    // A draft that cites its evidence as ./work//evidence/... (the triage gate
    // accepts that spelling) still grounds a quote from that file.
    const triageDoc = JSON.parse(fs.readFileSync(path.join(ws, 'work', 'triage.json'), 'utf8')) as { drafts: unknown[] };
    triageDoc.drafts.push({
      id: 'env-1', kind: 'env-note', title: 'Payment service', failing_cases: [], violated_sources: [], service_mode: 'payment=outage',
      expected_behavior: 'up', observed_symptom: 'down', evidence_refs: ['./work//evidence/cart-002.json'], body: 'env',
    });
    writeJson(path.join(ws, 'work', 'triage.json'), triageDoc);
    assert.equal(check('finding:env-1', 'coupon missing', triage).ok, true);
    assert.equal(check('finding:clar-1', 'Who sends the code', triage).ok, true);
    rejected('finding:clar-1', 'Who sends the code', area, 'not an area target');
    rejected('finding:no-such-draft', 'Who sends the code', triage, 'does not resolve to a triage finding');
    rejected('finding:cart-001', 'TRIAGE_SELF_QUOTE_MARKER', triage, 'evidence_quote not found');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auditor prompt names every target form the grounded gate accepts', () => {
  const role = loadRolesManifest().roles.auditor;
  const areaPrompt = buildAuditorPrompt(role, 'work/audit/cart.json', [], 'cart');
  const triagePrompt = buildAuditorPrompt(role, 'work/audit/triage.json', [], 'triage');
  for (const prompt of [areaPrompt, triagePrompt]) {
    assert.ok(prompt.includes('spec:e2e/web/<file>.spec.ts:<line>'));
    assert.ok(prompt.includes('finding:<draft id>'));
    assert.ok(prompt.includes('at least 4 letters or digits'));
  }
  assert.ok(triagePrompt.includes('finding:<case id> (or finding:<draft id>'));
});

function e2eWithHooks(ws: string, hooks: { analystError?: { on: boolean }; auditorBadFirst?: Set<string> }) {
  const inner = e2eFake(ws, hooks.auditorBadFirst ?? new Set());
  const auditCalls = new Map<string, number>();
  const fake = new FakeAdapter((req: JobRequest) => {
    if (req.role.id === 'analyst' && req.area === 'auth' && hooks.analystError?.on) {
      return { status: 'error' as const, error: 'analyst crashed', usage: { ...EMPTY_USAGE('fake'), turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    }
    if (req.role.id === 'auditor' && hooks.auditorBadFirst?.has(req.jobId)) {
      const n = (auditCalls.get(req.jobId) ?? 0) + 1;
      auditCalls.set(req.jobId, n);
      if (n === 1) {
        // First attempt: a quote that is not in the target, rejected by the gate.
        return {
          status: 'ok' as const,
          parsed: {
            auditor_model: 'fake-auditor', verdict: 'flag', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
            disagreements: [{ id: 'A1', severity: 'low', category: 'spec-fidelity', target_ref: 'case:signin-001', evidence_quote: 'text that is nowhere in the case', reason: 'r', suggested_fix: 'f' }],
            summary: 'flag',
          },
          usage: { ...EMPTY_USAGE('fake'), costUsd: 0.01, turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model,
        };
      }
    }
    return inner.fake.run(req);
  });
  return { opencode: fake, fake } as AdapterRegistry;
}

test('engine: no reopen is counted for a first run, a gate retry, a failed job rerun, or a missing output; an approved repair is counted once', async () => {
  const root = tmpRoot('v2-day12-reopen-');
  const ws = path.join(root, 'ws');
  try {
    initWorkspace('baseline-clean', ws);
    const suite = async () => [{ caseId: 'signin-001', ok: true }, { caseId: 'cart-001', ok: true }];
    const hooks = { analystError: { on: true }, auditorBadFirst: new Set(['auditor:auth']) };
    const registry = e2eWithHooks(ws, hooks);
    const run = () => runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 2, autoAcceptStrategy: true, suiteExecutor: suite });

    // 1. analyst:auth fails every attempt: the run fails, nothing reopened.
    const failed = await run();
    assert.equal(failed.status, 'failed', failed.message);
    assert.equal(failed.state.jobs['analyst:auth'].status, 'failed');

    // 2. Its input changes and it reruns: a failed job never finished, so
    // this is no reopen. The auditor's gate rejection and retry is no reopen either.
    hooks.analystError.on = false;
    fs.appendFileSync(path.join(ws, 'inputs', 'docs', 'prd.md'), '\n');
    const done = await run();
    assert.equal(done.status, 'awaiting_decision', done.message);
    assert.equal(done.state.jobs['analyst:auth'].reopenCount ?? 0, 0);
    assert.equal(done.state.jobs['auditor:auth'].attempts, 2);
    assert.equal(done.state.jobs['auditor:auth'].reopenCount ?? 0, 0);
    for (const jobId of ['watcher', 'automation-web:auth', 'automation-web:cart', 'auditor:cart']) {
      assert.equal(done.state.jobs[jobId]?.reopenCount ?? 0, 0, `${jobId} ran once per input`);
    }
    const report = buildRunReport(ws);
    assert.equal(report.security.gateRejectionsBeforeRetries.audit, 1);
    assert.deepEqual(report.security.gateRejectionsBeforeRetries.byJob, { 'auditor:auth': 1 });

    // 3. A finished job whose output file is gone reruns for the same inputs: no reopen.
    const cartBefore = done.state.jobs['analyst:cart'].reopenCount ?? 0;
    fs.rmSync(path.join(ws, 'work', 'cases', 'cart.json'));
    const rerun = await run();
    assert.equal(rerun.status, 'awaiting_decision', rerun.message);
    assert.equal(rerun.state.jobs['analyst:cart'].reopenCount ?? 0, cartBefore);

    // 4. An approved repair reopens auditor:auth once; the resume that runs it
    // again does not count it a second time.
    const state = loadRunState(controlDirFor(ws));
    const before = state.jobs['auditor:auth'].reopenCount ?? 0;
    reopenRepairTransition(ws, state, { caseId: 'signin-001', area: 'auth', executionId: 'exec-repair', result: { caseId: 'signin-001', ok: true } });
    saveRunState(controlDirFor(ws), state);
    assert.equal(state.jobs['auditor:auth'].reopenCount, before + 1);
    const resumed = await run();
    assert.equal(resumed.state.jobs['auditor:auth'].status, 'done', resumed.message);
    assert.equal(resumed.state.jobs['auditor:auth'].reopenCount, before + 1);
    assert.equal(resumed.state.jobs['auditor:auth'].lastReopenReason, 'repair-approved');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('engine: a report target that cannot be written safely fails the run with a reason instead of crashing', async () => {
  const root = tmpRoot('v2-day12-report-fail-');
  const ws = path.join(root, 'ws');
  try {
    initWorkspace('baseline-clean', ws);
    const { registry } = e2eFake(ws, new Set());
    const suite = async () => [{ caseId: 'signin-001', ok: true }, { caseId: 'cart-001', ok: true }];
    const first = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 2, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(first.status, 'completed', first.message);
    fs.rmSync(path.join(ws, 'work', 'run-report.md'));
    fs.mkdirSync(path.join(ws, 'work', 'run-report.md'));
    const second = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 2, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(second.status, 'failed');
    assert.match(second.message, /report write failed: output path is not a regular file: work\/run-report\.md/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- consensus fix regressions

function caseDef(id: string, area: string, source: string, coversRules: string[]): Record<string, unknown> {
  return {
    id, title: `${id} title`, type: 'regression', suite: 'regression', group: area, tickets: [], status: 'ready',
    covers_rules: coversRules, can_fail_rationale: 'The screen can fail.',
    steps: [{ kind: 'check', action: 'open', expected: 'visible', sources: [source], items: [{ id: `${id}.1.a`, kind: 'expectation', text: 'visible', source }] }],
  };
}

test('PRD analysis: a rule id reused by another area never links that area\'s case to a v1 statement', () => {
  const root = tmpRoot('v2-day12-prd-rule-area-');
  const ws = path.join(root, 'ws');
  try {
    writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), {
      statements: [
        { id: 'PRD §1.1', file: 'docs/prd.md', text: 'A user signs in.\rA code works once.' },
        { id: 'PRD §4.1', file: 'docs/prd.md', text: 'The cart shows a total.' },
      ],
    });
    // Schema v1 (no statement parts): every analyst numbers its rules from R1.
    writeJson(path.join(ws, 'work', 'cases', 'auth.json'), {
      area: 'auth',
      rules: [{ rule_id: 'R1', source: 'PRD §1.1', condition: 'valid code', expected: 'signed in' }],
      cases: [caseDef('auth-001', 'auth', 'PRD §1.1', ['R1'])],
      clarifications: [],
    });
    writeJson(path.join(ws, 'work', 'cases', 'cart.json'), {
      area: 'cart',
      rules: [{ rule_id: 'R1', source: 'PRD §4.1', condition: 'item added', expected: 'total shown' }],
      cases: [caseDef('cart-001', 'cart', 'PRD §4.1', ['R1'])],
      clarifications: [],
    });
    write(path.join(ws, 'results', 'runs.jsonl'), [
      JSON.stringify({ caseId: 'auth-001', ok: true }),
      JSON.stringify({ caseId: 'cart-001', ok: false, error: 'total missing' }),
    ].join('\n') + '\n');

    const analysis = buildPrdAnalysis(ws);
    const [signIn, cart] = analysis.statements;
    assert.deepEqual(signIn.cases.map((c) => c.case_id), ['auth-001'], 'cart-001 covers cart\'s R1, not auth\'s');
    assert.deepEqual(signIn.check_items.map((item) => item.item_id), ['auth-001.1.a']);
    assert.equal(signIn.last_result, 'passed');
    assert.equal(signIn.covered, true);
    assert.deepEqual(cart.cases.map((c) => c.case_id), ['cart-001']);
    assert.equal(cart.last_result, 'failed');
    assert.equal(cart.covered, true);
    assert.equal(analysis.summary.total_cases, 2);

    // A bare carriage return never breaks a table row.
    const markdown = renderPrdAnalysisMarkdown(analysis);
    assert.equal(markdown.includes('\r'), false);
    assert.ok(markdown.includes('A user signs in. A code works once.'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PRD analysis: a shared v2 statement is covered only when every area\'s rule has a case in that area', () => {
  const root = tmpRoot('v2-day12-prd-shared-');
  const ws = path.join(root, 'ws');
  try {
    writeJson(path.join(ws, 'inputs', 'statement-inventory.json'), {
      statements: [{ id: 'PRD §2.1', file: 'docs/prd.md', text: 'A signed-in user keeps the cart.' }],
    });
    const area = (name: string, text: string, cases: unknown[]) => ({
      schema_version: 2,
      area: name,
      statement_parts: [{ statement_id: 'PRD §2.1', parts: [{ part_id: 'p1', text, kind: 'testable', rule_ids: ['R1'] }] }],
      rules: [{ rule_id: 'R1', source: 'PRD §2.1', condition: `${name} condition`, expected: `${name} result` }],
      cases,
      clarifications: [],
    });
    // auth decomposes its half into its R1 but writes no case for it; only cart's R1 has a case.
    writeJson(path.join(ws, 'work', 'cases', 'auth.json'), area('auth', 'A signed-in user', []));
    writeJson(path.join(ws, 'work', 'cases', 'cart.json'), area('cart', 'keeps the cart', [caseDef('cart-001', 'cart', 'PRD §2.1', ['R1'])]));

    const [shared] = buildPrdAnalysis(ws).statements;
    assert.deepEqual(shared.rules.map((rule) => `${rule.area}:${rule.rule_id}`), ['auth:R1', 'cart:R1']);
    assert.deepEqual(shared.uncovered_parts, [], 'both parts name a rule of their own area');
    assert.deepEqual(shared.cases.map((c) => c.case_id), ['cart-001']);
    assert.equal(shared.covered, false, 'auth\'s R1 has no case in auth');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('run report: mapping and repair AST flags collapse to one <severity>:<rule> kind, and a bare \\r never splits a row', () => {
  const root = tmpRoot('v2-day12-flag-kind-');
  const ws = path.join(root, 'ws');
  try {
    writeJson(path.join(controlDirFor(ws), 'state.json'), {
      version: 2, stage: 'completed', pausedReason: null, updatedAt: 'x',
      jobs: { 'analyst:cart': job({ jobId: 'analyst:cart', area: 'cart', model: 'opencode-go/\rtest' }) },
    });
    writeJson(path.join(ws, 'work', 'mapping', 'cart.json'), {
      version: 2,
      generated_at: '2026-03-09T00:00:00.000Z',
      rows: [MAPPING_ROW('cart-001', 'cart-001.1.a', { ast_flags: ['flag:soft-assertion@9 soft assertion never fails the test'] })],
    });
    // repair.ts writes `<severity>:<rule>:<line>: <message>`.
    writeJson(path.join(ws, 'work', 'repair-proposals', 'cart.json'), {
      schema_version: 1,
      run_id: 'run-1',
      area: 'cart',
      patches: [{
        patch_id: 'patch-1',
        case_id: 'cart-001',
        decision: 'stopped-by-checks',
        verification: {
          mapping: {
            ast_flags: [
              'flag:soft-assertion:12: soft assertion never fails the test',
              'flag:soft-assertion:25: soft assertion never fails the test',
              'error:analysis: Unexpected token',
            ],
          },
        },
      }],
    });

    const report = buildRunReport(ws);
    assert.deepEqual(report.security.astFlags, { total: 4, byFlag: { 'flag:soft-assertion': 3, 'error:analysis': 1 } });
    const markdown = renderRunReportMarkdown(report);
    assert.ok(markdown.includes('| AST flags | 4; error:analysis: 1; flag:soft-assertion: 3 |'), markdown);
    assert.equal(markdown.includes('\r'), false);
    assert.ok(markdown.includes('| opencode-go/ test |'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function ungroundedAuditorFlag(req: JobRequest) {
  return {
    status: 'ok' as const,
    parsed: {
      auditor_model: 'fake-auditor', verdict: 'flag', checks_performed: { cases_checked: 1, specs_checked: 1, findings_checked: 0 },
      disagreements: [{ id: 'A1', severity: 'low', category: 'spec-fidelity', target_ref: 'case:signin-001', evidence_quote: 'text that is nowhere in the case', reason: 'r', suggested_fix: 'f' }],
      summary: 'flag',
    },
    usage: { ...EMPTY_USAGE('fake'), costUsd: 0.01, turns: 1 }, toolTrace: [], denials: [], provider: req.provider, model: req.model,
  };
}

test('engine and CLI: retries survive every reopen, and an approved repair applied twice before the resume counts one reopen', async () => {
  const root = tmpRoot('v2-day12-retries-');
  const ws = path.join(root, 'ws');
  const ctrl = controlDirFor(ws);
  try {
    initWorkspace('baseline-clean', ws);
    // The gate rejects auditor:auth's next attempt once whenever it is in this set.
    const rejectNext = new Set<string>(['auditor:auth']);
    const inner = e2eFake(ws, new Set());
    const fake = new FakeAdapter((req: JobRequest) => {
      if (req.role.id === 'auditor' && rejectNext.delete(req.jobId)) return ungroundedAuditorFlag(req);
      return inner.fake.run(req);
    });
    const registry = { opencode: fake, fake } as AdapterRegistry;
    const suite = async () => [{ caseId: 'signin-001', ok: true }, { caseId: 'cart-001', ok: true }];
    const run = () => runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 2, autoAcceptStrategy: true, suiteExecutor: suite });
    const retries = () => buildRunReport(ws).jobs.find((row) => row.jobId === 'auditor:auth')?.retries;

    // Cycle 1: one rejection, one retry.
    const first = await run();
    assert.equal(first.status, 'completed', first.message);
    assert.equal(first.state.jobs['auditor:auth'].attempts, 2);
    assert.equal(retries(), 1);

    // Cycle 2: a changed input reopens the job in the engine; it retries once more.
    rejectNext.add('auditor:auth');
    fs.appendFileSync(path.join(ws, 'inputs', 'docs', 'prd.md'), '\n');
    const second = await run();
    assert.equal(second.status, 'completed', second.message);
    const reopened = second.state.jobs['auditor:auth'];
    assert.equal(reopened.lastReopenReason, 'input-hash');
    assert.equal(reopened.attempts, 2);
    assert.equal(reopened.priorRetries, 1);
    assert.equal(retries(), 2, 'the first cycle\'s retry is still counted');

    // An approved repair applied twice before the resume is one reopen; the
    // second call adds no retries and keeps the reason.
    const state = loadRunState(ctrl);
    const before = state.jobs['auditor:auth'].reopenCount ?? 0;
    const transition = { caseId: 'signin-001', area: 'auth', executionId: 'exec-repair', result: { caseId: 'signin-001', ok: true } };
    reopenRepairTransition(ws, state, transition);
    reopenRepairTransition(ws, state, { ...transition, executionId: 'exec-repair-2' });
    saveRunState(ctrl, state);
    assert.equal(state.jobs['auditor:auth'].reopenCount, before + 1);
    assert.equal(state.jobs['auditor:auth'].lastReopenReason, 'repair-approved');
    assert.equal(state.jobs['auditor:auth'].attempts, 0);
    assert.equal(state.jobs['auditor:auth'].priorRetries, 2);
    assert.equal(retries(), 2);

    const resumed = await run();
    assert.equal(resumed.state.jobs['auditor:auth'].status, 'done', resumed.message);
    assert.equal(resumed.state.jobs['auditor:auth'].reopenCount, before + 1);
    assert.equal(resumed.state.jobs['auditor:auth'].attempts, 1);
    assert.equal(retries(), 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('engine: checkAuditGate tool-trace warnings persist on the job and reach the run report; a reopen clears them', async () => {
  const root = tmpRoot('v2-day12-gate-warnings-');
  const ws = path.join(root, 'ws');
  const ctrl = controlDirFor(ws);
  try {
    initWorkspace('baseline-clean', ws);
    const inner = e2eFake(ws, new Set());
    // auditor:auth reports a spec check but its trace shows only a PRD read.
    const fake = new FakeAdapter(async (req: JobRequest) => {
      const res = await inner.fake.run(req);
      return req.jobId === 'auditor:auth'
        ? { ...res, toolTrace: [{ tool: 'Read', input: JSON.stringify({ filePath: 'inputs/docs/prd.md' }) }] }
        : res;
    });
    const registry = { opencode: fake, fake } as AdapterRegistry;
    const suite = async () => [{ caseId: 'signin-001', ok: true }, { caseId: 'cart-001', ok: true }];
    const out = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 2, autoAcceptStrategy: true, suiteExecutor: suite });
    assert.equal(out.status, 'completed', out.message);

    const warning = 'checks_performed.specs_checked is 1 but the tool trace shows no spec or mapping read';
    assert.deepEqual(out.state.jobs['auditor:auth'].gateWarnings, [warning]);
    assert.deepEqual(out.state.jobs['auditor:cart'].gateWarnings, [], 'an empty trace skips the cross-check');
    assert.deepEqual(loadRunState(ctrl).jobs['auditor:auth'].gateWarnings, [warning], 'saved in state.json');

    const report = buildRunReport(ws);
    assert.deepEqual(report.security.gateWarnings, { total: 1, jobs: [{ jobId: 'auditor:auth', warnings: [warning] }] });
    const line = `| Gate warnings (latest attempt of each job) | 1; auditor:auth x1: ${warning} |`;
    assert.ok(renderRunReportMarkdown(report).includes(line));
    assert.ok(fs.readFileSync(path.join(ws, 'work', 'run-report.md'), 'utf8').includes(line), 'Stage 9 report carries the line');

    // An approved repair reopens the shard: the old warnings describe an output it no longer keeps.
    const state = loadRunState(ctrl);
    reopenRepairTransition(ws, state, { caseId: 'signin-001', area: 'auth', executionId: 'exec-repair', result: { caseId: 'signin-001', ok: true } });
    assert.deepEqual(state.jobs['auditor:auth'].gateWarnings, []);
    saveRunState(ctrl, state);
    assert.deepEqual(buildRunReport(ws).security.gateWarnings, { total: 0, jobs: [] });
    assert.ok(renderRunReportMarkdown(buildRunReport(ws)).includes('| Gate warnings (latest attempt of each job) | 0; (none) |'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('area checkAuditGate accepts spec: targets in the helpers and support file its jail reads, and nothing else', () => {
  const ws = auditWorkspace();
  const root = path.dirname(ws);
  try {
    const area = { scope: 'area' as const, area: 'cart', workspaceDir: ws };
    const check = (target: string, quote: string) =>
      checkAuditGate(auditOutput([{ id: 'H1', severity: 'low', category: 'spec-fidelity', target_ref: target, evidence_quote: quote, reason: 'r', suggested_fix: 'f' }]), area);
    // The mapped spec imports a helper (and, wrongly, another area's spec).
    const specFile = path.join(ws, 'e2e', 'web', 'cart-001.spec.ts');
    const lines = fs.readFileSync(specFile, 'utf8').split('\n');
    lines[1] = "import { openCart } from './cart-helper';";
    lines[2] = "import { signIn } from './auth-001.spec';";
    write(specFile, lines.join('\n'));
    write(path.join(ws, 'e2e', 'web', 'cart-helper.ts'), "export async function openCart(page) {\n  await page.goto('/cart?coupon=preset');\n}\n");
    write(path.join(ws, 'e2e', 'web', 'support.ts'), "export const SUPPORT_HARNESS_LINE = 'owner harness';\n");

    assert.equal(check('spec:e2e/web/cart-helper.ts:2', "await page.goto('/cart?coupon=preset');").ok, true, 'a helper the mapped spec imports');
    assert.equal(check('spec:e2e/web/support.ts:1', "SUPPORT_HARNESS_LINE = 'owner harness'").ok, true, 'the fixed support read');
    for (const [target, quote] of [
      ['spec:e2e/web/helpers.ts:1', 'export const helperLine'],
      ['spec:e2e/web/auth-001.spec.ts:1', "expect(1, 'signin-001.1.a')"],
    ]) {
      const result = check(target, quote);
      assert.equal(result.ok, false, `${target} is outside the cart shard's jail`);
      assert.ok(result.errors.join('; ').includes('not a mapped spec file of area cart'), result.errors.join('; '));
    }
    // Grounding still applies inside the allowed files.
    assert.equal(check('spec:e2e/web/cart-helper.ts:2', 'a sentence that is not in the helper').ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
