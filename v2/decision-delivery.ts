// Decision delivery and inbound resume (docs/real-world-adoption.md
// section 1 "Gates and human decisions" and section 3 "Decision delivery").
//
// Outbound: a pending Decision Inbox item becomes a deterministic notification
// rendered for a pull request check, chat or a tracker comment. Connectors are
// pluggable; file and webhook connectors are built in, and an idempotent ledger
// (`<controlDir>/decision-deliveries.json`) records successful deliveries.
//
// Inbound: a `/qa decide <id> approve|reject [rationale]` command or a
// structured event applies a decision safely (repair proposals still undergo
// D3 before_sha256 verification and single-case rerun), records the event
// idempotently, and optionally resumes the waiting pipeline. A resume is
// gated by the same fail-closed decision-blocking policy as the exit-code
// contract: a rejected strategy never resumes, and remaining blocking
// decisions hold the run until they are decided too.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { controlDirFor } from './orchestrator/workspace.ts';
import { listRegularFiles, readJsonFile, writeRegularFile } from './orchestrator/safe-fs.ts';
import { runPipeline, type EngineOptions, type EngineOutcome } from './orchestrator/engine.ts';
import { approveRepairProposal, rejectRepairProposal, type CaseExecutor } from './orchestrator/repair-transition.ts';
import type { RunRecord } from './orchestrator/runner.ts';
import { decideItem } from './inbox.ts';
import { inspectOnboardingQuestions } from './onboarding-questions.ts';
import { redact } from '../scripts/redact.ts';
import {
  validateDecisionInbox,
  validateStrategyOutput,
  type DecisionInbox,
  type DecisionItem,
  type DecisionKind,
} from './schemas.ts';
import {
  EXIT_CODES,
  inspectPendingDecisions,
  resolvePipelineExitCode,
  type DecisionBlockingPolicy,
  type ExitCode,
  type ExitCodeResolution,
} from './exit-codes.ts';

// ---------------------------------------------------------------- shared helpers

const FORBIDDEN_TEXT_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\S ]/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeLabel(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';
  return typeof value;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/** Redacted, single-line plain text with invisible/control characters removed. */
function cleanText(value: unknown, max = 400): string {
  if (typeof value !== 'string') return '';
  const { text } = redact(value);
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Markdown-safe single-line cell text: pipes, HTML angle brackets, backticks,
 * emphasis markers, backslashes and link/image brackets are escaped, so
 * untrusted text cannot break a table row or inject a link or image.
 */
function markdownText(value: unknown, max = 400): string {
  return cleanText(value, max)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '\\`')
    .replace(/\*/g, '\\*')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

/**
 * Chat-safe single-line text: `&`, `<` and `>` are entity-escaped (the chat
 * escaping convention), so untrusted text cannot form `<!channel>`-style
 * mass mentions or `<url|label>` link spoofing.
 */
function chatText(value: unknown, max = 400): string {
  return cleanText(value, max).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inlineCodeMarkdown(value: unknown, max = 200): string {
  // Inside a code span only backticks and pipes need care; newlines were removed by cleanText.
  const text = cleanText(value, max).replace(/`/g, "'").replace(/\|/g, '\\|');
  return `\`${text}\``;
}

function canonicalize(value: unknown): unknown {
  if (typeof value === 'number' && Object.is(value, -0)) return 0;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const record = value as Record<string, unknown>;
  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) sorted[key] = canonicalize(record[key]);
  return sorted;
}

function contentHashFor(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function statEntry(abs: string): 'exists' | 'missing' | 'error' {
  try {
    fs.lstatSync(abs);
    return 'exists';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'error';
  }
}

function validateSafeRef(raw: unknown, label: string, max: number): string {
  if (typeof raw !== 'string') throw new Error(`${label} must be a string`);
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error(`${label} must not be empty`);
  if (trimmed.length > max) throw new Error(`${label} must be at most ${max} characters`);
  if (FORBIDDEN_TEXT_RE.test(trimmed)) {
    throw new Error(`${label} must be a single-line string without control, invisible formatting or non-ASCII space characters`);
  }
  return trimmed;
}

// ---------------------------------------------------------------- channels

export const DECISION_CHANNELS = ['pr-check', 'chat', 'tracker'] as const;
export type DecisionChannel = (typeof DECISION_CHANNELS)[number];
const DECISION_CHANNEL_SET = new Set<string>(DECISION_CHANNELS);

export function validateDecisionChannel(raw: unknown): DecisionChannel {
  if (typeof raw !== 'string' || !DECISION_CHANNEL_SET.has(raw)) {
    throw new Error(`invalid decision channel "${safeLabel(raw)}" (allowed: ${DECISION_CHANNELS.join(', ')})`);
  }
  return raw as DecisionChannel;
}

// ---------------------------------------------------------------- notification

export type DecisionCommands = string[] & { approve: string; reject: string };

export type DecisionNotificationItem = {
  id: string;
  stage: 'strategy' | 'findings';
  kind: DecisionKind;
  title: string;
  blocking: boolean;
  summary: string;
  affectedCases: string[];
  affectedTickets: string[];
  commands: DecisionCommands;
  /** sha256 of the canonical item payload: a changed question is delivered again. */
  payloadHash: string;
};

function buildDecisionCommands(id: string): DecisionCommands {
  const approve = `/qa decide ${id} approve`;
  const reject = `/qa decide ${id} reject <rationale>`;
  const commands = [approve, reject] as DecisionCommands;
  Object.defineProperty(commands, 'approve', { value: approve, enumerable: false });
  Object.defineProperty(commands, 'reject', { value: reject, enumerable: false });
  return commands;
}

export type DecisionNotification = {
  workspaceDir: string;
  scenario: string | null;
  stage: string | null;
  executionId: string | null;
  appBuild: string | null;
  suiteMode: string | null;
  hardGate: boolean;
  policy: DecisionBlockingPolicy;
  prRef?: string;
  runUrl?: string;
  /** A rejected strategy holds the run (exit code 2) even with no pending item. */
  strategyRejected: boolean;
  rejectedStrategyIds: string[];
  blockingIds: string[];
  nonBlockingIds: string[];
  items: DecisionNotificationItem[];
  /** Onboarding questions without an owner answer; they hold a release, never another run. Absent when there are none. */
  onboarding?: { open: string[]; problem?: string };
  /** sha256 over everything above except the local `workspaceDir` path. */
  contentHash: string;
};

function summarizeItem(item: DecisionItem): string {
  const payload = isPlainObject(item.payload) ? item.payload : {};
  let raw = '';
  switch (item.kind) {
    case 'strategy': {
      const groups = Array.isArray(payload.groups) ? payload.groups : [];
      const areas = uniqueSorted(
        groups
          .map((group) => (isPlainObject(group) && typeof group.area === 'string' ? group.area : ''))
          .filter((area) => area.length > 0),
      );
      raw = `${groups.length} group(s)${areas.length > 0 ? `: ${areas.join(', ')}` : ''}`;
      break;
    }
    case 'bug':
    case 'env-note':
    case 'clarification': {
      const parts: string[] = [];
      if (typeof payload.expected_behavior === 'string') parts.push(`Expected: ${payload.expected_behavior}`);
      if (typeof payload.observed_symptom === 'string') parts.push(`Observed: ${payload.observed_symptom}`);
      if (typeof payload.service_mode === 'string') parts.push(`Mode: ${payload.service_mode}`);
      if (typeof payload.clarification_id === 'string') parts.push(`Clarification: ${payload.clarification_id}`);
      if (parts.length === 0 && typeof payload.body === 'string') parts.push(payload.body);
      raw = parts.join('; ');
      break;
    }
    case 'testid-request': {
      raw = [
        typeof payload.test_id === 'string' ? `data-testid="${payload.test_id}"` : '',
        typeof payload.screen === 'string' ? `on ${payload.screen}` : '',
        typeof payload.reason === 'string' ? payload.reason : '',
      ].filter(Boolean).join('; ');
      break;
    }
    case 'audit-flag': {
      raw = [
        typeof payload.severity === 'string' ? `[${payload.severity}]` : '',
        typeof payload.category === 'string' ? payload.category : '',
        typeof payload.target_ref === 'string' ? payload.target_ref : '',
        typeof payload.reason === 'string' ? payload.reason : typeof payload.summary === 'string' ? payload.summary : '',
      ].filter(Boolean).join(' ');
      break;
    }
    case 'repair-proposal': {
      raw = [
        typeof payload.patch_id === 'string' ? `patch ${payload.patch_id}` : '',
        typeof payload.case_id === 'string' ? `case ${payload.case_id}` : '',
        typeof payload.spec_file === 'string' ? payload.spec_file : '',
        typeof payload.rationale === 'string' ? payload.rationale : '',
        typeof payload.decision === 'string' ? `decision ${payload.decision}` : '',
      ].filter(Boolean).join('; ');
      break;
    }
    default:
      raw = item.title;
  }
  return cleanText(raw || item.title, 500);
}

function collectCaseTickets(workspaceDir: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const file of listRegularFiles(workspaceDir, 'work/cases', '.json')) {
    const relative = `work/cases/${file.name}`;
    const doc = readJsonFile<unknown>(workspaceDir, relative);
    if (!isPlainObject(doc) || !Array.isArray(doc.cases)) continue;
    for (const entry of doc.cases) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry.id !== 'string' || !Array.isArray(entry.tickets)) continue;
      const tickets = entry.tickets.filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
      if (tickets.length > 0) map.set(entry.id, uniqueSorted(tickets.map((t) => t.trim())));
    }
  }
  return map;
}

const CASE_ID_SHAPE_RE = /^[a-z][a-z0-9-]*-\d{3}$/;
const TICKET_KEY_SHAPE_RE = /^[A-Z][A-Z0-9]+-\d+$/;

function extractAffected(
  item: DecisionItem,
  allItems: DecisionItem[],
  caseTickets: Map<string, string[]>,
): { affectedCases: string[]; affectedTickets: string[] } {
  const payload = isPlainObject(item.payload) ? item.payload : {};
  const cases: string[] = [];
  const tickets: string[] = [];
  const addCase = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || FORBIDDEN_TEXT_RE.test(trimmed)) return;
    cases.push(trimmed);
  };
  const addTicket = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (TICKET_KEY_SHAPE_RE.test(trimmed)) tickets.push(trimmed);
  };
  const addArray = (value: unknown, fn: (entry: unknown) => void): void => {
    if (Array.isArray(value)) for (const entry of value) fn(entry);
  };

  addArray(payload.failing_cases, addCase);
  addArray(payload.blocks_cases, addCase);
  addArray(payload.cases, addCase);
  addCase(payload.case_id);

  if (typeof payload.target_ref === 'string') {
    const ref = payload.target_ref.trim();
    const colon = ref.indexOf(':');
    if (colon > 0) {
      const prefix = ref.slice(0, colon);
      const value = ref.slice(colon + 1).trim();
      if (prefix === 'case') addCase(value);
      else if (prefix === 'item') {
        const dot = value.indexOf('.');
        addCase(dot > 0 ? value.slice(0, dot) : value);
      } else if (prefix === 'finding' || prefix === 'draft') {
        const draft = allItems.find((candidate) => {
          if (candidate.id === `dec-draft-${value}`) return true;
          const candidatePayload = isPlainObject(candidate.payload) ? candidate.payload : {};
          return candidatePayload.id === value;
        });
        if (draft && isPlainObject(draft.payload)) addArray(draft.payload.failing_cases, addCase);
        else if (CASE_ID_SHAPE_RE.test(value)) addCase(value);
      }
    }
  }

  if (item.kind === 'strategy' && Array.isArray(payload.groups)) {
    for (const group of payload.groups) {
      if (!isPlainObject(group) || !Array.isArray(group.inputs)) continue;
      for (const input of group.inputs) addTicket(input);
    }
  }
  addArray(payload.tickets, addTicket);
  addArray(payload.ticket_keys, addTicket);
  addTicket(payload.ticket_key);

  const affectedCases = uniqueSorted(cases);
  for (const caseId of affectedCases) for (const ticket of caseTickets.get(caseId) ?? []) tickets.push(ticket);
  return { affectedCases, affectedTickets: uniqueSorted(tickets) };
}

type NotificationMetadata = {
  intact: boolean;
  scenario: string | null;
  stage: string | null;
  executionId: string | null;
  appBuild: string | null;
  suiteMode: string | null;
  hardGate: boolean;
};

function readNotificationMetadata(workspaceDir: string): NotificationMetadata {
  const empty: NotificationMetadata = {
    intact: true,
    scenario: null,
    stage: null,
    executionId: null,
    appBuild: null,
    suiteMode: null,
    hardGate: false,
  };
  const workspaceAbs = path.resolve(workspaceDir);
  const workspaceStat = statEntry(workspaceAbs);
  if (workspaceStat === 'error') return { ...empty, intact: false };
  if (workspaceStat === 'exists') {
    try {
      const stat = fs.lstatSync(workspaceAbs);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { ...empty, intact: false };
    } catch {
      return { ...empty, intact: false };
    }
  }
  const controlDir = controlDirFor(workspaceDir);
  const controlStatus = statEntry(controlDir);
  // No control directory means no run ever reached a decision point: that is
  // never reported as "no pending decisions" (a fake green check).
  if (controlStatus === 'missing' || controlStatus === 'error') return { ...empty, intact: false };
  try {
    const stat = fs.lstatSync(controlDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { ...empty, intact: false };
  } catch {
    return { ...empty, intact: false };
  }

  let intact = true;
  let scenario: string | null = null;
  let stage: string | null = null;
  let executionId: string | null = null;
  let appBuild: string | null = null;
  let suiteMode: string | null = null;
  let hardGate = false;

  const metaStatus = statEntry(path.join(controlDir, 'meta.json'));
  if (metaStatus === 'error') intact = false;
  else if (metaStatus === 'exists') {
    const meta = readJsonFile<unknown>(controlDir, 'meta.json');
    if (!isPlainObject(meta) || (meta.scenario !== undefined && typeof meta.scenario !== 'string')) intact = false;
    else scenario = typeof meta.scenario === 'string' ? meta.scenario : null;
  }

  const stateStatus = statEntry(path.join(controlDir, 'state.json'));
  if (stateStatus === 'error') intact = false;
  else if (stateStatus === 'exists') {
    const state = readJsonFile<unknown>(controlDir, 'state.json');
    if (
      !isPlainObject(state) ||
      (state.stage !== undefined && typeof state.stage !== 'string') ||
      (state.executionSummary !== undefined && !isPlainObject(state.executionSummary))
    ) {
      intact = false;
    } else {
      stage = typeof state.stage === 'string' ? state.stage : null;
      if (isPlainObject(state.executionSummary)) {
        const summary = state.executionSummary;
        executionId = typeof summary.executionId === 'string' ? summary.executionId : null;
        appBuild = typeof summary.appBuild === 'string' ? summary.appBuild : null;
        suiteMode = typeof summary.suiteMode === 'string' ? summary.suiteMode : null;
        hardGate = summary.hardGate === true;
      }
    }
  }
  return { intact, scenario, stage, executionId, appBuild, suiteMode, hardGate };
}

/**
 * Build the deterministic decision notification for a workspace. Pure read:
 * it never creates `decisions.json` or any other file. A corrupt, unreadable or
 * symlinked inbox or workspace metadata fails closed instead of reporting a
 * misleading green or non-blocking state.
 */
export function buildDecisionNotification(
  workspaceDir: string,
  opts: { policy?: DecisionBlockingPolicy; hardGate?: boolean; prRef?: string; runUrl?: string } = {},
): DecisionNotification {
  if (typeof workspaceDir !== 'string' || workspaceDir.trim() === '') throw new Error('workspaceDir must be a non-empty string');
  if (statEntry(controlDirFor(workspaceDir)) === 'missing') {
    throw new Error('workspace has no control directory: no run has reached a decision point (fail-closed)');
  }
  const metadata = readNotificationMetadata(workspaceDir);
  const hardGate = opts.hardGate === true || metadata.hardGate;
  const inspection = inspectPendingDecisions(workspaceDir, { policy: opts.policy, hardGate });
  if (!metadata.intact || !inspection.intact) {
    throw new Error('decision inbox or workspace metadata is unreadable, invalid or symlinked');
  }
  // A run that waits for a decision the inbox does not hold is inconsistent:
  // reporting "no pending decisions" there would be a fake green.
  const allItems = inspection.inbox?.items ?? [];
  if (metadata.stage === 'awaiting_strategy_decision' && !allItems.some((item) => item.stage === 'strategy')) {
    throw new Error('run state awaits a strategy decision but the decision inbox holds no strategy item (fail-closed)');
  }
  if (metadata.stage === 'awaiting_findings_decision' && !allItems.some((item) => item.stage === 'findings')) {
    throw new Error('run state awaits a findings decision but the decision inbox holds no findings item (fail-closed)');
  }
  const prRef = opts.prRef !== undefined ? validateSafeRef(opts.prRef, 'prRef', 512) : undefined;
  const runUrl = opts.runUrl !== undefined ? validateSafeRef(opts.runUrl, 'runUrl', 2048) : undefined;
  const blockingIds = new Set(inspection.blockingItems.map((item) => item.id));
  const caseTickets = collectCaseTickets(workspaceDir);
  const items: DecisionNotificationItem[] = inspection.pendingItems.map((item) => {
    const affected = extractAffected(item, allItems, caseTickets);
    return {
      id: cleanText(item.id, 200),
      stage: item.stage,
      kind: item.kind,
      title: cleanText(item.title, 300),
      blocking: blockingIds.has(item.id),
      summary: summarizeItem(item),
      affectedCases: affected.affectedCases,
      affectedTickets: affected.affectedTickets,
      commands: buildDecisionCommands(cleanText(item.id, 200)),
      payloadHash: contentHashFor(item.payload ?? null),
    };
  });
  const rejectedStrategyIds = inspection.strategyRejected
    ? allItems.filter((item) => item.stage === 'strategy' && item.status === 'rejected').map((item) => cleanText(item.id, 200))
    : [];

  const questions = inspectOnboardingQuestions(workspaceDir);
  const content = {
    scenario: metadata.scenario,
    stage: metadata.stage,
    executionId: metadata.executionId,
    appBuild: metadata.appBuild,
    suiteMode: metadata.suiteMode,
    hardGate: inspection.hardGate,
    policy: inspection.effectivePolicy,
    ...(prRef !== undefined ? { prRef } : {}),
    ...(runUrl !== undefined ? { runUrl } : {}),
    strategyRejected: inspection.strategyRejected,
    rejectedStrategyIds,
    blockingIds: inspection.blockingItems.map((item) => cleanText(item.id, 200)),
    nonBlockingIds: inspection.nonBlockingItems.map((item) => cleanText(item.id, 200)),
    items,
    ...(questions.open.length > 0 || questions.problem !== undefined
      ? {
          onboarding: {
            open: questions.open.map((question) => cleanText(question.id, 200)),
            ...(questions.problem === undefined ? {} : { problem: cleanText(questions.problem, 300) }),
          },
        }
      : {}),
  };
  // The local workspace path is not part of the hash: the same decisions read
  // through `./ws`, an absolute path or a moved workspace are the same content.
  const contentHash = contentHashFor(content);
  const notification: DecisionNotification = { workspaceDir: path.resolve(workspaceDir), ...content, contentHash };
  return notification;
}

// ---------------------------------------------------------------- renderers

export type PrCheckPayload = {
  channel: 'pr-check';
  /** `failure`: a release whose onboarding questions cannot be read; no decision or answer settles that. */
  conclusion: 'action_required' | 'failure' | 'neutral' | 'success';
  title: string;
  summary: string;
  markdown: string;
  blockingCount: number;
  nonBlockingCount: number;
  items: DecisionNotificationItem[];
};

function strategyRejectedText(
  notification: DecisionNotification,
  escape: (value: unknown, max?: number) => string = cleanText,
): string | null {
  if (notification.strategyRejected !== true) return null;
  const ids = (notification.rejectedStrategyIds ?? []).map((id) => escape(id, 200)).filter(Boolean);
  return `The test strategy was rejected${ids.length > 0 ? ` (${ids.join(', ')})` : ''}; the run cannot continue until a new strategy is proposed and approved.`;
}

const RELEASE_WAITS_TITLE = 'QA release waits for owner answers';
const QUEUE_UNREADABLE_TITLE = 'QA release blocked by an infrastructure problem: onboarding question queue unreadable';

/**
 * What the onboarding questions mean for this run. Only the release hard gate
 * holds: `waiting` for the owner (exit 2), or `unreadable`, which nobody can
 * answer (exit 3) and which therefore titles the message before any decision.
 */
function onboardingNote(
  notification: DecisionNotification,
  escape: (value: unknown, max?: number) => string,
): { holds: 'waiting' | 'unreadable' | null; text: string } | null {
  const { onboarding, hardGate } = notification;
  if (!onboarding) return null;
  const effect = hardGate ? 'the release stays blocked until this is settled' : 'this does not block the run, but it blocks a release';
  if (onboarding.problem !== undefined) {
    return {
      holds: hardGate ? 'unreadable' : null,
      text: `The onboarding question queue cannot be read (${escape(onboarding.problem, 300)}); ${effect}. This is an infrastructure problem, not a question for the owner: repair the file it names and run again.`,
    };
  }
  return {
    holds: hardGate ? 'waiting' : null,
    text: `${onboarding.open.length} onboarding question(s) wait for an owner answer; ${effect}. List them with the onboarding-questions command and answer with answer-question.`,
  };
}

function notificationContextLines(
  notification: DecisionNotification,
  escape: (value: unknown, max?: number) => string = markdownText,
): string[] {
  const lines: string[] = [];
  if (notification.scenario) lines.push(`Scenario: ${escape(notification.scenario, 120)}`);
  if (notification.stage) lines.push(`Stage: ${escape(notification.stage, 120)}`);
  if (notification.executionId) lines.push(`Execution: ${escape(notification.executionId, 160)}`);
  if (notification.appBuild) lines.push(`App build: ${escape(notification.appBuild, 160)}`);
  if (notification.suiteMode) lines.push(`Suite: ${escape(notification.suiteMode, 60)}`);
  lines.push(`Policy: ${notification.policy}${notification.hardGate ? ' (release hard gate)' : ''}`);
  if (notification.prRef) lines.push(`PR: ${escape(notification.prRef, 200)}`);
  if (notification.runUrl) lines.push(`Run: ${escape(notification.runUrl, 400)}`);
  return lines;
}

function splitNotificationItems(notification: DecisionNotification): {
  blocking: DecisionNotificationItem[];
  nonBlocking: DecisionNotificationItem[];
} {
  const blockingIds = new Set(notification.blockingIds);
  const nonBlockingIds = new Set(notification.nonBlockingIds);
  const blocking: DecisionNotificationItem[] = [];
  const nonBlocking: DecisionNotificationItem[] = [];
  for (const item of notification.items) {
    const isBlocking = blockingIds.has(item.id) || (item.blocking && !nonBlockingIds.has(item.id));
    if (isBlocking) blocking.push(item);
    else nonBlocking.push(item);
  }
  return { blocking, nonBlocking };
}

function decisionTableMarkdown(items: DecisionNotificationItem[]): string[] {
  const lines = [
    '| ID | Stage | Kind | Title | Blocking | Summary | Affected cases | Commands |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  if (items.length === 0) {
    lines.push('| _None_ | - | - | - | - | - | - | - |');
    return lines;
  }
  for (const item of items) {
    const cases = item.affectedCases.length > 0 ? item.affectedCases.map((id) => inlineCodeMarkdown(id, 120)).join(', ') : '-';
    const commands = item.commands.map((command) => inlineCodeMarkdown(command, 220)).join('<br>');
    lines.push(
      `| ${inlineCodeMarkdown(item.id, 160)} | ${markdownText(item.stage, 30)} | ${markdownText(item.kind, 40)} | ${markdownText(item.title, 220)} | ${item.blocking ? 'yes' : 'no'} | ${markdownText(item.summary, 260)} | ${cases} | ${commands} |`,
    );
  }
  return lines;
}

/** Pull request check payload: conclusion, summary and a Markdown report with exact reply syntax. */
export function renderPrCheckPayload(notification: DecisionNotification): PrCheckPayload {
  const blockingCount = notification.blockingIds.length;
  const nonBlockingCount = notification.nonBlockingIds.length;
  const rejected = strategyRejectedText(notification, markdownText);
  const questions = onboardingNote(notification, markdownText);
  const unreadable = questions?.holds === 'unreadable';
  const held = rejected !== null || Boolean(questions?.holds);
  const conclusion: PrCheckPayload['conclusion'] =
    unreadable ? 'failure' : blockingCount > 0 || held ? 'action_required' : nonBlockingCount > 0 ? 'neutral' : 'success';
  const title =
    conclusion === 'failure'
      ? QUEUE_UNREADABLE_TITLE
      : conclusion === 'action_required'
        ? blockingCount > 0
          ? `QA decisions required (${blockingCount} blocking)`
          : rejected !== null ? 'QA strategy rejected' : RELEASE_WAITS_TITLE
        : conclusion === 'neutral'
          ? `QA decisions pending (${nonBlockingCount} non-blocking)`
          : 'No pending QA decisions';
  const pendingSummary =
    blockingCount > 0
      ? `${blockingCount} blocking pending decision(s)${nonBlockingCount > 0 ? ` and ${nonBlockingCount} non-blocking` : ''} await a human owner.`
      : nonBlockingCount > 0
        ? `${nonBlockingCount} non-blocking pending decision(s) await a human owner${held ? '' : '; the run is not blocked'}.`
        : held
          ? ''
          : 'All QA decisions are resolved and no pending decisions remain.';
  const summary = [rejected, pendingSummary, questions?.text].filter((part): part is string => Boolean(part)).join(' ');
  const { blocking, nonBlocking } = splitNotificationItems(notification);
  const lines: string[] = [`## ${title}`, '', summary, '', ...notificationContextLines(notification), ''];
  lines.push(`### Blocking decisions (${blockingCount})`, '', ...decisionTableMarkdown(blocking), '');
  lines.push(`### Non-blocking decisions (${nonBlockingCount})`, '', ...decisionTableMarkdown(nonBlocking), '');
  lines.push('### Reply syntax', '');
  lines.push('Reply on this pull request with one of:');
  lines.push('');
  lines.push('- `/qa decide <id> approve`');
  lines.push('- `/qa decide <id> reject <rationale>`');
  lines.push('- Syntax: `/qa decide <id> approve|reject [rationale]`');
  lines.push('');
  if (notification.items.length === 0) lines.push('_No pending decisions._', '');
  return {
    channel: 'pr-check',
    conclusion,
    title,
    summary,
    markdown: lines.join('\n'),
    blockingCount,
    nonBlockingCount,
    items: notification.items,
  };
}

export type ChatBlock = { type: 'header' | 'section' | 'context'; text: string };

export type ChatPayload = {
  channel: 'chat';
  severity: 'blocking' | 'info' | 'resolved';
  headline: string;
  text: string;
  blocks: ChatBlock[];
};

/** Chat payload: neutral structured sections plus a plain-text fallback with reply commands. */
export function renderChatPayload(notification: DecisionNotification): ChatPayload {
  const blockingCount = notification.blockingIds.length;
  const nonBlockingCount = notification.nonBlockingIds.length;
  const rejected = strategyRejectedText(notification, chatText);
  const questions = onboardingNote(notification, chatText);
  const severity: ChatPayload['severity'] =
    blockingCount > 0 || rejected !== null || questions?.holds ? 'blocking' : nonBlockingCount > 0 ? 'info' : 'resolved';
  const headline =
    questions?.holds === 'unreadable'
      ? `${QUEUE_UNREADABLE_TITLE} (${blockingCount} blocking, ${nonBlockingCount} non-blocking decisions)`
      : severity === 'blocking'
        ? blockingCount > 0
          ? `QA decisions required: ${blockingCount} blocking (${nonBlockingCount} non-blocking)`
          : `${rejected !== null ? 'QA strategy rejected' : RELEASE_WAITS_TITLE} (${nonBlockingCount} non-blocking)`
        : severity === 'info'
          ? `QA decisions pending: ${nonBlockingCount} non-blocking`
          : 'QA decisions resolved: no pending decisions';
  const { blocking, nonBlocking } = splitNotificationItems(notification);
  const sectionFor = (label: string, items: DecisionNotificationItem[]): ChatBlock => {
    if (items.length === 0) return { type: 'section', text: `${label}: none` };
    const rows = items.map((item) => {
      const cases = item.affectedCases.length > 0 ? ` [cases: ${item.affectedCases.map((id) => chatText(id, 120)).join(', ')}]` : '';
      const tickets = item.affectedTickets.length > 0 ? ` [tickets: ${item.affectedTickets.map((id) => chatText(id, 120)).join(', ')}]` : '';
      const summary = item.summary ? ` - ${chatText(item.summary, 280)}` : '';
      const commands = item.commands.map((command) => chatText(command, 220)).join(' | ');
      return `- ${chatText(item.id, 160)} (${chatText(item.kind, 40)}): ${chatText(item.title, 220)}${summary}${cases}${tickets}\n  Reply: ${commands}`;
    });
    return { type: 'section', text: `${label} (${items.length}):\n${rows.join('\n')}` };
  };
  const chatContextLines = notificationContextLines(notification, chatText);
  const blocks: ChatBlock[] = [
    { type: 'header', text: headline },
    { type: 'context', text: chatContextLines.join(' | ') },
    ...(rejected !== null ? [{ type: 'section' as const, text: rejected }] : []),
    ...(questions ? [{ type: 'section' as const, text: questions.text }] : []),
    sectionFor('Blocking decisions', blocking),
    sectionFor('Non-blocking decisions', nonBlocking),
    {
      type: 'section',
      text: [
        'Reply commands:',
        '- `/qa decide <id> approve`',
        '- `/qa decide <id> reject <rationale>`',
        '- Syntax: `/qa decide <id> approve|reject [rationale]`',
      ].join('\n'),
    },
  ];
  const textLines = [
    headline,
    ...chatContextLines,
    ...(rejected !== null ? [rejected] : []),
    ...(questions ? [questions.text] : []),
  ];
  if (notification.items.length === 0) {
    textLines.push('No pending decisions.');
  } else {
    for (const item of notification.items) {
      const marker = item.blocking ? 'blocking' : 'non-blocking';
      const cases = item.affectedCases.length > 0 ? ` cases=${item.affectedCases.map((id) => chatText(id, 120)).join(',')}` : '';
      const tickets = item.affectedTickets.length > 0 ? ` tickets=${item.affectedTickets.map((id) => chatText(id, 120)).join(',')}` : '';
      textLines.push(`${marker}: ${chatText(item.id, 160)} (${chatText(item.kind, 40)}) ${chatText(item.title, 220)}${cases}${tickets}`);
      if (item.summary) textLines.push(`  ${chatText(item.summary, 300)}`);
      for (const command of item.commands) textLines.push(`  ${chatText(command, 220)}`);
    }
  }
  textLines.push('Reply syntax: /qa decide <id> approve | /qa decide <id> reject <rationale>');
  textLines.push('Syntax: /qa decide <id> approve|reject [rationale]');
  return {
    channel: 'chat',
    severity,
    headline,
    text: textLines.join('\n'),
    blocks,
  };
}

export type TrackerPayload = {
  channel: 'tracker';
  ticketKeys: string[];
  title: string;
  commentMarkdown: string;
  blockingCount: number;
  nonBlockingCount: number;
  items: DecisionNotificationItem[];
};

/** Tracker comment payload: neutral Jira/Leantime/Linear-style body linked to touched ticket keys. */
export function renderTrackerPayload(notification: DecisionNotification): TrackerPayload {
  const blockingCount = notification.blockingIds.length;
  const nonBlockingCount = notification.nonBlockingIds.length;
  const ticketKeys = uniqueSorted(
    notification.items.flatMap((item) => item.affectedTickets).filter((key) => typeof key === 'string' && key.trim().length > 0),
  );
  const rejected = strategyRejectedText(notification, markdownText);
  const questions = onboardingNote(notification, markdownText);
  const title =
    questions?.holds === 'unreadable'
      ? QUEUE_UNREADABLE_TITLE
      : blockingCount > 0
        ? `QA decisions required (${blockingCount} blocking)`
        : rejected !== null
          ? 'QA strategy rejected'
          : questions?.holds === 'waiting'
            ? RELEASE_WAITS_TITLE
            : nonBlockingCount > 0
              ? `QA decisions pending (${nonBlockingCount} non-blocking)`
              : 'QA decisions resolved';
  const lines: string[] = [`### ${title}`, ''];
  if (rejected !== null) lines.push(rejected, '');
  if (questions) lines.push(questions.text, '');
  lines.push(...notificationContextLines(notification), '');
  lines.push(
    ticketKeys.length > 0
      ? `Linked tickets: ${ticketKeys.map((key) => inlineCodeMarkdown(key, 80)).join(', ')}`
      : '_Linked tickets: none_',
  );
  const { blocking, nonBlocking } = splitNotificationItems(notification);
  lines.push('');
  lines.push(`**Blocking decisions (${blockingCount})**`, '');
  lines.push(...decisionTableMarkdown(blocking), '');
  lines.push(`**Non-blocking decisions (${nonBlockingCount})**`, '');
  lines.push(...decisionTableMarkdown(nonBlocking), '');
  lines.push('Reply with `/qa decide <id> approve` or `/qa decide <id> reject <rationale>`.');
  lines.push('Syntax: `/qa decide <id> approve|reject [rationale]`');
  if (notification.items.length === 0) lines.push('', '_No pending decisions._');
  return {
    channel: 'tracker',
    ticketKeys,
    title,
    commentMarkdown: lines.join('\n'),
    blockingCount,
    nonBlockingCount,
    items: notification.items,
  };
}

function renderChannelPayload(channel: DecisionChannel, notification: DecisionNotification): unknown {
  if (channel === 'pr-check') return renderPrCheckPayload(notification);
  if (channel === 'chat') return renderChatPayload(notification);
  return renderTrackerPayload(notification);
}

function markdownForChannel(channel: DecisionChannel, notification: DecisionNotification): string {
  if (channel === 'pr-check') return renderPrCheckPayload(notification).markdown;
  if (channel === 'chat') return renderChatPayload(notification).text;
  return renderTrackerPayload(notification).commentMarkdown;
}

// ---------------------------------------------------------------- connectors

export type DecisionDeliveryReceipt = {
  channel: DecisionChannel;
  status: 'delivered';
  target: string;
  contentHash: string;
  deliveredAt: string;
  itemIds: string[];
};

export type DecisionConnector = {
  readonly channel: DecisionChannel;
  /**
   * Stable, secret-free identity of where this connector delivers (the file
   * connector's resolved directory, the webhook connector's redacted URL).
   * When set, the ledger skips only an unchanged delivery to this same target.
   */
  readonly target?: string;
  deliver(notification: DecisionNotification): Promise<DecisionDeliveryReceipt>;
};

function assertNotification(value: DecisionNotification): void {
  if (!value || typeof value !== 'object' || typeof value.contentHash !== 'string' || !Array.isArray(value.items)) {
    throw new Error('invalid decision notification');
  }
}

function writeFileAtomic(dir: string, filename: string, content: string): string {
  const target = path.join(dir, filename);
  const existingStatus = statEntry(target);
  if (existingStatus === 'error') throw new Error(`delivery target is unreadable: ${filename}`);
  if (existingStatus === 'exists') {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`unsafe delivery target: ${filename} is a symlink or not a regular file`);
    }
  }
  const tmp = path.join(dir, `.${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o644 });
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return target;
}

function ensureSafeDirectory(outDir: string): string {
  if (typeof outDir !== 'string' || outDir.trim() === '' || outDir.includes('\0')) {
    throw new Error('delivery output directory must be a non-empty path');
  }
  const resolved = path.resolve(outDir);
  const status = statEntry(resolved);
  if (status === 'missing') {
    fs.mkdirSync(resolved, { recursive: true });
  } else if (status === 'error') {
    throw new Error('delivery output directory is unreadable');
  }
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('delivery output directory must not be a symlink and must be a directory');
  }
  return resolved;
}

/** File connector: writes `<channel>.json` and `<channel>.md` atomically inside `outDir`. */
export function createFileDeliveryConnector(channel: DecisionChannel, outDir: string): DecisionConnector {
  const validatedChannel = validateDecisionChannel(channel);
  if (typeof outDir !== 'string' || outDir.trim() === '' || outDir.includes('\0')) {
    throw new Error('delivery output directory must be a non-empty string');
  }
  const resolvedOutDir = path.resolve(outDir);
  const existingStatus = statEntry(resolvedOutDir);
  if (existingStatus === 'error') throw new Error('delivery output directory is unreadable');
  if (existingStatus === 'exists') {
    const stat = fs.lstatSync(resolvedOutDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('delivery output directory must not be a symlink and must be a directory');
    }
  }
  return {
    channel: validatedChannel,
    target: resolvedOutDir,
    async deliver(notification: DecisionNotification): Promise<DecisionDeliveryReceipt> {
      assertNotification(notification);
      const dir = ensureSafeDirectory(outDir);
      const payload = renderChannelPayload(validatedChannel, notification);
      const markdown = markdownForChannel(validatedChannel, notification);
      writeFileAtomic(dir, `${validatedChannel}.json`, JSON.stringify(payload, null, 2) + '\n');
      writeFileAtomic(dir, `${validatedChannel}.md`, markdown.endsWith('\n') ? markdown : `${markdown}\n`);
      return {
        channel: validatedChannel,
        status: 'delivered',
        target: dir,
        contentHash: notification.contentHash,
        deliveredAt: new Date().toISOString(),
        itemIds: notification.items.map((item) => item.id),
      };
    },
  };
}

const LOOPBACK_HOSTS = new Set<string>(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateWebhookUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('webhook url must be a non-empty string');
  if (raw.length > 2048) throw new Error('webhook url must be at most 2048 characters');
  if (FORBIDDEN_TEXT_RE.test(raw) || /\s/.test(raw)) {
    throw new Error('webhook url must not contain control, whitespace or invisible characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('webhook url is invalid');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('webhook url must use https or loopback http');
  }
  if (parsed.username !== '' || parsed.password !== '' || /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]*@/i.test(raw)) {
    throw new Error('webhook url must not contain embedded credentials');
  }
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('webhook url must use https or loopback http (127.0.0.1, localhost, ::1)');
  }
  return raw;
}

function validateWebhookHeaders(headers: unknown): Record<string, string> {
  if (headers === undefined) return Object.create(null) as Record<string, string>;
  if (!isPlainObject(headers)) throw new Error('webhook headers must be a plain object of string values');
  const out = Object.create(null) as Record<string, string>;
  const seenLower = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    if (name === '__proto__' || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
      throw new Error('webhook header name is invalid');
    }
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) throw new Error(`duplicate webhook header: ${lower}`);
    seenLower.add(lower);
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('webhook header value is invalid');
    out[name] = value;
  }
  return out;
}

/**
 * The secret-free identity of a webhook URL. Chat and tracker webhook URLs
 * often carry their credential in the path or query, so only the origin and a
 * short digest of the full URL (to tell two hooks on one host apart) are kept.
 */
export function redactWebhookTarget(url: string): string {
  const parsed = new URL(url);
  const digest = crypto.createHash('sha256').update(url).digest('hex').slice(0, 12);
  const hasSecretPart = (parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '';
  return hasSecretPart ? `${parsed.origin}/[redacted:${digest}]` : `${parsed.origin}/`;
}

function sanitizeErrorText(message: string, headers: Record<string, string>, url?: string): string {
  let out = message;
  const secrets = new Set<string>();
  for (const value of Object.values(headers)) {
    if (value.length === 0) continue;
    secrets.add(value);
    for (const token of value.split(/\s+/)) if (token.length >= 3) secrets.add(token);
  }
  if (url !== undefined) {
    const parsed = new URL(url);
    secrets.add(url);
    secrets.add(parsed.href);
    for (const part of [parsed.pathname, parsed.search, parsed.hash]) {
      if (part.length > 1) secrets.add(part);
      for (const token of part.split(/[/?#&=]+/)) if (token.length >= 6) secrets.add(token);
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  for (const secret of ordered) out = out.split(secret).join('[redacted]');
  return redact(out).text;
}

export type WebhookConnectorOptions = {
  url: string;
  headers?: Record<string, string>;
  transport?: typeof fetch;
  timeoutMs?: number;
};

/**
 * Webhook connector: POSTs the JSON channel payload. Only HTTPS or loopback
 * HTTP (`127.0.0.1`, `localhost`, `::1`) URLs without embedded credentials are
 * accepted, and a redirect is refused (`redirect: 'error'`) so a validated URL
 * cannot hand the request to another host. Secret header values and the
 * webhook URL's path and query never appear in receipts, the ledger or error
 * messages: the receipt target is `redactWebhookTarget(url)`.
 */
export function createWebhookDeliveryConnector(channel: DecisionChannel, opts: WebhookConnectorOptions): DecisionConnector {
  const validatedChannel = validateDecisionChannel(channel);
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new Error('webhook connector options must be an object');
  const url = validateWebhookUrl(opts.url);
  const target = redactWebhookTarget(url);
  const headers = validateWebhookHeaders(opts.headers);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('webhook timeoutMs must be a positive finite number');
  }
  const transport = opts.transport ?? fetch;
  if (typeof transport !== 'function') throw new Error('webhook transport must be a function');
  return {
    channel: validatedChannel,
    target,
    async deliver(notification: DecisionNotification): Promise<DecisionDeliveryReceipt> {
      assertNotification(notification);
      const payload = renderChannelPayload(validatedChannel, notification);
      const body = JSON.stringify(payload);
      const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');
      const requestHeaders: Record<string, string> = hasContentType
        ? { ...headers }
        : { 'content-type': 'application/json', ...headers };
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
      try {
        const response = await Promise.race([
          Promise.resolve().then(() => transport(url, {
            method: 'POST',
            headers: requestHeaders,
            body,
            redirect: 'error',
            signal: controller.signal,
          })),
          timeoutPromise,
        ]);
        const status = response && typeof response.status === 'number' ? response.status : undefined;
        const ok = response && typeof response.ok === 'boolean'
          ? response.ok
          : status !== undefined && status >= 200 && status < 300;
        // A redirect is never success, even from a transport that does not
        // honour `redirect: 'error'`.
        if (!ok || (status !== undefined && status >= 300 && status < 400)) {
          throw new Error(`HTTP ${status ?? 'error'}`);
        }
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const sanitized = sanitizeErrorText(rawMessage, headers, url);
        throw new Error(`webhook delivery failed for ${validatedChannel} (${target}): ${sanitized}`);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      return {
        channel: validatedChannel,
        status: 'delivered',
        target,
        contentHash: notification.contentHash,
        deliveredAt: new Date().toISOString(),
        itemIds: notification.items.map((item) => item.id),
      };
    },
  };
}

// ---------------------------------------------------------------- delivery ledger

const LEDGER_FILE = 'decision-deliveries.json';

export function decisionDeliveriesPath(workspaceDir: string): string {
  return path.join(controlDirFor(workspaceDir), LEDGER_FILE);
}

export type InboundDecisionStatus = 'approved' | 'rejected' | 'edited';

export type InboundDecisionEventRecord = {
  eventId?: string;
  source: DecisionSource;
  itemId: string;
  status: InboundDecisionStatus;
  actor: string;
  decidedBy: string;
  rationale?: string;
  externalRef?: string;
  recordedAt: string;
};

export type DecisionDeliveryLedger = {
  version: 1;
  deliveries: DecisionDeliveryReceipt[];
  inboundEvents: InboundDecisionEventRecord[];
};

function emptyLedger(): DecisionDeliveryLedger {
  return { version: 1, deliveries: [], inboundEvents: [] };
}

function normalizeDeliveries(raw: unknown): DecisionDeliveryReceipt[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DecisionDeliveryReceipt[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) return null;
    if (typeof entry.channel !== 'string' || !DECISION_CHANNEL_SET.has(entry.channel)) return null;
    if (entry.status !== undefined && entry.status !== 'delivered') return null;
    if (typeof entry.contentHash !== 'string' || entry.contentHash.length === 0) return null;
    if (entry.target !== undefined && typeof entry.target !== 'string') return null;
    if (entry.deliveredAt !== undefined && typeof entry.deliveredAt !== 'string') return null;
    if (entry.itemIds !== undefined && (!Array.isArray(entry.itemIds) || !entry.itemIds.every((id) => typeof id === 'string'))) return null;
    out.push({
      channel: entry.channel as DecisionChannel,
      status: 'delivered',
      target: typeof entry.target === 'string' ? entry.target : entry.channel,
      contentHash: entry.contentHash,
      deliveredAt: typeof entry.deliveredAt === 'string' ? entry.deliveredAt : new Date(0).toISOString(),
      itemIds: Array.isArray(entry.itemIds) ? [...(entry.itemIds as string[])] : [],
    });
  }
  return out;
}

function normalizeInboundEvents(raw: unknown): InboundDecisionEventRecord[] | null {
  if (!Array.isArray(raw)) return null;
  const out: InboundDecisionEventRecord[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      if (entry.length === 0) return null;
      out.push({
        eventId: entry,
        source: 'cli',
        itemId: '',
        status: 'approved',
        actor: '',
        decidedBy: '',
        recordedAt: new Date(0).toISOString(),
      });
      continue;
    }
    if (!isPlainObject(entry)) return null;
    if (entry.eventId !== undefined && typeof entry.eventId !== 'string') return null;
    if (entry.source !== undefined && (typeof entry.source !== 'string' || !DECISION_SOURCE_SET.has(entry.source))) return null;
    if (entry.status !== undefined && (typeof entry.status !== 'string' || !INBOUND_STATUS_SET.has(entry.status))) return null;
    if (entry.itemId !== undefined && typeof entry.itemId !== 'string') return null;
    if (entry.actor !== undefined && typeof entry.actor !== 'string') return null;
    if (entry.decidedBy !== undefined && typeof entry.decidedBy !== 'string') return null;
    if (entry.rationale !== undefined && typeof entry.rationale !== 'string') return null;
    if (entry.externalRef !== undefined && typeof entry.externalRef !== 'string') return null;
    if (entry.recordedAt !== undefined && typeof entry.recordedAt !== 'string') return null;
    out.push({
      ...(entry.eventId !== undefined ? { eventId: entry.eventId as string } : {}),
      source: typeof entry.source === 'string' ? entry.source as DecisionSource : 'cli',
      itemId: typeof entry.itemId === 'string' ? entry.itemId : '',
      status: typeof entry.status === 'string' ? entry.status as InboundDecisionStatus : 'approved',
      actor: typeof entry.actor === 'string' ? entry.actor : '',
      decidedBy: typeof entry.decidedBy === 'string' ? entry.decidedBy : '',
      ...(entry.rationale !== undefined ? { rationale: entry.rationale as string } : {}),
      ...(entry.externalRef !== undefined ? { externalRef: entry.externalRef as string } : {}),
      recordedAt: typeof entry.recordedAt === 'string' ? entry.recordedAt : new Date(0).toISOString(),
    });
  }
  return out;
}

function isValidLedger(value: unknown): value is DecisionDeliveryLedger {
  if (!isPlainObject(value) || value.version !== 1) return false;
  if (!Array.isArray(value.deliveries) || !Array.isArray(value.inboundEvents)) return false;
  for (const delivery of value.deliveries) {
    if (!isPlainObject(delivery)) return false;
    if (typeof delivery.channel !== 'string' || !DECISION_CHANNEL_SET.has(delivery.channel)) return false;
    if (delivery.status !== 'delivered') return false;
    if (typeof delivery.target !== 'string' || typeof delivery.contentHash !== 'string') return false;
    if (typeof delivery.deliveredAt !== 'string' || !Array.isArray(delivery.itemIds)) return false;
    if (!delivery.itemIds.every((id) => typeof id === 'string')) return false;
  }
  for (const record of value.inboundEvents) {
    if (!isPlainObject(record)) return false;
    if (typeof record.source !== 'string' || !DECISION_SOURCE_SET.has(record.source)) return false;
    if (typeof record.itemId !== 'string' || typeof record.status !== 'string') return false;
    if (!INBOUND_STATUS_SET.has(record.status)) return false;
    if (record.eventId !== undefined && typeof record.eventId !== 'string') return false;
  }
  return true;
}

function loadLedgerFailClosed(workspaceDir: string): DecisionDeliveryLedger {
  const controlDir = controlDirFor(workspaceDir);
  const controlStatus = statEntry(controlDir);
  if (controlStatus === 'missing') return emptyLedger();
  if (controlStatus === 'error') throw new Error('decision delivery ledger is unreadable (control directory error)');
  const controlStat = fs.lstatSync(controlDir);
  if (controlStat.isSymbolicLink() || !controlStat.isDirectory()) {
    throw new Error('decision delivery ledger is fail-closed: control directory is a symlink or not a directory');
  }
  const ledgerAbs = path.join(controlDir, LEDGER_FILE);
  const status = statEntry(ledgerAbs);
  if (status === 'missing') return emptyLedger();
  if (status === 'error') throw new Error('decision delivery ledger is unreadable (fail-closed)');
  const stat = fs.lstatSync(ledgerAbs);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('decision delivery ledger is a symlink or not a regular file (fail-closed)');
  }
  const parsed = readJsonFile<unknown>(controlDir, LEDGER_FILE);
  if (!isPlainObject(parsed)) {
    throw new Error('decision delivery ledger is corrupt or invalid (fail-closed)');
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    throw new Error('decision delivery ledger is corrupt or invalid (fail-closed)');
  }
  if (parsed.deliveries === undefined && parsed.inboundEvents === undefined) {
    throw new Error('decision delivery ledger is corrupt or invalid (fail-closed)');
  }
  const deliveries = parsed.deliveries === undefined ? [] : normalizeDeliveries(parsed.deliveries);
  const inboundEvents = parsed.inboundEvents === undefined ? [] : normalizeInboundEvents(parsed.inboundEvents);
  if (deliveries === null || inboundEvents === null) {
    throw new Error('decision delivery ledger is corrupt or invalid (fail-closed)');
  }
  return { version: 1, deliveries, inboundEvents };
}

function saveLedgerAtomic(workspaceDir: string, ledger: DecisionDeliveryLedger): void {
  if (!isValidLedger(ledger)) throw new Error('refusing to write an invalid decision delivery ledger');
  const controlDir = controlDirFor(workspaceDir);
  const controlStatus = statEntry(controlDir);
  if (controlStatus === 'missing') fs.mkdirSync(controlDir, { recursive: true });
  else if (controlStatus === 'error') throw new Error('decision control directory is unreadable');
  const controlStat = fs.lstatSync(controlDir);
  if (controlStat.isSymbolicLink() || !controlStat.isDirectory()) {
    throw new Error('decision control directory must not be a symlink and must be a directory');
  }
  const tmpName = `.${LEDGER_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpAbs = path.join(controlDir, tmpName);
  try {
    writeRegularFile(controlDir, tmpName, JSON.stringify(ledger, null, 2) + '\n');
    fs.renameSync(tmpAbs, path.join(controlDir, LEDGER_FILE));
  } catch (error) {
    fs.rmSync(tmpAbs, { force: true });
    throw error;
  }
}

export type DecisionDeliveryResult =
  | { channel: DecisionChannel; status: 'delivered'; receipt: DecisionDeliveryReceipt }
  | {
      channel: DecisionChannel;
      status: 'skipped-unchanged';
      contentHash: string;
      previousReceipt: DecisionDeliveryReceipt;
    };

export type DecisionDeliveryRunResult = {
  notification: DecisionNotification;
  results: DecisionDeliveryResult[];
  ledgerPath: string;
};

/**
 * Deliver the current pending-decision notification to each connector and
 * record successful receipts in `<controlDir>/decision-deliveries.json`.
 * Channels whose latest successful delivery already carries the same content
 * hash are skipped unless `force === true`. The ledger is read fail-closed and
 * written atomically.
 */
export async function deliverPendingDecisions(
  workspaceDir: string,
  connectors: DecisionConnector[],
  opts: { policy?: DecisionBlockingPolicy; hardGate?: boolean; force?: boolean; prRef?: string; runUrl?: string } = {},
): Promise<DecisionDeliveryRunResult> {
  if (!Array.isArray(connectors)) throw new Error('connectors must be an array');
  for (const connector of connectors) {
    if (!connector || typeof connector !== 'object' || typeof connector.deliver !== 'function') {
      throw new Error('invalid decision connector');
    }
    validateDecisionChannel(connector.channel);
  }
  const notification = buildDecisionNotification(workspaceDir, {
    policy: opts.policy,
    hardGate: opts.hardGate,
    prRef: opts.prRef,
    runUrl: opts.runUrl,
  });
  const ledger = loadLedgerFailClosed(workspaceDir);
  const results: DecisionDeliveryResult[] = [];
  for (const connector of connectors) {
    const channel = validateDecisionChannel(connector.channel);
    const target = typeof connector.target === 'string' && connector.target.length > 0 ? connector.target : undefined;
    // The latest delivery to the same channel and, when the connector names
    // one, the same target: a new output directory or webhook is never
    // skipped because another target already received this content.
    let previous: DecisionDeliveryReceipt | undefined;
    for (let index = ledger.deliveries.length - 1; index >= 0; index -= 1) {
      const entry = ledger.deliveries[index];
      if (entry.channel === channel && entry.status === 'delivered' && (target === undefined || entry.target === target)) {
        previous = entry;
        break;
      }
    }
    if (opts.force !== true && previous && previous.contentHash === notification.contentHash) {
      results.push({
        channel,
        status: 'skipped-unchanged',
        contentHash: notification.contentHash,
        previousReceipt: previous,
      });
      continue;
    }
    const receipt = await connector.deliver(notification);
    if (!receipt || typeof receipt !== 'object' || receipt.channel !== channel || receipt.status !== 'delivered') {
      throw new Error(`connector for ${channel} returned an invalid delivery receipt`);
    }
    const normalizedReceipt: DecisionDeliveryReceipt = {
      channel,
      status: 'delivered',
      target: target ?? (typeof receipt.target === 'string' ? receipt.target : channel),
      // The ledger records what this call delivered, whatever the connector echoes.
      contentHash: notification.contentHash,
      deliveredAt: typeof receipt.deliveredAt === 'string' ? receipt.deliveredAt : new Date().toISOString(),
      itemIds: Array.isArray(receipt.itemIds) && receipt.itemIds.every((id) => typeof id === 'string')
        ? [...receipt.itemIds]
        : notification.items.map((item) => item.id),
    };
    ledger.deliveries.push(normalizedReceipt);
    saveLedgerAtomic(workspaceDir, ledger);
    results.push({ channel, status: 'delivered', receipt: normalizedReceipt });
  }
  return { notification, results, ledgerPath: decisionDeliveriesPath(workspaceDir) };
}

// ---------------------------------------------------------------- inbound decisions

export const DECISION_SOURCES = ['pr', 'chat', 'tracker', 'cli'] as const;
export type DecisionSource = (typeof DECISION_SOURCES)[number];
const DECISION_SOURCE_SET = new Set<string>(DECISION_SOURCES);
const INBOUND_STATUS_SET = new Set<string>(['approved', 'rejected', 'edited']);

export type DecisionCommand = {
  itemId: string;
  status: 'approved' | 'rejected';
  rationale?: string;
};

/**
 * Parse a `/qa decide <id> approve|approved|reject|rejected [rationale...]`
 * command line. Text that does not start with `/qa decide` (including another
 * `/qa <subcommand>` addressed to a different handler) returns null; a
 * malformed `/qa decide` command, a multiline command or one carrying
 * control/invisible characters in the command word throws so the mistake is
 * reported.
 */
export function parseDecisionCommand(text: string): DecisionCommand | null {
  if (typeof text !== 'string') throw new Error('decision command must be a string');
  const trimmed = text.trim();
  if (!trimmed) return null;
  // `/qa decide` as a whole word, or `/qa` glued to an invisible or
  // non-ASCII space character (a disguised command is reported, not ignored).
  const looksLikeCommand = /^\/qa\s+decide(?:\s|$)/i.test(trimmed)
    || /^\/qa(?:[^\S ]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}])/u.test(trimmed)
    || /^\/qa\s+decide[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(trimmed);
  if (!looksLikeCommand) return null;
  if (FORBIDDEN_TEXT_RE.test(text) || /[\r\n]/.test(text)) {
    throw new Error('invalid /qa decide command: must be a single line without control, invisible formatting or non-ASCII space characters');
  }
  const match = /^\/qa\s+decide\s+(\S+)\s+(approve|approved|reject|rejected)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) {
    throw new Error('malformed /qa decide command: expected /qa decide <id> approve|reject [rationale]');
  }
  const itemId = match[1];
  if (itemId.length > 200 || FORBIDDEN_TEXT_RE.test(itemId)) {
    throw new Error('invalid /qa decide command: unsafe decision item id');
  }
  const verb = match[2].toLowerCase();
  const status: 'approved' | 'rejected' = verb === 'approve' || verb === 'approved' ? 'approved' : 'rejected';
  const rationale = match[3] !== undefined ? match[3].trim() : '';
  if (rationale.length > 4000) throw new Error('invalid /qa decide command: rationale is too long');
  return {
    itemId,
    status,
    ...(rationale ? { rationale } : {}),
  };
}

export type InboundDecisionEvent = {
  source: DecisionSource;
  itemId: string;
  status: InboundDecisionStatus;
  actor: string;
  rationale?: string;
  editedPayload?: unknown;
  externalRef?: string;
  eventId?: string;
};

const EVENT_FIELDS = new Set([
  'source',
  'itemId',
  'status',
  'actor',
  'rationale',
  'editedPayload',
  'externalRef',
  'eventId',
]);

function validateEventText(value: unknown, field: string, opts: { max: number }): string {
  if (typeof value !== 'string') throw new Error(`decision event ${field} must be a string`);
  if (FORBIDDEN_TEXT_RE.test(value)) {
    throw new Error(`decision event ${field} must not contain control, invisible formatting, line-separator or non-ASCII space characters`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`decision event ${field} must not be empty`);
  if (trimmed.length > opts.max) throw new Error(`decision event ${field} must be at most ${opts.max} characters`);
  return trimmed;
}

/** Validate a structured inbound decision event (plain object, known fields, safe strings). */
export function parseInboundDecisionEvent(raw: unknown): InboundDecisionEvent {
  if (!isPlainObject(raw)) throw new Error('decision event must be a plain object');
  for (const key of Object.keys(raw)) {
    if (!EVENT_FIELDS.has(key)) throw new Error(`decision event has unknown field: ${key}`);
  }
  if (typeof raw.source !== 'string' || !DECISION_SOURCE_SET.has(raw.source)) {
    throw new Error(`decision event source is invalid (allowed: ${DECISION_SOURCES.join(', ')})`);
  }
  if (typeof raw.status !== 'string' || !INBOUND_STATUS_SET.has(raw.status)) {
    throw new Error('decision event status must be approved, rejected or edited');
  }
  const itemId = validateEventText(raw.itemId, 'itemId', { max: 200 });
  const actor = validateEventText(raw.actor, 'actor', { max: 256 });
  let rationale: string | undefined;
  if (raw.rationale !== undefined) {
    if (typeof raw.rationale !== 'string') throw new Error('decision event rationale must be a string');
    if (FORBIDDEN_TEXT_RE.test(raw.rationale)) {
      throw new Error('decision event rationale must not contain control, invisible formatting, line-separator or non-ASCII space characters');
    }
    const trimmedRationale = raw.rationale.trim();
    if (trimmedRationale.length > 4000) throw new Error('decision event rationale must be at most 4000 characters');
    if (trimmedRationale.length > 0) rationale = trimmedRationale;
  }
  let externalRef: string | undefined;
  if (raw.externalRef !== undefined) externalRef = validateEventText(raw.externalRef, 'externalRef', { max: 512 });
  let eventId: string | undefined;
  if (raw.eventId !== undefined) eventId = validateEventText(raw.eventId, 'eventId', { max: 256 });
  const status = raw.status as InboundDecisionStatus;
  if (status === 'edited' && raw.editedPayload === undefined) {
    throw new Error('decision event with status edited requires editedPayload');
  }
  return {
    source: raw.source as DecisionSource,
    itemId,
    status,
    actor,
    ...(rationale !== undefined ? { rationale } : {}),
    ...(raw.editedPayload !== undefined ? { editedPayload: raw.editedPayload } : {}),
    ...(externalRef !== undefined ? { externalRef } : {}),
    ...(eventId !== undefined ? { eventId } : {}),
  };
}

/** Upper bound for an inbound `--event` or `--file` JSON document. */
export const MAX_DECISION_INPUT_BYTES = 1024 * 1024;

/**
 * Read a caller-supplied JSON document (`ingest-decision --event`,
 * `decide --file`) fail-closed: the path must name a regular file (a symlink,
 * FIFO, device or directory is refused; the open uses O_NOFOLLOW and
 * O_NONBLOCK and is re-checked), at most `MAX_DECISION_INPUT_BYTES`, holding
 * valid JSON. Error messages never echo the file's content.
 */
export function readDecisionInputFile(file: string, label: string): unknown {
  if (typeof file !== 'string' || file.trim() === '' || file.includes('\0')) {
    throw new Error(`${label} must be a non-empty path`);
  }
  const abs = path.resolve(file);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    throw new Error(`could not read ${label} ${file}: ${(error as NodeJS.ErrnoException)?.code ?? 'error'}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`${label} ${file} is a symlink (refused)`);
  if (!stat.isFile()) throw new Error(`${label} ${file} is not a regular file`);
  if (stat.size > MAX_DECISION_INPUT_BYTES) throw new Error(`${label} ${file} exceeds ${MAX_DECISION_INPUT_BYTES} bytes`);
  let fd: number;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new Error(`could not read ${label} ${file}: ${(error as NodeJS.ErrnoException)?.code ?? 'error'}`);
  }
  let text: string;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error(`${label} ${file} changed while it was read`);
    }
    if (opened.size > MAX_DECISION_INPUT_BYTES) {
      throw new Error(`${label} ${file} exceeds ${MAX_DECISION_INPUT_BYTES} bytes`);
    }
    const buf = Buffer.allocUnsafe(MAX_DECISION_INPUT_BYTES + 1);
    let total = 0;
    while (total <= MAX_DECISION_INPUT_BYTES) {
      const read = fs.readSync(fd, buf, total, buf.byteLength - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > MAX_DECISION_INPUT_BYTES) {
      throw new Error(`${label} ${file} exceeds ${MAX_DECISION_INPUT_BYTES} bytes`);
    }
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, total));
    } catch {
      throw new Error(`${label} ${file} is not valid UTF-8`);
    }
  } finally {
    fs.closeSync(fd);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} ${file} is not valid JSON`);
  }
}

export function loadInboxFailClosed(workspaceDir: string): DecisionInbox {
  const controlDir = controlDirFor(workspaceDir);
  const controlStatus = statEntry(controlDir);
  if (controlStatus === 'missing') throw new Error('decision inbox is missing (fail-closed)');
  if (controlStatus === 'error') throw new Error('decision inbox is unreadable (control directory error)');
  const controlStat = fs.lstatSync(controlDir);
  if (controlStat.isSymbolicLink() || !controlStat.isDirectory()) {
    throw new Error('decision inbox is fail-closed: control directory is a symlink or not a directory');
  }
  const inboxAbs = path.join(controlDir, 'decisions.json');
  const status = statEntry(inboxAbs);
  if (status === 'missing') throw new Error('decision inbox is missing (fail-closed)');
  if (status === 'error') throw new Error('decision inbox is unreadable (fail-closed)');
  const stat = fs.lstatSync(inboxAbs);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('decision inbox is a symlink or not a regular file (fail-closed)');
  }
  const parsed = readJsonFile<unknown>(controlDir, 'decisions.json');
  if (parsed === null || !validateDecisionInbox(parsed).ok) {
    throw new Error('decision inbox is corrupt or invalid (fail-closed)');
  }
  return parsed as DecisionInbox;
}

function formatDecidedBy(source: DecisionSource, actor: string): string {
  const trimmed = actor.trim();
  if (/^[A-Za-z][A-Za-z0-9-]*:/.test(trimmed)) return trimmed;
  if (source === 'cli') return trimmed;
  return `${source}:${trimmed}`;
}

function readStateForDecision(workspaceDir: string): { hardGate: boolean; state: Record<string, unknown> | null } {
  const controlDir = controlDirFor(workspaceDir);
  const controlStatus = statEntry(controlDir);
  if (controlStatus === 'missing') return { hardGate: false, state: null };
  if (controlStatus === 'error') throw new Error('decision run state is unreadable (control directory error)');
  const controlStat = fs.lstatSync(controlDir);
  if (controlStat.isSymbolicLink() || !controlStat.isDirectory()) {
    throw new Error('decision run state is fail-closed: control directory is a symlink or not a directory');
  }
  const stateAbs = path.join(controlDir, 'state.json');
  const status = statEntry(stateAbs);
  if (status === 'missing') return { hardGate: false, state: null };
  if (status === 'error') throw new Error('decision run state is unreadable (fail-closed)');
  const stat = fs.lstatSync(stateAbs);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('decision run state is a symlink or not a regular file (fail-closed)');
  }
  const parsed = readJsonFile<unknown>(controlDir, 'state.json');
  if (parsed === null || !isPlainObject(parsed)) throw new Error('decision run state is corrupt or invalid (fail-closed)');
  if (parsed.stage !== undefined && typeof parsed.stage !== 'string') {
    throw new Error('decision run state stage is corrupt (fail-closed)');
  }
  if (parsed.executionSummary !== undefined && !isPlainObject(parsed.executionSummary)) {
    throw new Error('decision run state executionSummary is corrupt (fail-closed)');
  }
  const summary = isPlainObject(parsed.executionSummary) ? parsed.executionSummary : {};
  return { hardGate: summary.hardGate === true, state: parsed };
}

/**
 * Validate an owner edit before it replaces a payload: an edit is a plain
 * object, and an edited strategy must pass the strategy schema (the engine
 * analyses exactly the approved strategy payload).
 */
export function validateEditedPayload(item: DecisionItem, editedPayload: unknown): void {
  if (!isPlainObject(editedPayload)) throw new Error('editedPayload must be a plain JSON object');
  if (item.kind === 'strategy') {
    const check = validateStrategyOutput(editedPayload);
    if (!check.ok) throw new Error(`edited strategy is invalid: ${check.errors.slice(0, 5).join('; ')}`);
  }
}

/**
 * The exit code the current run state already resolves to, without running
 * the pipeline: a finished run (`completed`) or one waiting for findings is
 * resolved through `resolvePipelineExitCode`; any other stage (paused, mid-run,
 * pre-approved strategy not yet resumed, or reopened by a repair) is `null`
 * because only a resume can settle it.
 */
function resolveCurrentRunState(
  workspaceDir: string,
  state: Record<string, unknown> | null,
  policy: DecisionBlockingPolicy | undefined,
  hardGate: boolean,
): ExitCodeResolution | null {
  if (!state || typeof state.stage !== 'string') return null;
  const stage = state.stage;
  const pausedReason = typeof state.pausedReason === 'string' ? state.pausedReason.trim() : '';
  let status: EngineOutcome['status'];
  if (stage === 'completed') {
    if (pausedReason !== '') return null;
    status = 'completed';
  } else if (stage === 'awaiting_findings_decision') {
    if (pausedReason !== '' && pausedReason !== 'Findings ready in Decision Inbox for owner approval') return null;
    status = 'awaiting_decision';
  } else {
    // awaiting_strategy_decision after resumeGate cleared means the strategy
    // was approved without resuming yet; only an explicit resume can settle it.
    return null;
  }
  const outcome = { status, stage, message: '', state } as unknown as EngineOutcome;
  return resolvePipelineExitCode(outcome, { workspaceDir, policy, hardGate });
}

export type ApplyDecisionOptions = {
  resume?: boolean;
  policy?: DecisionBlockingPolicy;
  hardGate?: boolean;
  runOptions?: Omit<EngineOptions, 'workspaceDir'>;
  runPipeline?: (o: EngineOptions) => Promise<EngineOutcome>;
  caseExecutor?: CaseExecutor;
  /**
   * `--allow-remote-target` for the case rerun of an approved repair
   * proposal. Applies with or without `resume`; a resumed run also reads
   * `runOptions.allowRemoteTarget`.
   */
  allowRemoteTarget?: boolean;
};

export type ApplyDecisionResult = {
  applied: boolean;
  duplicateEvent: boolean;
  item: DecisionItem | null;
  resumed: boolean;
  /**
   * Why the pipeline did not resume: a rejected strategy, remaining blocking
   * decisions, an unreadable inbox or metadata after the decision, or a
   * duplicate event (which never resumes a run a second time).
   */
  reason?: 'strategy_rejected' | 'blocking_decisions_remain' | 'decision_state_unreadable' | 'duplicate_event';
  remainingBlockingDecisions: string[];
  exitCode?: ExitCode;
  outcome?: EngineOutcome;
  exitResolution?: ExitCodeResolution;
};

type ResumeGate =
  | { kind: 'blocked'; reason: NonNullable<ApplyDecisionResult['reason']>; exitCode: ExitCode; remaining: string[] }
  | { kind: 'clear' };

/**
 * The fail-closed resume gate shared by a fresh decision and a duplicate
 * event: an unreadable inbox or metadata (exit 3), a rejected strategy (exit
 * 2), or a blocking pending decision under the effective policy (exit 2)
 * holds the run.
 */
function resumeGate(
  workspaceDir: string,
  opts: { policy?: DecisionBlockingPolicy; hardGate: boolean; stage?: 'strategy' | 'findings' },
): ResumeGate {
  const inspection = inspectPendingDecisions(workspaceDir, opts);
  if (!inspection.intact || inspection.inbox === null) {
    return { kind: 'blocked', reason: 'decision_state_unreadable', exitCode: EXIT_CODES.INFRA_OR_PAUSED, remaining: [] };
  }
  if (inspection.strategyRejected) {
    const rejectedStrategyIds = inspection.inbox.items
      .filter((item) => item.stage === 'strategy' && item.status === 'rejected')
      .map((item) => item.id);
    return { kind: 'blocked', reason: 'strategy_rejected', exitCode: EXIT_CODES.AWAITING_DECISION, remaining: rejectedStrategyIds };
  }
  if (inspection.blockingItems.length > 0) {
    return {
      kind: 'blocked',
      reason: 'blocking_decisions_remain',
      exitCode: EXIT_CODES.AWAITING_DECISION,
      remaining: inspection.blockingItems.map((item) => item.id),
    };
  }
  return { kind: 'clear' };
}

/**
 * Apply an inbound decision safely, record it in the delivery ledger, and —
 * when `resume` is requested — resume the pipeline once no blocking decision
 * remains. A duplicate `eventId` never touches the inbox and never resumes a
 * second time; with `resume` it reports the status the run is already in
 * (exit 2 while a blocker remains, the resolved exit code of a finished or
 * waiting run, otherwise exit 3 because only an explicit resume can settle it).
 */
export async function applyDecisionAndResume(
  workspaceDir: string,
  input: InboundDecisionEvent,
  opts: ApplyDecisionOptions = {},
): Promise<ApplyDecisionResult> {
  if (typeof workspaceDir !== 'string' || workspaceDir.trim() === '') throw new Error('workspaceDir must be a non-empty string');
  const event = parseInboundDecisionEvent(input);
  const ledger = loadLedgerFailClosed(workspaceDir);
  // Always validate run state before any mutation (even without --resume) so a
  // corrupt or symlinked state.json cannot leave a partially applied repair.
  const stateInfo = readStateForDecision(workspaceDir);
  const effectiveHardGate = opts.hardGate === true || stateInfo.hardGate;

  const priorEvent = event.eventId !== undefined
    ? ledger.inboundEvents.find((record) => record.eventId === event.eventId)
    : undefined;
  if (priorEvent !== undefined) {
    if (priorEvent.itemId !== '' && (priorEvent.itemId !== event.itemId || priorEvent.status !== event.status)) {
      throw new Error(
        `duplicate eventId ${event.eventId} conflicts with prior decision (${priorEvent.itemId} ${priorEvent.status})`,
      );
    }
    const duplicate: ApplyDecisionResult = {
      applied: false,
      duplicateEvent: true,
      item: null,
      resumed: false,
      remainingBlockingDecisions: [],
    };
    if (!opts.resume) return duplicate;
    const inbox = loadInboxFailClosed(workspaceDir);
    const stageLookupId = priorEvent.itemId !== '' ? priorEvent.itemId : event.itemId;
    const stage = inbox.items.find((item) => item.id === stageLookupId)?.stage;
    const gate = resumeGate(workspaceDir, { policy: opts.policy, hardGate: effectiveHardGate, stage });
    if (gate.kind === 'blocked') {
      return { ...duplicate, reason: gate.reason, exitCode: gate.exitCode, remainingBlockingDecisions: gate.remaining };
    }
    const current = resolveCurrentRunState(workspaceDir, stateInfo.state, opts.policy, effectiveHardGate);
    if (current) return { ...duplicate, exitResolution: current };
    return { ...duplicate, reason: 'duplicate_event', exitCode: EXIT_CODES.INFRA_OR_PAUSED };
  }

  const inbox = loadInboxFailClosed(workspaceDir);
  const existing = inbox.items.find((item) => item.id === event.itemId);
  if (!existing) throw new Error(`decision item not found: ${event.itemId}`);
  if (existing.status !== 'pending') {
    throw new Error(`${existing.id} was already decided (${existing.status})`);
  }

  const decidedBy = formatDecidedBy(event.source, event.actor);
  const rationale = event.rationale;
  let updated: DecisionItem;
  if (existing.kind === 'repair-proposal') {
    if (event.status === 'edited' || event.editedPayload !== undefined) {
      throw new Error('a repair proposal cannot be edited: approve it as checked, or reject it');
    }
    if (event.status === 'approved') {
      updated = await approveRepairProposal(workspaceDir, event.itemId, {
        by: decidedBy,
        rationale,
        ...(opts.caseExecutor ? { executor: opts.caseExecutor as (workspaceDir: string, caseId: string) => Promise<RunRecord> } : {}),
        ...(opts.allowRemoteTarget === true || opts.runOptions?.allowRemoteTarget === true ? { allowRemoteTarget: true } : {}),
      });
    } else {
      updated = rejectRepairProposal(workspaceDir, event.itemId, { by: decidedBy, rationale });
    }
  } else {
    // An edit is applied only with status `edited`; an editedPayload on an
    // approve or reject would otherwise be dropped silently.
    if (event.editedPayload !== undefined && event.status !== 'edited') {
      throw new Error('editedPayload is only accepted with status edited');
    }
    if (event.status === 'edited') validateEditedPayload(existing, event.editedPayload);
    updated = decideItem(
      controlDirFor(workspaceDir),
      event.itemId,
      event.status,
      decidedBy,
      rationale,
      event.editedPayload,
    );
  }

  const record: InboundDecisionEventRecord = {
    ...(event.eventId !== undefined ? { eventId: event.eventId } : {}),
    source: event.source,
    itemId: event.itemId,
    status: event.status,
    actor: event.actor,
    decidedBy,
    ...(rationale !== undefined ? { rationale } : {}),
    ...(event.externalRef !== undefined ? { externalRef: event.externalRef } : {}),
    recordedAt: new Date().toISOString(),
  };
  ledger.inboundEvents.push(record);
  saveLedgerAtomic(workspaceDir, ledger);

  const base = {
    applied: true,
    duplicateEvent: false,
    item: updated,
    remainingBlockingDecisions: [] as string[],
  };

  if (!opts.resume) {
    return { ...base, resumed: false };
  }
  if (updated.kind === 'strategy' && event.status === 'rejected') {
    return {
      ...base,
      resumed: false,
      reason: 'strategy_rejected',
      exitCode: EXIT_CODES.AWAITING_DECISION,
      remainingBlockingDecisions: [updated.id],
    };
  }

  const gate = resumeGate(workspaceDir, { policy: opts.policy, hardGate: effectiveHardGate, stage: updated.stage });
  if (gate.kind === 'blocked') {
    return {
      ...base,
      resumed: false,
      reason: gate.reason,
      exitCode: gate.exitCode,
      remainingBlockingDecisions: gate.reason === 'strategy_rejected' && gate.remaining.length === 0 ? [updated.id] : gate.remaining,
    };
  }

  const runner = opts.runPipeline ?? runPipeline;
  const engineOptions = { ...(opts.runOptions ?? {}), workspaceDir } as EngineOptions;
  const outcome = await runner(engineOptions);
  const exitResolution = resolvePipelineExitCode(outcome, {
    workspaceDir,
    policy: opts.policy,
    hardGate: effectiveHardGate,
  });
  return {
    ...base,
    resumed: true,
    outcome,
    exitResolution,
  };
}
