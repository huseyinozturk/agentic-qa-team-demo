// PRD traceability analysis (Day 12): the readable chain from a requirement
// to an assertion, for a product owner or QA lead. Every value comes from
// orchestrator-owned inputs and work files; a partial workspace renders a
// smaller analysis instead of failing.
import fs from 'node:fs';
import path from 'node:path';
import {
  getItemSources,
  getPrimaryItemSource,
  type AreaCasesOutput,
  type CaseCheckItem,
  type StatementPart,
  type TestCase,
  type TestabilityOutput,
} from './schemas.ts';
import { isDeferredPart } from './schemas-v3.ts';
import { controlDirFor, type StatementEntry } from './orchestrator/workspace.ts';
import { markdownCell as cell, readMappingRows, type SpecMappingRow } from './orchestrator/mapping.ts';
import type { RunState } from './orchestrator/state.ts';
import { blockedOnlyLines, blockedOnlyRulesOf, latestCaseOutcomes, onboardingCountRows, onboardingSummary, type RunReportOnboarding } from './report.ts';
import type { BlockedOnlyRule } from './orchestrator/warning-routing.ts';
import { loadEffectiveProfile, type TargetProfile } from './profile.ts';
import { checkAreaDesignObligations } from './orchestrator/design-obligations.ts';
import { skillVersionHash } from './skills/test-case-design/render.ts';
import { locatorPolicy } from './orchestrator/locator-policy.ts';
import { readTestabilityDebt } from './orchestrator/testability-debt.ts';
import {
  listRegularFiles,
  readJsonFile,
  writeRegularFile,
  plainObjects,
} from './orchestrator/safe-fs.ts';

export type PrdLastResult = 'passed' | 'failed' | 'blocked' | 'not run';

export type PrdAnalysisPart = {
  part_id: string;
  kind: StatementPart['kind'];
  text: string;
  reason: string | null;
  clarification_id: string | null;
  rule_ids: string[];
  area: string;
};

export type PrdAnalysisRule = {
  rule_id: string;
  description: string;
  area: string;
  source: string;
  condition: string;
  expected: string;
  /** Set when only blocked cases cover the rule: it counts as covered, and no test checks it. */
  untested?: 'blocked-only';
};

export type PrdAnalysisAssertion = {
  file: string;
  line: number;
  code: string;
  helper_assertions: string[];
};

export type PrdAnalysisItem = {
  item_id: string;
  kind: CaseCheckItem['kind'];
  text: string;
  source: string;
  expected_value: string | number | boolean | null;
  expected_kind: CaseCheckItem['expected_kind'] | null;
  derived_from: string | null;
  case_id: string;
  step: number;
  assertion_file: string | null;
  assertion_line: number | null;
  assertions: PrdAnalysisAssertion[];
  ast_flags: string[];
  last_result: PrdLastResult;
  reproducibility: string | null;
};

export type PrdAnalysisCase = {
  case_id: string;
  title: string;
  type: TestCase['type'];
  suite: TestCase['suite'];
  status: TestCase['status'];
  area: string;
  rule_ids: string[];
  last_result: PrdLastResult;
  reproducibility: string | null;
  blocked_reason: string | null;
  testability_verdict: string | null;
};

export type PrdStatementAnalysis = {
  id: string;
  source: string;
  /** Freshness of the source document; absent when it declares none, which counts as current. */
  status?: StatementEntry['status'];
  /** Set on an owner answer: what it answers. */
  origin?: StatementEntry['origin'];
  text: string;
  parts: PrdAnalysisPart[];
  rules: PrdAnalysisRule[];
  cases: PrdAnalysisCase[];
  check_items: PrdAnalysisItem[];
  last_result: PrdLastResult;
  covered: boolean;
  uncovered_parts: string[];
};

export type PrdAnalysisSummary = {
  total_statements: number;
  covered_statements: number;
  statements_with_informational_parts: number;
  statements_with_clarification_parts: number;
  statements_with_uncovered_parts: number;
  total_rules: number;
  total_cases: number;
  total_check_items: number;
  mapped_assertions: number;
  literal_expectations: number;
  derived_expectations: number;
  passing_cases: number;
  failing_cases: number;
  blocked_cases: number;
  not_run_cases: number;
};

export type PrdDesignSummary = {
  skill_version: string;
  rules: number;
  points: number;
  covered_points: number;
  uncovered_points: number;
  design_exempt: number;
};

export type PrdAnalysis = {
  statements: PrdStatementAnalysis[];
  summary: PrdAnalysisSummary;
  /** Verified against a requirement, observed only, awaiting an owner answer: the same counts as the run report. */
  onboarding: RunReportOnboarding;
  testability: {
    decisions: number;
    /** Requests that wait for the application team; always 0 under a semantic-first profile. */
    testid_requests: number;
    missing_feature_bugs: number;
    blocked_cases: number;
    /** Semantic-first only: suggestions this execution proved, which block nothing. */
    testability_debt?: number;
  };
  /** Rules that only blocked cases cover, so no test checks them; absent when there are none. */
  blocked_only?: BlockedOnlyRule[];
  /** Present only when the pinned test design skill is active in this workspace. */
  design?: PrdDesignSummary;
};

type AreaBundle = {
  area: string;
  output: AreaCasesOutput;
};

type CaseOutcome = {
  result: Exclude<PrdLastResult, 'not run'> | 'not run';
  reproducibility: string | null;
};

function arr<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Mapping rows by case and item id; one row per item (see readMappingRows). */
function mappingRowsByItem(workspaceDir: string): Map<string, SpecMappingRow> {
  const byItem = new Map<string, SpecMappingRow>();
  for (const row of readMappingRows(workspaceDir)) byItem.set(`${row.case_id}\u0000${row.item_id}`, row);
  return byItem;
}

function areaBundles(workspaceDir: string): AreaBundle[] {
  const bundles: AreaBundle[] = [];
  for (const file of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const output = readJsonFile<AreaCasesOutput>(workspaceDir, `work/cases/${file.name}`);
    if (!output || typeof output !== 'object') continue;
    const area = typeof output.area === 'string' && output.area ? output.area : file.name.replace(/\.json$/, '');
    bundles.push({ area, output: { ...output, area } });
  }
  return bundles;
}

function caseOutcome(
  workspaceDir: string,
  caseDef: TestCase,
  outcomes: Map<string, 'passed' | 'failed'>,
  blocked: boolean,
): CaseOutcome {
  if (caseDef.status === 'blocked') return { result: 'blocked', reproducibility: null };
  const outcome = outcomes.get(caseDef.id);
  if (outcome === 'passed') return { result: 'passed', reproducibility: null };
  if (outcome === 'failed') {
    const packet = readJsonFile<{ reproducibility?: unknown }>(workspaceDir, `work/evidence/${caseDef.id}.json`);
    return { result: 'failed', reproducibility: typeof packet?.reproducibility === 'string' ? packet.reproducibility : null };
  }
  if (blocked) return { result: 'blocked', reproducibility: null };
  return { result: 'not run', reproducibility: null };
}

function statementLastResult(cases: PrdAnalysisCase[]): PrdLastResult {
  if (cases.length === 0) return 'not run';
  if (cases.some((c) => c.last_result === 'failed')) return 'failed';
  if (cases.some((c) => c.last_result === 'blocked')) return 'blocked';
  if (cases.every((c) => c.last_result === 'passed')) return 'passed';
  return 'not run';
}

function partHasRulesInArea(part: StatementPart, areaRules: Map<string, unknown>): boolean {
  const ids = part.rule_ids ?? [];
  return ids.length > 0 && ids.every((id) => areaRules.has(id));
}

export function buildPrdAnalysis(workspaceDir: string): PrdAnalysis {
  const inventory = plainObjects<StatementEntry>(readJsonFile<{ statements?: StatementEntry[] }>(workspaceDir, 'inputs/statement-inventory.json')?.statements);
  const statementIds = new Set(inventory.map((statement) => statement.id));
  const bundles = areaBundles(workspaceDir);
  const testability = readJsonFile<TestabilityOutput>(workspaceDir, 'work/testability.json') ?? { decisions: [] };
  const state = readJsonFile<RunState>(controlDirFor(workspaceDir), 'state.json') ?? ({ jobs: {} } as unknown as RunState);
  const outcomes = latestCaseOutcomes(workspaceDir, state);
  const mappingByItem = mappingRowsByItem(workspaceDir);
  // A check item belongs to the statement it cites. Only an item whose own
  // source is not a statement (a clarification or a ticket key) falls back to
  // the statements its step cites, so a step citing two statements does not
  // list every item under both.
  const itemStatements = (item: CaseCheckItem, step: TestCase['steps'][number]): string[] => {
    const primary = getPrimaryItemSource(item);
    return statementIds.has(primary)
      ? [primary]
      : arr<string>(step.sources).filter((source) => statementIds.has(source));
  };

  let effectiveProfile: TargetProfile | undefined;
  try {
    effectiveProfile = loadEffectiveProfile(controlDirFor(workspaceDir)) ?? undefined;
  } catch {
    effectiveProfile = undefined;
  }
  // A semantic-first case runs without the test id, so a request blocks nothing.
  const testIdsBlock = locatorPolicy(effectiveProfile).missingTestId === 'blocking';
  const blockedByTestability = new Map<string, string>();
  for (const decision of plainObjects<TestabilityOutput['decisions'][number]>(testability.decisions)) {
    if (decision.verdict !== 'testid-request' && decision.verdict !== 'missing-feature-bug') continue;
    if (decision.verdict === 'testid-request' && !testIdsBlock) continue;
    for (const caseId of arr<string>(decision.blocks_cases)) blockedByTestability.set(caseId, decision.verdict);
  }

  const blockedOnly = blockedOnlyRulesOf(workspaceDir);
  const blockedOnlyKeys = new Set(blockedOnly.map((rule) => `${rule.area}\u0000${rule.rule_id}`));
  const rules: PrdAnalysisRule[] = [];
  const caseArea = new Map<string, string>();
  const caseRuleIds = new Map<string, string[]>();
  const caseById = new Map<string, TestCase>();
  for (const bundle of bundles) {
    for (const rule of plainObjects<AreaCasesOutput['rules'][number]>(bundle.output.rules)) {
      rules.push({
        rule_id: rule.rule_id,
        description: `${rule.condition} => ${rule.expected}`,
        area: bundle.area,
        source: rule.source,
        condition: rule.condition,
        expected: rule.expected,
        ...(blockedOnlyKeys.has(`${bundle.area}\u0000${rule.rule_id}`) ? { untested: 'blocked-only' as const } : {}),
      });
    }
    for (const caseDef of plainObjects<TestCase>(bundle.output.cases)) {
      caseArea.set(caseDef.id, bundle.area);
      caseById.set(caseDef.id, caseDef);
      caseRuleIds.set(caseDef.id, arr<string>(caseDef.covers_rules));
    }
  }

  const uniqueCases = new Map<string, PrdAnalysisCase>();
  const uniqueItems = new Map<string, PrdAnalysisItem>();

  const statements: PrdStatementAnalysis[] = inventory.map((statement) => {
    const statementRules = rules.filter((rule) => rule.source === statement.id);
    // A rule id is unique only inside its area (every analyst starts at R1),
    // so a case covers this statement's rule only within the same area.
    const statementRuleKeys = new Set(statementRules.map((rule) => `${rule.area}\u0000${rule.rule_id}`));
    const coveringCaseIds = new Set<string>();
    for (const bundle of bundles) {
      for (const caseDef of plainObjects<TestCase>(bundle.output.cases)) {
        const cited = arr<string>(caseDef.covers_rules).some((id) => statementRuleKeys.has(`${bundle.area}\u0000${id}`));
        const citesStatement = plainObjects<TestCase['steps'][number]>(caseDef.steps).some(
          (step) =>
            arr<string>(step.sources).includes(statement.id) ||
            plainObjects<CaseCheckItem>(step.items).some((item) => item && getItemSources(item).includes(statement.id)),
        );
        if (cited || citesStatement) coveringCaseIds.add(caseDef.id);
      }
    }

    // Parts come from the v2 decomposition; a v1 area has no parts and is
    // covered through its rules and cases alone.
    const parts: PrdAnalysisPart[] = [];
    for (const bundle of bundles) {
      for (const decomposition of plainObjects<AreaCasesOutput['statement_parts'][number]>(bundle.output.statement_parts)) {
        if (decomposition.statement_id !== statement.id) continue;
        for (const part of plainObjects<StatementPart>(decomposition.parts)) {
          parts.push({
            part_id: part.part_id,
            kind: part.kind,
            text: part.text,
            reason: part.reason ?? null,
            clarification_id: part.clarification_id ?? null,
            rule_ids: arr<string>(part.rule_ids),
            area: bundle.area,
          });
        }
      }
    }

    const uncoveredParts: string[] = [];
    if (parts.length > 0) {
      for (const bundle of bundles) {
        const areaRules = new Map(plainObjects<AreaCasesOutput['rules'][number]>(bundle.output.rules).map((rule) => [rule.rule_id, rule]));
        for (const part of parts.filter((candidate) => candidate.area === bundle.area)) {
          if (part.kind !== 'testable' && !isDeferredPart(part)) continue;
          if (!partHasRulesInArea(part, areaRules)) {
            uncoveredParts.push(part.text);
          }
        }
      }
    }

    const cases: PrdAnalysisCase[] = [];
    const items: PrdAnalysisItem[] = [];
    for (const caseId of [...coveringCaseIds].sort()) {
      const caseDef = caseById.get(caseId)!;
      const area = caseArea.get(caseId) ?? '';
      const testabilityVerdict = blockedByTestability.get(caseId) ?? null;
      const outcome = caseOutcome(workspaceDir, caseDef, outcomes, testabilityVerdict !== null);
      const caseRow: PrdAnalysisCase = {
        case_id: caseId,
        title: caseDef.title,
        type: caseDef.type,
        suite: caseDef.suite,
        status: caseDef.status,
        area,
        rule_ids: caseRuleIds.get(caseId) ?? [],
        last_result: outcome.result,
        reproducibility: outcome.reproducibility,
        blocked_reason: caseDef.blocked_reason ?? null,
        testability_verdict: testabilityVerdict,
      };
      cases.push(caseRow);
      uniqueCases.set(caseId, caseRow);

      for (const [stepIndex, step] of plainObjects<TestCase['steps'][number]>(caseDef.steps).entries()) {
        for (const item of plainObjects<CaseCheckItem>(step.items)) {
          if (!item || typeof item.id !== 'string') continue;
          if (!itemStatements(item, step).includes(statement.id)) continue;
          const mappingRow = mappingByItem.get(`${caseId}\u0000${item.id}`);
          const assertions = plainObjects<SpecMappingRow['assertions'][number]>(mappingRow?.assertions).map((assertion) => ({
            file: assertion.file,
            line: assertion.line,
            code: assertion.code,
            helper_assertions: arr<string>(assertion.helper_assertions),
          }));
          const itemRow: PrdAnalysisItem = {
            item_id: item.id,
            kind: item.kind,
            text: item.text,
            source: getPrimaryItemSource(item),
            expected_value: item.expected_value ?? null,
            expected_kind: item.expected_kind ?? null,
            derived_from: item.derived_from ?? null,
            case_id: caseId,
            step: stepIndex + 1,
            assertion_file: assertions[0]?.file ?? mappingRow?.spec_path ?? null,
            assertion_line: assertions[0]?.line ?? null,
            assertions,
            ast_flags: arr<string>(mappingRow?.ast_flags),
            last_result: outcome.result,
            reproducibility: outcome.reproducibility,
          };
          items.push(itemRow);
          uniqueItems.set(`${caseId}\u0000${item.id}`, itemRow);
        }
      }
    }

    const everyRuleHasCase = statementRules.every((rule) =>
      [...coveringCaseIds].some(
        (caseId) => caseArea.get(caseId) === rule.area && (caseRuleIds.get(caseId) ?? []).includes(rule.rule_id),
      ),
    );
    const covered = parts.length > 0
      ? uncoveredParts.length === 0 && everyRuleHasCase
      : statementRules.length > 0 && everyRuleHasCase;

    return {
      id: statement.id,
      source: statement.file,
      ...(statement.status === undefined ? {} : { status: statement.status }),
      ...(statement.origin === undefined ? {} : { origin: statement.origin }),
      text: statement.text,
      parts,
      rules: statementRules,
      cases,
      check_items: items,
      last_result: statementLastResult(cases),
      covered,
      uncovered_parts: uncoveredParts,
    };
  });

  const summary: PrdAnalysisSummary = {
    total_statements: statements.length,
    covered_statements: statements.filter((statement) => statement.covered).length,
    statements_with_informational_parts: statements.filter((statement) =>
      statement.parts.some((part) => part.kind === 'informational'),
    ).length,
    statements_with_clarification_parts: statements.filter((statement) =>
      statement.parts.some((part) => part.kind === 'needs_clarification'),
    ).length,
    statements_with_uncovered_parts: statements.filter((statement) => statement.uncovered_parts.length > 0).length,
    total_rules: rules.length,
    total_cases: uniqueCases.size,
    total_check_items: uniqueItems.size,
    mapped_assertions: [...uniqueItems.values()].filter((item) => item.assertion_file !== null && item.assertion_line !== null).length,
    literal_expectations: [...uniqueItems.values()].filter((item) => item.expected_kind === 'literal').length,
    derived_expectations: [...uniqueItems.values()].filter((item) => item.expected_kind === 'derived').length,
    passing_cases: [...uniqueCases.values()].filter((c) => c.last_result === 'passed').length,
    failing_cases: [...uniqueCases.values()].filter((c) => c.last_result === 'failed').length,
    blocked_cases: [...uniqueCases.values()].filter((c) => c.last_result === 'blocked').length,
    not_run_cases: [...uniqueCases.values()].filter((c) => c.last_result === 'not run').length,
  };

  let design: PrdDesignSummary | undefined;
  const v3Bundles = bundles.filter((bundle) => bundle.output.schema_version === 3);
  if (effectiveProfile?.test_design.enforce === true || v3Bundles.length > 0) {
    const summaryDesign: PrdDesignSummary = {
      skill_version: skillVersionHash(),
      rules: 0,
      points: 0,
      covered_points: 0,
      uncovered_points: 0,
      design_exempt: 0,
    };
    for (const bundle of v3Bundles) {
      const result = checkAreaDesignObligations(bundle.output, effectiveProfile, inventory);
      summaryDesign.rules += result.summary.rules;
      summaryDesign.points += result.summary.points;
      summaryDesign.covered_points += result.summary.covered_points;
      summaryDesign.uncovered_points += result.summary.uncovered_points;
      summaryDesign.design_exempt += result.summary.design_exempt;
    }
    design = summaryDesign;
  }

  const decisions = plainObjects<TestabilityOutput['decisions'][number]>(testability.decisions);
  return {
    statements,
    summary,
    onboarding: onboardingSummary(workspaceDir),
    testability: {
      decisions: decisions.length,
      testid_requests: testIdsBlock ? decisions.filter((decision) => decision.verdict === 'testid-request').length : 0,
      missing_feature_bugs: decisions.filter((decision) => decision.verdict === 'missing-feature-bug').length,
      blocked_cases: blockedByTestability.size,
      ...(testIdsBlock ? {} : { testability_debt: readTestabilityDebt(workspaceDir, state.executionSummary?.executionId).length }),
    },
    ...(blockedOnly.length === 0 ? {} : { blocked_only: blockedOnly }),
    ...(design === undefined ? {} : { design }),
  };
}

function expectedText(item: PrdAnalysisItem): string {
  if (item.expected_kind === null && item.expected_value === null) return '-';
  const kind = item.expected_kind ?? 'unset';
  const value = item.expected_value === null ? '' : ` = ${String(item.expected_value)}`;
  const derived = item.derived_from ? ` (from ${item.derived_from})` : '';
  return `${kind}${value}${derived}`;
}

function assertionText(item: PrdAnalysisItem): string {
  if (!item.assertion_file || item.assertion_line === null) return 'not mapped';
  return `${item.assertion_file}:${item.assertion_line}`;
}

function resultText(result: PrdLastResult, reproducibility: string | null): string {
  return reproducibility ? `${result} (${reproducibility})` : result;
}

export function renderPrdAnalysisMarkdown(analysis: PrdAnalysis): string {
  const lines: string[] = ['# PRD traceability analysis', ''];
  const s = analysis.summary;
  lines.push('## Summary');
  lines.push('');
  lines.push('| Metric | Count |');
  lines.push('| --- | --- |');
  lines.push(`| Statements | ${s.total_statements} |`);
  lines.push(`| Covered statements | ${s.covered_statements} |`);
  lines.push(`| Statements with informational parts | ${s.statements_with_informational_parts} |`);
  lines.push(`| Statements with clarification parts | ${s.statements_with_clarification_parts} |`);
  lines.push(`| Statements with uncovered parts | ${s.statements_with_uncovered_parts} |`);
  lines.push(`| Rules | ${s.total_rules} |`);
  lines.push(`| Cases | ${s.total_cases} |`);
  lines.push(`| Check items | ${s.total_check_items} |`);
  lines.push(`| Mapped assertions | ${s.mapped_assertions} |`);
  lines.push(`| Literal expectations | ${s.literal_expectations} |`);
  lines.push(`| Derived expectations | ${s.derived_expectations} |`);
  lines.push(`| Passing cases | ${s.passing_cases} |`);
  lines.push(`| Failing cases | ${s.failing_cases} |`);
  lines.push(`| Blocked cases | ${s.blocked_cases} |`);
  lines.push(`| Not-run cases | ${s.not_run_cases} |`);
  if (analysis.design) {
    lines.push(`| Design skill_version | ${cell(analysis.design.skill_version)} |`);
    lines.push(
      `| Design coverage | rules ${analysis.design.rules}; obligation points ${analysis.design.covered_points}/${analysis.design.points} covered (${analysis.design.uncovered_points} uncovered); design_exempt ${analysis.design.design_exempt} |`,
    );
  }
  lines.push(
    `| Testability decisions / test id requests / missing features | ${analysis.testability.decisions} / ${analysis.testability.testid_requests} / ${analysis.testability.missing_feature_bugs} |`,
  );
  if (analysis.testability.testability_debt !== undefined) lines.push(`| Testability debt (not blocking) | ${analysis.testability.testability_debt} |`);
  for (const row of onboardingCountRows(analysis.onboarding)) lines.push(`| ${row.label} | ${row.count} |`);
  lines.push('');
  if (analysis.blocked_only) lines.push('## Untested rules (blocked-only)', '', ...blockedOnlyLines(analysis.blocked_only));

  for (const statement of analysis.statements) {
    lines.push(`## ${cell(statement.id)}`);
    lines.push('');
    const freshness = [statement.status, statement.origin && `owner answer to a ${statement.origin}`].filter(Boolean).join(', ');
    lines.push(`Source: \`${cell(statement.source)}\`${freshness ? ` (${cell(freshness)})` : ''}`);
    lines.push('');
    lines.push(`> ${cell(statement.text)}`);
    lines.push('');
    lines.push(
      `Covered: **${statement.covered ? 'yes' : 'no'}** | Last result: **${resultText(statement.last_result, null)}** | Rules: ${statement.rules.length} | Cases: ${statement.cases.length} | Check items: ${statement.check_items.length}`,
    );
    if (statement.uncovered_parts.length > 0) {
      lines.push('');
      lines.push(`Uncovered parts: ${statement.uncovered_parts.map((part) => `"${cell(part)}"`).join(', ')}`);
    }
    lines.push('');

    lines.push('### Parts');
    lines.push('');
    if (statement.parts.length === 0) {
      lines.push('_No statement parts (schema v1 output)._');
    } else {
      lines.push('| Part | Kind | Text | Reason / clarification | Rules |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const part of statement.parts) {
        const note = part.kind === 'informational'
          ? part.reason ?? ''
          : part.kind === 'needs_clarification'
            ? part.clarification_id ?? ''
            : '';
        lines.push(
          `| ${cell(part.part_id)} | ${cell(part.kind)} | ${cell(part.text)} | ${cell(note)} | ${cell(part.rule_ids.join(', ') || '-')} |`,
        );
      }
    }
    lines.push('');

    lines.push('### Rules');
    lines.push('');
    if (statement.rules.length === 0) {
      lines.push('_No atomic rule references this statement._');
    } else {
      lines.push('| Rule | Area | Description |');
      lines.push('| --- | --- | --- |');
      for (const rule of statement.rules) {
        lines.push(`| ${cell(rule.rule_id)} | ${cell(rule.area)} | ${cell(rule.description)}${rule.untested ? ' **[untested: blocked-only]**' : ''} |`);
      }
    }
    lines.push('');

    lines.push('### Cases');
    lines.push('');
    if (statement.cases.length === 0) {
      lines.push('_No case covers this statement._');
    } else {
      lines.push('| Case | Title | Type | Suite | Status | Last result |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const testCase of statement.cases) {
        lines.push(
          `| ${cell(testCase.case_id)} | ${cell(testCase.title)} | ${cell(testCase.type)} | ${cell(testCase.suite)} | ${cell(testCase.status)} | ${cell(
            resultText(testCase.last_result, testCase.reproducibility),
          )}${testCase.testability_verdict ? ` [${cell(testCase.testability_verdict)}]` : ''} |`,
        );
      }
    }
    lines.push('');

    lines.push('### Check items and assertions');
    lines.push('');
    if (statement.check_items.length === 0) {
      lines.push('_No check item cites this statement._');
    } else {
      lines.push('| Item | Kind | Text | Expected | Assertion | AST flags | Last result |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- |');
      for (const item of statement.check_items) {
        lines.push(
          `| ${cell(item.item_id)} | ${cell(item.kind)} | ${cell(item.text)} | ${cell(expectedText(item))} | ${cell(
            assertionText(item),
          )} | ${cell(item.ast_flags.join('; ') || '-')} | ${cell(resultText(item.last_result, item.reproducibility))} |`,
        );
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function writePrdAnalysis(workspaceDir: string, outPath?: string): { analysis: PrdAnalysis; outPath: string } {
  const analysis = buildPrdAnalysis(workspaceDir);
  const markdown = renderPrdAnalysisMarkdown(analysis);
  const target = outPath
    ? path.resolve(outPath)
    : path.join(path.resolve(workspaceDir), 'work', 'prd-analysis.md');
  if (!outPath) {
    writeRegularFile(workspaceDir, 'work/prd-analysis.md', markdown);
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, markdown);
  }
  return { analysis, outPath: target };
}
