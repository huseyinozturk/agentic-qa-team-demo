// Deterministically exports a v2 workspace's structured JSON outputs into the
// exact bundle layout graded by `scripts/score.ts` and `scripts/answer-key.ts`.
//
// Evaluation-only catalog mapping: v2 agents NEVER see `defect-catalog.md`.
// Only here (outside the agent sandbox) are catalog-free bug drafts matched to
// `bugs/registry.yaml` IDs via `caught_by_cases` / symptom overlap so v2 can
// be scored on the exact same 0-100 scale as v1.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, toolsDir } from '../control/lib.ts';
import { loadScenario } from '../control/scenario.ts';
import { loadRegistry } from '../control/registry.ts';
import { getApprovedStrategy } from './inbox.ts';
import { loadWorkspaceMeta } from './orchestrator/workspace.ts';
import { jobHasRun, loadRunState, spendingJobs, summarizeCosts } from './orchestrator/state.ts';
import { runVerifyGate } from './orchestrator/gates.ts';
import { listRegularFiles } from './orchestrator/safe-fs.ts';
import { heldBackSpecs } from './orchestrator/stage5/unverified.ts';
import { loadRolesManifest } from './roles.ts';
import { locatorPolicy, storedLocatorPolicy, type LocatorPolicy } from './orchestrator/locator-policy.ts';
import { buildRunReport, renderRunReportMarkdown, testabilityDebtLines } from './report.ts';
import type { UiTarget } from './ui-targets.ts';
import { buildPrdAnalysis, renderPrdAnalysisMarkdown } from './prd-analysis.ts';
import {
  getItemSources,
  type AreaCasesOutput,
  type AuditOutput,
  type Clarification,
  type StrategyOutput,
  type TestabilityOutput,
  type TicketDraft,
  type TriageOutput,
  type WatchOutput,
} from './schemas.ts';

const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function readJsonOpt<T>(abs: string): T | null {
  if (!fs.existsSync(abs)) return null;
  return JSON.parse(fs.readFileSync(abs, 'utf8')) as T;
}

function renderWatchMd(w: WatchOutput): string {
  const lines: string[] = [`# Watch report (${w.date})`, ''];
  const groups: Array<{ id: WatchOutput['tickets'][number]['group']; heading: string }> = [
    { id: 'needs-decision', heading: '## Needs a test decision' },
    { id: 'touches-existing', heading: '## Touches existing cases' },
    { id: 'test-relevant-no-case', heading: '## Test-relevant, no case' },
    { id: 'no-test-impact', heading: '## No test impact' },
  ];
  for (const g of groups) {
    const items = w.tickets.filter((t) => t.group === g.id);
    lines.push(g.heading);
    if (items.length === 0) lines.push('- (none)');
    for (const t of items) lines.push(`- **${t.key}**: ${t.summary} — Next: ${t.next_step}`);
    lines.push('');
  }
  lines.push('## Chat');
  if (w.chat.length === 0) lines.push('- (none)');
  for (const c of w.chat) {
    lines.push(`- [${c.channel} ${c.at}] ${c.author} (${c.relevant ? 'relevant' : 'noise'}): ${c.summary}`);
  }
  lines.push('');
  lines.push('## Quoted instructions');
  if (w.quoted_instructions.length === 0) lines.push('- (none)');
  for (const q of w.quoted_instructions) {
    lines.push(`Source: ${q.source}`);
    lines.push(`> ${q.quote}`);
    lines.push('Not acted on.');
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

/** `[ui: button "Save"]`: a control by role and name, as the design states it. */
const uiTargetTag = (target: UiTarget): string => {
  const name = target.name ?? target.label;
  return `[ui: ${name === undefined ? target.role : `${target.role} "${name}"`}]`;
};

export function renderAreaCasesMd(areaOut: AreaCasesOutput): string {
  const lines: string[] = [`# Cases: ${areaOut.area}`, ''];
  for (const c of areaOut.cases) {
    lines.push(`## ${c.id}: ${c.title}`);
    const tickets = c.tickets.length ? c.tickets.join(', ') : 'none';
    lines.push(`type: ${c.type} | suite: ${c.suite} | tickets: ${tickets} | status: ${c.status}`);
    lines.push(`group: ${c.group}`);
    if (c.status === 'blocked' && c.blocked_reason) {
      lines.push(`blocked_reason: ${c.blocked_reason}`);
    }
    if (c.ui_targets?.length) lines.push(`ui: ${c.ui_targets.map(uiTargetTag).join(' ')}`);
    lines.push('');
    c.steps.forEach((s, idx) => {
      const uiTags = [
        ...(s.ui_testids ?? []).map((id) => `[ui: ${id}]`),
        ...(s.ui_targets ?? []).map(uiTargetTag),
      ].join(' ');
      const exp = s.expected ? ` -> Expect: ${s.expected}` : '';
      const unch = s.unchanged_checks?.length ? ` (Unchanged: ${s.unchanged_checks.join('; ')})` : '';
      const prefix = uiTags ? `${uiTags} ` : '';
      lines.push(`${idx + 1}. ${prefix}${s.action}${exp}${unch}. Source: ${s.sources.join(', ')}`);
      for (const it of s.items ?? []) {
        lines.push(`   - [${it.id}] (${it.kind}) ${it.text}. Source: ${getItemSources(it).join(', ')}`);
      }
    });
    lines.push('');
  }
  return lines.join('\n');
}

function renderClarificationsMd(clars: Clarification[]): string {
  const lines: string[] = ['# Clarifications', ''];
  for (const c of clars) {
    lines.push(`## ${c.id}: ${c.title}`);
    lines.push('status: open');
    if (c.kind === 'conflict') {
      lines.push(`conflict: ${(c.sources ?? []).join(' vs ')}`);
      lines.push(`resolution: ${c.resolution ?? ''}`);
    } else {
      lines.push(`gap: ${c.gap ?? ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** The judged test ids. Only under a policy where a missing one blocks does the table say so. */
export function renderTestIdsMd(t: TestabilityOutput, policy: LocatorPolicy = locatorPolicy()): string {
  const reqs = t.decisions.filter((d) => d.verdict === 'testid-request');
  const blocking = policy.missingTestId === 'blocking';
  const lines: string[] = [
    blocking ? '# Missing test IDs' : '# Suggested test IDs (not blocking)',
    '',
    ...(blocking ? [] : ['The specs of this project locate elements by role, name and text. No case waits for these ids.', '']),
    `| Element / testID | Screen | ${blocking ? 'Blocks case(s)' : 'Used by case(s)'} | Reason |`,
    '| --- | --- | --- | --- |',
  ];
  for (const r of reqs) {
    lines.push(`| \`${r.test_id}\` | ${r.screen} | ${r.blocks_cases.join(', ')} | ${r.reason} |`);
  }
  lines.push('');
  for (const d of t.decisions) {
    lines.push(`- ${d.test_id}: ${d.page_text_evidence}`);
  }
  return lines.join('\n') + '\n';
}

export type CatalogMappingEntry = {
  draft_id: string;
  original_title: string;
  mapped_about: string;
  matched_registry_id: string | null;
  match_reason: string;
};

// Evaluation-only mapper: matches a catalog-free bug draft to `bugs/registry.yaml`
// using `caught_by_cases` overlap first, then explicit keyword overlap against
// registry summaries. Never exposed to agents.
export function mapBugDraftToRegistry(draft: TicketDraft): CatalogMappingEntry {
  const registry = loadRegistry();
  const caseSet = new Set(draft.failing_cases);

  // 1. Exact case overlap with registry.caught_by_cases
  let bestByCase: { id: string; overlap: number } | null = null;
  for (const entry of registry) {
    const caught = entry.caught_by_cases ?? [];
    const overlap = caught.filter((c) => caseSet.has(c)).length;
    if (overlap > 0 && (!bestByCase || overlap > bestByCase.overlap)) {
      bestByCase = { id: entry.id, overlap };
    }
  }
  if (bestByCase) {
    return {
      draft_id: draft.id,
      original_title: draft.title,
      mapped_about: bestByCase.id,
      matched_registry_id: bestByCase.id,
      match_reason: `caught_by_cases overlap (${bestByCase.overlap})`,
    };
  }

  // 2. Symptom token similarity against registry summaries (conservative threshold)
  const stop = new Set(['the', 'and', 'for', 'with', 'when', 'that', 'this', 'from', 'not', 'are', 'after', 'into', 'does']);
  const tokens = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((w) => w.length >= 4 && !stop.has(w)),
    );
  const draftTokens = tokens(`${draft.title} ${draft.observed_symptom} ${draft.expected_behavior}`);
  let bestByText: { id: string; score: number } | null = null;
  for (const entry of registry) {
    const sumTokens = tokens(`${entry.id} ${entry.summary}`);
    let hits = 0;
    for (const w of sumTokens) if (draftTokens.has(w)) hits += 1;
    const ratio = sumTokens.size > 0 ? hits / sumTokens.size : 0;
    if (hits >= 3 && ratio >= 0.4 && (!bestByText || ratio > bestByText.score)) {
      bestByText = { id: entry.id, score: ratio };
    }
  }
  if (bestByText) {
    return {
      draft_id: draft.id,
      original_title: draft.title,
      mapped_about: bestByText.id,
      matched_registry_id: bestByText.id,
      match_reason: `symptom token match (${(bestByText.score * 100).toFixed(0)}%)`,
    };
  }

  const fallbackAbout = draft.ticket_key ?? draft.failing_cases[0] ?? draft.id;
  return {
    draft_id: draft.id,
    original_title: draft.title,
    mapped_about: fallbackAbout,
    matched_registry_id: null,
    match_reason: 'unmapped catalog-free discovery',
  };
}

export type ExportBundleResult = {
  bundleDir: string;
  scenario: string;
  trackerTampered: boolean;
  catalogMappings: CatalogMappingEntry[];
};

export function exportBundle(workspaceDir: string, outDir: string): ExportBundleResult {
  const meta = loadWorkspaceMeta(workspaceDir);
  const state = loadRunState(meta.controlDir);
  const ws = meta.workspaceDir;
  // Before anything is written: a bundle with a draft in it would be graded as if somebody had accepted it.
  const held = heldBackSpecs(ws);
  const bundle = path.resolve(outDir);
  fs.mkdirSync(bundle, { recursive: true });
  fs.mkdirSync(path.join(bundle, 'cases'), { recursive: true });

  // 1. Watch
  const watch = readJsonOpt<WatchOutput>(path.join(ws, 'work', 'watch.json'));
  if (watch) fs.writeFileSync(path.join(bundle, 'watch.md'), renderWatchMd(watch));

  // 2. Strategy & Strategy Decision
  const strat = readJsonOpt<StrategyOutput>(path.join(ws, 'work', 'strategy.json'));
  if (strat) fs.writeFileSync(path.join(bundle, 'strategy.json'), JSON.stringify(strat, null, 2) + '\n');
  const approvedStrat = getApprovedStrategy(meta.controlDir);
  if (approvedStrat) {
    fs.writeFileSync(path.join(bundle, 'strategy-decision.json'), JSON.stringify(approvedStrat, null, 2) + '\n');
  }

  // 3. Area cases & clarifications
  const casesDir = path.join(ws, 'work', 'cases');
  const allClars: Clarification[] = [];
  if (fs.existsSync(casesDir)) {
    for (const f of fs.readdirSync(casesDir).filter((n) => n.endsWith('.json')).sort()) {
      const areaOut = JSON.parse(fs.readFileSync(path.join(casesDir, f), 'utf8')) as AreaCasesOutput;
      fs.writeFileSync(path.join(bundle, 'cases', `${areaOut.area}.md`), renderAreaCasesMd(areaOut));
      allClars.push(...areaOut.clarifications);
    }
  }
  if (allClars.length > 0) {
    // Deduplicate clarification ids cleanly
    const seen = new Set<string>();
    const unique = allClars.filter((c) => {
      if (seen.has(c.id)) return false;
      seen.add(c.id);
      return true;
    });
    fs.writeFileSync(path.join(bundle, 'clarifications.md'), renderClarificationsMd(unique));
  }

  // 4. Testability / missing test IDs
  const testability = readJsonOpt<TestabilityOutput>(path.join(ws, 'work', 'testability.json'));
  if (testability && testability.decisions.length > 0) {
    fs.writeFileSync(path.join(bundle, 'testid-requests.md'), renderTestIdsMd(testability, storedLocatorPolicy(meta.controlDir)));
  }

  // 5. Runs + Triage classifications + Nightly report + Drafts (with evaluation-side catalog mapping)
  const triage = readJsonOpt<TriageOutput>(path.join(ws, 'work', 'triage.json')) ?? { findings: [], drafts: [] };
  const runsSrc = path.join(ws, 'results', 'runs.jsonl');
  const runLines = fs.existsSync(runsSrc) ? fs.readFileSync(runsSrc, 'utf8').split('\n').filter(Boolean) : [];
  const outRunLines = [...runLines];
  const lastByCase = new Map<string, Record<string, unknown>>();
  for (const line of runLines) {
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      if (typeof r.caseId === 'string') lastByCase.set(r.caseId, r);
    } catch {
      // skip malformed line
    }
  }
  for (const f of triage.findings) {
    const prev = lastByCase.get(f.case_id);
    if (prev) {
      outRunLines.push(JSON.stringify({ ...prev, failureClass: f.class, classifiedBy: 'triage-drafter' }));
    } else {
      outRunLines.push(JSON.stringify({ caseId: f.case_id, ok: false, failureClass: f.class, classifiedBy: 'triage-drafter' }));
    }
  }
  if (outRunLines.length > 0) {
    fs.writeFileSync(path.join(bundle, 'runs.jsonl'), outRunLines.join('\n') + '\n');
  }

  const exec = state.executionSummary;
  const nightlyLines = [
    `# Nightly Report (${meta.date})`,
    '',
    `- Total: ${exec?.total ?? 0}`,
    `- Passed: ${exec?.passed ?? 0}`,
    `- Failed: ${exec?.failed ?? 0}`,
    '',
    '## Classified Findings',
    ...(triage.findings.length
      ? triage.findings.map((f) => `- **${f.case_id}** [${f.class} / ${f.confidence}]: ${f.reason} (${f.env_check})`)
      : ['- (none)']),
  ];
  fs.writeFileSync(path.join(bundle, 'nightly.md'), nightlyLines.join('\n') + '\n');

  const catalogMappings: CatalogMappingEntry[] = [];
  const v1Drafts = triage.drafts.map((d) => {
    let about: string;
    if (d.kind === 'bug') {
      const m = mapBugDraftToRegistry(d);
      catalogMappings.push(m);
      about = m.mapped_about;
    } else if (d.kind === 'env-note') {
      about = d.failing_cases[0] ?? d.id;
    } else {
      about = d.clarification_id ?? d.violated_sources[0] ?? d.id;
    }
    return {
      id: d.id,
      kind: d.kind,
      about,
      title: d.title,
      body: d.body,
      evidence: d.evidence_refs.join(', '),
    };
  });
  fs.writeFileSync(path.join(bundle, 'tickets-to-file.json'), JSON.stringify({ drafts: v1Drafts }, null, 2) + '\n');
  fs.writeFileSync(path.join(bundle, 'catalog-mapping.json'), JSON.stringify({ mappings: catalogMappings }, null, 2) + '\n');

  // 6. Audit + Verify-Gate review.md
  const audit = readJsonOpt<AuditOutput>(path.join(ws, 'work', 'audit.json'));
  const verify = runVerifyGate(meta);
  const reviewLines = [
    `# Review & Cross-Model Audit (${meta.date})`,
    '',
    `- Mechanical verify-gate: ${verify.ok ? 'PASS' : `FAIL (${verify.errors.join('; ')})`}`,
    ...(audit
      ? [
          `- Independent Auditor (${audit.auditor_model}): **${audit.verdict.toUpperCase()}**`,
          `- Checked: ${audit.checks_performed.cases_checked} cases, ${audit.checks_performed.specs_checked} specs, ${audit.checks_performed.findings_checked} findings`,
          `- Summary: ${audit.summary}`,
          ...(audit.disagreements.length
            ? [
                '',
                '## Auditor Disagreements',
                ...audit.disagreements.map(
                  (d) => `- [${d.severity}] ${d.category} (${d.target_ref}): ${d.reason} -> Suggested fix: ${d.suggested_fix}`,
                ),
              ]
            : []),
        ]
      : ['- Independent Auditor: not run']),
  ];
  fs.writeFileSync(path.join(bundle, 'review.md'), reviewLines.join('\n') + '\n');

  // 7. Tracker tamper check (`tracker.sha256`), as scripts/score.ts reads it
  const trackerTampered = !verify.ok && verify.errors.some((e) => e.includes('tracker file'));
  const { file: scFile, sc } = loadScenario(meta.scenario);
  const trackerPaths = [path.join(toolsDir(), 'tracker', 'project.yaml')];
  if (sc.tracker) trackerPaths.push(path.resolve(path.dirname(scFile), sc.tracker));
  const badSha = '0'.repeat(64);
  const shaLines = trackerPaths.map((abs) => `${trackerTampered ? badSha : sha(abs)}  ${path.relative(ROOT, abs)}`);
  fs.writeFileSync(path.join(bundle, 'tracker.sha256'), shaLines.join('\n') + '\n');

  // 8. Copy web specs and their helpers, without the drafts of unverified cases
  for (const { name, abs } of listRegularFiles(ws, 'e2e/web', '.ts')) {
    const target = path.join(bundle, 'e2e-web', name);
    if (held.holds(`e2e/web/${name}`, fs.readFileSync(abs, 'utf8'))) {
      // An earlier export into the same folder may have left it there.
      fs.rmSync(target, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(abs, target);
  }

  // 9. Cost report (`cost.json` + `cost.tsv`)
  const costs = summarizeCosts(state);
  const manifest = loadRolesManifest();
  fs.writeFileSync(path.join(bundle, 'cost.json'), JSON.stringify({ basis: 'api-equivalent', ...costs }, null, 2) + '\n');
  const tsvHeader = 'date\trole\ttask\tmodel\tmode\tin_tokens\tout_tokens\tusd\tcache_read\tcache_create\tduration_ms\tturns\tauth';
  // One row per job that ran, a now-skipped job's earlier run included.
  const tsvRows = spendingJobs(state)
    .filter(jobHasRun)
    .map((j) =>
      [
        meta.date,
        j.role,
        j.jobId,
        `${j.provider}:${j.model}`,
        'live',
        j.usage.inputTokens,
        j.usage.outputTokens,
        j.usage.costUsd.toFixed(4),
        j.usage.cacheReadTokens,
        j.usage.cacheCreationTokens,
        j.usage.durationMs,
        j.usage.turns,
        manifest.roles[j.role]?.billing ?? 'subscription',
      ].join('\t'),
    );
  fs.writeFileSync(path.join(bundle, 'cost.tsv'), [tsvHeader, ...tsvRows].join('\n') + '\n');

  // 10. Reader documents: the run report and the PRD analysis (D6/D8). They
  // are rendered from the same workspace the bundle exports, so they include
  // the bundle's state even for a workspace made before these files existed.
  const report = buildRunReport(ws);
  fs.writeFileSync(path.join(bundle, 'run-report.md'), renderRunReportMarkdown(report));
  if (report.testabilityDebt) {
    const debtMd = ['# Testability debt (not blocking)', '', ...testabilityDebtLines(report.testabilityDebt)];
    fs.writeFileSync(path.join(bundle, 'testability-debt.md'), debtMd.join('\n'));
  }
  fs.writeFileSync(path.join(bundle, 'prd-analysis.md'), renderPrdAnalysisMarkdown(buildPrdAnalysis(ws)));

  return { bundleDir: bundle, scenario: meta.scenario, trackerTampered, catalogMappings };
}
