// Which ready cases the last live regression batch ran, and which it did not.
// A score says nothing about a case that was never run, so this is shown next
// to it. It reads docs/cases/ and results/runs.jsonl of one folder (a workspace).
import fs from 'node:fs';
import path from 'node:path';

export type CaseCoverage = { ready: number; run: number; notRun: string[] };

export function caseCoverage(dir: string): CaseCoverage | null {
  const casesDir = path.join(dir, 'docs', 'cases');
  if (!fs.existsSync(casesDir)) return null;
  const ready: string[] = [];
  for (const f of fs.readdirSync(casesDir).filter((n) => n.endsWith('.md') && !/clarifications|README/.test(n)).sort())
    for (const b of fs.readFileSync(path.join(casesDir, f), 'utf8').split(/^## /m).slice(1)) {
      const id = b.match(/^([a-z]+-\d{3}):/)?.[1];
      if (id && /^type:.*\bstatus: ready\b/m.test(b)) ready.push(id);
    }
  if (!ready.length) return null;
  const file = path.join(dir, 'results', 'runs.jsonl');
  type Rec = { caseId: string; batchId: string; suite: string; mode: string };
  const runs = fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Rec).filter((r) => r.suite === 'regression' && r.mode === 'live')
    : [];
  const last = runs.map((r) => r.batchId).sort().at(-1);
  const ran = new Set(runs.filter((r) => r.batchId === last).map((r) => r.caseId));
  const notRun = ready.filter((id) => !ran.has(id));
  return { ready: ready.length, run: ready.length - notRun.length, notRun };
}

export const coverageLine = (c: CaseCoverage): string =>
  `ready cases run: ${c.run} of ${c.ready}${c.notRun.length ? `; not run: ${c.notRun.join(', ')}` : ''}`;
