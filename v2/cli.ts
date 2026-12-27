// Command-line entry point for the v2 agentic QA orchestrator.
//
// Usage:
//   node v2/cli.ts init --scenario <name> --workspace <dir>
//   node v2/cli.ts init --project <file.yaml> [--allow-remote-target] --workspace <dir>
//   node v2/cli.ts run --workspace <dir> [--app-build <id>] [--concurrency N] [budget flags] [--auto-accept-strategy] [--allow-fallback] [--allow-remote-target] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>] [--reset-policy per-spec|flow-aware] [--with-visual]
//   node v2/cli.ts resume --workspace <dir> [--app-build <id>] [--concurrency N] [budget flags] [--auto-accept-strategy] [--allow-fallback] [--allow-remote-target] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>] [--reset-policy per-spec|flow-aware] [--with-visual]
//   node v2/cli.ts status --workspace <dir> [--json]
//   node v2/cli.ts inbox --workspace <dir> [--json]
//   node v2/cli.ts decide --workspace <dir> --id <id> --status approved|rejected|edited [--by human:owner] [--rationale "..."] [--file edited.json] [--resume] [resume run flags] [--with-visual]
//   node v2/cli.ts suggest-cases --workspace <dir> --area <area> [--focus "<text>"] [--source <id> ...] [--ticket <key> ...] [--max-cases N] [--allow-fallback] [--reopen] [--json]
//   node v2/cli.ts suggestions --workspace <dir> [--area <area>] [--status pending|accepted|rejected|edited|all] [--json]
//   node v2/cli.ts decide-suggestion --workspace <dir> --id <id> --status accepted|rejected|edited [--by human:owner] [--rationale "..."] [--file edited-case.json] [--no-promote] [--json]
//   node v2/cli.ts intake-requirements --workspace <dir> [--doc <file> ...] [--design <file> ...] [--tickets <file.json>] [--mode auto|free-text|tagged-only] [--status current|stale|unknown] [--replace] [--json]
//   node v2/cli.ts onboarding-questions --workspace <dir> [--status open|answered|dismissed|all] [--json]
//   node v2/cli.ts answer-question --workspace <dir> --id <question-id> --answer "<text>" [--by human:owner] [--json]
//   node v2/cli.ts owner-answers --workspace <dir> [--status active|revoked|all] [--json]
//   node v2/cli.ts owner-answers --workspace <dir> --edit <answer-id> --answer "<text>" [--by human:owner] [--json]
//   node v2/cli.ts owner-answers --workspace <dir> --revoke <answer-id> [--json]
//   node v2/cli.ts discover --workspace <dir> [--web-url <url>] [--actor <name>] [--schema <file> ...] [--max-routes N] [--max-depth N] [--max-duration-ms N] [--no-crawl] [--allow-remote-target] [--json]
//   node v2/cli.ts discovery-ledger --workspace <dir> [--status pending|approved|dismissed|stale|all] [--json]
//   node v2/cli.ts decide-discovery --workspace <dir> --id <id> --status approved|dismissed [--statement "<text>"] [--by human:<name>] [--rationale "..."] [--json]
//   node v2/cli.ts perf-profile --workspace <dir> [--case <case-id> | --spec <file> | --route <path> ...] [--web-url <url>] [--api-url <url>] [--actor <name>] [--max-routes N] [--max-duration-ms N] [--large-payload-bytes N] [--allow-remote-target] [--out <file.md>] [--json]
//   node v2/cli.ts perf-synth --workspace <dir> --journey <id> [--correlations <file.json>] [--batch-per-host N] [--verify] [--web-url <url>] [--api-url <url>] [--actor <name>] [--allow-remote-target] [--json]
//   node v2/cli.ts perf-approve --workspace <dir> --journey <id> --by human:<name> --max-vus N --max-duration-s N --max-rps N [--expires-at <ISO time>] [--json]
//   node v2/cli.ts perf-approvals --workspace <dir> [--status active|revoked|all] [--json]
//   node v2/cli.ts perf-approvals --workspace <dir> --revoke <approval-id> [--json]
//   node v2/cli.ts perf-run --workspace <dir> --approval <approval-id> [--vus N] [--duration-s N] [--rps N] [--web-url <url>] [--api-url <url>] [--allow-remote-target] [--out <file.md>] [--json]
//   node v2/cli.ts perf-export --workspace <dir> --journey <id> --out <new-dir> [--json]
//   node v2/cli.ts deliver-decisions --workspace <dir> [--channel pr-check|chat|tracker ...] [--out <dir>] [--block-on-decision all|smoke-only] [--suite regression|smoke|merge|nightly|release] [--pr-ref <ref>] [--force] [--json]
//   node v2/cli.ts ingest-decision --workspace <dir> [--source pr|chat|tracker|cli] [--event <file.json>] [--comment "<text>"] [--by <actor>] [--ref <external-ref>] [--event-id <id>] [--resume] [resume run flags] [--with-visual]
//   node v2/cli.ts publish-specs --workspace <dir> --target-repo <dir> [--branch <name>] [--base-branch <name>] [--spec-prefix <dir>] [--case <id> ...] [--area <area> ...] [--out <dir>] [--dry-run] [--commit] [--no-git] [--allow-dirty] [--allow-existing-branch] [--allow-default-branch] [--require-verified] [--json]
//   node v2/cli.ts export --workspace <dir> --out <bundle-dir>
//   node v2/cli.ts score --workspace <dir> [--out <bundle-dir>]
//   node v2/cli.ts report --workspace <dir> [--out <file.md>] [--json]
//   node v2/cli.ts prd-analysis --workspace <dir> [--out <file.md>] [--json]
//   node v2/cli.ts compare --v1 <dir-or-scorecard> --v2 <dir-or-scorecard> [--out <file.md>]
//   node v2/cli.ts visual-check --workspace <dir> [--web-url <url>] [--screen <id> ...] [--allow-remote-target] [--out <file.md>] [--compare] [--compare-max-usd <N>] [--compare-max-screens <N>] [--allow-external-visual-compare] [--json]
//   node v2/cli.ts visual-baseline approve --workspace <dir> --screen <id> [--by human:<name>] [--app-build <id>] [--json]
//   node v2/cli.ts visual-baseline list --workspace <dir> [--json]
//
// Exit codes for run/resume/decide --resume/ingest-decision --resume: 0 green,
// 1 real failure, 2 waiting for a human decision, 3 infrastructure problem or
// paused run (v2/exit-codes.ts). An open onboarding question never changes the
// code of an ordinary run; with `--suite release` it exits 2, and questions that
// cannot be read exit 3. publish-specs exits 0 on success (including
// --dry-run), 2 when blocked by a pending human decision, and 3 on invalid
// input, lint, symlink, git or other infrastructure errors.
//
// `discover` (v2/discovery/discover.ts) looks at the application before the
// pipeline: it opens pages, sends nothing and reads API descriptions. Its three
// commands exit 0, or 3 when something was refused or failed. What it finds never
// changes the code of a run.
//
// `perf-profile` (v2/perf/profile.ts) watches the network calls of one spec or of
// a list of routes and saves what it saw as advice. It exits 0 when a profile was
// saved, whatever it found, and 3 when something was refused or failed. It never
// changes the code of a run.
//
// `perf-synth` (v2/perf/synth.ts) turns a saved profile into a k6 load script and,
// with `--verify`, replays it once and compares it with the profile. It exits 0
// when the script was saved and, if asked for, checked without a difference. A
// value without a rule, a difference and every other problem exit 3.
//
// `perf-approve`, `perf-approvals` (v2/perf/approvals.ts) and `perf-run`
// (v2/perf/run.ts) put a small load on a target, and only with the approval of a
// person for one checked script, its hosts and three caps. `perf-run` exits 0 only
// when journeys ran to their end, every answer was like the recorded one and every
// cap held. `perf-export` (v2/perf/export.ts) writes the script for a larger test
// on other infrastructure. A refusal, a run that failed and every other problem
// exit 3. None of them changes the code of a run of the pipeline.
//
// Visual checks (v2/visual-check.ts) are advisory: `visual-check` exits 0 for
// ok, advisory findings or a skip without visual references, and 3 on invalid
// input, a security refusal or a capture error. `--with-visual` never changes
// a functional exit code, except that a visual capture error on an otherwise
// green run exits 3, and it stays Step 1 only (`$0`). `visual-check --compare`
// (Step 2, v2/visual-compare.ts) runs only with a comparison adapter injected
// through `CliDeps.visualComparer`; without one it exits 3, an external
// adapter also needs `--allow-external-visual-compare`, and the budget flags
// are refused without `--compare`.
//
// `visual-baseline approve` (v2/visual-baselines.ts) is the only way to a live
// baseline: a person accepts the screenshot of the latest `visual-check`. It
// exits 0, or 3 when nothing was approved. `visual-baseline list` writes nothing
// and exits 3 when a listed baseline would be refused in a comparison.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../control/lib.ts';
import { createDefaultAdapters, type AdapterRegistry } from './adapters/index.ts';
import { initWorkspace, loadWorkspaceMeta, controlDirFor } from './orchestrator/workspace.ts';
import { initProjectWorkspace } from './orchestrator/project-init.ts';
import { loadBuiltinTokenMartProfile, loadEffectiveProfile, type TargetProfile } from './profile.ts';
import { loadRunState, spendingJobs, summarizeCosts } from './orchestrator/state.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from './orchestrator/engine.ts';
import { resolveStageRange } from './orchestrator/stages.ts';
import {
  EXIT_CODES,
  parseDecisionBlockingPolicy,
  resolvePipelineExitCode,
  type DecisionBlockingPolicy,
  type ExitCodeResolution,
} from './exit-codes.ts';
import {
  applyDecisionAndResume,
  createFileDeliveryConnector,
  deliverPendingDecisions,
  parseDecisionCommand,
  loadInboxFailClosed,
  parseInboundDecisionEvent,
  readDecisionInputFile,
  validateDecisionChannel,
  validateEditedPayload,
  type ApplyDecisionResult,
  type InboundDecisionEvent,
} from './decision-delivery.ts';
import { loadRolesManifest, mergeProfileModels } from './roles.ts';
import type { BudgetOverride } from './roles.ts';
import { decideItem, loadInbox, renderInboxMarkdown } from './inbox.ts';
import { validateAppBuild } from './orchestrator/engine.ts';
import type { RepairProposal } from './schemas.ts';
import type { RunRecord } from './orchestrator/runner.ts';
import {
  CASE_ID_RE,
  approveRepairProposal as approveRepairProposalImpl,
  defaultCaseExecutor,
  newExecutionId,
  rejectRepairProposal as rejectRepairProposalImpl,
  reopenRepairTransition as reopenRepairTransitionImpl,
  runCase,
  type CaseExecutor,
} from './orchestrator/repair-transition.ts';
import { exportBundle } from './export-bundle.ts';
import { loadArmSnapshot, renderComparisonMarkdown } from './compare.ts';
import { writeRunReport } from './report.ts';
import { writePrdAnalysis } from './prd-analysis.ts';
import { validateSuiteSelectionInput, type SuiteSelectionResult } from './orchestrator/suite-selection.ts';
import { validateResetPolicy, type ResetPolicy, type WorkspaceTestDataPlan } from './orchestrator/test-data.ts';
import { publishApprovedSpecs, SpecPublicationBlockedError } from './spec-publish.ts';
import {
  SUGGESTION_STATUSES,
  decideCaseSuggestion,
  loadCaseSuggestionsFailClosed,
  renderSuggestionsMarkdown,
  suggestCases,
  validateSuggestionArea,
} from './case-suggestions.ts';
import { intakeRequirements, openInputsTarget, validateIntakeMode, validateSourceStatus } from './requirements-intake.ts';
import { loadOwnerAnswersFailClosed, renderOwnerAnswersMarkdown } from './owner-answers.ts';
import { answerOnboardingQuestion, editOwnerAnswer, revokeOwnerAnswer } from './owner-answer-changes.ts';
import {
  ONBOARDING_QUESTION_STATUSES,
  currentOnboardingQuestions,
  renderOnboardingQuestionsMarkdown,
  tracksOnboardingQuestions,
} from './onboarding-questions.ts';
import {
  VISUAL_SCREENS_FILE,
  combineVisualExitCode,
  resolveVisualReportOutPath,
  runVisualCheck,
  visualPostStepDecision,
  writeVisualReportCopy,
  type RunVisualCheckOptions,
  type VisualCheckResult,
} from './visual-check.ts';
import { approveVisualBaseline, listVisualBaselines, renderVisualBaselinesMarkdown } from './visual-baselines.ts';
import type { VisualCompareAdapter, VisualCompareRunOptions } from './visual-compare.ts';
import { discover, type DiscoverOptions, type DiscoverResult } from './discovery/discover.ts';
import {
  DISCOVERY_STATUSES,
  currentDiscoveryLedger,
  decideDiscoveryItem,
  renderDiscoveryLedgerMarkdown,
  summarizeDiscovery,
} from './discovery/ledger.ts';
import { approvePerfRun, listPerfApprovals, revokePerfApproval, type ListedApproval } from './perf/approvals.ts';
import { perfExport } from './perf/export.ts';
import { perfProfile, type PerfProfileOptions, type PerfProfileResult } from './perf/profile.ts';
import { formatBytes, loadRunRows } from './perf/render.ts';
import { perfRun, type PerfRunOptions, type PerfRunResult } from './perf/run.ts';
import { perfSynth, type PerfSynthOptions, type PerfSynthResult } from './perf/synth.ts';
import { APPROVAL_STATUSES, PerfSynthError, type ApprovalStatus, type PerfApproval } from './perf/types.ts';

function parseFlags(args: string[], command: string) {
  const stringFlags = new Set([
    'scenario',
    'project',
    'workspace',
    'app-build',
    'concurrency',
    'run-usd-cap',
    'role-token-cap',
    'job-turn-cap',
    'role-usd-cap',
    'block-on-decision',
    'from',
    'to',
    'only',
    'loop',
    'suite',
    'flow',
    'ticket',
    'pr-ref',
    'reset-policy',
    'id',
    'status',
    'by',
    'rationale',
    'file',
    'cases',
    'out',
    'v1',
    'v2',
    'channel',
    'source',
    'event',
    'comment',
    'ref',
    'event-id',
    'target-repo',
    'branch',
    'base-branch',
    'spec-prefix',
    'case',
    'area',
    'focus',
    'max-cases',
    'doc',
    'design',
    'tickets',
    'mode',
    'web-url',
    'screen',
    'compare-max-usd',
    'compare-max-screens',
    'answer',
    'edit',
    'revoke',
    'actor',
    'schema',
    'max-routes',
    'max-depth',
    'max-duration-ms',
    'statement',
    'spec',
    'route',
    'api-url',
    'large-payload-bytes',
    'journey',
    'correlations',
    'batch-per-host',
    'max-vus',
    'max-duration-s',
    'max-rps',
    'expires-at',
    'approval',
    'vus',
    'duration-s',
    'rps',
    'profile',
  ]);
  const allowedByCommand: Record<string, string[]> = {
    init: ['scenario', 'project', 'profile', 'workspace', 'allow-remote-target', 'help'],
    run: [
      'workspace',
      'app-build',
      'concurrency',
      'run-usd-cap',
      'role-token-cap',
      'job-turn-cap',
      'role-usd-cap',
      'block-on-decision',
      'auto-accept-strategy',
      'allow-fallback',
      'allow-remote-target',
      'from',
      'to',
      'only',
      'loop',
      'suite',
      'flow',
      'ticket',
      'pr-ref',
      'reset-policy',
      'with-visual',
      'help',
    ],
    resume: [
      'workspace',
      'app-build',
      'concurrency',
      'run-usd-cap',
      'role-token-cap',
      'job-turn-cap',
      'role-usd-cap',
      'block-on-decision',
      'auto-accept-strategy',
      'allow-fallback',
      'allow-remote-target',
      'from',
      'to',
      'only',
      'loop',
      'suite',
      'flow',
      'ticket',
      'pr-ref',
      'reset-policy',
      'with-visual',
      'help',
    ],
    status: ['workspace', 'json', 'help'],
    inbox: ['workspace', 'json', 'help'],
    decide: [
      'workspace',
      'id',
      'status',
      'by',
      'rationale',
      'file',
      'resume',
      'app-build',
      'block-on-decision',
      'suite',
      'flow',
      'ticket',
      'pr-ref',
      'reset-policy',
      'from',
      'to',
      'only',
      'loop',
      'concurrency',
      'allow-fallback',
      'auto-accept-strategy',
      'allow-remote-target',
      'run-usd-cap',
      'role-token-cap',
      'job-turn-cap',
      'role-usd-cap',
      'with-visual',
      'help',
    ],
    'deliver-decisions': ['workspace', 'channel', 'out', 'block-on-decision', 'suite', 'pr-ref', 'force', 'json', 'help'],
    'ingest-decision': [
      'workspace',
      'source',
      'event',
      'comment',
      'by',
      'ref',
      'event-id',
      'resume',
      'app-build',
      'block-on-decision',
      'suite',
      'flow',
      'ticket',
      'pr-ref',
      'reset-policy',
      'from',
      'to',
      'only',
      'loop',
      'concurrency',
      'allow-fallback',
      'auto-accept-strategy',
      'allow-remote-target',
      'run-usd-cap',
      'role-token-cap',
      'job-turn-cap',
      'role-usd-cap',
      'with-visual',
      'help',
    ],
    'publish-specs': [
      'workspace',
      'target-repo',
      'branch',
      'base-branch',
      'spec-prefix',
      'case',
      'area',
      'out',
      'dry-run',
      'commit',
      'no-git',
      'allow-dirty',
      'allow-existing-branch',
      'allow-default-branch',
      'require-verified',
      'json',
      'help',
    ],
    'suggest-cases': [
      'workspace',
      'area',
      'focus',
      'source',
      'ticket',
      'max-cases',
      'allow-fallback',
      'reopen',
      'json',
      'help',
    ],
    suggestions: ['workspace', 'area', 'status', 'json', 'help'],
    'decide-suggestion': [
      'workspace',
      'id',
      'status',
      'by',
      'rationale',
      'file',
      'no-promote',
      'json',
      'help',
    ],
    'intake-requirements': [
      'workspace',
      'doc',
      'design',
      'tickets',
      'mode',
      'status',
      'replace',
      'json',
      'help',
    ],
    'onboarding-questions': ['workspace', 'status', 'json', 'help'],
    'answer-question': ['workspace', 'id', 'answer', 'by', 'json', 'help'],
    'owner-answers': ['workspace', 'status', 'edit', 'revoke', 'answer', 'by', 'json', 'help'],
    discover: [
      'workspace',
      'web-url',
      'actor',
      'schema',
      'max-routes',
      'max-depth',
      'max-duration-ms',
      'no-crawl',
      'allow-remote-target',
      'json',
      'help',
    ],
    'discovery-ledger': ['workspace', 'status', 'json', 'help'],
    'decide-discovery': ['workspace', 'id', 'status', 'statement', 'by', 'rationale', 'json', 'help'],
    'perf-profile': [
      'workspace',
      'case',
      'spec',
      'route',
      'web-url',
      'api-url',
      'actor',
      'max-routes',
      'max-duration-ms',
      'large-payload-bytes',
      'allow-remote-target',
      'out',
      'json',
      'help',
    ],
    'perf-synth': [
      'workspace',
      'journey',
      'correlations',
      'batch-per-host',
      'verify',
      'web-url',
      'api-url',
      'actor',
      'allow-remote-target',
      'json',
      'help',
    ],
    'perf-approve': ['workspace', 'journey', 'by', 'max-vus', 'max-duration-s', 'max-rps', 'expires-at', 'json', 'help'],
    'perf-approvals': ['workspace', 'status', 'revoke', 'json', 'help'],
    'perf-run': ['workspace', 'approval', 'vus', 'duration-s', 'rps', 'web-url', 'api-url', 'allow-remote-target', 'out', 'json', 'help'],
    'perf-export': ['workspace', 'journey', 'out', 'json', 'help'],
    retest: ['workspace', 'cases', 'allow-remote-target', 'help'],
    export: ['workspace', 'out', 'help'],
    score: ['workspace', 'out', 'help'],
    report: ['workspace', 'out', 'json', 'help'],
    'prd-analysis': ['workspace', 'out', 'json', 'help'],
    compare: ['v1', 'v2', 'out', 'help'],
    'visual-check': [
      'workspace',
      'web-url',
      'screen',
      'out',
      'compare',
      'compare-max-usd',
      'compare-max-screens',
      'allow-external-visual-compare',
      'allow-remote-target',
      'json',
      'help',
    ],
    'visual-baseline': ['workspace', 'screen', 'by', 'app-build', 'json', 'help'],
  };
  const allowed = allowedByCommand[command] ?? ['help'];
  const multipleFlags = new Set(['role-usd-cap', 'flow', 'ticket', 'channel', 'case', 'area', 'screen']);
  if (command === 'suggest-cases') {
    multipleFlags.add('source');
    multipleFlags.delete('area');
  }
  if (command === 'suggestions') multipleFlags.delete('area');
  if (command === 'intake-requirements') {
    multipleFlags.add('doc');
    multipleFlags.add('design');
  }
  if (command === 'discover') multipleFlags.add('schema');
  if (command === 'perf-profile') multipleFlags.add('route');
  const singleOnly: Record<string, string[]> = {
    'intake-requirements': ['workspace', 'tickets', 'mode', 'status'],
    'visual-baseline': ['workspace', 'screen', 'by', 'app-build'],
    discover: ['workspace', 'web-url', 'actor', 'max-routes', 'max-depth', 'max-duration-ms'],
    'discovery-ledger': ['workspace', 'status'],
    'decide-discovery': ['workspace', 'id', 'status', 'statement', 'by', 'rationale'],
    'perf-profile': ['workspace', 'case', 'spec', 'web-url', 'api-url', 'actor', 'max-routes', 'max-duration-ms', 'large-payload-bytes', 'out'],
    'perf-synth': ['workspace', 'journey', 'correlations', 'batch-per-host', 'web-url', 'api-url', 'actor'],
    'perf-approve': ['workspace', 'journey', 'by', 'max-vus', 'max-duration-s', 'max-rps', 'expires-at'],
    'perf-approvals': ['workspace', 'status', 'revoke'],
    'perf-run': ['workspace', 'approval', 'vus', 'duration-s', 'rps', 'web-url', 'api-url', 'out'],
    'perf-export': ['workspace', 'journey', 'out'],
  };
  const singleOnlyFlags = new Set<string>(singleOnly[command] ?? []);
  const options = Object.fromEntries(
    allowed.map((name) => [
      name,
      {
        type: stringFlags.has(name) ? 'string' : 'boolean',
        ...(multipleFlags.has(name) || singleOnlyFlags.has(name) ? { multiple: true } : {}),
      },
    ]),
  ) as NonNullable<Parameters<typeof parseArgs>[0]>['options'];
  const parsed = parseArgs({ args, options, strict: true, allowPositionals: false });
  for (const name of singleOnlyFlags) {
    const value = parsed.values[name];
    if (Array.isArray(value)) {
      if (value.length > 1) throw new Error(`--${name} may only be specified once`);
      parsed.values[name] = value[0];
    }
  }
  const get = (name: string): string | undefined => {
    const value = parsed.values[name];
    return typeof value === 'string' ? value : undefined;
  };
  const getAll = (name: string): string[] => {
    const value = parsed.values[name];
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
    return typeof value === 'string' ? [value] : [];
  };
  const has = (name: string): boolean => parsed.values[name] !== undefined;
  return { get, getAll, has };
}

/**
 * Resolve the application build identifier for `run` and `resume`: an explicit
 * `--app-build` value (even an empty one) is validated as supplied; otherwise
 * a non-blank `QA_APP_BUILD` is validated, and a missing or blank one is ignored.
 */
export function resolveCliAppBuild(
  flagValue: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (flagValue !== undefined) return validateAppBuild(flagValue, '--app-build');
  const envValue = env?.QA_APP_BUILD;
  if (envValue === undefined) return undefined;
  if (typeof envValue === 'string' && envValue.trim() === '') return undefined;
  return validateAppBuild(envValue, 'QA_APP_BUILD');
}

function usage(): void {
  console.error(
    [
      'usage: node v2/cli.ts <command> [options]',
      '  init    --scenario <name> [--profile <file.yaml>] --workspace <dir> | --project <file.yaml> [--allow-remote-target] --workspace <dir>',
      '  run     --workspace <dir> [--app-build <id>] [--concurrency N] [--run-usd-cap N] [--role-token-cap N] [--job-turn-cap N] [--role-usd-cap role=N ...] [--auto-accept-strategy] [--allow-fallback] [--allow-remote-target] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>] [--reset-policy per-spec|flow-aware] [--with-visual]',
      '  resume  --workspace <dir> [--app-build <id>] [--concurrency N] [--run-usd-cap N] [--role-token-cap N] [--job-turn-cap N] [--role-usd-cap role=N ...] [--auto-accept-strategy] [--allow-fallback] [--allow-remote-target] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>] [--reset-policy per-spec|flow-aware] [--with-visual]',
      '  status  --workspace <dir> [--json]',
      '  inbox   --workspace <dir> [--json]',
      '  decide  --workspace <dir> --id <id> --status approved|rejected|edited [--by human:owner] [--rationale "..."] [--file edited.json] [--resume] [--app-build <id>] [--concurrency N] [--run-usd-cap N] [--role-token-cap N] [--job-turn-cap N] [--role-usd-cap role=N ...] [--auto-accept-strategy] [--allow-fallback] [--allow-remote-target] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>] [--reset-policy per-spec|flow-aware] [--with-visual]',
      '  suggest-cases --workspace <dir> --area <area> [--focus "<text>"] [--source <id> ...] [--ticket <key> ...] [--max-cases N] [--allow-fallback] [--reopen] [--json]',
      '  suggestions --workspace <dir> [--area <area>] [--status pending|accepted|rejected|edited|all] [--json]',
      '  decide-suggestion --workspace <dir> --id <id> --status accepted|rejected|edited [--by human:owner] [--rationale "..."] [--file edited-case.json] [--no-promote] [--json]',
      '  intake-requirements --workspace <dir> [--doc <file> ...] [--design <file> ...] [--tickets <file.json>] [--mode auto|free-text|tagged-only] [--status current|stale|unknown] [--replace] [--json]',
      '  onboarding-questions --workspace <dir> [--status open|answered|dismissed|all] [--json]',
      '  answer-question --workspace <dir> --id <question-id> --answer "<text>" [--by human:owner] [--json]',
      '  owner-answers --workspace <dir> [--status active|revoked|all] [--json] | --edit <answer-id> --answer "<text>" [--by human:owner] [--json] | --revoke <answer-id> [--json]',
      '  discover --workspace <dir> [--web-url <url>] [--actor <name>] [--schema <file> ...] [--max-routes N] [--max-depth N] [--max-duration-ms N] [--no-crawl] [--allow-remote-target] [--json]',
      '  discovery-ledger --workspace <dir> [--status pending|approved|dismissed|stale|all] [--json]',
      '  decide-discovery --workspace <dir> --id <id> --status approved|dismissed [--statement "<text>"] [--by human:<name>] [--rationale "..."] [--json]',
      '  perf-profile --workspace <dir> [--case <case-id> | --spec <file> | --route <path> ...] [--web-url <url>] [--api-url <url>] [--actor <name>] [--max-routes N] [--max-duration-ms N] [--large-payload-bytes N] [--allow-remote-target] [--out <file.md>] [--json]',
      '  perf-synth --workspace <dir> --journey <id> [--correlations <file.json>] [--batch-per-host N] [--verify] [--web-url <url>] [--api-url <url>] [--actor <name>] [--allow-remote-target] [--json]',
      '  perf-approve --workspace <dir> --journey <id> --by human:<name> --max-vus N --max-duration-s N --max-rps N [--expires-at <ISO time>] [--json]',
      '  perf-approvals --workspace <dir> [--status active|revoked|all] [--json] | --revoke <approval-id> [--json]',
      '  perf-run --workspace <dir> --approval <approval-id> [--vus N] [--duration-s N] [--rps N] [--web-url <url>] [--api-url <url>] [--allow-remote-target] [--out <file.md>] [--json]',
      '  perf-export --workspace <dir> --journey <id> --out <new-dir> [--json]',
      '  deliver-decisions --workspace <dir> [--channel pr-check|chat|tracker ...] [--out <dir>] [--block-on-decision all|smoke-only] [--suite regression|smoke|merge|nightly|release] [--pr-ref <ref>] [--force] [--json]',
      '  ingest-decision --workspace <dir> [--source pr|chat|tracker|cli] [--event <file.json>] [--comment "<text>"] [--by <actor>] [--ref <external-ref>] [--event-id <id>] [--resume] [--app-build <id>] [--concurrency N] [--run-usd-cap N] [--role-token-cap N] [--job-turn-cap N] [--role-usd-cap role=N ...] [--auto-accept-strategy] [--allow-fallback] [--allow-remote-target] [--block-on-decision all|smoke-only] [--from <stage>] [--to <stage>] [--only <stage>] [--loop authoring|execution] [--suite regression|smoke|merge|nightly|release] [--flow <flow> ...] [--ticket <key> ...] [--pr-ref <ref>] [--reset-policy per-spec|flow-aware] [--with-visual]',
      '  publish-specs --workspace <dir> --target-repo <dir> [--branch <name>] [--base-branch <name>] [--spec-prefix <dir>] [--case <id> ...] [--area <area> ...] [--out <dir>] [--dry-run] [--commit] [--no-git] [--allow-dirty] [--allow-existing-branch] [--allow-default-branch] [--require-verified] [--json]',
      '  retest  --workspace <dir> --cases <case-id,...> [--allow-remote-target]',
      '  export  --workspace <dir> --out <bundle-dir>',
      '  score   --workspace <dir> [--out <bundle-dir>]',
      '  report  --workspace <dir> [--out <file.md>] [--json]',
      '  prd-analysis --workspace <dir> [--out <file.md>] [--json]',
      '  compare --v1 <dir-or-scorecard> --v2 <dir-or-scorecard> [--out <file.md>]',
      '  visual-check --workspace <dir> [--web-url <url>] [--screen <id> ...] [--allow-remote-target] [--out <file.md>] [--compare] [--compare-max-usd <N>] [--compare-max-screens <N>] [--allow-external-visual-compare] [--json]',
      '  visual-baseline approve --workspace <dir> --screen <id> [--by human:<name>] [--app-build <id>] [--json]',
      '  visual-baseline list --workspace <dir> [--json]',
    ].join('\n'),
  );
}

export type CliDeps = {
  runPipeline?: (opts: EngineOptions) => Promise<EngineOutcome>;
  createDefaultAdapters?: () => AdapterRegistry;
  /** The advisory visual check (`visual-check`, `--with-visual`); injectable for tests. */
  runVisualCheck?: (opts: RunVisualCheckOptions) => Promise<VisualCheckResult>;
  /**
   * The Step 2 comparison adapter for `visual-check --compare`. None is
   * configured by default, so `--compare` fails closed (exit 3) and the
   * default cost stays `$0`.
   */
  visualComparer?: VisualCompareAdapter;
  /** One discovery run (`discover`); injectable for tests. */
  discover?: (opts: DiscoverOptions) => Promise<DiscoverResult>;
  /** One performance profile (`perf-profile`); injectable for tests. */
  perfProfile?: (opts: PerfProfileOptions) => Promise<PerfProfileResult>;
  /** One load script (`perf-synth`); injectable for tests. */
  perfSynth?: (opts: PerfSynthOptions) => Promise<PerfSynthResult>;
  /** One approved load run (`perf-run`); injectable for tests. */
  perfRun?: (opts: PerfRunOptions) => Promise<PerfRunResult>;
};

type EngineRunConfig = {
  policy: DecisionBlockingPolicy;
  hardGate: boolean;
  runOptions: Omit<EngineOptions, 'workspaceDir'>;
  pipeline: (opts: EngineOptions) => Promise<EngineOutcome>;
};

/** The workspace's effective target profile, falling back to the built-in profile for bench workspaces. */
function resolveCliProfile(ws: string): TargetProfile {
  return loadEffectiveProfile(controlDirFor(ws)) ?? loadBuiltinTokenMartProfile();
}

/** Shared resume run-flag resolution for `decide --resume` and `ingest-decision --resume`. */
function buildResumeConfig(
  f: ReturnType<typeof parseFlags>,
  deps: CliDeps,
  ws: string,
): EngineRunConfig {
  const policy = parseDecisionBlockingPolicy(f.get('block-on-decision'));
  const appBuild = resolveCliAppBuild(f.get('app-build'));
  const resetPolicyRaw = f.get('reset-policy');
  const resetPolicy = resetPolicyRaw === undefined ? undefined : validateResetPolicy(resetPolicyRaw);
  const suiteSelection = validateSuiteSelectionInput({
    suite: f.get('suite'),
    flows: f.getAll('flow'),
    tickets: f.getAll('ticket'),
    prRef: f.get('pr-ref'),
  });
  const profile = resolveCliProfile(ws);
  resolveStageRange(
    {
      from: f.get('from'),
      to: f.get('to'),
      only: f.get('only'),
      loop: f.get('loop'),
    },
    profile,
  );
  const concurrency = Number(f.get('concurrency') ?? '2');
  const roleUsdCaps: Record<string, number> = {};
  for (const raw of f.getAll('role-usd-cap')) {
    const equals = raw.indexOf('=');
    if (equals <= 0 || equals === raw.length - 1) throw new Error('--role-usd-cap must use role=N');
    roleUsdCaps[raw.slice(0, equals)] = Number(raw.slice(equals + 1));
  }
  const budgetOverride: BudgetOverride = {};
  if (f.get('run-usd-cap') !== undefined) budgetOverride.run_usd_cap = Number(f.get('run-usd-cap'));
  if (f.get('role-token-cap') !== undefined) budgetOverride.role_token_cap = Number(f.get('role-token-cap'));
  if (f.get('job-turn-cap') !== undefined) budgetOverride.job_turn_cap = Number(f.get('job-turn-cap'));
  if (Object.keys(roleUsdCaps).length > 0) budgetOverride.role_usd_caps = roleUsdCaps;
  const adapters = (deps.createDefaultAdapters ?? createDefaultAdapters)();
  const pipeline = deps.runPipeline ?? runPipeline;
  return {
    policy,
    hardGate: suiteSelection.mode === 'release',
    pipeline,
    runOptions: {
      adapters,
      concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? concurrency : 2,
      autoAcceptStrategy: f.has('auto-accept-strategy'),
      allowFallback: f.has('allow-fallback'),
      allowRemoteTarget: f.has('allow-remote-target'),
      budgetOverride: Object.keys(budgetOverride).length > 0 ? budgetOverride : undefined,
      appBuild,
      ...(resetPolicy !== undefined ? { resetPolicy } : {}),
      fromStage: f.get('from'),
      toStage: f.get('to'),
      onlyStage: f.get('only'),
      loop: f.get('loop') as 'authoring' | 'execution' | undefined,
      suite: suiteSelection.mode,
      flows: suiteSelection.flows,
      tickets: suiteSelection.tickets,
      prRef: suiteSelection.prRef,
    },
  };
}

type FinalExit = { code: number; reason: string };

/** The exit code and reason a decision command reports (the line `printDecisionResult` prints last). */
function decisionExit(result: ApplyDecisionResult): FinalExit {
  if (result.exitResolution) return { code: result.exitResolution.code, reason: result.exitResolution.reason };
  if (result.exitCode !== undefined) return { code: result.exitCode, reason: result.reason ?? 'awaiting_decision' };
  return { code: EXIT_CODES.INFRA_OR_PAUSED, reason: 'no_exit_resolution' };
}

const VISUAL_RESULT_STATUSES: readonly string[] = ['ok', 'advisory_findings', 'skipped'];

function printVisualSummary(result: VisualCheckResult, label: string): void {
  if (result.status === 'skipped') {
    console.log(`${label}: skipped (no visual references in ${VISUAL_SCREENS_FILE})`);
    return;
  }
  const summary = result.report.summary;
  console.log(`${label}: ${result.status} (${summary.screens_checked} screen(s), ${summary.findings_total} advisory finding(s))`);
  for (const screen of result.report.screens) {
    for (const finding of screen.findings) console.log(`  advisory: ${screen.screen_id}: ${finding.check}: ${finding.message}`);
  }
  const comparison = result.report.comparison;
  if (comparison) {
    const counts = comparison.summary;
    console.log(
      `visual comparison (advisory): ${comparison.adapter.name} (${comparison.adapter.model}, family ${comparison.adapter.model_family}): ${counts.screens_compared} compared, ${counts.screens_skipped_identical} identical, ${counts.screens_skipped_prefilter} pre-filtered, ${counts.screens_skipped_budget} budget-skipped${counts.screens_skipped_no_reference > 0 ? `, ${counts.screens_skipped_no_reference} without a current reference` : ''}; ${counts.findings_total} finding(s); ${comparison.usage.adapter_calls} call(s), ${comparison.usage.tokens} tokens, USD ${comparison.usage.usd}${comparison.budget_stopped ? `; budget stopped (${comparison.budget_stop_reason})` : ''}`,
    );
    if (comparison.live_baseline) console.log(`  ${comparison.live_baseline.screens} screen(s) against a live baseline. ${comparison.live_baseline.scope_note}`);
    for (const record of comparison.screens) {
      for (const finding of record.findings) {
        console.log(`  advisory: ${record.screen_id}: comparison ${finding.severity} ${finding.category}: ${finding.summary}`);
      }
    }
  }
  console.log(`visual report: ${result.reportMarkdownPath}`);
}

function parseCompareMaxUsd(raw: string): number {
  const value = Number(raw);
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw) || !Number.isFinite(value) || value <= 0) {
    throw new Error(`--compare-max-usd must be a positive number of USD (got ${JSON.stringify(raw.slice(0, 40))})`);
  }
  return value;
}

function parseCompareMaxScreens(raw: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`--compare-max-screens must be a positive integer (got ${JSON.stringify(raw.slice(0, 40))})`);
  }
  return value;
}

/**
 * `visual-check` Step 2 options, failing closed: the comparison flags need
 * `--compare`; `--compare` needs an injected adapter; an external adapter
 * (`external !== false`) needs `--allow-external-visual-compare`.
 */
function resolveVisualCompareFlags(f: ReturnType<typeof parseFlags>, deps: CliDeps): VisualCompareRunOptions | undefined {
  const dependent = ['compare-max-usd', 'compare-max-screens', 'allow-external-visual-compare'].filter((name) => f.has(name));
  if (!f.has('compare')) {
    if (dependent.length > 0) throw new Error(`${dependent.map((name) => `--${name}`).join(', ')} require(s) --compare`);
    return undefined;
  }
  const maxUsdRaw = f.get('compare-max-usd');
  const maxScreensRaw = f.get('compare-max-screens');
  const budget = {
    ...(maxUsdRaw !== undefined ? { maxUsd: parseCompareMaxUsd(maxUsdRaw) } : {}),
    ...(maxScreensRaw !== undefined ? { maxScreens: parseCompareMaxScreens(maxScreensRaw) } : {}),
  };
  const adapter = deps.visualComparer;
  if (!adapter) {
    throw new Error(
      '--compare needs a configured visual comparison adapter (a cross-family vision model or an enterprise Visual AI engine); none is configured, so no comparison runs and nothing is spent. An external provider also needs --allow-external-visual-compare.',
    );
  }
  const allowExternal = f.has('allow-external-visual-compare');
  if (adapter.external !== false && !allowExternal) {
    throw new Error(
      `visual comparison adapter ${JSON.stringify(String(adapter.name).slice(0, 80))} is external (it may send screenshots off this machine): pass --allow-external-visual-compare to approve it`,
    );
  }
  return { adapter, ownerApprovedExternal: allowExternal, budget };
}

/**
 * The advisory `--with-visual` post-step. It runs only after a run whose
 * execution completed without pausing; its findings never change the
 * functional code. A visual error turns only a green run into 3 (it never
 * masks a functional 1 or 2).
 */
async function runVisualPostStep(
  ws: string,
  outcome: EngineOutcome | undefined,
  functional: FinalExit,
  deps: CliDeps,
  allowRemoteTarget: boolean,
): Promise<FinalExit> {
  const decision = visualPostStepDecision(outcome, functional.code);
  if (decision.run === false) {
    console.log(`visual check: not run (${decision.reason})`);
    return functional;
  }
  try {
    const result = await (deps.runVisualCheck ?? runVisualCheck)({
      workspaceDir: ws,
      ...(allowRemoteTarget ? { allowRemoteTarget } : {}),
    });
    if (!result || !VISUAL_RESULT_STATUSES.includes(result.status)) throw new Error('visual check returned an unknown status');
    printVisualSummary(result, 'visual check (advisory)');
    return functional;
  } catch (error) {
    console.error(`v2 error: visual check failed: ${(error as Error).message}`);
    const code = combineVisualExitCode(functional.code, 'error');
    return code === functional.code ? functional : { code, reason: 'visual_check_error' };
  }
}

/** `visual-baseline approve` and `visual-baseline list`; every refusal is exit 3. */
function visualBaselineCommand([action, ...args]: string[]): number {
  try {
    if (action === '--help') {
      usage();
      return EXIT_CODES.GREEN;
    }
    if (action !== 'approve' && action !== 'list') throw new Error('visual-baseline needs an action: approve or list');
    const f = parseFlags(args, 'visual-baseline');
    if (f.has('help')) {
      usage();
      return EXIT_CODES.GREEN;
    }
    const ws = f.get('workspace');
    if (!ws) throw new Error('--workspace is required');
    if (action === 'list') {
      const extra = ['screen', 'by', 'app-build'].filter((name) => f.has(name));
      if (extra.length > 0) throw new Error(`${extra.map((name) => `--${name}`).join(', ')} only applies to visual-baseline approve`);
      const list = listVisualBaselines(ws);
      console.log(f.has('json') ? JSON.stringify({ version: 1, ...list }, null, 2) : renderVisualBaselinesMarkdown(list));
      const refused = list.unapproved_files.length > 0 || list.baselines.some((entry) => entry.status === 'refused');
      return refused ? EXIT_CODES.INFRA_OR_PAUSED : EXIT_CODES.GREEN;
    }
    const screen = f.get('screen');
    if (screen === undefined) throw new Error('--screen is required: a person approves one screen at a time');
    const result = approveVisualBaseline(ws, screen, { approvedBy: f.get('by'), appBuild: f.get('app-build') });
    if (f.has('json')) {
      console.log(JSON.stringify(result, null, 2));
      return EXIT_CODES.GREEN;
    }
    const { baseline } = result;
    console.log(`${result.replaced ? 'replaced' : 'approved'} the live baseline of ${baseline.screen_id} by ${baseline.approved_by} (SHA-256 ${baseline.sha256})`);
    console.log(`stored in the control folder: ${result.png_file}; ${baseline.label}`);
    for (const warning of result.warnings) console.log(`warning: ${warning}`);
    return EXIT_CODES.GREEN;
  } catch (error) {
    console.error(`v2 error: ${(error as Error).message}`);
    return EXIT_CODES.INFRA_OR_PAUSED;
  }
}

/** A whole number as it was typed; its range is checked where it is used. */
function wholeNumber(f: ReturnType<typeof parseFlags>, name: string): number | undefined {
  const raw = f.get(name);
  if (raw === undefined) return undefined;
  if (!/^\d{1,9}$/.test(raw)) throw new Error(`--${name} must be a whole number`);
  return Number(raw);
}

function printDiscovery(result: DiscoverResult): void {
  const { summary, changes, crawl } = result;
  const classes = summary.by_classification;
  if (crawl) {
    const blocked = crawl.blocked_requests;
    console.log(`crawl as ${crawl.as}: ${crawl.routes.length} route(s) opened${crawl.complete ? '' : `, incomplete (${crawl.limits_reached.join(', ')})`}`);
    console.log(`stopped before they left the browser: ${blocked.writes} write(s), ${blocked.navigations} navigation(s), ${blocked.denied} denied address(es), ${blocked.off_origin} off-origin request(s)`);
  }
  for (const schema of result.schemas) console.log(`${schema.file}: ${schema.operations.length} operation(s) declared (${schema.format})`);
  console.log(`discovery ledger: ${summary.items} item(s): ${classes.in_docs_and_app} in documents and application, ${classes.only_in_app} only in the application, ${classes.conflict} in conflict, ${summary.by_status.stale} stale`);
  console.log(`this run: ${changes.added.length} new, ${changes.reopened.length} reopened, ${changes.returned.length} returned, ${changes.stale.length} gone stale`);
  for (const warning of result.warnings) console.log(`warning: ${warning}`);
  if (summary.awaiting_decision > 0) console.log(`${summary.awaiting_decision} item(s) wait for a person: discovery-ledger --status pending, then decide-discovery`);
  console.log('observed only: nothing here is a requirement or an expected result');
}

/** `discover`, `discovery-ledger` and `decide-discovery`; every refusal is exit 3. */
async function discoveryCommand(cmd: string, args: string[], deps: CliDeps): Promise<number> {
  try {
    const f = parseFlags(args, cmd);
    if (f.has('help')) {
      usage();
      return EXIT_CODES.GREEN;
    }
    const ws = f.get('workspace');
    if (!ws) throw new Error('--workspace is required');
    const asJson = f.has('json');
    if (cmd === 'discover') {
      const [webUrl, actor] = [f.get('web-url'), f.get('actor')];
      const limits = { maxRoutes: wholeNumber(f, 'max-routes'), maxDepth: wholeNumber(f, 'max-depth'), maxDurationMs: wholeNumber(f, 'max-duration-ms') };
      const result = await (deps.discover ?? discover)({
        workspaceDir: ws,
        crawl: !f.has('no-crawl'),
        schemas: f.getAll('schema'),
        limits,
        ...(webUrl === undefined ? {} : { webUrl }),
        ...(actor === undefined ? {} : { actor }),
        ...(f.has('allow-remote-target') ? { allowRemoteTarget: true } : {}),
      });
      if (asJson) console.log(JSON.stringify(result, null, 2));
      else printDiscovery(result);
      return EXIT_CODES.GREEN;
    }
    // A mistyped path must not read as an empty ledger.
    openInputsTarget(ws);
    if (cmd === 'discovery-ledger') {
      const status = listStatus(f.get('status'), DISCOVERY_STATUSES);
      const ledger = currentDiscoveryLedger(ws);
      const items = (ledger?.items ?? []).filter((item) => status === 'all' || item.status === status);
      if (asJson) console.log(JSON.stringify({ version: 1, exists: ledger !== null, summary: summarizeDiscovery(ledger?.items ?? []), items }, null, 2));
      else process.stdout.write(renderDiscoveryLedgerMarkdown(items));
      return EXIT_CODES.GREEN;
    }
    const [id, status] = [f.get('id'), f.get('status')];
    if (id === undefined || status === undefined) throw new Error('--id and --status are required');
    const result = decideDiscoveryItem(ws, id, { status, statement: f.get('statement'), by: f.get('by'), rationale: f.get('rationale') });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else if (result.entry === null) console.log(`dismissed ${result.item.id} by ${result.item.decided_by}`);
    else {
      console.log(`approved ${result.item.id} by ${result.item.decided_by} as ${result.entry.id}: ${result.entry.answer}`);
      console.log('the next run reads the new requirement from the strategist on; until then dependent results are stale');
    }
    return EXIT_CODES.GREEN;
  } catch (error) {
    console.error(`v2 error: ${(error as Error).message}`);
    return EXIT_CODES.INFRA_OR_PAUSED;
  }
}

function printPerfProfile({ profile, files }: PerfProfileResult): void {
  const { journey, totals, attribution, findings } = profile;
  const incomplete = journey.complete ? '' : ', incomplete';
  console.log(`performance profile ${journey.id} (${journey.mode}, as ${journey.actor}${incomplete}): ${totals.requests} call(s), ${formatBytes(totals.transfer_bytes)}, ${totals.duration_ms} ms`);
  if (journey.mode === 'spec-attached') console.log(`calls with a check item: ${attribution.attributed}, without one: ${attribution.unattributed}`);
  if (totals.blocked > 0) console.log(`refused by the capture: ${totals.blocked} call(s)`);
  for (const finding of findings) console.log(`${finding.kind}: ${finding.message}`);
  if (findings.length === 0) console.log('none of the rules matched');
  for (const warning of profile.warnings) console.log(`warning: ${warning}`);
  for (const caveat of profile.caveats) console.log(`note: ${caveat.text}`);
  console.log(`saved in the control folder: ${Object.values(files).join(', ')}`);
  console.log('observed only: advice for a person, no test result and no performance requirement');
}

/** `perf-profile`: exit 0 when a profile was saved, whatever it found, and 3 when something was refused or failed. */
async function perfProfileCommand(args: string[], deps: CliDeps): Promise<number> {
  try {
    const f = parseFlags(args, 'perf-profile');
    if (f.has('help')) {
      usage();
      return EXIT_CODES.GREEN;
    }
    const ws = f.get('workspace');
    if (!ws) throw new Error('--workspace is required');
    const result = await (deps.perfProfile ?? perfProfile)({
      workspaceDir: ws,
      caseId: f.get('case'),
      spec: f.get('spec'),
      routes: f.getAll('route'),
      webUrl: f.get('web-url'),
      apiUrl: f.get('api-url'),
      actor: f.get('actor'),
      maxRoutes: wholeNumber(f, 'max-routes'),
      maxDurationMs: wholeNumber(f, 'max-duration-ms'),
      largePayloadBytes: wholeNumber(f, 'large-payload-bytes'),
      allowRemoteTarget: f.has('allow-remote-target'),
      out: f.get('out'),
    });
    if (f.has('json')) console.log(JSON.stringify(result, null, 2));
    else printPerfProfile(result);
    return EXIT_CODES.GREEN;
  } catch (error) {
    console.error(`v2 error: ${(error as Error).message}`);
    return EXIT_CODES.INFRA_OR_PAUSED;
  }
}

function printPerfSynth({ meta, files }: PerfSynthResult): void {
  const { fidelity, expected_waves: waves, excluded_calls: excluded } = meta;
  const calls = waves.reduce((sum, wave) => sum + wave.calls.length, 0);
  console.log(`load script ${meta.journey} (${meta.mode}): ${calls} call(s) in ${waves.length} wave(s), at most ${meta.batch_per_host} at the same time to one host`);
  if (Object.keys(excluded).length > 0) console.log(`calls left out: ${Object.entries(excluded).map(([reason, count]) => `${reason} ${count}`).join(', ')}`);
  console.log(`k6 needs with -e: ${meta.required_env_vars.join(', ')}`);
  for (const warning of meta.warnings) console.log(`warning: ${warning}`);
  if (fidelity.status === 'passed') console.log(`check with 1 user and 1 iteration: passed on ${fidelity.verified_target_hosts.join(', ')} (k6 ${fidelity.k6_version})`);
  else if (fidelity.status === 'not_run') console.log('check with 1 user and 1 iteration: not run; use --verify, an unchecked script must not carry load');
  else {
    const total = fidelity.differences.length + fidelity.omitted_differences;
    console.log(`check with 1 user and 1 iteration: FAILED with ${total} difference(s) (exit code of k6: ${fidelity.k6_exit_code}, which is no verdict)`);
    for (const { dimension, wave, expected, observed } of fidelity.differences) {
      console.log(`${dimension}${wave === null ? '' : ` in wave ${wave}`}: expected ${expected}, observed ${observed}`);
    }
  }
  console.log(`saved in the control folder: ${Object.values(files).join(', ')}`);
}

/** `perf-synth`: exit 0 when a script was saved and no asked-for check failed; 3 for a missing rule, a difference and everything else. */
async function perfSynthCommand(args: string[], deps: CliDeps): Promise<number> {
  try {
    const f = parseFlags(args, 'perf-synth');
    if (f.has('help')) {
      usage();
      return EXIT_CODES.GREEN;
    }
    const [ws, journey] = [f.get('workspace'), f.get('journey')];
    if (!ws) throw new Error('--workspace is required');
    if (!journey) throw new Error('--journey is required: the name of a journey that perf-profile saved');
    const result = await (deps.perfSynth ?? perfSynth)({
      workspaceDir: ws,
      journey,
      correlations: f.get('correlations'),
      batchPerHost: wholeNumber(f, 'batch-per-host'),
      verify: f.has('verify'),
      webUrl: f.get('web-url'),
      apiUrl: f.get('api-url'),
      actor: f.get('actor'),
      allowRemoteTarget: f.has('allow-remote-target'),
    });
    if (f.has('json')) console.log(JSON.stringify(result, null, 2));
    else printPerfSynth(result);
    return result.meta.fidelity.status === 'failed' ? EXIT_CODES.INFRA_OR_PAUSED : EXIT_CODES.GREEN;
  } catch (error) {
    console.error(`v2 error: ${(error as Error).message}`);
    if (error instanceof PerfSynthError) {
      for (const { seq, call, problem } of error.unresolved) console.error(`- ${seq === null ? call : `call ${seq}, ${call}`}: ${problem}`);
    }
    return EXIT_CODES.INFRA_OR_PAUSED;
  }
}

const describeApproval = (approval: PerfApproval): string =>
  `${approval.journey} on ${approval.target_hosts.join(', ')}, at most ${approval.max_vus} virtual user(s), ${approval.max_duration_s} s and ${approval.max_rps} request(s) per second; by ${approval.approved_by} at ${approval.approved_at}, ${approval.expires_at === null ? 'without an end' : `until ${approval.expires_at}`}`;

function printApprovals(approvals: readonly ListedApproval[]): void {
  if (approvals.length === 0) console.log('no approvals of load runs');
  for (const approval of approvals) {
    console.log(`${approval.id} ${approval.state}: ${describeApproval(approval)}`);
    if (approval.state === 'revoked') console.log(`  revoked at ${approval.revoked_at}`);
    if (approval.detail !== null) console.log(`  perf-run refuses it: ${approval.detail}`);
  }
}

function printPerfRun({ run, files }: PerfRunResult): void {
  console.log(`load run ${run.run_id} of ${run.journey} with approval ${run.approval_id}: ${run.status === 'completed' ? 'completed' : 'FAILED'} (exit code of k6: ${run.k6_exit_code}, which is no verdict)`);
  for (const [name, value] of loadRunRows(run)) console.log(`${name}: ${value}`);
  for (const problem of run.problems) console.log(`problem: ${problem}`);
  for (const caveat of run.caveats) console.log(`note: ${caveat}`);
  console.log(`saved in the control folder: ${Object.values(files).join(', ')}`);
  console.log('observed only: no test result, no performance requirement and no capacity test');
}

/**
 * `perf-approve`, `perf-approvals`, `perf-run` and `perf-export`: exit 0 on
 * success, 3 for a refusal, a load run that failed and everything else.
 */
async function perfLoadCommand(cmd: 'perf-approve' | 'perf-approvals' | 'perf-run' | 'perf-export', args: string[], deps: CliDeps): Promise<number> {
  try {
    const f = parseFlags(args, cmd);
    if (f.has('help')) {
      usage();
      return EXIT_CODES.GREEN;
    }
    const ws = f.get('workspace');
    if (!ws) throw new Error('--workspace is required');
    const needed = (name: string, what: string): string => {
      const value = f.get(name);
      if (!value) throw new Error(`--${name} is required: ${what}`);
      return value;
    };
    /** Print the result as JSON, or as text for a person. */
    const show = (result: unknown, print: () => void): void => {
      if (f.has('json')) console.log(JSON.stringify(result, null, 2));
      else print();
    };

    if (cmd === 'perf-approve') {
      const result = approvePerfRun({
        workspaceDir: ws,
        journey: needed('journey', 'the name of a journey whose script passed perf-synth --verify'),
        approvedBy: f.get('by'),
        maxVus: wholeNumber(f, 'max-vus'),
        maxDurationS: wholeNumber(f, 'max-duration-s'),
        maxRps: wholeNumber(f, 'max-rps'),
        expiresAt: f.get('expires-at'),
      });
      show(result, () => {
        console.log(`approved ${result.approval.id}: ${describeApproval(result.approval)}`);
        for (const warning of result.warnings) console.log(`warning: ${warning}`);
        console.log(`saved in the control folder: ${result.file}`);
      });
      return EXIT_CODES.GREEN;
    }

    if (cmd === 'perf-approvals') {
      const id = f.get('revoke');
      if (id !== undefined) {
        if (f.has('status')) throw new Error('--revoke and --status cannot be used together');
        const approval = revokePerfApproval(ws, id);
        show({ version: 1, approval }, () => console.log(`revoked ${approval.id} at ${approval.revoked_at}; perf-run refuses it from now on`));
        return EXIT_CODES.GREEN;
      }
      const approvals = listPerfApprovals(ws, { status: listStatus(f.get('status'), APPROVAL_STATUSES) as ApprovalStatus | 'all' });
      show({ version: 1, approvals }, () => printApprovals(approvals));
      return EXIT_CODES.GREEN;
    }

    if (cmd === 'perf-export') {
      const result = perfExport({
        workspaceDir: ws,
        journey: needed('journey', 'the name of a journey whose script passed perf-synth --verify'),
        out: needed('out', 'a new folder outside the repository and the workspace'),
      });
      show(result, () => {
        console.log(`exported ${result.manifest.journey} to ${result.directory}: ${result.files.join(', ')}`);
        console.log('read README.md there before a run; load on a system needs the approval of its owner');
      });
      return EXIT_CODES.GREEN;
    }

    const result = await (deps.perfRun ?? perfRun)({
      workspaceDir: ws,
      approval: needed('approval', 'the id of an approval that perf-approve gave, for example PERF-APR-1'),
      vus: wholeNumber(f, 'vus'),
      durationS: wholeNumber(f, 'duration-s'),
      rps: wholeNumber(f, 'rps'),
      webUrl: f.get('web-url'),
      apiUrl: f.get('api-url'),
      allowRemoteTarget: f.has('allow-remote-target'),
      out: f.get('out'),
    });
    show(result, () => printPerfRun(result));
    return result.run.status === 'completed' ? EXIT_CODES.GREEN : EXIT_CODES.INFRA_OR_PAUSED;
  } catch (error) {
    console.error(`v2 error: ${(error as Error).message}`);
    return EXIT_CODES.INFRA_OR_PAUSED;
  }
}

const MAX_LISTED_QUESTIONS = 10;

/** Open onboarding questions of a finished run; only a release waits for them. */
function printOnboarding(exit: ExitCodeResolution): void {
  if (!exit.onboarding) return;
  const { open, problem } = exit.onboarding;
  if (problem !== undefined) {
    console.log(`onboarding questions cannot be read: ${problem}`);
    return;
  }
  const listed = open.slice(0, MAX_LISTED_QUESTIONS).join(', ');
  const more = open.length > MAX_LISTED_QUESTIONS ? ` and ${open.length - MAX_LISTED_QUESTIONS} more` : '';
  console.log(`onboarding questions awaiting an owner answer (they block a release): ${open.length}: ${listed}${more}`);
}

/** Cases without one accepted run of their test: the reason why a run that looks finished is not green. */
function printUnverified(exit: ExitCodeResolution): void {
  if (!exit.unverified) return;
  const { cases, problem } = exit.unverified;
  if (cases.length > 0) {
    const more = cases.length > MAX_LISTED_QUESTIONS ? ` and ${cases.length - MAX_LISTED_QUESTIONS} more` : '';
    console.log(`unverified cases (their tests never passed their own checks and did not run; no policy makes this green): ${cases.length}: ${cases.slice(0, MAX_LISTED_QUESTIONS).join(', ')}${more}`);
  }
  if (problem !== undefined) console.log(`automation manifests cannot be read, so unverified cases may be hidden: ${problem}`);
}

function listStatus(raw: string | undefined, allowed: readonly string[]): string {
  if (raw === undefined) return 'all';
  if (raw === 'all' || allowed.includes(raw)) return raw;
  throw new Error(`invalid --status value "${raw}" (allowed: ${[...allowed, 'all'].join(', ')})`);
}

function printDecisionResult(result: ApplyDecisionResult, opts: { exitLine?: boolean } = {}): void {
  const exitLine = opts.exitLine !== false;
  if (result.duplicateEvent) console.log('duplicate inbound decision event ignored');
  if (result.item) console.log(`decided ${result.item.id}: ${result.item.status} by ${result.item.decided_by}`);
  if (result.resumed && result.outcome) {
    console.log(`v2 resume: status=${result.outcome.status} stage=${result.outcome.stage}`);
    if (result.outcome.message) console.log(`message: ${result.outcome.message}`);
  } else if (result.reason) {
    console.log(`resume: skipped (${result.reason})`);
  } else if (result.applied && !result.duplicateEvent && result.item) {
    console.log('resume: not requested');
  }
  if (result.exitResolution) {
    const exit = result.exitResolution;
    if (exit.code === EXIT_CODES.AWAITING_DECISION && exit.blockingDecisions.length > 0) {
      console.log(`blocking pending decisions (policy=${exit.policy}): ${exit.blockingDecisions.join(', ')}`);
    }
    if (exit.nonBlockingDecisions.length > 0 && exit.code === EXIT_CODES.GREEN) {
      console.log(`non-blocking pending decisions (policy=${exit.policy}): ${exit.nonBlockingDecisions.join(', ')}`);
    }
    printOnboarding(exit);
    printUnverified(exit);
    if (exitLine) console.log(`exit code: ${exit.code} (${exit.reason})`);
  } else if (result.exitCode !== undefined) {
    if (result.reason === 'blocking_decisions_remain' && result.remainingBlockingDecisions.length > 0) {
      console.log(`blocking pending decisions: ${result.remainingBlockingDecisions.join(', ')}`);
    }
    if (exitLine) console.log(`exit code: ${result.exitCode} (${result.reason ?? 'awaiting_decision'})`);
  }
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === '--help' || cmd === '-h') {
    usage();
    return 0;
  }

  if (cmd === 'visual-baseline') return visualBaselineCommand(rest);
  if (cmd === 'discover' || cmd === 'discovery-ledger' || cmd === 'decide-discovery') return discoveryCommand(cmd, rest, deps);
  if (cmd === 'perf-profile') return perfProfileCommand(rest, deps);
  if (cmd === 'perf-synth') return perfSynthCommand(rest, deps);
  if (cmd === 'perf-approve' || cmd === 'perf-approvals' || cmd === 'perf-run' || cmd === 'perf-export') return perfLoadCommand(cmd, rest, deps);

  if (cmd === 'run' || cmd === 'resume') {
    let f: ReturnType<typeof parseFlags>;
    try {
      f = parseFlags(rest, cmd);
    } catch (error) {
      // A broken invocation is infrastructure, never "waiting for a person".
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    if (f.has('help')) {
      usage();
      return 0;
    }
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    let policy: DecisionBlockingPolicy;
    let out: EngineOutcome;
    let appBuild: string | undefined;
    let resetPolicy: ResetPolicy | undefined;
    let suiteSelection: ReturnType<typeof validateSuiteSelectionInput>;
    // This run's own selection, reported by the engine when it reaches Stage 6.
    let selected: SuiteSelectionResult | undefined;
    let resetPlan: WorkspaceTestDataPlan | undefined;
    try {
      policy = parseDecisionBlockingPolicy(f.get('block-on-decision'));
      appBuild = resolveCliAppBuild(f.get('app-build'));
      const resetPolicyRaw = f.get('reset-policy');
      resetPolicy = resetPolicyRaw === undefined ? undefined : validateResetPolicy(resetPolicyRaw);
      suiteSelection = validateSuiteSelectionInput({
        suite: f.get('suite'),
        flows: f.getAll('flow'),
        tickets: f.getAll('ticket'),
        prRef: f.get('pr-ref'),
      });
      const profile = resolveCliProfile(ws);
      resolveStageRange(
        {
          from: f.get('from'),
          to: f.get('to'),
          only: f.get('only'),
          loop: f.get('loop'),
        },
        profile,
      );
      const concurrency = Number(f.get('concurrency') ?? '2');
      const roleUsdCaps: Record<string, number> = {};
      for (const raw of f.getAll('role-usd-cap')) {
        const equals = raw.indexOf('=');
        if (equals <= 0 || equals === raw.length - 1) throw new Error('--role-usd-cap must use role=N');
        roleUsdCaps[raw.slice(0, equals)] = Number(raw.slice(equals + 1));
      }
      const budgetOverride: BudgetOverride = {};
      if (f.get('run-usd-cap') !== undefined) budgetOverride.run_usd_cap = Number(f.get('run-usd-cap'));
      if (f.get('role-token-cap') !== undefined) budgetOverride.role_token_cap = Number(f.get('role-token-cap'));
      if (f.get('job-turn-cap') !== undefined) budgetOverride.job_turn_cap = Number(f.get('job-turn-cap'));
      if (Object.keys(roleUsdCaps).length > 0) budgetOverride.role_usd_caps = roleUsdCaps;
      const adapters = (deps.createDefaultAdapters ?? createDefaultAdapters)();
      const pipeline = deps.runPipeline ?? runPipeline;
      out = await pipeline({
        workspaceDir: ws,
        adapters,
        concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? concurrency : 2,
        autoAcceptStrategy: f.has('auto-accept-strategy'),
        allowFallback: f.has('allow-fallback'),
        allowRemoteTarget: f.has('allow-remote-target'),
        budgetOverride: Object.keys(budgetOverride).length > 0 ? budgetOverride : undefined,
        appBuild,
        ...(resetPolicy !== undefined ? { resetPolicy } : {}),
        fromStage: f.get('from'),
        toStage: f.get('to'),
        onlyStage: f.get('only'),
        loop: f.get('loop') as 'authoring' | 'execution' | undefined,
        suite: suiteSelection.mode,
        flows: suiteSelection.flows,
        tickets: suiteSelection.tickets,
        prRef: suiteSelection.prRef,
        onSuiteSelection: (selection) => {
          selected = selection;
        },
        onResetPlan: (plan) => {
          resetPlan = plan;
        },
      });
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    console.log(`v2 ${cmd}: status=${out.status} stage=${out.stage}`);
    // The build this invocation was given. The stored summary is not printed
    // here: a run that stops before Stage 6 still carries an older
    // execution's build, which would misreport what this run used.
    if (appBuild !== undefined) console.log(`app build: ${appBuild}`);
    if (suiteSelection.mode !== 'regression') {
      console.log(`suite: ${suiteSelection.mode}`);
    }
    // Only this run's selection: a run that stops before Stage 6 reports none,
    // and an older execution's flags in the stored summary are never printed.
    if (selected) {
      const cases = selected.selectedCaseIds === null ? 'full regression suite' : `${selected.selectedCaseIds.length} case(s)`;
      const flows = selected.selectedFlows.length > 0 ? `; flows: ${selected.selectedFlows.join(', ')}` : '';
      const tickets = selected.matchedTickets.length > 0 ? `; tickets: ${selected.matchedTickets.join(', ')}` : '';
      const gate = selected.hardGate ? '; release hard gate' : '';
      console.log(`suite selection: ${selected.mode}: ${cases}${flows}${tickets}${gate}`);
      for (const warning of selected.warnings) console.log(`warning: ${warning}`);
    }
    if (resetPlan && resetPlan.resetPolicy !== 'per-spec') {
      console.log(
        `reset policy: ${resetPlan.resetPolicy} (${resetPlan.resets} reset(s), ${resetPlan.sharedStateSpecs} shared-state spec(s) planned)`,
      );
    }
    if (resetPlan && resetPlan.unknownConfigCaseIds.length > 0) {
      console.log(
        `warning: inputs/test-data.json names case(s) that match no case and are not applied: ${resetPlan.unknownConfigCaseIds.join(', ')}`,
      );
    }
    if (out.status === 'paused_budget') {
      console.log(
        'paused for budget; raise caps in <controlDir>/budget.json or with --run-usd-cap, --role-token-cap, --job-turn-cap, or --role-usd-cap before resuming (no roles.yaml edit needed)',
      );
    }
    console.log(`message: ${out.message}`);
    if (out.pendingExternalJobs?.length) {
      console.log(`pending external jobs: ${out.pendingExternalJobs.join(', ')}`);
    }
    if (out.staleInputs?.length) {
      for (const stale of out.staleInputs) {
        const changed = stale.changedSources.length > 0 ? ` changed=${stale.changedSources.join(',')}` : '';
        console.error(`stale input: stage=${stale.stage} job=${stale.jobId} output=${stale.outputPath}${changed} reason=${stale.reason}`);
      }
    }
    let exit: ExitCodeResolution;
    try {
      exit = resolvePipelineExitCode(out, { workspaceDir: ws, policy, hardGate: suiteSelection.mode === 'release' });
    } catch (error) {
      // Resolving the code must never surface as a real failure (1).
      console.error(`v2 error: exit-code resolution failed: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    if (exit.policy !== policy) {
      console.log(`release hard gate: decision policy ${exit.policy} enforced (requested ${policy})`);
    }
    if (exit.code === EXIT_CODES.AWAITING_DECISION && exit.blockingDecisions.length > 0) {
      console.log(`blocking pending decisions (policy=${exit.policy}): ${exit.blockingDecisions.join(', ')}`);
    }
    if (exit.nonBlockingDecisions.length > 0 && exit.code === EXIT_CODES.GREEN) {
      console.log(`non-blocking pending decisions (policy=${exit.policy}): ${exit.nonBlockingDecisions.join(', ')}`);
    }
    printOnboarding(exit);
    printUnverified(exit);
    let final: FinalExit = { code: exit.code, reason: exit.reason };
    if (f.has('with-visual')) final = await runVisualPostStep(ws, out, final, deps, f.has('allow-remote-target'));
    console.log(`exit code: ${final.code} (${final.reason})`);
    return final.code;
  }

  let f: ReturnType<typeof parseFlags>;
  try {
    f = parseFlags(rest, cmd);
  } catch (error) {
    if (
      cmd === 'deliver-decisions' ||
      cmd === 'ingest-decision' ||
      cmd === 'publish-specs' ||
      cmd === 'suggest-cases' ||
      cmd === 'suggestions' ||
      cmd === 'decide-suggestion' ||
      cmd === 'intake-requirements' ||
      cmd === 'onboarding-questions' ||
      cmd === 'answer-question' ||
      cmd === 'owner-answers' ||
      cmd === 'visual-check' ||
      (cmd === 'decide' && rest.includes('--resume'))
    ) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    throw error;
  }
  if (f.has('help')) {
    usage();
    return 0;
  }

  if (cmd === 'visual-check') {
    const ws = f.get('workspace');
    if (!ws) {
      console.error('v2 error: --workspace is required');
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    try {
      // Validate --out before any capture runs, write it after.
      const outRaw = f.get('out');
      const outTarget = outRaw !== undefined ? resolveVisualReportOutPath(outRaw, ws) : undefined;
      const compare = resolveVisualCompareFlags(f, deps);
      const webUrl = f.get('web-url');
      const result = await (deps.runVisualCheck ?? runVisualCheck)({
        workspaceDir: ws,
        ...(webUrl !== undefined ? { webUrl } : {}),
        screens: f.getAll('screen'),
        ...(f.has('allow-remote-target') ? { allowRemoteTarget: true } : {}),
        ...(compare !== undefined ? { compare } : {}),
      });
      if (!result || !VISUAL_RESULT_STATUSES.includes(result.status)) throw new Error('visual check returned an unknown status');
      if (outTarget) writeVisualReportCopy(outTarget, result.markdown);
      if (f.has('json')) {
        // --json keeps stdout parseable: only the JSON document goes there.
        console.log(JSON.stringify(result.report, null, 2));
      } else {
        printVisualSummary(result, 'visual check');
        if (outTarget) console.log(`written: ${outTarget}`);
      }
      return EXIT_CODES.GREEN;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'init') {
    const scenario = f.get('scenario');
    const project = f.get('project');
    const ws = f.get('workspace');
    if ((scenario !== undefined && project !== undefined) || (scenario === undefined && project === undefined)) {
      console.error('v2 error: init requires exactly one of --scenario or --project');
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    if (!ws) {
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    if (project !== undefined) {
      if (f.get('profile') !== undefined) {
        console.error('v2 error: --profile is only valid with --scenario (--project already supplies the target profile)');
        usage();
        return EXIT_CODES.INFRA_OR_PAUSED;
      }
      const meta = initProjectWorkspace({
        projectPath: project,
        workspaceDir: ws,
        allowRemoteTarget: f.has('allow-remote-target'),
      });
      console.log(`v2 workspace initialized: ${meta.workspaceDir}`);
      console.log(`control directory (outside agent scope): ${meta.controlDir}`);
      console.log(`project: ${meta.scenario} | mode: project`);
      return 0;
    }
    const profilePath = f.get('profile');
    const meta = initWorkspace(scenario as string, ws, profilePath ? { profilePath } : {});
    console.log(`v2 workspace initialized: ${meta.workspaceDir}`);
    console.log(`control directory (outside agent scope): ${meta.controlDir}`);
    console.log(`scenario: ${meta.scenario} | clock: ${meta.clock}${profilePath ? ` | profile: ${profilePath}` : ''}`);
    return 0;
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
    const manifest = loadRolesManifest();
    let effectiveRoles = manifest.roles;
    try {
      const merged = mergeProfileModels(manifest, resolveCliProfile(ws));
      if (!('errors' in merged)) effectiveRoles = merged.manifest.roles;
    } catch {
      // Keep the manifest roles; recorded state.modelAssignments still wins below.
    }
    const billingOf = (roleId: string): string | undefined =>
      state.modelAssignments?.[roleId]?.billing ?? effectiveRoles[roleId]?.billing;
    // A skipped job's usage counts too: it may have run in an earlier execution.
    const apiCappedUsd = spendingJobs(state)
      .filter((job) => billingOf(job.role) === 'api-capped')
      .reduce((total, job) => total + job.usage.costUsd, 0);
    if (f.has('json')) {
      console.log(JSON.stringify({ meta, state, costs, apiCappedUsd: Number(apiCappedUsd.toFixed(4)) }, null, 2));
      return 0;
    }
    console.log(`scenario: ${meta.scenario} | clock: ${meta.clock} | stage: ${state.stage}`);
    if (state.executionSummary?.appBuild) console.log(`app build: ${state.executionSummary.appBuild}`);
    const summary = state.executionSummary;
    if (summary?.resetPolicy) console.log(`reset policy: ${summary.resetPolicy}`);
    if (summary?.suiteMode) {
      const cases = Array.isArray(summary.selectedCases) ? `${summary.selectedCases.length} case(s)` : 'full regression suite';
      const flows = Array.isArray(summary.selectedFlows) && summary.selectedFlows.length > 0
        ? `; flows: ${summary.selectedFlows.join(', ')}`
        : '';
      const gate = summary.hardGate === true ? '; release hard gate' : '';
      const missing = summary.missingTicketLink === true ? '; flagged: no linked ticket or flow' : '';
      console.log(`last execution suite: ${summary.suiteMode}: ${cases}${flows}${gate}${missing}`);
    }
    if (state.pausedReason) console.log(`paused: ${state.pausedReason}`);
    if (state.effectiveBudget) {
      console.log(
        `effective budget: run=$${state.effectiveBudget.run_usd_cap} role-tokens=${state.effectiveBudget.role_token_cap} turns=${state.effectiveBudget.job_turn_cap} source=${state.effectiveBudget.source}`,
      );
    }
    for (const j of Object.values(state.jobs)) {
      const sum = j.aggregates === undefined ? '' : ` (sum of ${j.aggregates.length} job(s) of this list)`;
      console.log(`  - ${j.jobId.padEnd(24)} ${j.status.padEnd(18)} ${j.provider}:${j.model} attempts=${j.attempts} $${j.usage.costUsd.toFixed(3)}${sum}`);
    }
    console.log(
      `total: $${costs.totalUsd.toFixed(4)} (api-equivalent; api-capped $${apiCappedUsd.toFixed(4)}), ${costs.totalTurns} turns`,
    );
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

  if (cmd === 'suggest-cases') {
    const ws = f.get('workspace');
    const areaRaw = f.get('area');
    if (!ws || !areaRaw) {
      console.error('v2 error: --workspace and --area are required');
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    try {
      const area = validateSuggestionArea(areaRaw);
      const maxCasesRaw = f.get('max-cases');
      let maxCases: number | undefined;
      if (maxCasesRaw !== undefined) {
        if (!/^\d+$/.test(maxCasesRaw.trim())) throw new Error('--max-cases must be a positive integer');
        maxCases = Number(maxCasesRaw.trim());
      }
      const sources = f.getAll('source');
      const tickets = f.getAll('ticket');
      const adapters = (deps.createDefaultAdapters ?? createDefaultAdapters)();
      const focus = f.get('focus');
      const result = await suggestCases(ws, {
        area,
        adapters,
        ...(focus !== undefined ? { focus } : {}),
        ...(sources.length > 0 ? { sources } : {}),
        ...(tickets.length > 0 ? { tickets } : {}),
        ...(maxCases !== undefined ? { maxCases } : {}),
        allowFallback: f.has('allow-fallback'),
        reopen: f.has('reopen'),
      });
      if (f.has('json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `case suggestions for ${result.area}: ${result.proposedCount} proposed, ${result.added.length} added, ${result.reopened.length} reopened`,
        );
        if (result.skippedExistingIds.length > 0) console.log(`skipped existing: ${result.skippedExistingIds.join(', ')}`);
        if (result.skippedDuplicateIds.length > 0) console.log(`skipped duplicates: ${result.skippedDuplicateIds.join(', ')}`);
        if (result.skippedRejectedIds.length > 0) console.log(`skipped rejected: ${result.skippedRejectedIds.join(', ')}`);
        for (const item of result.added) console.log(`  + ${item.id} (${item.case.id}) pending`);
        for (const item of result.reopened) console.log(`  ~ ${item.id} (${item.case.id}) reopened pending`);
        console.log(`output: ${result.outputPath}`);
        console.log(`ledger: ${result.ledgerPath}`);
      }
      return EXIT_CODES.GREEN;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'suggestions') {
    const ws = f.get('workspace');
    if (!ws) {
      console.error('v2 error: --workspace is required');
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    try {
      const areaRaw = f.get('area');
      const area = areaRaw === undefined ? undefined : validateSuggestionArea(areaRaw);
      const statusRaw = f.get('status');
      const allowedStatuses = ['all', ...SUGGESTION_STATUSES];
      if (statusRaw !== undefined && !allowedStatuses.includes(statusRaw)) {
        throw new Error(`invalid --status value "${statusRaw}" (allowed: ${allowedStatuses.join(', ')})`);
      }
      const ledger = loadCaseSuggestionsFailClosed(ws);
      const filtered = ledger.items.filter((item) => {
        if (area !== undefined && item.area !== area) return false;
        if (statusRaw !== undefined && statusRaw !== 'all' && item.status !== statusRaw) return false;
        return true;
      });
      if (f.has('json')) {
        console.log(JSON.stringify({ version: 1, items: filtered }, null, 2));
      } else {
        process.stdout.write(renderSuggestionsMarkdown(filtered));
      }
      return EXIT_CODES.GREEN;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'decide-suggestion') {
    const ws = f.get('workspace');
    const id = f.get('id');
    const status = f.get('status');
    if (!ws || !id || (status !== 'accepted' && status !== 'rejected' && status !== 'edited')) {
      console.error('v2 error: --workspace, --id and --status accepted|rejected|edited are required');
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    try {
      const file = f.get('file');
      if (status === 'edited') {
        if (!file) throw new Error('--file is required with --status edited');
      } else if (file !== undefined) {
        throw new Error('--file is only accepted with --status edited');
      }
      let editedCase: unknown;
      let editedRules: unknown;
      if (status === 'edited') {
        const parsedFile = readDecisionInputFile(file as string, '--file');
        if (
          parsedFile &&
          typeof parsedFile === 'object' &&
          !Array.isArray(parsedFile) &&
          Object.hasOwn(parsedFile, 'case')
        ) {
          const wrapper = parsedFile as Record<string, unknown>;
          for (const key of Object.keys(wrapper)) {
            if (key !== 'case' && key !== 'rules') {
              throw new Error(`--file wrapper has unknown field "${key}" (allowed: case, rules)`);
            }
          }
          editedCase = wrapper.case;
          if (Object.hasOwn(wrapper, 'rules')) editedRules = wrapper.rules;
        } else {
          editedCase = parsedFile;
        }
      }
      const by = f.get('by');
      const rationale = f.get('rationale');
      const result = decideCaseSuggestion(ws, {
        id,
        status,
        ...(by !== undefined ? { by } : {}),
        ...(rationale !== undefined ? { rationale } : {}),
        ...(editedCase !== undefined ? { editedCase } : {}),
        ...(editedRules !== undefined ? { editedRules } : {}),
        ...(f.has('no-promote') ? { promote: false } : {}),
      });
      if (f.has('json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const promoted =
          result.promoted && result.casesPath
            ? `; promoted ${result.item.case.id} to ${result.casesPath}`
            : '; not promoted';
        console.log(`decided ${result.item.id}: ${result.item.status} by ${result.item.decided_by}${promoted}`);
      }
      return EXIT_CODES.GREEN;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'intake-requirements') {
    const ws = f.get('workspace');
    if (!ws) {
      console.error('v2 error: --workspace is required');
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    try {
      const replace = f.has('replace');
      if (replace && !f.has('tickets')) {
        throw new Error('--replace is only accepted with --tickets');
      }
      const modeRaw = f.get('mode');
      const mode = modeRaw === undefined ? undefined : validateIntakeMode(modeRaw);
      const ticketsFile = f.get('tickets');
      const statusRaw = f.get('status');
      const result = intakeRequirements(ws, {
        ...(mode !== undefined ? { mode } : {}),
        ...(statusRaw !== undefined ? { status: validateSourceStatus(statusRaw) } : {}),
        docs: f.getAll('doc'),
        designs: f.getAll('design'),
        ...(ticketsFile !== undefined ? { ticketsFile } : {}),
        replace,
      });
      if (f.has('json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `requirements intake (${result.mode}): ${result.totalStatements} statement(s) (${result.taggedCount} tagged, ${result.freeTextCount} free-text) from ${result.filesIndexed} file(s)`,
        );
        if (result.ingestedDocs.length > 0) console.log(`ingested docs: ${result.ingestedDocs.join(', ')}`);
        if (result.ingestedDesigns.length > 0) console.log(`ingested designs: ${result.ingestedDesigns.join(', ')}`);
        if (result.ingestedTicketCount > 0) console.log(`ingested tickets: ${result.ingestedTicketCount}`);
        for (const warning of result.warnings) console.log(`warning: ${warning}`);
        console.log(`inventory: ${result.inventoryPath}`);
      }
      return EXIT_CODES.GREEN;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'onboarding-questions' || cmd === 'answer-question' || cmd === 'owner-answers') {
    const ws = f.get('workspace');
    if (!ws) {
      console.error('v2 error: --workspace is required');
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    const asJson = f.has('json');
    const by = f.get('by');
    const answer = f.get('answer');
    const who = by !== undefined ? { by } : {};
    try {
      // A mistyped path must not read as "nothing is open".
      openInputsTarget(ws);
      if (cmd === 'onboarding-questions') {
        const status = listStatus(f.get('status'), ONBOARDING_QUESTION_STATUSES);
        const tracked = tracksOnboardingQuestions(ws);
        const items = (tracked ? currentOnboardingQuestions(ws).items : []).filter((item) => status === 'all' || item.status === status);
        if (asJson) console.log(JSON.stringify({ version: 1, tracked, items }, null, 2));
        else process.stdout.write(renderOnboardingQuestionsMarkdown(items));
        return EXIT_CODES.GREEN;
      }
      if (cmd === 'answer-question') {
        const id = f.get('id');
        if (id === undefined || answer === undefined) throw new Error('--id and --answer are required');
        const result = answerOnboardingQuestion(ws, id, answer, who);
        if (asJson) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(`answered ${result.question.id} as ${result.entry.id}: ${result.entry.answer}`);
          console.log('the next run reads the answer again from the strategist on; until then dependent results are stale');
        }
        return EXIT_CODES.GREEN;
      }
      const edit = f.get('edit');
      const revoke = f.get('revoke');
      if (edit !== undefined && revoke !== undefined) throw new Error('--edit and --revoke cannot be combined');
      if ((edit !== undefined || revoke !== undefined) && f.has('status')) throw new Error('--status only filters the list');
      if (edit === undefined && (answer !== undefined || by !== undefined)) throw new Error('--answer and --by are only accepted with --edit');
      if (edit !== undefined) {
        if (answer === undefined) throw new Error('--edit needs --answer');
        const entry = editOwnerAnswer(ws, edit, answer, who);
        if (asJson) console.log(JSON.stringify({ entry }, null, 2));
        else console.log(`changed ${entry.id}: ${entry.answer}\nevery case that cites it is stale until the analyst has run again`);
        return EXIT_CODES.GREEN;
      }
      if (revoke !== undefined) {
        const result = revokeOwnerAnswer(ws, revoke);
        if (asJson) console.log(JSON.stringify(result, null, 2));
        else {
          const reopened = result.reopened.length > 0 ? `; open again: ${result.reopened.join(', ')}` : '';
          console.log(`revoked ${result.entry.id}${reopened}\nevery case that cites it is stale until the analyst has run again`);
        }
        return EXIT_CODES.GREEN;
      }
      const status = listStatus(f.get('status'), ['active', 'revoked']);
      const entries = (loadOwnerAnswersFailClosed(ws)?.entries ?? []).filter((entry) => status === 'all' || entry.status === status);
      if (asJson) console.log(JSON.stringify({ version: 1, entries }, null, 2));
      else process.stdout.write(renderOwnerAnswersMarkdown(entries));
      return EXIT_CODES.GREEN;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'deliver-decisions') {
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    try {
      const policy = parseDecisionBlockingPolicy(f.get('block-on-decision'));
      const suiteMode = validateSuiteSelectionInput({ suite: f.get('suite') }).mode;
      const prRefRaw = f.get('pr-ref');
      // Validate a PR ref with the same single-line safety rules used by suite selection.
      const prRef = prRefRaw !== undefined ? validateSuiteSelectionInput({ suite: 'merge', prRef: prRefRaw }).prRef : undefined;
      const rawChannels = f.getAll('channel');
      const splitChannels = (rawChannels.length > 0 ? rawChannels : ['pr-check'])
        .flatMap((value) => value.split(',').map((part) => part.trim()));
      const channels = [...new Set(splitChannels.map((channel) => validateDecisionChannel(channel)))];
      const outDir = f.get('out') ?? path.join(controlDirFor(ws), 'deliveries');
      const connectors = channels.map((channel) => createFileDeliveryConnector(channel, outDir));
      const result = await deliverPendingDecisions(ws, connectors, {
        policy,
        hardGate: suiteMode === 'release',
        force: f.has('force'),
        prRef,
      });
      if (f.has('json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const notification = result.notification;
        console.log(
          `decisions: ${notification.items.length} pending (${notification.blockingIds.length} blocking, ${notification.nonBlockingIds.length} non-blocking) policy=${notification.policy}${notification.hardGate ? ' (hard gate)' : ''}`,
        );
        for (const item of result.results) {
          if (item.status === 'skipped-unchanged') {
            console.log(`channel ${item.channel}: skipped-unchanged (${item.contentHash})`);
          } else {
            console.log(`channel ${item.channel}: delivered -> ${item.receipt.target} (${item.receipt.contentHash})`);
          }
        }
      }
      return 0;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'publish-specs') {
    const ws = f.get('workspace');
    const targetRepo = f.get('target-repo');
    if (!ws || !targetRepo) {
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    try {
      const parseListFlag = (values: string[], flag: string): string[] | undefined => {
        if (values.length === 0) return undefined;
        const out: string[] = [];
        for (const value of values) {
          for (const part of value.split(',')) {
            const trimmed = part.trim();
            if (trimmed === '') throw new Error(`--${flag} requires a non-empty value`);
            out.push(trimmed);
          }
        }
        return out;
      };
      const result = await publishApprovedSpecs(ws, {
        targetRepo,
        branch: f.get('branch'),
        baseBranch: f.get('base-branch'),
        specPrefix: f.get('spec-prefix'),
        cases: parseListFlag(f.getAll('case'), 'case'),
        areas: parseListFlag(f.getAll('area'), 'area'),
        requireVerified: f.has('require-verified'),
        allowDirty: f.has('allow-dirty'),
        noGit: f.has('no-git'),
        commit: f.has('commit'),
        allowExistingBranch: f.has('allow-existing-branch'),
        allowDefaultBranch: f.has('allow-default-branch'),
        dryRun: f.has('dry-run'),
        outDir: f.get('out'),
      });
      if (f.has('json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const summary = result.proposal.summary;
        console.log(
          `publish-specs ${result.dryRun ? 'dry-run' : 'published'}: ${summary.total} spec(s) (${summary.added} add, ${summary.updated} update, ${summary.unchanged} unchanged) -> ${result.plan.targetRepo}`,
        );
        if (result.plan.branch) console.log(`branch: ${result.plan.branch}`);
        console.log(`proposal: ${result.proposal.title}`);
        console.log(`content hash: ${result.proposal.contentHash}`);
        if (result.outDir) console.log(`proposal dir: ${result.outDir}`);
        if (result.commitSha) console.log(`commit: ${result.commitSha}`);
        if (result.prResult && typeof result.prResult.url === 'string') console.log(`pull request: ${result.prResult.url}`);
        for (const file of result.writtenFiles) console.log(`written: ${file}`);
      }
      return EXIT_CODES.GREEN;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return error instanceof SpecPublicationBlockedError
        ? EXIT_CODES.AWAITING_DECISION
        : EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'ingest-decision') {
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
    try {
      const eventFile = f.get('event');
      const comment = f.get('comment');
      if (eventFile !== undefined && comment !== undefined) {
        throw new Error('pass either --event or --comment, not both');
      }
      if (eventFile === undefined && comment === undefined) {
        throw new Error('one of --event or --comment is required');
      }
      let input: InboundDecisionEvent;
      if (eventFile !== undefined) {
        // A structured event carries its own source, actor, ref and id; a flag
        // that would be silently ignored is a caller error.
        const ignored = ['source', 'by', 'ref', 'event-id'].filter((name) => f.get(name) !== undefined);
        if (ignored.length > 0) {
          throw new Error(`--event carries its own fields; do not pass ${ignored.map((name) => `--${name}`).join(', ')}`);
        }
        input = parseInboundDecisionEvent(readDecisionInputFile(eventFile, '--event file'));
      } else {
        const source = f.get('source');
        const by = f.get('by');
        if (source === undefined) throw new Error('--source is required with --comment');
        if (by === undefined) throw new Error('--by is required with --comment');
        const command = parseDecisionCommand(comment as string);
        if (!command) throw new Error('--comment does not contain a /qa decide command');
        input = parseInboundDecisionEvent({
          source,
          itemId: command.itemId,
          status: command.status,
          actor: by,
          ...(command.rationale !== undefined ? { rationale: command.rationale } : {}),
          ...(f.get('ref') !== undefined ? { externalRef: f.get('ref') } : {}),
          ...(f.get('event-id') !== undefined ? { eventId: f.get('event-id') } : {}),
        });
      }
      const resume = f.has('resume');
      const resumeOnlyFlags = [
        'app-build', 'concurrency', 'run-usd-cap', 'role-token-cap', 'job-turn-cap', 'role-usd-cap',
        'block-on-decision', 'auto-accept-strategy', 'allow-fallback',
        'from', 'to', 'only', 'loop', 'suite', 'flow', 'ticket', 'pr-ref', 'reset-policy', 'with-visual',
      ];
      let result: ApplyDecisionResult;
      if (resume) {
        const config = buildResumeConfig(f, deps, ws);
        result = await applyDecisionAndResume(ws, input, {
          resume: true,
          policy: config.policy,
          hardGate: config.hardGate,
          runOptions: config.runOptions,
          runPipeline: config.pipeline,
          allowRemoteTarget: f.has('allow-remote-target'),
        });
      } else {
        const usedResumeFlags = resumeOnlyFlags.filter((name) => f.has(name));
        if (usedResumeFlags.length > 0) {
          throw new Error(`resume-only flag(s) require --resume: ${usedResumeFlags.map((name) => `--${name}`).join(', ')}`);
        }
        result = await applyDecisionAndResume(ws, input, { resume: false, allowRemoteTarget: f.has('allow-remote-target') });
      }
      const withVisual = resume && f.has('with-visual');
      printDecisionResult(result, { exitLine: !withVisual });
      if (!resume) return 0;
      if (!withVisual) return decisionExit(result).code;
      const final = await runVisualPostStep(ws, result.resumed ? result.outcome : undefined, decisionExit(result), deps, f.has('allow-remote-target'));
      console.log(`exit code: ${final.code} (${final.reason})`);
      return final.code;
    } catch (error) {
      console.error(`v2 error: ${(error as Error).message}`);
      return EXIT_CODES.INFRA_OR_PAUSED;
    }
  }

  if (cmd === 'decide') {
    const ws = f.get('workspace');
    const id = f.get('id');
    const status = f.get('status') as 'approved' | 'rejected' | 'edited' | undefined;
    const resume = f.has('resume');
    if (!ws || !id || !status || !['approved', 'rejected', 'edited'].includes(status)) {
      usage();
      return resume ? EXIT_CODES.INFRA_OR_PAUSED : 2;
    }
    const by = f.get('by') ?? 'human:owner';
    const rationale = f.get('rationale');
    const file = f.get('file');
    if (resume) {
      try {
        const edited = file ? readDecisionInputFile(file, '--file') : undefined;
        const input = parseInboundDecisionEvent({
          source: 'cli',
          itemId: id,
          status,
          actor: by,
          ...(rationale !== undefined ? { rationale } : {}),
          ...(edited !== undefined ? { editedPayload: edited } : {}),
        });
        const config = buildResumeConfig(f, deps, ws);
        const result = await applyDecisionAndResume(ws, input, {
          resume: true,
          policy: config.policy,
          hardGate: config.hardGate,
          runOptions: config.runOptions,
          runPipeline: config.pipeline,
          allowRemoteTarget: f.has('allow-remote-target'),
        });
        const withVisual = f.has('with-visual');
        printDecisionResult(result, { exitLine: !withVisual });
        if (!withVisual) return decisionExit(result).code;
        const final = await runVisualPostStep(ws, result.resumed ? result.outcome : undefined, decisionExit(result), deps, f.has('allow-remote-target'));
        console.log(`exit code: ${final.code} (${final.reason})`);
        return final.code;
      } catch (error) {
        console.error(`v2 error: ${(error as Error).message}`);
        return EXIT_CODES.INFRA_OR_PAUSED;
      }
    }
    const resumeOnlyFlags = [
      'app-build', 'concurrency', 'run-usd-cap', 'role-token-cap', 'job-turn-cap', 'role-usd-cap',
      'block-on-decision', 'auto-accept-strategy', 'allow-fallback',
      'from', 'to', 'only', 'loop', 'suite', 'flow', 'ticket', 'pr-ref', 'reset-policy', 'with-visual',
    ];
    const usedResumeFlags = resumeOnlyFlags.filter((name) => f.has(name));
    if (usedResumeFlags.length > 0) {
      throw new Error(`resume-only flag(s) require --resume: ${usedResumeFlags.map((name) => `--${name}`).join(', ')}`);
    }
    const edited = file ? readDecisionInputFile(file, '--file') : undefined;
    const current = loadInboxFailClosed(ws).items.find((item) => item.id === id);
    if (!current) throw new Error(`decision item not found: ${id}`);
    if (current.status !== 'pending') {
      throw new Error(`${current.id} was already decided (${current.status})`);
    }
    if (f.has('allow-remote-target') && !(current.kind === 'repair-proposal' && status === 'approved')) {
      throw new Error('--allow-remote-target without --resume applies only to approving a repair proposal (its case rerun)');
    }
    if (current.kind === 'repair-proposal') {
      // Code checked exactly this proposal; an owner edit would skip those checks.
      if (status === 'edited' || edited !== undefined) throw new Error('a repair proposal cannot be edited: approve it as checked, or reject it');
      if (status === 'approved') {
        const updated = await approveRepairProposal(ws, id, { by, rationale, allowRemoteTarget: f.has('allow-remote-target') });
        const payload = updated.payload as RepairProposal;
        console.log(`decided ${updated.id}: ${updated.status} by ${updated.decided_by}; applied ${payload.patch_id} and reran ${payload.case_id}; resume the run to re-triage`);
        return 0;
      }
      const updated = rejectRepairProposal(ws, id, { by, rationale });
      console.log(`decided ${updated.id}: ${updated.status} by ${updated.decided_by}`);
      return 0;
    }
    if (status === 'edited') {
      if (edited === undefined) throw new Error('--file is required with --status edited');
      validateEditedPayload(current, edited);
    } else if (edited !== undefined) {
      throw new Error('--file is only accepted with --status edited');
    }
    const updated = decideItem(controlDirFor(ws), id, status, by, rationale, edited);
    console.log(`decided ${updated.id}: ${updated.status} by ${updated.decided_by}`);
    return 0;
  }

  if (cmd === 'retest') {
    const ws = f.get('workspace');
    const cases = (f.get('cases') ?? '').split(',').map((value) => value.trim()).filter(Boolean);
    if (!ws || cases.length === 0) {
      usage();
      return 2;
    }
    const results = await retestCases(ws, cases, { allowRemoteTarget: f.has('allow-remote-target') });
    for (const result of results) console.log(`${result.caseId}: ${result.ok ? 'confirmed pass' : 'still failing'}${result.error ? ` — ${result.error}` : ''}`);
    return results.every((result) => result.ok) ? 0 : 1;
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

  if (cmd === 'report' || cmd === 'prd-analysis') {
    const ws = f.get('workspace');
    if (!ws) {
      usage();
      return 2;
    }
    if (!fs.existsSync(ws) || !fs.statSync(ws).isDirectory()) {
      console.error(`workspace not found: ${ws}`);
      return 2;
    }
    const out = f.get('out');
    if (cmd === 'report') {
      const written = writeRunReport(ws, out);
      if (f.has('json')) {
        console.log(JSON.stringify(written.report, null, 2));
      } else if (!out) {
        console.log(`run report written: ${written.outPath}`);
      }
    } else {
      const written = writePrdAnalysis(ws, out);
      if (f.has('json')) {
        console.log(JSON.stringify(written.analysis, null, 2));
      } else if (!out) {
        console.log(`PRD analysis written: ${written.outPath}`);
      }
    }
    // --json keeps stdout parseable: only the JSON document goes there.
    if (out && !f.has('json')) console.log(`written: ${path.resolve(out)}`);
    return 0;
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

/**
 * `decide --status approved` on a repair proposal (D3 step 7): apply the edits
 * only if their lines still hash to before_sha256, record the approval, rerun
 * only the affected case in a new execution, and reopen the jobs that depend on it.
 */
export async function approveRepairProposal(
  workspaceDir: string,
  itemId: string,
  opts: { by?: string; rationale?: string; executor?: CaseExecutor; allowRemoteTarget?: boolean } = {},
): Promise<ReturnType<typeof decideItem>> {
  return approveRepairProposalImpl(workspaceDir, itemId, opts);
}

/** `decide --status rejected` on a repair proposal: the spec stays as it is. */
export function rejectRepairProposal(
  workspaceDir: string,
  itemId: string,
  opts: { by?: string; rationale?: string } = {},
): ReturnType<typeof decideItem> {
  return rejectRepairProposalImpl(workspaceDir, itemId, opts);
}

/**
 * The transition after an approved repair; delegated to repair-transition.ts.
 * The verify stamp is invalidated before the transition runs.
 */
export function reopenRepairTransition(
  workspaceDir: string,
  state: ReturnType<typeof loadRunState>,
  change: { caseId: string; area: string; executionId: string; result: RunRecord },
): void {
  const controlDir = controlDirFor(workspaceDir);
  fs.rmSync(path.join(controlDir, 'verify-stamp.json'), { force: true });
  reopenRepairTransitionImpl(workspaceDir, state, change);
}

/**
 * Confirmation test (`retest --cases`): rerun the failing cases of a bug draft
 * after development's fix, each in isolation, under one new execution id.
 */
export async function retestCases(
  workspaceDir: string,
  caseIds: string[],
  opts: { executor?: CaseExecutor; allowRemoteTarget?: boolean } = {},
): Promise<Array<RunRecord & { executionId: string }>> {
  const ids = [...new Set(caseIds)];
  const invalid = ids.filter((id) => !CASE_ID_RE.test(id));
  if (invalid.length) throw new Error(`invalid case id(s): ${invalid.join(', ')}`);
  const executionId = newExecutionId();
  const executor = opts.executor ?? defaultCaseExecutor(workspaceDir, { allowRemoteTarget: opts.allowRemoteTarget });
  const results: Array<RunRecord & { executionId: string }> = [];
  for (const caseId of ids) {
    const result = await runCase(executor, workspaceDir, caseId);
    results.push({ ...result, executionId });
    const target = path.join(workspaceDir, 'work', 'retest', `${caseId}.json`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ execution_id: executionId, case_id: caseId, result }, null, 2) + '\n');
  }
  return results;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const flushAndExit = (code: number): void => {
    // Large `--json` payloads exceed the OS pipe buffer (~64 KiB); drain
    // stdout and stderr before calling process.exit so output is never truncated.
    if (process.stdout.writableLength === 0 && process.stderr.writableLength === 0) {
      process.exit(code);
    }
    process.stdout.write('', () => {
      process.stderr.write('', () => process.exit(code));
    });
  };
  const argv = process.argv.slice(2);
  main(argv)
    .then((code) => flushAndExit(code))
    .catch((err) => {
      console.error(`v2 error: ${(err as Error).message}`);
      // Commands under the exit-code contract map uncaught errors to
      // infrastructure (3), never a real failure (1).
      const usesExitContract =
        argv[0] === 'run' ||
        argv[0] === 'resume' ||
        argv[0] === 'deliver-decisions' ||
        argv[0] === 'ingest-decision' ||
        argv[0] === 'publish-specs' ||
        argv[0] === 'suggest-cases' ||
        argv[0] === 'suggestions' ||
        argv[0] === 'decide-suggestion' ||
        argv[0] === 'intake-requirements' ||
        argv[0] === 'onboarding-questions' ||
        argv[0] === 'answer-question' ||
        argv[0] === 'owner-answers' ||
        argv[0] === 'visual-check' ||
        argv[0] === 'visual-baseline' ||
        argv[0] === 'discover' ||
        argv[0] === 'discovery-ledger' ||
        argv[0] === 'decide-discovery' ||
        argv[0] === 'perf-profile' ||
        argv[0] === 'perf-synth' ||
        argv[0] === 'perf-approve' ||
        argv[0] === 'perf-approvals' ||
        argv[0] === 'perf-run' ||
        argv[0] === 'perf-export' ||
        (argv[0] === 'decide' && argv.includes('--resume'));
      flushAndExit(usesExitContract ? EXIT_CODES.INFRA_OR_PAUSED : 1);
    });
}
