// Command-line entry point for the v2 agentic QA orchestrator.
//
// Usage:
//   node v2/cli.ts init --scenario <name> --workspace <dir>
//   node v2/cli.ts run --workspace <dir> [--app-build <id>] [--concurrency N] [budget flags] [--auto-accept-strategy] [--allow-fallback] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>]
//   node v2/cli.ts resume --workspace <dir> [--app-build <id>] [--concurrency N] [budget flags] [--auto-accept-strategy] [--allow-fallback] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>]
//   node v2/cli.ts status --workspace <dir> [--json]
//   node v2/cli.ts inbox --workspace <dir> [--json]
//   node v2/cli.ts decide --workspace <dir> --id <id> --status approved|rejected|edited [--by human:owner] [--rationale "..."] [--file edited.json]
//   node v2/cli.ts export --workspace <dir> --out <bundle-dir>
//   node v2/cli.ts score --workspace <dir> [--out <bundle-dir>]
//   node v2/cli.ts report --workspace <dir> [--out <file.md>] [--json]
//   node v2/cli.ts prd-analysis --workspace <dir> [--out <file.md>] [--json]
//   node v2/cli.ts compare --v1 <dir-or-scorecard> --v2 <dir-or-scorecard> [--out <file.md>]
//
// Exit codes for run/resume: 0 green, 1 real failure, 2 waiting for a human
// decision, 3 infrastructure problem or paused run (v2/exit-codes.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../control/lib.ts';
import { createDefaultAdapters, type AdapterRegistry } from './adapters/index.ts';
import { initWorkspace, loadWorkspaceMeta, controlDirFor } from './orchestrator/workspace.ts';
import { loadRunState, saveRunState, summarizeCosts } from './orchestrator/state.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from './orchestrator/engine.ts';
import { resolveStageRange } from './orchestrator/stages.ts';
import {
  EXIT_CODES,
  parseDecisionBlockingPolicy,
  resolvePipelineExitCode,
  type DecisionBlockingPolicy,
  type ExitCodeResolution,
} from './exit-codes.ts';
import { loadRolesManifest } from './roles.ts';
import type { BudgetOverride } from './roles.ts';
import { decideItem, loadInbox, renderInboxMarkdown } from './inbox.ts';
import { hashSpecInputs, validateAppBuild } from './orchestrator/engine.ts';
import { applyApprovedRepairProposal, areaOfCase, recordRepairDecision } from './orchestrator/repair.ts';
import { buildEvidencePackets, executeIsolatedWebCase, type RunRecord } from './orchestrator/runner.ts';
import { writeConsolidatedMapping } from './orchestrator/mapping.ts';
import type { AreaCasesOutput, AutomationAreaOutput, RepairProposal } from './schemas.ts';
import type { StatementEntry } from './orchestrator/workspace.ts';
import { exportBundle } from './export-bundle.ts';
import { loadArmSnapshot, renderComparisonMarkdown } from './compare.ts';
import { writeRunReport } from './report.ts';
import { writePrdAnalysis } from './prd-analysis.ts';
import { validateSuiteSelectionInput, type SuiteSelectionResult } from './orchestrator/suite-selection.ts';

function parseFlags(args: string[], command: string) {
  const stringFlags = new Set([
    'scenario',
    'workspace',
    'app-build',
    'concurrency',
    'run-usd-cap',
    'role-token-cap',
    'job-turn-cap',
    'role-usd-cap',
    'block-on-decision',
    'from',
    'to',
    'only',
    'loop',
    'suite',
    'flow',
    'ticket',
    'pr-ref',
    'id',
    'status',
    'by',
    'rationale',
    'file',
    'cases',
    'out',
    'v1',
    'v2',
  ]);
  const allowedByCommand: Record<string, string[]> = {
    init: ['scenario', 'workspace', 'help'],
    run: [
      'workspace',
      'app-build',
      'concurrency',
      'run-usd-cap',
      'role-token-cap',
      'job-turn-cap',
      'role-usd-cap',
      'block-on-decision',
      'auto-accept-strategy',
      'allow-fallback',
      'from',
      'to',
      'only',
      'loop',
      'suite',
      'flow',
      'ticket',
      'pr-ref',
      'help',
    ],
    resume: [
      'workspace',
      'app-build',
      'concurrency',
      'run-usd-cap',
      'role-token-cap',
      'job-turn-cap',
      'role-usd-cap',
      'block-on-decision',
      'auto-accept-strategy',
      'allow-fallback',
      'from',
      'to',
      'only',
      'loop',
      'suite',
      'flow',
      'ticket',
      'pr-ref',
      'help',
    ],
    status: ['workspace', 'json', 'help'],
    inbox: ['workspace', 'json', 'help'],
    decide: ['workspace', 'id', 'status', 'by', 'rationale', 'file', 'help'],
    retest: ['workspace', 'cases', 'help'],
    export: ['workspace', 'out', 'help'],
    score: ['workspace', 'out', 'help'],
    report: ['workspace', 'out', 'json', 'help'],
    'prd-analysis': ['workspace', 'out', 'json', 'help'],
    compare: ['v1', 'v2', 'out', 'help'],
  };
  const allowed = allowedByCommand[command] ?? ['help'];
  const options = Object.fromEntries(
    allowed.map((name) => [
      name,
      {
        type: stringFlags.has(name) ? 'string' : 'boolean',
        ...(name === 'role-usd-cap' || name === 'flow' || name === 'ticket' ? { multiple: true } : {}),
      },
    ]),
  ) as NonNullable<Parameters<typeof parseArgs>[0]>['options'];
  const parsed = parseArgs({ args, options, strict: true, allowPositionals: false });
  const get = (name: string): string | undefined => {
    const value = parsed.values[name];
    return typeof value === 'string' ? value : undefined;
  };
  const getAll = (name: string): string[] => {
    const value = parsed.values[name];
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
    return typeof value === 'string' ? [value] : [];
  };
  const has = (name: string): boolean => parsed.values[name] !== undefined;
  return { get, getAll, has };
}

/**
 * Resolve the application build identifier for `run` and `resume`: an explicit
 * `--app-build` value (even an empty one) is validated as supplied; otherwise
 * a non-blank `QA_APP_BUILD` is validated, and a missing or blank one is ignored.
 */
export function resolveCliAppBuild(
  flagValue: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (flagValue !== undefined) return validateAppBuild(flagValue, '--app-build');
  const envValue = env?.QA_APP_BUILD;
  if (envValue === undefined) return undefined;
  if (typeof envValue === 'string' && envValue.trim() === '') return undefined;
  return validateAppBuild(envValue, 'QA_APP_BUILD');
}

function usage(): void {
  console.error(
    [
      'usage: node v2/cli.ts <command> [options]',
      '  init    --scenario <name> --workspace <dir>',
      '  run     --workspace <dir> [--app-build <id>] [--concurrency N] [--run-usd-cap N] [--role-token-cap N] [--job-turn-cap N] [--role-usd-cap role=N ...] [--auto-accept-strategy] [--allow-fallback] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>]',
      '  resume  --workspace <dir> [--app-build <id>] [--concurrency N] [--run-usd-cap N] [--role-token-cap N] [--job-turn-cap N] [--role-usd-cap role=N ...] [--auto-accept-strategy] [--allow-fallback] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>]',
      '  status  --workspace <dir> [--json]',
      '  inbox   --workspace <dir> [--json]',
      '  decide  --workspace <dir> --id <id> --status approved|rejected|edited [--by human:owner] [--rationale "..."] [--file edited.json]',
      '  retest  --workspace <dir> --cases <case-id,...>',
      '  export  --workspace <dir> --out <bundle-dir>',
      '  score   --workspace <dir> [--out <bundle-dir>]',
      '  report  --workspace <dir> [--out <file.md>] [--json]',
      '  prd-analysis --workspace <dir> [--out <file.md>] [--json]',
      '  compare --v1 <dir-or-scorecard> --v2 <dir-or-scorecard> [--out <file.md>]',
    ].join('\n'),
  );
}

export type CliDeps = {
  runPipeline?: (opts: EngineOptions) => Promise<EngineOutcome>;
  createDefaultAdapters?: () => AdapterRegistry;
};

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === '--help' || cmd === '-h') {
    usage();
    return 0;
  }

  if (cmd === 'run' || cmd === 'resume') {
    let f: ReturnType<typeof parseFlags>;
    try {
      f = parseFlags(rest, cmd);
    } catch (error) {
      // A broken invocation is infrastructure, never "waiting for a person".
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    if (f.has('help')) {
      usage();
      return 0;
    }
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    let policy: DecisionBlockingPolicy;
    let out: EngineOutcome;
    let appBuild: string | undefined;
    let suiteSelection: ReturnType<typeof validateSuiteSelectionInput>;
    // This run's own selection, reported by the engine when it reaches Stage 6.
    let selected: SuiteSelectionResult | undefined;
    try {
      policy = parseDecisionBlockingPolicy(f.get('block-on-decision'));
      appBuild = resolveCliAppBuild(f.get('app-build'));
      suiteSelection = validateSuiteSelectionInput({
        suite: f.get('suite'),
        flows: f.getAll('flow'),
        tickets: f.getAll('ticket'),
        prRef: f.get('pr-ref'),
      });
      resolveStageRange({
        from: f.get('from'),
        to: f.get('to'),
        only: f.get('only'),
        loop: f.get('loop'),
      });
      const concurrency = Number(f.get('concurrency') ?? '2');
      const roleUsdCaps: Record<string, number> = {};
      for (const raw of f.getAll('role-usd-cap')) {
        const equals = raw.indexOf('=');
        if (equals <= 0 || equals === raw.length - 1) throw new Error('--role-usd-cap must use role=N');
        roleUsdCaps[raw.slice(0, equals)] = Number(raw.slice(equals + 1));
      }
      const budgetOverride: BudgetOverride = {};
      if (f.get('run-usd-cap') !== undefined) budgetOverride.run_usd_cap = Number(f.get('run-usd-cap'));
      if (f.get('role-token-cap') !== undefined) budgetOverride.role_token_cap = Number(f.get('role-token-cap'));
      if (f.get('job-turn-cap') !== undefined) budgetOverride.job_turn_cap = Number(f.get('job-turn-cap'));
      if (Object.keys(roleUsdCaps).length > 0) budgetOverride.role_usd_caps = roleUsdCaps;
      const adapters = (deps.createDefaultAdapters ?? createDefaultAdapters)();
      const pipeline = deps.runPipeline ?? runPipeline;
      out = await pipeline({
        workspaceDir: ws,
        adapters,
        concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? concurrency : 2,
        autoAcceptStrategy: f.has('auto-accept-strategy'),
        allowFallback: f.has('allow-fallback'),
        budgetOverride: Object.keys(budgetOverride).length > 0 ? budgetOverride : undefined,
        appBuild,
        fromStage: f.get('from'),
        toStage: f.get('to'),
        onlyStage: f.get('only'),
        loop: f.get('loop') as 'authoring' | 'execution' | undefined,
        suite: suiteSelection.mode,
        flows: suiteSelection.flows,
        tickets: suiteSelection.tickets,
        prRef: suiteSelection.prRef,
        onSuiteSelection: (selection) => {
          selected = selection;
        },
      });
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    console.log(`v2 ${cmd}: status=${out.status} stage=${out.stage}`);
    // The build this invocation was given. The stored summary is not printed
    // here: a run that stops before Stage 6 still carries an older
    // execution's build, which would misreport what this run used.
    if (appBuild !== undefined) console.log(`app build: ${appBuild}`);
    if (suiteSelection.mode !== 'regression') {
      console.log(`suite: ${suiteSelection.mode}`);
    }
    // Only this run's selection: a run that stops before Stage 6 reports none,
    // and an older execution's flags in the stored summary are never printed.
    if (selected) {
      const cases = selected.selectedCaseIds === null ? 'full regression suite' : `${selected.selectedCaseIds.length} case(s)`;
      const flows = selected.selectedFlows.length > 0 ? `; flows: ${selected.selectedFlows.join(', ')}` : '';
      const tickets = selected.matchedTickets.length > 0 ? `; tickets: ${selected.matchedTickets.join(', ')}` : '';
      const gate = selected.hardGate ? '; release hard gate' : '';
      console.log(`suite selection: ${selected.mode}: ${cases}${flows}${tickets}${gate}`);
      for (const warning of selected.warnings) console.log(`warning: ${warning}`);
    }
    if (out.status === 'paused_budget') {
      console.log(
        'paused for budget; raise caps in <controlDir>/budget.json or with --run-usd-cap, --role-token-cap, --job-turn-cap, or --role-usd-cap before resuming (no roles.yaml edit needed)',
      );
    }
    console.log(`message: ${out.message}`);
    if (out.pendingExternalJobs?.length) {
      console.log(`pending external jobs: ${out.pendingExternalJobs.join(', ')}`);
    }
    if (out.staleInputs?.length) {
      for (const stale of out.staleInputs) {
        const changed = stale.changedSources.length > 0 ? ` changed=${stale.changedSources.join(',')}` : '';
        console.error(`stale input: stage=${stale.stage} job=${stale.jobId} output=${stale.outputPath}${changed} reason=${stale.reason}`);
      }
    }
    let exit: ExitCodeResolution;
    try {
      exit = resolvePipelineExitCode(out, { workspaceDir: ws, policy, hardGate: suiteSelection.mode === 'release' });
    } catch (error) {
      // Resolving the code must never surface as a real failure (1).
      console.error(`v2 error: exit-code resolution failed: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    if (exit.policy !== policy) {
      console.log(`release hard gate: decision policy ${exit.policy} enforced (requested ${policy})`);
    }
    if (exit.code === EXIT_CODES.AWAITING_DECISION && exit.blockingDecisions.length > 0) {
      console.log(`blocking pending decisions (policy=${exit.policy}): ${exit.blockingDecisions.join(', ')}`);
    }
    if (exit.nonBlockingDecisions.length > 0 && exit.code === EXIT_CODES.GREEN) {
      console.log(`non-blocking pending decisions (policy=${exit.policy}): ${exit.nonBlockingDecisions.join(', ')}`);
    }
    console.log(`exit code: ${exit.code} (${exit.reason})`);
    return exit.code;
  }

  const f = parseFlags(rest, cmd);
  if (f.has('help')) {
    usage();
    return 0;
  }

  if (cmd === 'init') {
    const scenario = f.get('scenario');
    const ws = f.get('workspace');
    if (!scenario || !ws) {
      usage();
      return 2;
    }
    const meta = initWorkspace(scenario, ws);
    console.log(`v2 workspace initialized: ${meta.workspaceDir}`);
    console.log(`control directory (outside agent scope): ${meta.controlDir}`);
    console.log(`scenario: ${meta.scenario} | clock: ${meta.clock}`);
    return 0;
  }

  if (cmd === 'status') {
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return 2;
    }
    const meta = loadWorkspaceMeta(ws);
    const state = loadRunState(meta.controlDir);
    const costs = summarizeCosts(state);
    const manifest = loadRolesManifest();
    // A skipped job's usage counts too: it may have run in an earlier execution.
    const apiCappedUsd = Object.values(state.jobs)
      .filter((job) => manifest.roles[job.role]?.billing === 'api-capped')
      .reduce((total, job) => total + job.usage.costUsd, 0);
    if (f.has('json')) {
      console.log(JSON.stringify({ meta, state, costs, apiCappedUsd: Number(apiCappedUsd.toFixed(4)) }, null, 2));
      return 0;
    }
    console.log(`scenario: ${meta.scenario} | clock: ${meta.clock} | stage: ${state.stage}`);
    if (state.executionSummary?.appBuild) console.log(`app build: ${state.executionSummary.appBuild}`);
    const summary = state.executionSummary;
    if (summary?.suiteMode) {
      const cases = Array.isArray(summary.selectedCases) ? `${summary.selectedCases.length} case(s)` : 'full regression suite';
      const flows = Array.isArray(summary.selectedFlows) && summary.selectedFlows.length > 0
        ? `; flows: ${summary.selectedFlows.join(', ')}`
        : '';
      const gate = summary.hardGate === true ? '; release hard gate' : '';
      const missing = summary.missingTicketLink === true ? '; flagged: no linked ticket or flow' : '';
      console.log(`last execution suite: ${summary.suiteMode}: ${cases}${flows}${gate}${missing}`);
    }
    if (state.pausedReason) console.log(`paused: ${state.pausedReason}`);
    if (state.effectiveBudget) {
      console.log(
        `effective budget: run=$${state.effectiveBudget.run_usd_cap} role-tokens=${state.effectiveBudget.role_token_cap} turns=${state.effectiveBudget.job_turn_cap} source=${state.effectiveBudget.source}`,
      );
    }
    for (const j of Object.values(state.jobs)) {
      console.log(`  - ${j.jobId.padEnd(24)} ${j.status.padEnd(18)} ${j.provider}:${j.model} attempts=${j.attempts} $${j.usage.costUsd.toFixed(3)}`);
    }
    console.log(
      `total: $${costs.totalUsd.toFixed(4)} (api-equivalent; api-capped $${apiCappedUsd.toFixed(4)}), ${costs.totalTurns} turns`,
    );
    return 0;
  }

  if (cmd === 'inbox') {
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return 2;
    }
    const inbox = loadInbox(controlDirFor(ws));
    if (f.has('json')) console.log(JSON.stringify(inbox, null, 2));
    else process.stdout.write(renderInboxMarkdown(inbox));
    return 0;
  }

  if (cmd === 'decide') {
    const ws = f.get('workspace');
    const id = f.get('id');
    const status = f.get('status') as 'approved' | 'rejected' | 'edited' | undefined;
    if (!ws || !id || !status || !['approved', 'rejected', 'edited'].includes(status)) {
      usage();
      return 2;
    }
    const by = f.get('by') ?? 'human:owner';
    const rationale = f.get('rationale');
    const file = f.get('file');
    const edited = file ? JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')) : undefined;
    const current = loadInbox(controlDirFor(ws)).items.find((item) => item.id === id);
    if (!current) throw new Error(`decision item not found: ${id}`);
    if (current.kind === 'repair-proposal') {
      // Code checked exactly this proposal; an owner edit would skip those checks.
      if (status === 'edited' || edited !== undefined) throw new Error('a repair proposal cannot be edited: approve it as checked, or reject it');
      if (status === 'approved') {
        const updated = await approveRepairProposal(ws, id, { by, rationale });
        const payload = updated.payload as RepairProposal;
        console.log(`decided ${updated.id}: ${updated.status} by ${updated.decided_by}; applied ${payload.patch_id} and reran ${payload.case_id}; resume the run to re-triage`);
        return 0;
      }
      const updated = rejectRepairProposal(ws, id, { by, rationale });
      console.log(`decided ${updated.id}: ${updated.status} by ${updated.decided_by}`);
      return 0;
    }
    const updated = decideItem(controlDirFor(ws), id, status, by, rationale, edited);
    console.log(`decided ${updated.id}: ${updated.status} by ${updated.decided_by}`);
    return 0;
  }

  if (cmd === 'retest') {
    const ws = f.get('workspace');
    const cases = (f.get('cases') ?? '').split(',').map((value) => value.trim()).filter(Boolean);
    if (!ws || cases.length === 0) {
      usage();
      return 2;
    }
    const results = await retestCases(ws, cases);
    for (const result of results) console.log(`${result.caseId}: ${result.ok ? 'confirmed pass' : 'still failing'}${result.error ? ` — ${result.error}` : ''}`);
    return results.every((result) => result.ok) ? 0 : 1;
  }

  if (cmd === 'export') {
    const ws = f.get('workspace');
    const out = f.get('out');
    if (!ws || !out) {
      usage();
      return 2;
    }
    const res = exportBundle(ws, out);
    console.log(`exported bundle: ${res.bundleDir} (scenario=${res.scenario}, mappings=${res.catalogMappings.length})`);
    return 0;
  }

  if (cmd === 'score') {
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return 2;
    }
    const meta = loadWorkspaceMeta(ws);
    const outDir = f.get('out') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'v2-score-'));
    const cleanup = !f.get('out');
    try {
      const exp = exportBundle(ws, outDir);
      const r = spawnSync('node', ['scripts/score.ts', '--scenario', meta.scenario, '--bundle', exp.bundleDir, '--out', exp.bundleDir], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      return r.status ?? 1;
    } finally {
      if (cleanup) fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  if (cmd === 'report' || cmd === 'prd-analysis') {
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return 2;
    }
    if (!fs.existsSync(ws) || !fs.statSync(ws).isDirectory()) {
      console.error(`workspace not found: ${ws}`);
      return 2;
    }
    const out = f.get('out');
    if (cmd === 'report') {
      const written = writeRunReport(ws, out);
      if (f.has('json')) {
        console.log(JSON.stringify(written.report, null, 2));
      } else if (!out) {
        console.log(`run report written: ${written.outPath}`);
      }
    } else {
      const written = writePrdAnalysis(ws, out);
      if (f.has('json')) {
        console.log(JSON.stringify(written.analysis, null, 2));
      } else if (!out) {
        console.log(`PRD analysis written: ${written.outPath}`);
      }
    }
    // --json keeps stdout parseable: only the JSON document goes there.
    if (out && !f.has('json')) console.log(`written: ${path.resolve(out)}`);
    return 0;
  }

  if (cmd === 'compare') {
    const v1 = f.get('v1');
    const v2 = f.get('v2');
    if (!v1 || !v2) {
      usage();
      return 2;
    }
    const a1 = loadArmSnapshot('v1', v1);
    const a2 = loadArmSnapshot('v2', v2);
    const md = renderComparisonMarkdown(a1, a2);
    const out = f.get('out');
    if (out) {
      fs.writeFileSync(path.resolve(out), md);
      console.log(`comparison written: ${path.resolve(out)}`);
    } else {
      process.stdout.write(md);
    }
    return 0;
  }

  usage();
  return 2;
}

type CaseExecutor = (workspaceDir: string, caseId: string) => Promise<RunRecord>;

const CASE_ID_RE = /^[a-z][a-z0-9-]*-\d{3}$/;
const newExecutionId = (): string => `exec-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

function readJsonFile<T>(file: string): T | null {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

function loadJsonDir<T>(dir: string): T[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
    .flatMap((name) => { const value = readJsonFile<T>(path.join(dir, name)); return value ? [value] : []; });
}

function defaultCaseExecutor(workspaceDir: string): CaseExecutor {
  const controlDir = controlDirFor(workspaceDir);
  return (dir, caseId) => executeIsolatedWebCase(dir, caseId, { controlDir: fs.existsSync(controlDir) ? controlDir : undefined });
}

async function runCase(executor: CaseExecutor, workspaceDir: string, caseId: string): Promise<RunRecord> {
  try {
    return await executor(workspaceDir, caseId);
  } catch (error) {
    // Same contract as the broker runner: an executor error is a failed run.
    return { caseId, ok: false, error: error instanceof Error ? error.message : String(error), failureClass: null };
  }
}

function pendingRepairItem(workspaceDir: string, itemId: string): { proposal: RepairProposal; area: string } {
  const item = loadInbox(controlDirFor(workspaceDir)).items.find((candidate) => candidate.id === itemId);
  if (!item || item.kind !== 'repair-proposal') throw new Error(`repair decision item not found: ${itemId}`);
  if (item.status !== 'pending') throw new Error(`${itemId} was already decided (${item.status})`);
  const proposal = item.payload as RepairProposal;
  const area = areaOfCase(workspaceDir, proposal.case_id);
  if (!area) throw new Error(`${proposal.case_id} is in no work/cases/<area>.json`);
  return { proposal, area };
}

/**
 * `decide --status approved` on a repair proposal (D3 step 7): apply the edits
 * only if their lines still hash to before_sha256, record the approval, rerun
 * only the affected case in a new execution, and reopen the jobs that depend on it.
 */
export async function approveRepairProposal(
  workspaceDir: string,
  itemId: string,
  opts: { by?: string; rationale?: string; executor?: CaseExecutor } = {},
): Promise<ReturnType<typeof decideItem>> {
  const { proposal, area } = pendingRepairItem(workspaceDir, itemId);
  if (proposal.decision !== 'waiting-for-owner') {
    throw new Error(`${proposal.patch_id} is ${String(proposal.decision)}; only a proposal waiting for the owner can be approved`);
  }
  applyApprovedRepairProposal(workspaceDir, proposal);
  const controlDir = controlDirFor(workspaceDir);
  const decided = decideItem(controlDir, itemId, 'approved', opts.by ?? 'human:owner', opts.rationale, undefined, {
    orchestratorPayload: { ...proposal, decision: 'approved' },
  });
  recordRepairDecision(workspaceDir, area, proposal.patch_id, 'approved');
  const state = loadRunState(controlDir);
  const executionId = newExecutionId();
  const result = await runCase(opts.executor ?? defaultCaseExecutor(workspaceDir), workspaceDir, proposal.case_id);
  reopenRepairTransition(workspaceDir, state, { caseId: proposal.case_id, area, executionId, result });
  const record = state.repairProposals?.[proposal.case_id];
  if (record) record.decision = 'approved';
  saveRunState(controlDir, state);
  return decided;
}

/** `decide --status rejected` on a repair proposal: the spec stays as it is. */
export function rejectRepairProposal(
  workspaceDir: string,
  itemId: string,
  opts: { by?: string; rationale?: string } = {},
): ReturnType<typeof decideItem> {
  const { proposal, area } = pendingRepairItem(workspaceDir, itemId);
  const controlDir = controlDirFor(workspaceDir);
  const decided = decideItem(controlDir, itemId, 'rejected', opts.by ?? 'human:owner', opts.rationale, undefined, {
    orchestratorPayload: { ...proposal, decision: proposal.decision === 'waiting-for-owner' ? 'rejected-by-owner' : proposal.decision },
  });
  if (proposal.decision === 'waiting-for-owner') {
    recordRepairDecision(workspaceDir, area, proposal.patch_id, 'rejected-by-owner');
    // The run's own record of the case's proposal says the same.
    const state = loadRunState(controlDir);
    const record = state.repairProposals?.[proposal.case_id];
    if (record) {
      record.decision = 'rejected-by-owner';
      saveRunState(controlDir, state);
    }
  }
  return decided;
}

/**
 * The transition after an approved repair: the case's new result replaces only
 * its own entry in the execution summary, its evidence packet is rewritten for
 * the new execution (or removed when it now passes), its area's mapping is
 * rebuilt, and its triage finding, repair job, area audit shard, triage audit
 * and the verify stamp reopen. Other areas keep their jobs.
 */
export function reopenRepairTransition(
  workspaceDir: string,
  state: ReturnType<typeof loadRunState>,
  change: { caseId: string; area: string; executionId: string; result: RunRecord },
): void {
  const { caseId, area, executionId } = change;
  const result = { ...change.result, caseId };
  const controlDir = controlDirFor(workspaceDir);
  const areaCases = loadJsonDir<AreaCasesOutput>(path.join(workspaceDir, 'work', 'cases'))
    .filter((a) => typeof a.area === 'string' && Array.isArray(a.cases));
  const allCases = areaCases.flatMap((a) => a.cases);
  const inventory = readJsonFile<{ statements?: StatementEntry[] }>(path.join(workspaceDir, 'inputs', 'statement-inventory.json'))?.statements ?? [];

  // Evidence: this case only, stamped with the new execution.
  const evidenceDir = path.join(workspaceDir, 'work', 'evidence');
  fs.rmSync(path.join(evidenceDir, `${caseId}.json`), { force: true });
  fs.rmSync(path.join(evidenceDir, `${caseId}.aria-snapshot.md`), { force: true });
  buildEvidencePackets(workspaceDir, [result], allCases, inventory, {}, { executionId });

  // Execution summary: replace only this case's outcome.
  const prior = state.executionSummary;
  const caseOutcomes: Record<string, 'passed' | 'failed'> = { ...(prior?.caseOutcomes ?? {}) };
  if (!prior?.caseOutcomes) for (const id of prior?.failingCases ?? []) caseOutcomes[id] = 'failed';
  caseOutcomes[caseId] = result.ok ? 'passed' : 'failed';
  const caseExecutions = { ...(prior?.caseExecutions ?? {}), [caseId]: executionId };
  const failingCases = [...(prior?.failingCases ?? []).filter((id) => id !== caseId), ...(result.ok ? [] : [caseId])];
  const outcomes = Object.values(caseOutcomes);
  state.executionSummary = {
    total: outcomes.length,
    passed: outcomes.filter((o) => o === 'passed').length,
    failed: outcomes.filter((o) => o === 'failed').length,
    failingCases,
    executionId,
    // The edited spec is part of this execution, so a resume reuses it. A
    // summary from before per-case outcomes existed cannot be reused.
    specHash: prior?.caseOutcomes ? hashSpecInputs(workspaceDir) : '',
    flagsHash: prior?.flagsHash ?? '',
    appBuildHash: prior?.appBuildHash ?? '',
    ...(prior?.appBuild !== undefined ? { appBuild: prior.appBuild } : {}),
    ...(prior?.suiteMode !== undefined ? { suiteMode: prior.suiteMode } : {}),
    ...(prior?.selectedCases !== undefined ? { selectedCases: prior.selectedCases } : {}),
    ...(prior?.selectedFlows !== undefined ? { selectedFlows: prior.selectedFlows } : {}),
    ...(prior?.suiteSelectionHash !== undefined ? { suiteSelectionHash: prior.suiteSelectionHash } : {}),
    ...(prior?.hardGate !== undefined ? { hardGate: prior.hardGate } : {}),
    ...(prior?.missingTicketLink !== undefined ? { missingTicketLink: prior.missingTicketLink } : {}),
    caseOutcomes,
    caseExecutions,
    ranAt: new Date().toISOString(),
  };

  // Mapping: rebuilt from the edited spec (other areas' rows come out the same).
  const automation = loadJsonDir<AutomationAreaOutput>(path.join(workspaceDir, 'work', 'automation'))
    .filter((a) => typeof a.area === 'string' && Array.isArray(a.specs));
  if (areaCases.length > 0) writeConsolidatedMapping(workspaceDir, areaCases, automation);

  // Jobs whose inputs changed for this case reopen; other areas keep theirs.
  // Only reopen post-flow testability when this repaired case belongs to a
  // needs-flow-verification decision; an unrelated repair does not invalidate
  // another case's post-flow settlement.
  const preFlowTestability = readJsonFile<{ decisions?: Array<{ verdict?: string; blocks_cases?: string[] }> }>(
    path.join(controlDir, 'testability', 'pre-flow.json'),
  ) ?? readJsonFile<{ decisions?: Array<{ verdict?: string; blocks_cases?: string[] }> }>(
    path.join(workspaceDir, 'work', 'testability.json'),
  );
  const affectsPostFlow = Boolean(
    preFlowTestability?.decisions?.some(
      (decision) => decision.verdict === 'needs-flow-verification' && Array.isArray(decision.blocks_cases) && decision.blocks_cases.includes(caseId),
    ),
  );
  const affected = new Set([
    'triage-drafter',
    `repair-proposer:${area}`,
    `auditor:${area}`,
    'auditor:triage',
    'auditor',
    ...(affectsPostFlow ? ['testability-judge:post-flow'] : []),
  ]);
  for (const [jobId, job] of Object.entries(state.jobs)) {
    if (!affected.has(jobId) || job.status === 'skipped') continue;
    // Only a finished job reopens: a second approval before the resume finds
    // it pending already and must not count the same reopen twice.
    if (job.status === 'done') {
      job.reopenCount = (job.reopenCount ?? 0) + 1;
      job.lastReopenReason = 'repair-approved';
    }
    job.status = 'pending';
    job.priorRetries = (job.priorRetries ?? 0) + Math.max(0, job.attempts - 1);
    job.attempts = 0;
    job.inputHash = undefined;
    job.sourceHashes = undefined;
    job.sourceContextFiles = undefined;
    job.outputHash = undefined;
    job.gateErrors = [];
    job.gateWarnings = [];
    job.lastError = undefined;
    job.finishedAt = undefined;
  }
  // Verify (Stage 9) reopens: its stamp described the old outputs. So does
  // the pre-audit snapshot: Stage 8 takes a new one for this execution.
  fs.rmSync(path.join(controlDir, 'verify-stamp.json'), { force: true });
  fs.rmSync(path.join(controlDir, 'snapshots', 'pre-audit'), { recursive: true, force: true });
  state.auditOutputHash = undefined;
  state.verifyStampPath = undefined;
  state.stage = 'triage';
  state.pausedReason = `repair applied for ${caseId}; resume the run to re-triage execution ${executionId}`;
}

/**
 * Confirmation test (`retest --cases`): rerun the failing cases of a bug draft
 * after development's fix, each in isolation, under one new execution id.
 */
export async function retestCases(
  workspaceDir: string,
  caseIds: string[],
  opts: { executor?: CaseExecutor } = {},
): Promise<Array<RunRecord & { executionId: string }>> {
  const ids = [...new Set(caseIds)];
  const invalid = ids.filter((id) => !CASE_ID_RE.test(id));
  if (invalid.length) throw new Error(`invalid case id(s): ${invalid.join(', ')}`);
  const executionId = newExecutionId();
  const executor = opts.executor ?? defaultCaseExecutor(workspaceDir);
  const results: Array<RunRecord & { executionId: string }> = [];
  for (const caseId of ids) {
    const result = await runCase(executor, workspaceDir, caseId);
    results.push({ ...result, executionId });
    const target = path.join(workspaceDir, 'work', 'retest', `${caseId}.json`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ execution_id: executionId, case_id: caseId, result }, null, 2) + '\n');
  }
  return results;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  main(argv)
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`v2 error: ${(err as Error).message}`);
      // run/resume follow the exit-code contract: a thrown error is
      // infrastructure (3), never a real failure (1).
      process.exit(argv[0] === 'run' || argv[0] === 'resume' ? EXIT_CODES.INFRA_OR_PAUSED : 1);
    });
}
