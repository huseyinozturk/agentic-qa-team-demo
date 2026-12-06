// Command-line entry point for the v2 agentic QA orchestrator.
//
// Usage:
//   node v2/cli.ts init --scenario <name> --workspace <dir>
//   node v2/cli.ts run --workspace <dir> [--concurrency N] [budget flags] [--auto-accept-strategy] [--allow-fallback]
//   node v2/cli.ts resume --workspace <dir> [--concurrency N] [budget flags] [--auto-accept-strategy] [--allow-fallback]
//   node v2/cli.ts status --workspace <dir> [--json]
//   node v2/cli.ts inbox --workspace <dir> [--json]
//   node v2/cli.ts decide --workspace <dir> --id <id> --status approved|rejected|edited [--by human:owner] [--rationale "..."] [--file edited.json]
//   node v2/cli.ts export --workspace <dir> --out <bundle-dir>
//   node v2/cli.ts score --workspace <dir> [--out <bundle-dir>]
//   node v2/cli.ts compare --v1 <dir-or-scorecard> --v2 <dir-or-scorecard> [--out <file.md>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../control/lib.ts';
import { createDefaultAdapters } from './adapters/index.ts';
import { initWorkspace, loadWorkspaceMeta, controlDirFor } from './orchestrator/workspace.ts';
import { loadRunState, summarizeCosts } from './orchestrator/state.ts';
import { runPipeline } from './orchestrator/engine.ts';
import { loadRolesManifest } from './roles.ts';
import type { BudgetOverride } from './roles.ts';
import { decideItem, loadInbox, renderInboxMarkdown } from './inbox.ts';
import { exportBundle } from './export-bundle.ts';
import { loadArmSnapshot, renderComparisonMarkdown } from './compare.ts';

function parseFlags(args: string[], command: string) {
  const stringFlags = new Set([
    'scenario',
    'workspace',
    'concurrency',
    'run-usd-cap',
    'role-token-cap',
    'job-turn-cap',
    'role-usd-cap',
    'id',
    'status',
    'by',
    'rationale',
    'file',
    'out',
    'v1',
    'v2',
  ]);
  const allowedByCommand: Record<string, string[]> = {
    init: ['scenario', 'workspace', 'help'],
    run: [
      'workspace',
      'concurrency',
      'run-usd-cap',
      'role-token-cap',
      'job-turn-cap',
      'role-usd-cap',
      'auto-accept-strategy',
      'allow-fallback',
      'help',
    ],
    resume: [
      'workspace',
      'concurrency',
      'run-usd-cap',
      'role-token-cap',
      'job-turn-cap',
      'role-usd-cap',
      'auto-accept-strategy',
      'allow-fallback',
      'help',
    ],
    status: ['workspace', 'json', 'help'],
    inbox: ['workspace', 'json', 'help'],
    decide: ['workspace', 'id', 'status', 'by', 'rationale', 'file', 'help'],
    export: ['workspace', 'out', 'help'],
    score: ['workspace', 'out', 'help'],
    compare: ['v1', 'v2', 'out', 'help'],
  };
  const allowed = allowedByCommand[command] ?? ['help'];
  const options = Object.fromEntries(
    allowed.map((name) => [
      name,
      {
        type: stringFlags.has(name) ? 'string' : 'boolean',
        ...(name === 'role-usd-cap' ? { multiple: true } : {}),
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

function usage(): void {
  console.error(
    [
      'usage: node v2/cli.ts <command> [options]',
      '  init    --scenario <name> --workspace <dir>',
      '  run     --workspace <dir> [--concurrency N] [--run-usd-cap N] [--role-token-cap N] [--job-turn-cap N] [--role-usd-cap role=N ...] [--auto-accept-strategy] [--allow-fallback]',
      '  resume  --workspace <dir> [--concurrency N] [--run-usd-cap N] [--role-token-cap N] [--job-turn-cap N] [--role-usd-cap role=N ...] [--auto-accept-strategy] [--allow-fallback]',
      '  status  --workspace <dir> [--json]',
      '  inbox   --workspace <dir> [--json]',
      '  decide  --workspace <dir> --id <id> --status approved|rejected|edited [--by human:owner] [--rationale "..."] [--file edited.json]',
      '  export  --workspace <dir> --out <bundle-dir>',
      '  score   --workspace <dir> [--out <bundle-dir>]',
      '  compare --v1 <dir-or-scorecard> --v2 <dir-or-scorecard> [--out <file.md>]',
    ].join('\n'),
  );
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === '--help' || cmd === '-h') {
    usage();
    return 0;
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

  if (cmd === 'run' || cmd === 'resume') {
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return 2;
    }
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
    const adapters = createDefaultAdapters();
    const out = await runPipeline({
      workspaceDir: ws,
      adapters,
      concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? concurrency : 2,
      autoAcceptStrategy: f.has('auto-accept-strategy'),
      allowFallback: f.has('allow-fallback'),
      budgetOverride: Object.keys(budgetOverride).length > 0 ? budgetOverride : undefined,
    });
    console.log(`v2 ${cmd}: status=${out.status} stage=${out.stage}`);
    if (out.status === 'paused_budget') {
      console.log(
        'paused for budget; raise caps in <controlDir>/budget.json or with --run-usd-cap, --role-token-cap, --job-turn-cap, or --role-usd-cap before resuming (no roles.yaml edit needed)',
      );
    }
    console.log(`message: ${out.message}`);
    if (out.pendingExternalJobs?.length) {
      console.log(`pending external jobs: ${out.pendingExternalJobs.join(', ')}`);
    }
    return out.status === 'failed' ? 1 : 0;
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
    const apiCappedUsd = Object.values(state.jobs)
      .filter((job) => job.status !== 'skipped' && manifest.roles[job.role]?.billing === 'api-capped')
      .reduce((total, job) => total + job.usage.costUsd, 0);
    if (f.has('json')) {
      console.log(JSON.stringify({ meta, state, costs, apiCappedUsd: Number(apiCappedUsd.toFixed(4)) }, null, 2));
      return 0;
    }
    console.log(`scenario: ${meta.scenario} | clock: ${meta.clock} | stage: ${state.stage}`);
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
    const updated = decideItem(controlDirFor(ws), id, status, by, rationale, edited);
    console.log(`decided ${updated.id}: ${updated.status} by ${updated.decided_by}`);
    return 0;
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

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`v2 error: ${(err as Error).message}`);
      process.exit(1);
    });
}
