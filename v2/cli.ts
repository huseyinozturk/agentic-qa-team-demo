// Command-line entry point for the v2 agentic QA orchestrator.
//
// Usage:
//   node v2/cli.ts init --scenario <name> --workspace <dir>
//   node v2/cli.ts run --workspace <dir> [--concurrency N] [--auto-accept-strategy] [--allow-fallback] [--bridge-all]
//   node v2/cli.ts resume --workspace <dir> [--concurrency N] [--auto-accept-strategy] [--allow-fallback] [--bridge-all]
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
import { fileURLToPath } from 'node:url';
import { ROOT } from '../control/lib.ts';
import { createDefaultAdapters } from './adapters/index.ts';
import { initWorkspace, loadWorkspaceMeta, controlDirFor } from './orchestrator/workspace.ts';
import { loadRunState, summarizeCosts } from './orchestrator/state.ts';
import { runPipeline } from './orchestrator/engine.ts';
import { decideItem, loadInbox, renderInboxMarkdown } from './inbox.ts';
import { exportBundle } from './export-bundle.ts';
import { loadArmSnapshot, renderComparisonMarkdown } from './compare.ts';

function parseFlags(args: string[]) {
  const get = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const has = (name: string): boolean => args.includes(`--${name}`);
  return { get, has };
}

function usage(): void {
  console.error(
    [
      'usage: node v2/cli.ts <command> [options]',
      '  init    --scenario <name> --workspace <dir>',
      '  run     --workspace <dir> [--concurrency N] [--auto-accept-strategy] [--allow-fallback] [--bridge-all]',
      '  resume  --workspace <dir> [--concurrency N] [--auto-accept-strategy] [--allow-fallback] [--bridge-all]',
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
  const f = parseFlags(rest);

  if (!cmd || cmd === '--help' || cmd === '-h' || f.has('help')) {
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
    const adapters = createDefaultAdapters({ bridgeAll: f.has('bridge-all') });
    const out = await runPipeline({
      workspaceDir: ws,
      adapters,
      concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? concurrency : 2,
      autoAcceptStrategy: f.has('auto-accept-strategy'),
      allowFallback: f.has('allow-fallback'),
    });
    console.log(`v2 ${cmd}: status=${out.status} stage=${out.stage}`);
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
    if (f.has('json')) {
      console.log(JSON.stringify({ meta, state, costs }, null, 2));
      return 0;
    }
    console.log(`scenario: ${meta.scenario} | clock: ${meta.clock} | stage: ${state.stage}`);
    if (state.pausedReason) console.log(`paused: ${state.pausedReason}`);
    for (const j of Object.values(state.jobs)) {
      console.log(`  - ${j.jobId.padEnd(24)} ${j.status.padEnd(18)} ${j.provider}:${j.model} attempts=${j.attempts} $${j.usage.costUsd.toFixed(3)}`);
    }
    console.log(`total: $${costs.totalUsd.toFixed(4)} (api-equivalent), ${costs.totalTurns} turns`);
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
