// The onboarding question queue (real, Phase 1c of
// docs/adr/startup-onboarding-roadmap.md).
//
// A project with thin documents raises many questions on its first day. They
// are not findings: nothing failed, a requirement is missing. So they do not
// enter the Decision Inbox, and an ordinary run whose specs are green stays
// green while the owner works through them. They live in
// `<controlDir>/onboarding-questions.json`, outside every agent's jail.
//
// A release is different. The hard gate (`--suite release`) exits `2` while a
// single question is open, whatever `--block-on-decision` says. It exits `3`
// when this file, the case files or the owner answers cannot be read: an
// unreadable queue is never an empty one, and no owner answer can repair it.
// The rule does not use `smoke-only`.
//
// The questions are the `gap` clarifications of the current area cases. An id
// such as `C1` can name another question after the next analysis, so a question
// is identified by its content: the same question keeps its id and its answer,
// a changed one is asked again. A question nobody asks any more is closed by
// the orchestrator with a reason; only the owner can answer one
// (v2/owner-answer-changes.ts). It stays answered only while an active owner
// answer that was given to this very question exists.
//
// Scope: project workspaces (created from a target profile). The frozen bench
// has no such workspace and keeps its behavior.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { controlDirFor } from './orchestrator/workspace.ts';
import { readJsonFile, readOptionalRegularFileBytes, writeRegularFileAtomic } from './orchestrator/safe-fs.ts';
import {
  OWNER_ANSWER_ID_RE,
  activeOwnerAnswers,
  approverProblem,
  loadOwnerAnswersFailClosed,
  originRefProblem,
  parseStrictJson,
  prototypeKeyPath,
  safeLineProblem,
  type OwnerAnswerEntry,
} from './owner-answers.ts';
import { UNSAFE_TEXT_RE, loadEffectiveProfile } from './profile.ts';
import { redactedSingleLine } from './requirements-intake.ts';
import { ruleSources } from './orchestrator/source-freshness.ts';
import { VAGUENESS_AXES, type VaguenessAxis } from './schemas-v3.ts';
import {
  validateAreaCasesOutput,
  type AreaCasesOutput,
  type Clarification,
  type DecisionInbox,
  type StrategyOutput,
  type TicketDraft,
} from './schemas.ts';

export const ONBOARDING_QUESTIONS_FILE = 'onboarding-questions.json';
export const MAX_ONBOARDING_QUESTIONS_BYTES = 4 * 1024 * 1024;
export const MAX_ONBOARDING_QUESTIONS = 5000;
const MAX_AREA_CASES_BYTES = 16 * 1024 * 1024;
const MAX_META_BYTES = 4 * 1024 * 1024;
const MAX_QUESTION_CHARS = 1000;
const MAX_REFERENCE_CHARS = 240;
const MAX_REFERENCES = 200;

/**
 * `closure`: who or what else a permission or lifecycle rule allows.
 * `vagueness`: what a vague wording means. `gap`: any other missing requirement.
 */
export const ONBOARDING_QUESTION_KINDS = ['closure', 'vagueness', 'gap'] as const;
export type OnboardingQuestionKind = (typeof ONBOARDING_QUESTION_KINDS)[number];
export const ONBOARDING_QUESTION_STATUSES = ['open', 'answered', 'dismissed'] as const;
export type OnboardingQuestionStatus = (typeof ONBOARDING_QUESTION_STATUSES)[number];

export type OnboardingQuestion = {
  /** `<area>-q-<first 12 digits of fingerprint>`: the same question keeps its id. */
  id: string;
  area: string;
  /** `<area>:<clarification id>` of the latest analysis that asked it. */
  origin_ref: string;
  kind: OnboardingQuestionKind;
  question: string;
  asks: VaguenessAxis[];
  sources: string[];
  blocks_cases: string[];
  /** SHA-256 of area, wording, asks and sources. */
  fingerprint: string;
  status: OnboardingQuestionStatus;
  created_at: string;
  updated_at: string;
  /** The `OWNER-ANS` entry that answers it; set only while `status` is `answered`. */
  answer_id: string | null;
  answered_by: string | null;
  answered_at: string | null;
  /** Why the orchestrator closed it; set only while `status` is `dismissed`. */
  dismissed_reason: string | null;
};

export type OnboardingQuestions = { version: 1; items: OnboardingQuestion[] };

const AREA_RE = /^[a-z0-9][a-z0-9-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ITEM_KEYS = [
  'id', 'area', 'origin_ref', 'kind', 'question', 'asks', 'sources', 'blocks_cases', 'fingerprint', 'status',
  'created_at', 'updated_at', 'answer_id', 'answered_by', 'answered_at', 'dismissed_reason',
] as const;
const NOT_ASKED_ANY_MORE = 'The current area cases no longer ask this question.';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');

function isTimestamp(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function questionId(area: string, fingerprint: string): string {
  return `${area}-q-${fingerprint.slice(0, 12)}`;
}

// ---------------------------------------------------------------- the file

export function validateOnboardingQuestions(
  raw: unknown,
): { ok: true; value: OnboardingQuestions } | { ok: false; errors: string[] } {
  const proto = prototypeKeyPath(raw);
  if (proto) return { ok: false, errors: [`contains forbidden prototype key ${proto}`] };
  if (!isPlainObject(raw)) return { ok: false, errors: ['must be a JSON object'] };
  const errors: string[] = [];
  for (const key of Object.keys(raw)) if (key !== 'version' && key !== 'items') errors.push(`unknown field "${key}"`);
  if (raw.version !== 1) errors.push('version must be 1');
  if (!Array.isArray(raw.items)) return { ok: false, errors: [...errors, 'items must be an array'] };
  if (raw.items.length > MAX_ONBOARDING_QUESTIONS) return { ok: false, errors: [...errors, `more than ${MAX_ONBOARDING_QUESTIONS} items`] };
  const seen = new Set<string>();
  const items: OnboardingQuestion[] = [];
  const references = (value: unknown): boolean =>
    Array.isArray(value) && value.length <= MAX_REFERENCES && value.every((entry) => safeLineProblem(entry, MAX_REFERENCE_CHARS) === null);
  for (const [index, item] of raw.items.entries()) {
    const where = `items[${index}]`;
    if (!isPlainObject(item)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    const need = (ok: boolean, message: string): void => { if (!ok) errors.push(`${where}.${message}`); };
    for (const key of Object.keys(item)) if (!(ITEM_KEYS as readonly string[]).includes(key)) errors.push(`${where} has unknown field "${key}"`);
    const areaOk = typeof item.area === 'string' && AREA_RE.test(item.area);
    const fingerprintOk = typeof item.fingerprint === 'string' && SHA256_RE.test(item.fingerprint);
    need(areaOk, 'area must be lowercase kebab-case');
    need(fingerprintOk, 'fingerprint must be a SHA-256 hash');
    need(!areaOk || !fingerprintOk || item.id === questionId(item.area as string, item.fingerprint as string), 'id does not match its fingerprint');
    need(typeof item.id === 'string' && !seen.has(item.id), 'id is a duplicate');
    if (typeof item.id === 'string') seen.add(item.id);
    need(originRefProblem(item.origin_ref) === null, 'origin_ref must be an identifier');
    need((ONBOARDING_QUESTION_KINDS as readonly unknown[]).includes(item.kind), 'kind is unknown');
    need(safeLineProblem(item.question, MAX_QUESTION_CHARS) === null, 'question must be one bounded line of safe text');
    need(Array.isArray(item.asks) && item.asks.every((axis) => (VAGUENESS_AXES as readonly unknown[]).includes(axis)), 'asks lists an unknown axis');
    need(references(item.sources), 'sources must be a bounded list of identifiers');
    need(references(item.blocks_cases), 'blocks_cases must be a bounded list of identifiers');
    need(isTimestamp(item.created_at) && isTimestamp(item.updated_at), 'created_at and updated_at must be ISO-8601 timestamps');
    need((ONBOARDING_QUESTION_STATUSES as readonly unknown[]).includes(item.status), 'status must be open, answered or dismissed');
    if (item.status === 'answered') {
      need(typeof item.answer_id === 'string' && OWNER_ANSWER_ID_RE.test(item.answer_id), 'answer_id must name an owner answer');
      need(approverProblem(item.answered_by) === null, 'answered_by must name a person');
      need(isTimestamp(item.answered_at), 'answered_at must be an ISO-8601 timestamp');
    } else {
      need(item.answer_id === null && item.answered_by === null && item.answered_at === null, `status ${String(item.status)} carries no answer`);
    }
    if (item.status === 'dismissed') need(safeLineProblem(item.dismissed_reason, MAX_QUESTION_CHARS) === null, 'dismissed_reason is required');
    else need(item.dismissed_reason === null, 'dismissed_reason belongs to a dismissed question');
    items.push(Object.fromEntries(ITEM_KEYS.map((key) => [key, item[key]])) as unknown as OnboardingQuestion);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { version: 1, items } };
}

export function serializeOnboardingQuestions(ledger: OnboardingQuestions): string {
  const checked = validateOnboardingQuestions(ledger);
  if ('errors' in checked) throw new Error(`refusing to write an invalid onboarding question queue: ${checked.errors.slice(0, 5).join('; ')}`);
  const text = JSON.stringify(checked.value, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_ONBOARDING_QUESTIONS_BYTES) {
    throw new Error(`refusing to write the onboarding question queue: it would exceed ${MAX_ONBOARDING_QUESTIONS_BYTES} bytes`);
  }
  return text;
}

/**
 * The control directory is found next to the workspace path as it was given, so
 * a link to a project would look like a workspace that keeps no queue.
 */
function assertRealWorkspaceRoot(workspaceDir: string): void {
  const stat = fs.lstatSync(path.resolve(workspaceDir), { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
    throw new Error('the workspace must be a real directory, not a symlink (fail-closed)');
  }
}

/** `false` when the control directory does not exist; a symlink or a special file throws. */
function controlDirectoryExists(controlDir: string): boolean {
  const stat = fs.lstatSync(controlDir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('the control directory must be a real directory, not a symlink (fail-closed)');
  }
  return true;
}

/** Pure read: an absent file is an empty queue, anything unreadable or invalid throws. */
export function loadOnboardingQuestionsFailClosed(workspaceDir: string): OnboardingQuestions {
  const controlDir = controlDirFor(workspaceDir);
  let bytes: Buffer | null;
  try {
    bytes = controlDirectoryExists(controlDir)
      ? readOptionalRegularFileBytes(controlDir, ONBOARDING_QUESTIONS_FILE, { maxBytes: MAX_ONBOARDING_QUESTIONS_BYTES })
      : null;
  } catch (error) {
    throw new Error(`onboarding question queue is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  if (bytes === null) return { version: 1, items: [] };
  const checked = validateOnboardingQuestions(parseStrictJson(bytes, `onboarding question queue ${ONBOARDING_QUESTIONS_FILE}`));
  if ('errors' in checked) {
    throw new Error(`onboarding question queue is corrupt or invalid (fail-closed): ${checked.errors.slice(0, 5).join('; ')}`);
  }
  return checked.value;
}

/**
 * Whether this workspace keeps a queue: a project workspace (it has a pinned
 * target profile or says so in meta.json), or any workspace that has the file.
 * A linked workspace and an unreadable control directory, profile or meta.json
 * throw: none of them proves that nothing is open.
 */
export function tracksOnboardingQuestions(workspaceDir: string): boolean {
  assertRealWorkspaceRoot(workspaceDir);
  const controlDir = controlDirFor(workspaceDir);
  if (!controlDirectoryExists(controlDir)) return false;
  if (fs.lstatSync(path.join(controlDir, ONBOARDING_QUESTIONS_FILE), { throwIfNoEntry: false })) return true;
  if (loadEffectiveProfile(controlDir) !== null) return true;
  const bytes = readOptionalRegularFileBytes(controlDir, 'meta.json', { maxBytes: MAX_META_BYTES });
  if (bytes === null) return false;
  const meta = parseStrictJson(bytes, 'workspace metadata meta.json');
  if (!isPlainObject(meta)) throw new Error('workspace metadata meta.json must be a JSON object (fail-closed)');
  return meta.mode === 'project';
}

// ---------------------------------------------------------------- questions of the current cases

export type AskedQuestion = Pick<
  OnboardingQuestion,
  'id' | 'area' | 'origin_ref' | 'kind' | 'question' | 'asks' | 'sources' | 'blocks_cases' | 'fingerprint'
>;

const UNSAFE_TEXT_GLOBAL_RE = new RegExp(`${UNSAFE_TEXT_RE.source}|\\p{Cs}`, 'gu');

/** Model text as one redacted, bounded, visible line. */
function safeLine(value: string, max: number): string {
  const line = redactedSingleLine(value.replace(UNSAFE_TEXT_GLOBAL_RE, ' '));
  return line.length > max ? `${line.slice(0, max - 1).trimEnd().replace(/\p{Cs}$/u, '')}…` : line;
}

function referenceList(value: unknown): string[] {
  const lines = (Array.isArray(value) ? value : [])
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => safeLine(entry, MAX_REFERENCE_CHARS))
    .filter((entry) => entry !== '');
  return [...new Set(lines)].slice(0, MAX_REFERENCES);
}

function askedQuestion(area: string, clarification: Clarification, closureIds: ReadonlySet<string>): AskedQuestion {
  const title = safeLine(clarification.title, MAX_QUESTION_CHARS);
  const gap = safeLine(clarification.gap ?? '', MAX_QUESTION_CHARS);
  const question = safeLine(gap === '' || gap === title ? title : `${title}: ${gap}`, MAX_QUESTION_CHARS);
  const asks = VAGUENESS_AXES.filter((axis) => (clarification.asks ?? []).includes(axis));
  const sources = referenceList(clarification.sources);
  const fingerprint = sha256(JSON.stringify([area, question, asks, [...sources].sort()]));
  return {
    id: questionId(area, fingerprint),
    area,
    origin_ref: `${area}:${clarification.id}`,
    kind: asks.length > 0 ? 'vagueness' : closureIds.has(clarification.id) ? 'closure' : 'gap',
    question,
    asks,
    sources,
    blocks_cases: referenceList(clarification.blocks_cases),
    fingerprint,
  };
}

/** The open questions of the given area cases, one entry per distinct question. */
export function askedQuestions(areas: readonly AreaCasesOutput[]): AskedQuestion[] {
  const byId = new Map<string, AskedQuestion>();
  for (const area of areas) {
    const closureIds = new Set(
      (area.rules ?? []).flatMap((rule) => {
        const asked = (rule as { design?: { clarification_id?: unknown } }).design?.clarification_id;
        return typeof asked === 'string' ? [asked] : [];
      }),
    );
    for (const clarification of area.clarifications ?? []) {
      if (clarification.kind !== 'gap') continue;
      const asked = askedQuestion(area.area, clarification, closureIds);
      if (!byId.has(asked.id)) byId.set(asked.id, asked);
    }
  }
  return [...byId.values()];
}

/** Areas of the approved strategy, or null when none can be read: then every case file counts. */
function approvedAreas(controlDir: string): Set<string> | null {
  const inbox = readJsonFile<DecisionInbox>(controlDir, 'decisions.json');
  const strategy = (Array.isArray(inbox?.items) ? inbox.items : []).find(
    (item) => item?.stage === 'strategy' && item.kind === 'strategy' && (item.status === 'approved' || item.status === 'edited'),
  );
  const groups = (strategy?.payload as StrategyOutput | undefined)?.groups;
  if (!Array.isArray(groups) || groups.length === 0 || !groups.every((group) => typeof group?.area === 'string')) return null;
  return new Set(groups.map((group) => group.area));
}

/** `work/cases/*.json` of the approved areas, read fail-closed. A leftover of a dropped area asks nothing. */
function currentAreaCases(workspaceDir: string): AreaCasesOutput[] {
  const root = path.resolve(workspaceDir);
  let current = root;
  for (const segment of ['work', 'cases']) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return [];
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('work/cases is not a real directory (fail-closed)');
  }
  const areas = approvedAreas(controlDirFor(workspaceDir));
  const out: AreaCasesOutput[] = [];
  for (const name of fs.readdirSync(current).filter((entry) => entry.endsWith('.json')).sort()) {
    const relative = `work/cases/${name}`;
    if (areas && !areas.has(name.slice(0, -'.json'.length))) continue;
    const bytes = readOptionalRegularFileBytes(root, relative, { maxBytes: MAX_AREA_CASES_BYTES });
    if (bytes === null) throw new Error(`${relative} disappeared while it was read (fail-closed)`);
    const parsed = parseStrictJson(bytes, relative);
    const check = validateAreaCasesOutput(parsed);
    if (!check.ok) throw new Error(`${relative} is invalid (fail-closed): ${check.errors.slice(0, 3).join('; ')}`);
    out.push(parsed as AreaCasesOutput);
  }
  return out;
}

// ---------------------------------------------------------------- sync and inspection

const unanswered = { answer_id: null, answered_by: null, answered_at: null } as const;

/** The queue after an owner answer was revoked: the questions it answered are open again. */
export function reopenQuestionsOf(ledger: OnboardingQuestions, answerId: string, now: string): OnboardingQuestions {
  return {
    version: 1,
    items: ledger.items.map((item) =>
      item.status === 'answered' && item.answer_id === answerId ? { ...item, ...unanswered, status: 'open', updated_at: now } : item,
    ),
  };
}

/**
 * Whether an owner answer was given to this question. The recorded wording is
 * the question's own, redacted once more (v2/owner-answer-changes.ts), and the
 * area is part of the question. The clarification number is not compared for an
 * answered question, because the next analysis may number it differently.
 */
function answersQuestion(entry: OwnerAnswerEntry, question: Pick<OnboardingQuestion, 'area' | 'origin_ref' | 'question'>): boolean {
  if (entry.question !== redactedSingleLine(question.question)) return false;
  return entry.origin === 'clarification' ? entry.origin_ref.startsWith(`${question.area}:`) : entry.origin_ref === question.origin_ref;
}

/**
 * The queue against the questions asked today. A question is open unless its
 * own active owner answer settles it: a dismissed one that is asked again, one
 * whose answer was revoked and one that points at the answer to another
 * question all open again. An answer settles one question, never two.
 * `dismissUnasked` also closes the questions nobody asks any more, which only a
 * run may do.
 */
function reconcile(
  before: OnboardingQuestions,
  questions: readonly AskedQuestion[],
  active: ReadonlyMap<string, OwnerAnswerEntry>,
  now: string,
  dismissUnasked: boolean,
): OnboardingQuestions {
  const asked = new Map(questions.map((question) => [question.id, question]));
  const used = new Set<string>();
  const items = before.items.map((item): OnboardingQuestion => {
    const question = asked.get(item.id);
    asked.delete(item.id);
    const entry = item.status === 'answered' ? active.get(item.answer_id ?? '') : undefined;
    const answered = entry !== undefined && !used.has(entry.id) && answersQuestion(entry, question ?? item);
    if (answered) used.add(entry.id);
    let next: OnboardingQuestion;
    if (answered) next = { ...item, ...question };
    else if (question) next = { ...item, ...question, ...unanswered, status: 'open', dismissed_reason: null };
    else if (item.status === 'dismissed') return item;
    else if (dismissUnasked) next = { ...item, ...unanswered, status: 'dismissed', dismissed_reason: NOT_ASKED_ANY_MORE };
    else next = { ...item, ...unanswered, status: 'open' };
    return JSON.stringify(next) === JSON.stringify(item) ? item : { ...next, updated_at: now };
  });
  for (const question of asked.values()) {
    items.push({ ...question, status: 'open', created_at: now, updated_at: now, ...unanswered, dismissed_reason: null });
  }
  return { version: 1, items };
}

/**
 * Bring the queue in line with the current area cases. The caller passes every
 * area of the approved strategy: a question none of them asks is closed. Writes
 * only when something changed, and never creates an empty file. Returns null
 * for a workspace that keeps no queue.
 */
export function syncOnboardingQuestions(
  workspaceDir: string,
  areas: readonly AreaCasesOutput[],
  opts: { now?: string } = {},
): OnboardingQuestions | null {
  if (!tracksOnboardingQuestions(workspaceDir)) return null;
  const before = loadOnboardingQuestionsFailClosed(workspaceDir);
  const active = activeOwnerAnswers(loadOwnerAnswersFailClosed(workspaceDir));
  const after = reconcile(before, askedQuestions(areas), active, opts.now ?? new Date().toISOString(), true);
  const text = serializeOnboardingQuestions(after);
  if (text !== serializeOnboardingQuestions(before)) {
    writeRegularFileAtomic(controlDirFor(workspaceDir), ONBOARDING_QUESTIONS_FILE, text);
  }
  return after;
}

/**
 * The queue as it stands now. Pure and fail-closed: the file is compared with
 * the current case files and the owner answers, so a deleted queue, a question
 * no run has queued yet and an answer that was revoked by hand all show as
 * open. Nothing is closed here.
 */
export function currentOnboardingQuestions(workspaceDir: string, now: string = new Date().toISOString()): OnboardingQuestions {
  assertRealWorkspaceRoot(workspaceDir);
  return reconcile(
    loadOnboardingQuestionsFailClosed(workspaceDir),
    askedQuestions(currentAreaCases(workspaceDir)),
    activeOwnerAnswers(loadOwnerAnswersFailClosed(workspaceDir)),
    now,
    false,
  );
}

export type OnboardingInspection = {
  /** False for a workspace that keeps no queue, such as the frozen bench. */
  tracked: boolean;
  /** Set when the queue, the owner answers or a case file cannot be trusted. */
  problem?: string;
  /** Every question that still waits for the owner. */
  open: OnboardingQuestion[];
};

/** `currentOnboardingQuestions` for callers that must decide instead of throw. */
export function inspectOnboardingQuestions(workspaceDir: string): OnboardingInspection {
  let tracked = true;
  try {
    tracked = tracksOnboardingQuestions(workspaceDir);
    if (!tracked) return { tracked, open: [] };
    return { tracked, open: currentOnboardingQuestions(workspaceDir).items.filter((item) => item.status === 'open') };
  } catch (error) {
    return { tracked, problem: error instanceof Error ? error.message : String(error), open: [] };
  }
}

/**
 * True when a triage draft only repeats questions the queue already holds.
 * Clarification ids are numbered per area, so an id that also names something
 * else (a conflict, or a question of another area the draft may mean) is not
 * enough: such a draft stays a finding for the owner.
 */
export function draftRepeatsQueuedQuestion(draft: TicketDraft, areas: readonly AreaCasesOutput[]): boolean {
  if (draft.kind !== 'clarification' || typeof draft.clarification_id !== 'string') return false;
  if ((draft.failing_cases ?? []).length > 0) return false;
  const named = areas.flatMap((area) =>
    area.clarifications
      .filter((entry) => entry.id === draft.clarification_id)
      .map((entry) => ({
        gap: entry.kind === 'gap',
        // What the question is about: its own sources and the rules that ask it.
        sources: new Set([
          ...(entry.sources ?? []),
          ...area.rules.filter((rule) => (rule as { design?: { clarification_id?: unknown } }).design?.clarification_id === entry.id).flatMap(ruleSources),
          ...(area.statement_parts ?? []).filter((statement) => statement.parts.some((part) => part.clarification_id === entry.id)).map((statement) => statement.statement_id),
        ]),
      })),
  );
  if (named.length === 0) return false;
  const violated = draft.violated_sources ?? [];
  const candidates = violated.length === 0 ? named : named.filter((entry) => violated.every((source) => entry.sources.has(source)));
  return candidates.length > 0 && candidates.every((entry) => entry.gap);
}

// ---------------------------------------------------------------- listing

function cell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`/g, '\\`');
}

export function renderOnboardingQuestionsMarkdown(items: readonly OnboardingQuestion[]): string {
  const lines = ['# Onboarding questions', '', '| ID | Status | Asked by | Kind | Question | Sources | Answer |', '| --- | --- | --- | --- | --- | --- | --- |'];
  if (items.length === 0) lines.push('| _None_ | - | - | - | - | - | - |');
  for (const item of items) {
    lines.push(
      `| ${item.id} | ${item.status} | ${cell(item.origin_ref)} | ${item.kind} | ${cell(item.question)} | ${cell(item.sources.join(', ')) || '-'} | ${item.answer_id ?? '-'} |`,
    );
  }
  return lines.join('\n') + '\n';
}
