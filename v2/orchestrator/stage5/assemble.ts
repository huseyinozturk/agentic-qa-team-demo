// Step 5.5: the output of an area from the ledger, without a model
// (docs/adr/stage5-packet-decomposition.md). The files have the form that the
// automation gate of `area` mode leaves behind, so the mapping roll-up, the audit
// loop and the report read them without knowing how they came to be.
//
// Nothing is guessed: every ready case has one result, and a result belongs to
// the case and the spec as they are now. Otherwise nothing is written.
import {
  validateAutomationManifest, type AreaCasesOutput, type AutomationAreaOutput, type AutomationDriftFinding, type AutomationSpecEntry, type TestCase, type WarningOptOut,
} from '../../schemas.ts';
import { EXCUSE_RE } from '../gates.ts';
import { checkAndBuildAreaMapping, RAN_DELETION, renderMapping, type SpecMappingTable } from '../mapping.ts';
import { readOptionalRegularFileBytes, writeRegularFileAtomic } from '../safe-fs.ts';
import { DELETION_KINDS } from '../stimulus-gate.ts';
import { caseKind, caseSha256 } from './case-facts.ts';
import { isAccepted, ledgerEntry, type LedgerEntry, type Stage5Ledger } from './ledger.ts';
import { byText, safeLine, sha256 } from './shared.ts';

/** A case whose author named a technical need, so there is no spec. `contested`: the runner can do what it names (`contestedNeed`). */
export type BlockedCase = { case_id: string; missing_need: string; contested?: boolean };

export type AssembleInput = {
  workspaceDir: string;
  kind: 'api' | 'web';
  area: AreaCasesOutput;
  ledger: Stage5Ledger;
  blocked?: readonly BlockedCase[];
  /** What the atlas found (`driftFindings`). It goes to triage as it is. */
  driftFindings?: readonly AutomationDriftFinding[];
  warningOptOuts?: readonly WarningOptOut[];
  /** Specs that an accepted audit rework added to a case. They ran with it in its last check. */
  extraSpecPaths?: ReadonlyMap<string, readonly string[]>;
};

export type AssembledArea = {
  manifest: AutomationAreaOutput;
  mapping: SpecMappingTable;
  /** Workspace-relative path and content of each file, in the order they are written. */
  files: ReadonlyArray<{ path: string; content: string }>;
};

export class AssembleError extends Error {
  readonly problems: readonly string[];
  constructor(kind: string, area: string, problems: readonly string[]) {
    super(`cannot assemble ${kind}-${area}: ${problems.join('; ')}`);
    this.name = 'AssembleError';
    this.problems = problems;
  }
}

/** The manifest entry of one ledger result, or what is wrong with it. */
function entryFor(testCase: TestCase, result: LedgerEntry, input: AssembleInput): AutomationSpecEntry | string {
  if (result.kind !== input.kind || result.area !== input.area.area) return `case ${testCase.id}: its result belongs to ${result.kind}-${result.area}`;
  if (result.case_sha256 !== caseSha256(testCase)) return `case ${testCase.id} changed after its last check`;
  let bytes: Buffer | null;
  try {
    bytes = readOptionalRegularFileBytes(input.workspaceDir, result.spec_path);
  } catch (error) {
    return `case ${testCase.id}: ${(error as Error).message}`;
  }
  const runs = result.run_ids.length > 0 ? `runs ${result.run_ids.join(', ')}` : 'no run';
  const common = {
    case_id: testCase.id,
    run_id: result.run_ids.at(-1) ?? null,
    evidence: safeLine([`Stage 5 ledger: ${result.status}, ${runs}`, ...result.evidence_refs].join('; '), 1_000),
    checked_rules: [...result.checked_rules],
  };
  // A draft that nobody accepted may be missing or half done. Its reason is what counts.
  if (result.status === 'unverified') return { ...common, spec_path: bytes === null ? null : result.spec_path, state: 'unverified', unverified_reason: result.unverified_reason! };
  if (bytes === null) return `case ${testCase.id}: ${result.spec_path} is missing`;
  if (result.spec_sha256 !== sha256(bytes)) return `case ${testCase.id}: ${result.spec_path} changed after its last check`;
  const extra = input.extraSpecPaths?.get(testCase.id) ?? [];
  const specs = { spec_path: result.spec_path, ...(extra.length > 0 ? { extra_spec_paths: [...extra] } : {}) };
  return isAccepted(result.status)
    ? { ...common, ...specs, state: 'verified', verification_mode: result.verification_mode! }
    : { ...common, ...specs, state: 'failed' };
}

/**
 * Builds the manifest and the mapping of one area and kind. Equal input gives
 * equal bytes: the time in the mapping is that of the newest result, not now.
 */
export function assembleArea(input: AssembleInput): AssembledArea {
  const { kind, area, ledger, workspaceDir } = input;
  const problems: string[] = [];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(area.area)) problems.push(`area ${JSON.stringify(area.area)} cannot be part of a file name`);
  const ready = area.cases.filter((testCase) => testCase.status === 'ready' && caseKind(testCase) === kind).sort((a, b) => byText(a.id, b.id));
  const readyIds = new Set(ready.map((testCase) => testCase.id));
  if (readyIds.size !== ready.length) problems.push('two ready cases have one id');
  const blocked = new Map<string, BlockedCase>();
  for (const entry of input.blocked ?? []) {
    const { case_id, missing_need } = entry;
    if (!readyIds.has(case_id)) problems.push(`blocked case ${case_id} is no ready ${kind} case of this area`);
    if (blocked.has(case_id)) problems.push(`case ${case_id} is blocked twice`);
    if (missing_need.trim() === '' || EXCUSE_RE.test(missing_need)) problems.push(`case ${case_id}: ${JSON.stringify(safeLine(missing_need, 80))} is no technical need`);
    blocked.set(case_id, entry);
  }

  const results: LedgerEntry[] = [];
  const specs: AutomationSpecEntry[] = [];
  for (const testCase of ready) {
    const result = ledgerEntry(ledger, testCase.id);
    const need = blocked.get(testCase.id);
    if (need !== undefined && result) problems.push(`case ${testCase.id} is blocked and has a result, too`);
    else if (need !== undefined) specs.push({ case_id: testCase.id, spec_path: null, state: 'not-automated', evidence: 'No spec was written: a capability is missing.', missing_need: safeLine(need.missing_need), ...(need.contested ? { missing_need_contested: true as const } : {}), checked_rules: [] });
    else if (!result) problems.push(`ready case ${testCase.id} has no result`);
    else {
      const entry = entryFor(testCase, result, input);
      if (typeof entry === 'string') problems.push(entry);
      else {
        specs.push(entry);
        results.push(result);
      }
    }
  }
  if (problems.length > 0) throw new AssembleError(kind, area.area, problems);

  const automated = new Set(specs.filter((entry) => entry.state === 'verified' || entry.state === 'failed').map((entry) => entry.spec_path));
  const optOuts = (input.warningOptOuts ?? []).filter((entry) => automated.has(entry.spec_path));
  const manifest: AutomationAreaOutput = {
    kind,
    area: area.area,
    specs,
    ...(optOuts.length > 0 ? { warning_opt_outs: [...optOuts] } : {}),
    ...(input.driftFindings && input.driftFindings.length > 0 ? { drift_findings: input.driftFindings.map((finding) => ({ ...finding, case_ids: [...finding.case_ids] })) } : {}),
  };
  const schema = validateAutomationManifest(manifest);
  if (!schema.ok) throw new AssembleError(kind, area.area, schema.errors);

  const { errors, rows } = checkAndBuildAreaMapping(manifest, ready, workspaceDir, area.cases);
  if (errors.length > 0) throw new AssembleError(kind, area.area, errors);
  // What the deletion showed is in the ledger. The mapping carries it to the auditor.
  const verdicts = new Map(results.map((result) => [result.case_id, result]));
  for (const row of rows) {
    const result = verdicts.get(row.case_id);
    if (!row.stimulus || !DELETION_KINDS.has(row.stimulus.kind) || !RAN_DELETION.has(result?.deletion_verdict)) continue;
    Object.assign(row.stimulus, { deletion: result!.deletion_verdict, detail: `the Stage 5 ledger says ${result!.deletion_verdict} for case ${row.case_id}` });
  }
  const newest = results.map((result) => new Date(result.updated_at).toISOString()).sort(byText).at(-1) ?? new Date(0).toISOString();
  const { table, json, markdown } = renderMapping(rows, newest);
  const name = `${kind}-${area.area}`;
  return {
    manifest,
    mapping: table,
    // The manifest comes last: whoever sees it finds the mapping it belongs to.
    files: [
      { path: `work/mapping/${name}.json`, content: json },
      { path: `work/mapping/${name}.md`, content: markdown },
      { path: `work/automation/${name}.json`, content: `${JSON.stringify(manifest, null, 2)}\n` },
    ],
  };
}

/** Assembles and writes. Each file appears whole or not at all, and a link in its path is refused. */
export function writeAssembledArea(input: AssembleInput): AssembledArea {
  const assembled = assembleArea(input);
  for (const { path, content } of assembled.files) writeRegularFileAtomic(input.workspaceDir, path, content);
  return assembled;
}
