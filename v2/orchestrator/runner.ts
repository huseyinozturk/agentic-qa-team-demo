// Deterministic test suite execution & per-failure Evidence Packet builder.
// Replaces the v1 Runner LLM's execution duties with zero-token code.
// When zero failures occur, the Triage agent never wakes up ($0).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../../control/lib.ts';
import type { TestCase } from '../schemas.ts';
import type { StatementEntry } from './workspace.ts';

export type RunRecord = {
  runId?: string;
  batchId?: string;
  caseId: string;
  ok: boolean;
  error?: string | null;
  logPath?: string | null;
  contextPath?: string | null;
  pageText?: string | null;
  failureClass?: string | null;
  integrationModes?: Record<string, string>;
  durationMs?: number;
  mode?: string;
};

export type EvidencePacket = {
  case_id: string;
  run_record: RunRecord;
  environment: unknown;
  case_definition: TestCase | null;
  cited_sources: Array<{ id: string; text: string }>;
  log_tail: string | null;
  error_context: string | null;
};

export type SuiteExecutionResult = {
  total: number;
  passed: number;
  failed: number;
  failingCases: string[];
  evidencePackets: Record<string, string>; // caseId -> workspace-relative path
  records: RunRecord[];
};

export type SuiteExecutor = (workspaceDir: string) => Promise<RunRecord[]>;

// Default live web suite executor using the workspace's copied runner CLI,
// linking node_modules temporarily and cleaning up in finally.
export async function executeLiveWebSuite(workspaceDir: string): Promise<RunRecord[]> {
  const nmLink = path.join(workspaceDir, 'node_modules');
  const createdLink = !fs.existsSync(nmLink);
  if (createdLink) fs.symlinkSync(path.join(ROOT, 'node_modules'), nmLink);
  try {
    const r = spawnSync('node', ['runner/src/cli.ts', 'run', '--surface', 'web', '--suite', 'regression', '--mode', 'live'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      timeout: 900_000,
    });
    const runsFile = path.join(workspaceDir, 'results', 'runs.jsonl');
    if (!fs.existsSync(runsFile)) {
      throw new Error(`live runner produced no runs.jsonl (exit ${r.status}): ${(r.stderr || r.stdout).slice(-400)}`);
    }
    return readLatestBatchRecords(runsFile);
  } finally {
    if (createdLink && fs.existsSync(nmLink) && fs.lstatSync(nmLink).isSymbolicLink()) {
      fs.unlinkSync(nmLink);
    }
  }
}

export function readLatestBatchRecords(runsFile: string): RunRecord[] {
  if (!fs.existsSync(runsFile)) return [];
  const all = fs
    .readFileSync(runsFile, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunRecord);
  if (all.length === 0) return [];
  const lastBatch = all[all.length - 1].batchId;
  if (!lastBatch) return all;
  return all.filter((r) => r.batchId === lastBatch);
}

// Builds self-contained evidence packets for every failing case so the Triage
// agent never wastes tokens hunting through logs or folders.
export function buildEvidencePackets(
  workspaceDir: string,
  records: RunRecord[],
  allCases: TestCase[],
  inventory: StatementEntry[],
): SuiteExecutionResult {
  const byCase = new Map(allCases.map((c) => [c.id, c]));
  const byStmt = new Map(inventory.map((s) => [s.id, s.text]));
  const envFile = path.join(workspaceDir, 'inputs', 'environment.json');
  const environment = fs.existsSync(envFile) ? JSON.parse(fs.readFileSync(envFile, 'utf8')) : null;

  const failing = records.filter((r) => !r.ok);
  const evidencePackets: Record<string, string> = {};
  const evDir = path.join(workspaceDir, 'work', 'evidence');
  fs.mkdirSync(evDir, { recursive: true });

  for (const rec of failing) {
    const c = byCase.get(rec.caseId) ?? null;
    const citedIds = new Set<string>();
    if (c) {
      for (const s of c.steps) {
        for (const src of s.sources) citedIds.add(src);
      }
    }
    const cited_sources = [...citedIds].map((id) => ({
      id,
      text: byStmt.get(id) ?? '(source text not in statement inventory)',
    }));

    let log_tail: string | null = null;
    if (rec.logPath) {
      const absLog = path.isAbsolute(rec.logPath) ? rec.logPath : path.join(workspaceDir, rec.logPath);
      if (fs.existsSync(absLog)) {
        const lines = fs.readFileSync(absLog, 'utf8').split('\n');
        log_tail = lines.slice(-60).join('\n');
      }
    }
    let error_context: string | null = null;
    if (rec.contextPath) {
      const absCtx = path.isAbsolute(rec.contextPath) ? rec.contextPath : path.join(workspaceDir, rec.contextPath);
      if (fs.existsSync(absCtx)) {
        error_context = fs.readFileSync(absCtx, 'utf8').slice(0, 4000);
      }
    }

    const packet: EvidencePacket = {
      case_id: rec.caseId,
      run_record: rec,
      environment,
      case_definition: c,
      cited_sources,
      log_tail,
      error_context,
    };
    const rel = path.join('work', 'evidence', `${rec.caseId}.json`);
    fs.writeFileSync(path.join(workspaceDir, rel), JSON.stringify(packet, null, 2) + '\n');
    evidencePackets[rec.caseId] = rel;
  }

  return {
    total: records.length,
    passed: records.length - failing.length,
    failed: failing.length,
    failingCases: failing.map((r) => r.caseId),
    evidencePackets,
    records,
  };
}
