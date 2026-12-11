// `report`: the table of the latest batch in results/runs.jsonl.
import { loadRuns, type RunRecord } from './lib.ts';

export function batches(suite = 'regression'): { id: string; runs: RunRecord[] }[] {
  const by = new Map<string, RunRecord[]>();
  for (const r of loadRuns().filter((r) => r.suite === suite)) by.set(r.batchId, [...(by.get(r.batchId) ?? []), r]);
  return [...by.entries()].map(([id, runs]) => ({ id, runs })).sort((a, b) => a.id.localeCompare(b.id));
}

const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function latestTable(suite?: string): string {
  const bs = batches(suite ?? 'regression');
  if (!bs.length) return 'no runs yet';
  const cur = bs[bs.length - 1];
  return [
    `batch ${cur.id}`,
    ...cur.runs.map(
      (r) =>
        `${r.ok ? 'PASS' : 'FAIL'}  ${r.caseId.padEnd(14)} ${sec(r.durationMs).padStart(7)}  ${r.failureClass ?? ''}${
          !r.ok && r.contextPath ? `  context: ${r.contextPath}` : ''
        }`,
    ),
  ].join('\n');
}
