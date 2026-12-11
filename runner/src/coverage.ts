// Which cases the last live regression batch ran, and which it did not.
// A score says nothing about a case that was never run, so this is shown next
// to it. It reads results/runs.jsonl of one folder (a workspace).
import fs from 'node:fs';
import path from 'node:path';

/** The cases of the last live regression batch: case id -> every record passed. */
export function lastLiveRun(dir: string): Map<string, boolean> {
  const file = path.join(dir, 'results', 'runs.jsonl');
  type Rec = { caseId: string; batchId: string; suite: string; mode: string; ok: boolean };
  const runs = fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Rec).filter((r) => r.suite === 'regression' && r.mode === 'live')
    : [];
  const last = runs.map((r) => r.batchId).sort().at(-1);
  const out = new Map<string, boolean>();
  for (const r of runs) if (r.batchId === last) out.set(r.caseId, (out.get(r.caseId) ?? true) && r.ok);
  return out;
}
