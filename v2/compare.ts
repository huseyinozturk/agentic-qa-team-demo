// Side-by-side v1 vs v2 benchmark comparison generator.
// Reads a v1 scorecard + cost report and a v2 scorecard + cost + audit report,
// and emits both JSON and Markdown comparison tables.
import fs from 'node:fs';
import path from 'node:path';

export type ScorecardLike = {
  scenario?: string;
  score?: number;
  verdict?: string;
  checks?: Record<string, { applicable?: boolean; got?: number; of?: number; ratio?: number }>;
  coverage?: { ready?: number; run?: number };
};

export type CostLike = {
  totalUsd?: number;
  total_usd?: number;
  totalDurationMs?: number;
  totalTurns?: number;
  byRole?: Record<string, { models?: string[]; providers?: string[]; costUsd?: number }>;
};

export type AuditLike = {
  auditor_model?: string;
  verdict?: string;
  disagreements?: Array<{ severity: string; category: string; target_ref: string }>;
};

export type ArmSnapshot = {
  label: string;
  scenario: string;
  score: number | null;
  verdict: string;
  checks: Record<string, string>;
  readyCases: number | null;
  runCases: number | null;
  totalUsd: number | null;
  totalDurationSec: number | null;
  totalTurns: number | null;
  models: string[];
  auditSummary: string;
};

function readJsonOpt<T>(p: string): T | null {
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
}

function findScorecard(dirOrFile: string): ScorecardLike | null {
  const abs = path.resolve(dirOrFile);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return readJsonOpt<ScorecardLike>(abs);
  for (const name of ['scorecard.json', 'score.json']) {
    const p = path.join(abs, name);
    if (fs.existsSync(p)) return readJsonOpt<ScorecardLike>(p);
  }
  return null;
}

export function loadArmSnapshot(label: string, dirOrFile: string): ArmSnapshot {
  const abs = path.resolve(dirOrFile);
  const dir = fs.existsSync(abs) && fs.statSync(abs).isFile() ? path.dirname(abs) : abs;
  const sc = findScorecard(abs);
  const cost = readJsonOpt<CostLike>(path.join(dir, 'cost.json'));
  const audit = readJsonOpt<AuditLike>(path.join(dir, 'work', 'audit.json')) ?? readJsonOpt<AuditLike>(path.join(dir, 'audit.json'));

  const checks: Record<string, string> = {};
  for (const [k, v] of Object.entries(sc?.checks ?? {})) {
    if (v && v.applicable === false) checks[k] = '-';
    else if (typeof v?.got === 'number' && typeof v?.of === 'number') checks[k] = `${v.got}/${v.of}`;
    else if (typeof v?.ratio === 'number') checks[k] = `${Math.round(v.ratio * 100)}%`;
  }

  const models = new Set<string>();
  for (const r of Object.values(cost?.byRole ?? {})) {
    for (const m of r.models ?? []) models.add(m);
  }

  const totalUsd = cost?.totalUsd ?? cost?.total_usd ?? null;
  const totalDurationSec = typeof cost?.totalDurationMs === 'number' ? Number((cost.totalDurationMs / 1000).toFixed(1)) : null;

  return {
    label,
    scenario: sc?.scenario ?? 'unknown',
    score: typeof sc?.score === 'number' ? sc.score : null,
    verdict: sc?.verdict ?? 'unknown',
    checks,
    readyCases: sc?.coverage?.ready ?? null,
    runCases: sc?.coverage?.run ?? null,
    totalUsd,
    totalDurationSec,
    totalTurns: cost?.totalTurns ?? null,
    models: [...models].sort(),
    auditSummary: audit
      ? `${audit.auditor_model ?? 'auditor'}: ${audit.verdict} (${audit.disagreements?.length ?? 0} flags)`
      : 'n/a',
  };
}

export function renderComparisonMarkdown(v1: ArmSnapshot, v2: ArmSnapshot): string {
  const fmt = (x: unknown) => (x === null || x === undefined ? '-' : String(x));
  const cov = (a: ArmSnapshot) => (a.readyCases !== null && a.runCases !== null ? `${a.runCases}/${a.readyCases}` : '-');
  const usd = (a: ArmSnapshot) => (a.totalUsd !== null ? `$${a.totalUsd.toFixed(2)}` : '-');
  const sec = (a: ArmSnapshot) => (a.totalDurationSec !== null ? `${a.totalDurationSec}s` : '-');

  const lines = [
    `# Benchmark Comparison: ${v1.label} vs ${v2.label}`,
    '',
    `Scenario: \`${v2.scenario !== 'unknown' ? v2.scenario : v1.scenario}\``,
    '',
    '| Metric | ' + v1.label + ' | ' + v2.label + ' |',
    '| --- | --- | --- |',
    `| Score | ${fmt(v1.score)} (${v1.verdict}) | ${fmt(v2.score)} (${v2.verdict}) |`,
    `| Ready cases run | ${cov(v1)} | ${cov(v2)} |`,
    `| API-equivalent USD | ${usd(v1)} | ${usd(v2)} |`,
    `| Agent duration | ${sec(v1)} | ${sec(v2)} |`,
    `| Total turns | ${fmt(v1.totalTurns)} | ${fmt(v2.totalTurns)} |`,
    `| Cross-model audit | ${v1.auditSummary} | ${v2.auditSummary} |`,
    `| Models used | ${v1.models.join(', ') || '-'} | ${v2.models.join(', ') || '-'} |`,
  ];

  const allCheckKeys = [...new Set([...Object.keys(v1.checks), ...Object.keys(v2.checks)])].sort();
  if (allCheckKeys.length > 0) {
    lines.push('', '## Scorer Checks', '', `| Check | ${v1.label} | ${v2.label} |`, '| --- | --- | --- |');
    for (const k of allCheckKeys) {
      lines.push(`| ${k} | ${v1.checks[k] ?? '-'} | ${v2.checks[k] ?? '-'} |`);
    }
  }

  return lines.join('\n') + '\n';
}
