// The `validate_output` broker MCP tool: a read-only, zero-side-effect check of
// the job's own JSON output using the role's exact deterministic gate.
//
// Security invariant: the tool takes no arguments. The broker reads only the
// output path the orchestrator pinned when it registered the job's bearer token,
// and the gate's inputs are pinned in broker memory (`gateContext`), not read
// from agent-writable files. A symlink, a special file or a path outside the
// workspace is refused before anything is parsed. Nothing is ever written.
//
// The gate modules import `v2/broker/tools.ts`, so they are loaded lazily here:
// a static import would close a module cycle. Type imports are erased.
import { readJsonFile, readRegularFile } from '../orchestrator/safe-fs.ts';
import {
  validateAreaCasesOutput,
  validateRepairProposalsOutput,
  type AreaCasesOutput,
  type AtomicRule,
  type CaseCheckItem,
  type RepairProposal,
  type StrategyGroup,
  type TestCase,
  type TriageOutput,
} from '../schemas.ts';
import { validateTargetProfile, type TargetProfile } from '../profile.ts';
import { locatorPolicy } from '../orchestrator/locator-policy.ts';
import type { RuleQuestion } from '../case-suggestions-v3.ts';
import type { StatementEntry } from '../orchestrator/workspace.ts';
import type { TrackerTicket } from '../orchestrator/gates.ts';
import type { RepairCtx } from '../orchestrator/repair.ts';
import type { BrokerJob } from './tools.ts';

export type ValidateOutputResult = {
  ok: boolean;
  errors: string[];
  warnings: string[];
};

const VALIDATE_OUTPUT_ROLES = new Set([
  'strategist',
  'analyst',
  'triage-drafter',
  'repair-proposer',
  'auditor',
]);

export function roleCanValidateOutput(role: string): boolean {
  return VALIDATE_OUTPUT_ROLES.has(role);
}

function result(ok: boolean, errors: string[], warnings: string[] = []): ValidateOutputResult {
  return { ok, errors, warnings };
}

function fail(errors: string[], warnings: string[] = []): ValidateOutputResult {
  return result(false, errors, warnings);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) return null;
  return value as string[];
}

function recordOfStrings(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  for (const entry of Object.values(value)) if (typeof entry !== 'string') return null;
  return value as Record<string, string>;
}

function shortMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}

function parseOutput(text: string, outputPath: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: `${outputPath} is not valid JSON: ${shortMessage(error)}` };
  }
}

function missingContext(role: string, fields: string[]): ValidateOutputResult {
  return fail([
    `validate_output: the orchestrator pinned no ${role} gate context (${fields.join(', ')}); ` +
      'the pipeline gate still runs after the attempt finishes',
  ]);
}

function normalizeGate(gate: { ok: boolean; errors: string[]; warnings?: string[] }): ValidateOutputResult {
  return result(gate.ok, [...gate.errors], [...(gate.warnings ?? [])]);
}

async function validateStrategist(raw: unknown, gateContext: Record<string, unknown>): Promise<ValidateOutputResult> {
  const statements = gateContext.statements;
  const tickets = gateContext.tickets;
  const activeSprints = gateContext.active_sprints;
  if (!Array.isArray(statements) || !Array.isArray(tickets) || !Array.isArray(activeSprints)) {
    return missingContext('strategist', ['statements', 'tickets', 'active_sprints']);
  }
  let profile: TargetProfile | undefined;
  if (gateContext.profile !== undefined) {
    const validation = validateTargetProfile(gateContext.profile);
    if ('errors' in validation) {
      return fail([`validate_output: pinned strategist profile is invalid (${validation.errors.join('; ')})`]);
    }
    profile = validation.profile;
  }
  const { checkStrategyGate } = await import('../orchestrator/gates.ts');
  return normalizeGate(
    checkStrategyGate(
      raw,
      statements as StatementEntry[],
      tickets as TrackerTicket[],
      activeSprints as string[],
      profile,
    ),
  );
}

function isRuleQuestionList(value: unknown): boolean {
  return (
    Array.isArray(value) && value.every((entry) => isRecord(entry) && typeof entry.rule_id === 'string' && isRecord(entry.question))
  );
}

async function validateAnalyst(
  raw: unknown,
  gateContext: Record<string, unknown>,
): Promise<ValidateOutputResult> {
  const groups = gateContext.groups;
  const statements = gateContext.statements;
  const ticketKeys = stringList(gateContext.ticket_keys);
  if (!Array.isArray(groups) || !Array.isArray(statements) || ticketKeys === null) {
    return missingContext('analyst', ['groups', 'statements', 'ticket_keys']);
  }
  let profile: TargetProfile | undefined;
  if (gateContext.profile !== undefined) {
    const validation = validateTargetProfile(gateContext.profile);
    if ('errors' in validation) {
      return fail([`validate_output: pinned analyst profile is invalid (${validation.errors.join('; ')})`]);
    }
    profile = validation.profile;
  }
  const minSchemaVersion = gateContext.min_schema_version === 3 ? 3 : undefined;
  // A standalone case-suggestion job (v2/case-suggestions.ts) pins its own
  // gate parameters: run the exact gate that decides whether it is accepted.
  if (gateContext.case_suggestions !== undefined) {
    const suggestion = gateContext.case_suggestions;
    if (
      !isRecord(suggestion) ||
      typeof suggestion.area !== 'string' ||
      typeof suggestion.max_cases !== 'number' ||
      !Array.isArray(suggestion.existing_rules)
    ) {
      return missingContext('analyst case-suggestion', [
        'case_suggestions.area',
        'case_suggestions.max_cases',
        'case_suggestions.existing_rules',
      ]);
    }
    // Schema v3 checks a suggestion merged into the area's current cases, so
    // that file (or an explicit null) and the profile are pinned as well.
    const existingArea = suggestion.existing_area;
    const v3 = minSchemaVersion === 3 || profile?.test_design.enforce === true || existingArea !== undefined;
    if (
      v3 &&
      (profile === undefined ||
        minSchemaVersion !== 3 ||
        existingArea === undefined ||
        (existingArea !== null && !validateAreaCasesOutput(existingArea).ok) ||
        !isRuleQuestionList(suggestion.existing_questions))
    ) {
      return missingContext('analyst schema v3 case-suggestion', [
        'profile',
        'min_schema_version',
        'case_suggestions.existing_area',
        'case_suggestions.existing_questions',
      ]);
    }
    const { checkCaseSuggestionsGate } = await import('../case-suggestions.ts');
    return normalizeGate(
      checkCaseSuggestionsGate(raw, {
        area: suggestion.area,
        maxCases: suggestion.max_cases,
        inventory: statements as StatementEntry[],
        ticketKeys: ticketKeys,
        requireV2: !v3 && gateContext.require_v2 !== false,
        existingRules: suggestion.existing_rules as AtomicRule[],
        ...(v3
          ? {
              profile,
              minSchemaVersion: 3 as const,
              existingArea: existingArea as AreaCasesOutput | null,
              existingQuestions: suggestion.existing_questions as RuleQuestion[],
            }
          : {}),
      }),
    );
  }
  const { checkAreaCasesGate } = await import('../orchestrator/gates.ts');
  return normalizeGate(
    checkAreaCasesGate(raw, groups as StrategyGroup[], statements as StatementEntry[], new Set(ticketKeys), {
      requireV2: gateContext.require_v2 !== false,
      ...(minSchemaVersion === undefined ? {} : { minSchemaVersion }),
      ...(profile === undefined ? {} : { profile }),
      routeWarnings: gateContext.route_warnings === true,
    }),
  );
}

async function validateTriage(
  raw: unknown,
  gateContext: Record<string, unknown>,
  workspaceDir: string,
): Promise<ValidateOutputResult> {
  const failedCases = stringList(gateContext.failed_cases);
  if (failedCases === null) return missingContext('triage-drafter', ['failed_cases']);
  const caseExecutionIds = recordOfStrings(gateContext.case_execution_ids) ?? undefined;
  const statementIds = stringList(gateContext.statement_ids) ?? undefined;
  const ticketKeys = stringList(gateContext.ticket_keys) ?? undefined;
  const missingTestIdCases = stringList(gateContext.missing_test_id_cases) ?? undefined;
  const readScope = stringList(gateContext.read_scope) ?? undefined;
  const shardCaseIds = stringList(gateContext.shard_case_ids) ?? undefined;
  const caseDefinitions = Array.isArray(gateContext.case_definitions)
    ? (gateContext.case_definitions as TestCase[])
    : undefined;
  const currentExecutionId =
    typeof gateContext.current_execution_id === 'string' ? gateContext.current_execution_id : undefined;
  const { checkTriageGate } = await import('../orchestrator/gates.ts');
  return normalizeGate(
    checkTriageGate(raw, failedCases, workspaceDir, {
      ...(currentExecutionId === undefined ? {} : { currentExecutionId }),
      ...(caseExecutionIds === undefined ? {} : { caseExecutionIds }),
      ...(caseDefinitions === undefined ? {} : { caseDefinitions }),
      ...(gateContext.require_observed_quote === true ? { requireObservedQuote: true } : {}),
      ...(statementIds === undefined ? {} : { statementIds }),
      ...(ticketKeys === undefined ? {} : { ticketKeys }),
      ...(missingTestIdCases === undefined ? {} : { missingTestIdCases }),
      ...(readScope === undefined ? {} : { readScope }),
      ...(shardCaseIds === undefined ? {} : { shardCaseIds }),
    }),
  );
}

type RepairPinnedCase = {
  items?: unknown;
  /** The case itself, for its stimulus contract. */
  test_case?: unknown;
  test_ids?: unknown;
  text?: unknown;
  spec_file?: unknown;
};

async function validateRepair(
  raw: unknown,
  gateContext: Record<string, unknown>,
  workspaceDir: string,
  area: string | undefined,
): Promise<ValidateOutputResult> {
  let profile: TargetProfile | undefined;
  if (gateContext.profile !== undefined) {
    const validation = validateTargetProfile(gateContext.profile);
    if ('errors' in validation) {
      return fail([`validate_output: pinned repair-proposer profile is invalid (${validation.errors.join('; ')})`]);
    }
    profile = validation.profile;
  }
  const schema = validateRepairProposalsOutput(raw, { locatorMethods: locatorPolicy(profile).repairLocators });
  if (!schema.ok) return fail(schema.errors);
  const output = raw as { area: string; patches: RepairProposal[] };
  if (area !== undefined && output.area !== area) {
    return fail([`area must be ${area}, got ${output.area}`]);
  }
  const triage = gateContext.triage;
  const allowedList = stringList(gateContext.allowed_cases);
  if (
    !isRecord(triage) ||
    !Array.isArray((triage as { findings?: unknown }).findings) ||
    allowedList === null ||
    !isRecord(gateContext.cases)
  ) {
    return missingContext('repair-proposer', ['triage', 'allowed_cases', 'cases']);
  }
  const allowedCases = new Set(allowedList);
  // D3 check 5: cases already proposed in an earlier execution of this run.
  const proposedEarlier = new Set(stringList(gateContext.proposed_earlier) ?? []);
  const missingTestIds = Array.isArray(gateContext.missing_test_ids)
    ? (gateContext.missing_test_ids as Array<{ test_id: string; cases: string[] }>)
    : [];
  const appTestIds = isRecord(gateContext.app_test_ids)
    ? (gateContext.app_test_ids as { static?: string[]; dynamic?: string[] })
    : undefined;
  const pinnedCases = gateContext.cases as Record<string, RepairPinnedCase>;
  const { applyToText, checkRepairProposal } = await import('../orchestrator/repair.ts');
  const errors: string[] = [];
  // The engine counts every earlier patch in this file, stopped or not.
  const proposedInFile = new Set<string>();
  for (const patch of output.patches) {
    const proposedThisRun = new Set(proposedInFile);
    if (proposedEarlier.has(patch.case_id)) proposedThisRun.add(patch.case_id);
    proposedInFile.add(patch.case_id);
    // The output schema already restricts spec_file; check it again here so the
    // broker never reads or copies a workspace file the model named as a spec.
    if (!/^e2e\/web\/[a-z0-9-]+\.spec\.ts$/.test(String(patch.spec_file))) {
      errors.push(`${patch.patch_id}: spec_file ${String(patch.spec_file)} is not a spec under e2e/web/`);
      continue;
    }
    // Scope first, with the D3 checks' own wording: a case no packet asked
    // about, or a spec other than the case's own, is stopped before the spec is
    // read, so line-by-line errors can never describe a spec outside the
    // packets this job was given.
    if (!allowedCases.has(patch.case_id)) {
      errors.push(`${patch.patch_id}: no repair packet asked about ${patch.case_id} in this area`);
      continue;
    }
    const pinned = pinnedCases[patch.case_id] ?? {};
    const expectedSpecFile = typeof pinned.spec_file === 'string' ? pinned.spec_file : null;
    if (patch.spec_file !== expectedSpecFile) {
      errors.push(`${patch.patch_id}: spec_file ${patch.spec_file} is not the spec of ${patch.case_id} (${expectedSpecFile ?? 'none found'})`);
      continue;
    }
    const before = readRegularFile(workspaceDir, patch.spec_file);
    if (before === null) {
      errors.push(`${patch.patch_id}: spec file ${patch.spec_file} does not exist or is not a regular workspace file`);
      continue;
    }
    let after: string;
    try {
      after = applyToText(before, patch.edits);
    } catch (error) {
      errors.push(`${patch.patch_id}: edits cannot be applied: ${shortMessage(error)}`);
      continue;
    }
    const pinnedTestIds = stringList(pinned.test_ids);
    if (pinned.test_case !== undefined && !(isRecord(pinned.test_case) && pinned.test_case.id === patch.case_id)) {
      errors.push(`${patch.patch_id}: the pinned test_case is not ${patch.case_id}`);
      continue;
    }
    const repairCtx: RepairCtx = {
      workspaceDir,
      triage: triage as unknown as TriageOutput,
      proposedThisRun,
      allowedCases,
      ...(Array.isArray(pinned.items) ? { caseItems: pinned.items as CaseCheckItem[] } : {}),
      ...(pinned.test_case === undefined ? {} : { testCase: pinned.test_case as TestCase }),
      ...(pinnedTestIds === null ? {} : { caseTestIds: pinnedTestIds }),
      ...(typeof pinned.text === 'string' ? { caseText: pinned.text } : {}),
      expectedSpecFile,
      missingTestIds,
      ...(appTestIds === undefined ? {} : { appTestIds }),
      ...(gateContext.watch === undefined ? {} : { watch: gateContext.watch }),
      ...(profile === undefined ? {} : { profile }),
    };
    errors.push(...checkRepairProposal(patch, before, after, repairCtx));
  }
  return result(errors.length === 0, errors);
}

/** The engine's triage audit expectation: findings plus drafts. */
function countTriageFindings(workspaceDir: string): number {
  const triage = readJsonFile<{ findings?: unknown; drafts?: unknown }>(workspaceDir, 'work/triage.json');
  return (Array.isArray(triage?.findings) ? triage.findings.length : 0) + (Array.isArray(triage?.drafts) ? triage.drafts.length : 0);
}

async function validateAuditor(
  raw: unknown,
  gateContext: Record<string, unknown>,
  workspaceDir: string,
  area: string | undefined,
): Promise<ValidateOutputResult> {
  const explicitScope = gateContext.scope;
  const scope =
    explicitScope === 'area' || explicitScope === 'triage' || explicitScope === 'all'
      ? explicitScope
      : area === 'triage'
        ? 'triage'
        : area
          ? 'area'
          : 'all';
  let expectedFindings = typeof gateContext.expected_findings === 'number' ? gateContext.expected_findings : undefined;
  if (scope === 'triage' && expectedFindings === undefined) expectedFindings = countTriageFindings(workspaceDir);
  const { checkAuditGate } = await import('../orchestrator/gates.ts');
  return normalizeGate(
    checkAuditGate(raw, {
      scope,
      workspaceDir,
      ...(scope === 'area' && area ? { area } : {}),
      ...(expectedFindings === undefined ? {} : { expectedFindings }),
    }),
  );
}

/**
 * Run the pinned role's deterministic gate over the pinned output file. Never
 * writes, never reads a path the agent chose, never reveals any other file.
 */
export async function runValidateOutput(job: BrokerJob): Promise<ValidateOutputResult> {
  if (!roleCanValidateOutput(job.role)) {
    return fail([`validate_output is not available for role ${job.role}`]);
  }
  const outputPath = job.outputPath;
  if (typeof outputPath !== 'string' || !outputPath.trim()) {
    return fail(['validate_output: the orchestrator pinned no output path for this job']);
  }
  // safe-fs refuses an absolute path, a `..` segment, a symlink in any segment
  // and a real path outside the workspace, so only the pinned file is read.
  const text = readRegularFile(job.workspaceDir, outputPath);
  if (text === null) {
    return fail([
      `no readable regular file at the pinned output path ${outputPath} ` +
        '(a missing file, a symlink or a path outside the workspace is refused)',
    ]);
  }
  const parsed = parseOutput(text, outputPath);
  if (parsed.ok === false) return fail([parsed.error]);
  const gateContext = isRecord(job.gateContext) ? job.gateContext : {};
  switch (job.role) {
    case 'strategist':
      return validateStrategist(parsed.value, gateContext);
    case 'analyst':
      return validateAnalyst(parsed.value, gateContext);
    case 'triage-drafter':
      return validateTriage(parsed.value, gateContext, job.workspaceDir);
    case 'repair-proposer':
      return validateRepair(parsed.value, gateContext, job.workspaceDir, job.area);
    case 'auditor':
      return validateAuditor(parsed.value, gateContext, job.workspaceDir, job.area);
    default:
      return fail([`validate_output is not available for role ${job.role}`]);
  }
}
