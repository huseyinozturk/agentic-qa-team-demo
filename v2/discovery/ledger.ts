// The discovery ledger (real, Phase 3 of docs/adr/startup-onboarding-roadmap.md).
//
// Everything a discovery run found waits here for a person, in
// `<controlDir>/discovery-ledger.json`. It is not the Decision Inbox: nothing
// failed, no run waits for it and no exit code depends on it. The file is
// outside every agent's jail, so no role ever reads what an application showed.
//
// Who may change what:
// - A discovery run adds items, updates what was seen, and marks an item that
//   is gone as `stale`. It never approves or dismisses anything.
// - A person decides (`decideDiscoveryItem`). An approval needs a statement the
//   person wrote. That statement becomes an owner answer, a requirement like
//   any other; nothing that was observed is copied into it.
// - The owner answers are the truth about approvals. An item is approved exactly
//   while an active answer with `origin: discovery` names it. After
//   `owner-answers --revoke` it is pending again, and a lost ledger finds its
//   approvals again.
//
// Reads fail closed on a symlink, a special file, an oversized file, invalid
// UTF-8 or JSON, a prototype key, an unknown field and an id that does not
// belong to its item. Writes are atomic.
import fs from 'node:fs';
import { controlDirFor } from '../orchestrator/workspace.ts';
import { readOptionalRegularFileBytes, writeRegularFileAtomic } from '../orchestrator/safe-fs.ts';
import { tracksOnboardingQuestions } from '../onboarding-questions.ts';
import { DEFAULT_APPROVER, addOwnerAnswer } from '../owner-answer-changes.ts';
import {
  OWNER_ANSWER_ID_RE,
  approverProblem,
  loadOwnerAnswersFailClosed,
  parseStrictJson,
  prototypeKeyPath,
  safeLineProblem,
  type OwnerAnswerEntry,
  type OwnerAnswers,
} from '../owner-answers.ts';
import { redactedSingleLine } from '../requirements-intake.ts';
import {
  DISCOVERY_CLASSES,
  DISCOVERY_KINDS,
  DiscoveryError,
  discoveryId,
  discoveryOriginRef,
  namesDiscovery,
  type DiscoveryClass,
  type DiscoveryKind,
} from './ids.ts';

export const DISCOVERY_LEDGER_FILE = 'discovery-ledger.json';
export const MAX_DISCOVERY_LEDGER_BYTES = 16 * 1024 * 1024;
export const MAX_DISCOVERY_ITEMS = 10_000;
const MAX_KEY_CHARS = 1_000;
const MAX_LINE_CHARS = 1_000;
const MAX_LINES = 40;
const MAX_REFERENCES = 200;

export const DISCOVERY_STATUSES = ['pending', 'approved', 'dismissed', 'stale'] as const;
export type DiscoveryStatus = (typeof DISCOVERY_STATUSES)[number];

/** What a discovery run knows about an item (v2/discovery/diff.ts). */
export type DiscoveredFacts = {
  id: string;
  kind: DiscoveryKind;
  key: string;
  classification: DiscoveryClass;
  reason: string;
  /** Statements of the inventory that name it. */
  statements: string[];
  /** `missing`: a document names it, and the observers in `seen_by` found that it is not there. */
  presence: 'seen' | 'missing';
  /** The observers whose latest run says so: `web:guest`, `web:<actor>`, `schema:<file>`. Empty when it is stale. */
  seen_by: string[];
  /** What was seen, as cleaned lines for a person to read. */
  observed: string[];
  parameters: string[];
};

export type DiscoveryItem = DiscoveredFacts & {
  observed_only: true;
  status: DiscoveryStatus;
  first_seen_at: string;
  last_seen_at: string;
  updated_at: string;
  /** The person's decision. It stays on a stale item, so it applies again when the item comes back. */
  decision: 'approved' | 'dismissed' | null;
  decided_by: string | null;
  decided_at: string | null;
  rationale: string | null;
  /** The owner answer that states the requirement; set exactly while `decision` is `approved`. */
  owner_answer_id: string | null;
};

export type DiscoveryLedger = { version: 1; items: DiscoveryItem[] };

const ITEM_KEYS = [
  'id', 'kind', 'key', 'classification', 'reason', 'statements', 'presence', 'seen_by', 'observed', 'parameters', 'observed_only', 'status',
  'first_seen_at', 'last_seen_at', 'updated_at', 'decision', 'decided_by', 'decided_at', 'rationale', 'owner_answer_id',
] as const satisfies ReadonlyArray<keyof DiscoveryItem>;
const UNDECIDED = { decision: null, decided_by: null, decided_at: null, rationale: null, owner_answer_id: null } as const;

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function isTimestamp(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

// ---------------------------------------------------------------- the file

export function validateDiscoveryLedger(raw: unknown): { ok: true; value: DiscoveryLedger } | { ok: false; errors: string[] } {
  const proto = prototypeKeyPath(raw);
  if (proto) return { ok: false, errors: ['contains a forbidden prototype key'] };
  if (!isPlainObject(raw)) return { ok: false, errors: ['must be a JSON object'] };
  const errors: string[] = [];
  if (Object.keys(raw).some((key) => key !== 'version' && key !== 'items')) errors.push('has an unknown field');
  if (raw.version !== 1) errors.push('version must be 1');
  if (!Array.isArray(raw.items)) return { ok: false, errors: [...errors, 'items must be an array'] };
  if (raw.items.length > MAX_DISCOVERY_ITEMS) return { ok: false, errors: [...errors, `more than ${MAX_DISCOVERY_ITEMS} items`] };
  const seen = new Set<unknown>();
  const items: DiscoveryItem[] = [];
  const line = (value: unknown, max = MAX_LINE_CHARS): boolean => safeLineProblem(value, max) === null;
  const lines = (value: unknown, most: number): boolean => Array.isArray(value) && value.length <= most && value.every((entry) => line(entry));
  for (const [index, item] of raw.items.entries()) {
    const where = `items[${index}]`;
    if (!isPlainObject(item)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    // A message names the field and never its content: an application chose some of it.
    const need = (ok: boolean, message: string): void => { if (!ok) errors.push(`${where} ${message}`); };
    need(Object.keys(item).every((key) => (ITEM_KEYS as readonly string[]).includes(key)), 'has an unknown field');
    const kindOk = (DISCOVERY_KINDS as readonly unknown[]).includes(item.kind);
    need(kindOk, 'has an unknown kind');
    need(line(item.key, MAX_KEY_CHARS), 'key must be one bounded line of safe text');
    need(!kindOk || typeof item.key !== 'string' || item.id === discoveryId(item.kind as DiscoveryKind, item.key), 'id does not match its key');
    need(!seen.has(item.id), 'id is a duplicate');
    seen.add(item.id);
    need((DISCOVERY_CLASSES as readonly unknown[]).includes(item.classification), 'has an unknown classification');
    need(line(item.reason), 'reason must be one bounded line');
    need(lines(item.statements, MAX_REFERENCES), 'statements must be a bounded list of ids');
    need(item.presence === 'seen' || (item.presence === 'missing' && item.classification === 'conflict'), 'presence must be seen, or missing for a conflict');
    need(lines(item.seen_by, MAX_REFERENCES), 'seen_by must be a bounded list');
    need(lines(item.observed, MAX_LINES), 'observed must be a bounded list of safe lines');
    need(lines(item.parameters, MAX_REFERENCES), 'parameters must be a bounded list of names');
    need(item.observed_only === true, 'observed_only must be true');
    need(isTimestamp(item.first_seen_at) && isTimestamp(item.last_seen_at) && isTimestamp(item.updated_at), 'needs ISO-8601 timestamps');
    need((DISCOVERY_STATUSES as readonly unknown[]).includes(item.status), 'status must be pending, approved, dismissed or stale');
    need(item.decision === null || item.decision === 'approved' || item.decision === 'dismissed', 'decision must be approved, dismissed or null');
    if (item.status !== 'stale') need(item.decision === (item.status === 'pending' ? null : item.status), 'status does not match its decision');
    if (item.decision === null) {
      need(item.decided_by === null && item.decided_at === null && item.rationale === null, 'carries parts of a decision nobody made');
    } else {
      need(approverProblem(item.decided_by) === null, 'decided_by must name a person');
      need(isTimestamp(item.decided_at), 'decided_at must be an ISO-8601 timestamp');
      need(item.rationale === null || line(item.rationale), 'rationale must be one bounded line');
    }
    need(
      item.decision === 'approved' ? typeof item.owner_answer_id === 'string' && OWNER_ANSWER_ID_RE.test(item.owner_answer_id) : item.owner_answer_id === null,
      'owner_answer_id belongs to an approved item, and to no other',
    );
    items.push(Object.fromEntries(ITEM_KEYS.map((key) => [key, item[key]])) as unknown as DiscoveryItem);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: { version: 1, items } };
}

export function serializeDiscoveryLedger(ledger: DiscoveryLedger): string {
  const checked = validateDiscoveryLedger(ledger);
  if ('errors' in checked) throw new DiscoveryError(`refusing to write an invalid discovery ledger: ${checked.errors.slice(0, 5).join('; ')}`);
  const text = JSON.stringify(checked.value, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_DISCOVERY_LEDGER_BYTES) {
    throw new DiscoveryError(`refusing to write the discovery ledger: it would exceed ${MAX_DISCOVERY_LEDGER_BYTES} bytes`);
  }
  return text;
}

/** The ledger as it was written; null when there is none. Anything unreadable, linked or invalid throws. */
export function loadDiscoveryLedgerFailClosed(workspaceDir: string): DiscoveryLedger | null {
  const controlDir = controlDirFor(workspaceDir);
  const stat = fs.lstatSync(controlDir, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new DiscoveryError('the control directory must be a real directory, not a symlink (fail-closed)');
  }
  let parsed: unknown;
  try {
    const bytes = readOptionalRegularFileBytes(controlDir, DISCOVERY_LEDGER_FILE, { maxBytes: MAX_DISCOVERY_LEDGER_BYTES });
    if (bytes === null) return null;
    parsed = parseStrictJson(bytes, DISCOVERY_LEDGER_FILE);
  } catch (error) {
    throw new DiscoveryError(`the discovery ledger is unreadable or unsafe (fail-closed): ${(error as Error).message}`);
  }
  const checked = validateDiscoveryLedger(parsed);
  if ('errors' in checked) {
    throw new DiscoveryError(`the discovery ledger is corrupt or invalid (fail-closed): ${checked.errors.slice(0, 5).join('; ')}`);
  }
  return checked.value;
}

// ---------------------------------------------------------------- decisions and owner answers

/** The active owner answers that confirm a discovery, by discovery id. The latest one counts. */
export function discoveryConfirmations(answers: OwnerAnswers | null): Map<string, OwnerAnswerEntry> {
  const confirming = (answers?.entries ?? []).filter((entry) => entry.status === 'active' && entry.origin === 'discovery');
  return new Map(confirming.map((entry) => [entry.origin_ref.replace(/^discovery:/, ''), entry]));
}

/** The decision that holds today: an approval lives and dies with its owner answer. */
function withCurrentDecision(item: DiscoveryItem, confirmations: ReadonlyMap<string, OwnerAnswerEntry>): DiscoveryItem {
  const entry = confirmations.get(item.id);
  const decision: Partial<DiscoveryItem> =
    entry !== undefined
      ? {
          decision: 'approved', decided_by: entry.approved_by, decided_at: entry.approved_at, owner_answer_id: entry.id,
          rationale: item.owner_answer_id === entry.id ? item.rationale : null,
        }
      : item.decision === 'approved' ? UNDECIDED : {};
  const next = { ...item, ...decision };
  return next.status === 'stale' ? next : { ...next, status: next.decision ?? 'pending' };
}

/** The ledger as it stands now: approvals are compared with the owner answers. Pure; null without a ledger. */
export function currentDiscoveryLedger(workspaceDir: string): DiscoveryLedger | null {
  const ledger = loadDiscoveryLedgerFailClosed(workspaceDir);
  if (ledger === null) return null;
  const confirmations = discoveryConfirmations(loadOwnerAnswersFailClosed(workspaceDir));
  return { version: 1, items: ledger.items.map((item) => withCurrentDecision(item, confirmations)) };
}

// ---------------------------------------------------------------- a discovery run

export type DiscoveryScope = {
  name: string;
  /** False when a limit stopped the run: what it did not see may still exist. */
  complete: boolean;
  /** Whether the run learned nothing about this item, for example because its page did not answer. */
  unproven: (item: DiscoveryItem) => boolean;
};

export type DiscoveryChanges = {
  added: string[];
  /** Dismissed items that are open again, because the documents or the API description changed. */
  reopened: string[];
  returned: string[];
  stale: string[];
  /** Items this run did not see and could not prove gone. */
  not_seen: string[];
};

/** What a dismissal was about. Page text is left out: an application must not be able to undo a decision. */
const basis = (facts: DiscoveredFacts): string => JSON.stringify([facts.classification, facts.presence, [...facts.parameters].sort()]);

/**
 * Put one run into the ledger. An item that was seen keeps its decision, unless
 * a dismissed one is something else now. An item that none of its observers
 * sees any more is `stale`; its owner answer stays a requirement until a person
 * revokes it.
 */
export function mergeDiscovery(
  before: DiscoveryLedger | null,
  facts: readonly DiscoveredFacts[],
  scopes: readonly DiscoveryScope[],
  answers: OwnerAnswers | null,
  now: string,
): { ledger: DiscoveryLedger; changes: DiscoveryChanges } {
  const confirmations = discoveryConfirmations(answers);
  const found = new Map(facts.map((entry) => [entry.id, entry]));
  const changes: DiscoveryChanges = { added: [], reopened: [], returned: [], stale: [], not_seen: [] };
  const items = (before?.items ?? []).map((raw): DiscoveryItem => {
    const item = withCurrentDecision(raw, confirmations);
    const seen = found.get(item.id);
    found.delete(item.id);
    let next: DiscoveryItem;
    if (seen !== undefined) {
      // An observer that found nothing there does not vouch for a surface that is there now, nor the reverse.
      const elsewhere = item.presence === seen.presence ? item.seen_by.filter((name) => !scopes.some((scope) => scope.name === name)) : [];
      const reopened = item.decision === 'dismissed' && basis(item) !== basis(seen);
      next = withCurrentDecision(
        { ...item, ...seen, seen_by: [...new Set([...elsewhere, ...seen.seen_by])].sort(), status: 'pending', last_seen_at: now, ...(reopened ? UNDECIDED : {}) },
        confirmations,
      );
      if (reopened) changes.reopened.push(item.id);
      if (item.status === 'stale') changes.returned.push(item.id);
    } else if (item.status === 'stale') {
      next = item;
    } else {
      const mine = scopes.filter((scope) => item.seen_by.includes(scope.name));
      const gone = new Set(mine.filter((scope) => scope.complete && !scope.unproven(item)).map((scope) => scope.name));
      const left = item.seen_by.filter((name) => !gone.has(name));
      if (mine.length > gone.size) changes.not_seen.push(item.id);
      next = { ...item, seen_by: left, ...(left.length === 0 ? { status: 'stale' as const } : {}) };
      if (left.length === 0) changes.stale.push(item.id);
    }
    const same = JSON.stringify({ ...next, last_seen_at: raw.last_seen_at }) === JSON.stringify(raw);
    return same ? next : { ...next, updated_at: now };
  });
  for (const seen of found.values()) {
    changes.added.push(seen.id);
    items.push(
      withCurrentDecision({ ...seen, observed_only: true, status: 'pending', first_seen_at: now, last_seen_at: now, updated_at: now, ...UNDECIDED }, confirmations),
    );
  }
  items.sort((a, b) => a.kind.localeCompare(b.kind, 'en') || a.key.localeCompare(b.key, 'en') || a.id.localeCompare(b.id, 'en'));
  return { ledger: { version: 1, items }, changes };
}

export function writeDiscoveryLedger(workspaceDir: string, ledger: DiscoveryLedger): void {
  writeRegularFileAtomic(controlDirFor(workspaceDir), DISCOVERY_LEDGER_FILE, serializeDiscoveryLedger(ledger));
}

// ---------------------------------------------------------------- the person's decision

export type DiscoveryDecision = {
  status: string;
  /** The requirement in the person's own words; needed for an approval, refused for a dismissal. */
  statement?: string;
  by?: string;
  rationale?: string;
  now?: string;
};

const KIND_LABEL: Record<DiscoveryKind, string> = {
  route: 'route', form: 'form', api_operation: 'API operation', graphql_operation: 'GraphQL operation',
};

function rationaleLine(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const problem = safeLineProblem(raw.trim(), MAX_LINE_CHARS);
  if (problem) throw new DiscoveryError(`--rationale ${problem}`);
  const line = redactedSingleLine(raw);
  if (safeLineProblem(line, MAX_LINE_CHARS)) throw new DiscoveryError('--rationale cannot be stored once its secrets are removed');
  return line;
}

/**
 * A person settles one item. An approval turns the person's own statement into
 * an owner answer, in one transaction with the statement inventory and this
 * ledger. A dismissal changes the ledger only.
 */
export function decideDiscoveryItem(
  workspaceDir: string,
  id: string,
  decision: DiscoveryDecision,
): { item: DiscoveryItem; entry: OwnerAnswerEntry | null } {
  const { status } = decision;
  if (status !== 'approved' && status !== 'dismissed') throw new DiscoveryError('--status must be approved or dismissed');
  const by = decision.by ?? DEFAULT_APPROVER;
  const who = approverProblem(by);
  if (who) throw new DiscoveryError(`--by ${who}`);
  const rationale = rationaleLine(decision.rationale);
  const now = decision.now ?? new Date().toISOString();
  const ledger = currentDiscoveryLedger(workspaceDir);
  if (ledger === null) throw new DiscoveryError('this workspace has no discovery ledger; run discover first');
  const item = ledger.items.find((candidate) => candidate.id === id);
  if (!item) throw new DiscoveryError(`no discovery ${JSON.stringify(id)}; list them with discovery-ledger`);
  if (item.status === 'stale') throw new DiscoveryError(`${id} is stale: the latest discovery did not find it any more; run discover again before deciding`);
  if (item.status === 'approved') {
    throw new DiscoveryError(`${id} is already approved as ${item.owner_answer_id}; change that answer with owner-answers --edit, or withdraw it with owner-answers --revoke`);
  }
  const decided = (entry: OwnerAnswerEntry | null): { item: DiscoveryItem; text: string } => {
    const settled: DiscoveryItem = {
      ...item, status, decision: status, decided_by: by, decided_at: now, rationale, owner_answer_id: entry?.id ?? null, updated_at: now,
    };
    return { item: settled, text: serializeDiscoveryLedger({ version: 1, items: ledger.items.map((candidate) => (candidate.id === id ? settled : candidate)) }) };
  };

  if (status === 'dismissed') {
    if (decision.statement !== undefined) throw new DiscoveryError('--statement belongs to an approval; a dismissed discovery states no requirement');
    const { item: settled, text } = decided(null);
    writeRegularFileAtomic(controlDirFor(workspaceDir), DISCOVERY_LEDGER_FILE, text);
    return { item: settled, entry: null };
  }
  const { statement } = decision;
  if (statement === undefined || statement.trim() === '') {
    throw new DiscoveryError('--statement is required for an approval: write the requirement in your own words; what was observed is never used for it');
  }
  if (namesDiscovery(statement)) {
    throw new DiscoveryError('--statement must state the requirement itself, without naming a discovery id or the ledger');
  }
  if (!tracksOnboardingQuestions(workspaceDir)) {
    throw new DiscoveryError('only a project workspace takes owner answers: the requirements of a bench workspace are frozen');
  }
  // The question holds nothing the application chose: roles read it together with the answer.
  let settled: DiscoveryItem | undefined;
  const entry = addOwnerAnswer(
    workspaceDir,
    { origin: 'discovery', originRef: discoveryOriginRef(id), question: `What is required of the discovered ${KIND_LABEL[item.kind]}?`, answer: statement },
    {
      by,
      now,
      label: '--statement',
      controlFiles: (added) => {
        const result = decided(added);
        settled = result.item;
        return { [DISCOVERY_LEDGER_FILE]: result.text };
      },
    },
  );
  return { item: settled!, entry };
}

// ---------------------------------------------------------------- reading

export type DiscoverySummary = {
  items: number;
  by_status: Record<DiscoveryStatus, number>;
  /** Items that are not stale, by class. */
  by_classification: Record<DiscoveryClass, number>;
  /** Pending items no current document names, or that contradict one: these need a person. */
  awaiting_decision: number;
};

export function summarizeDiscovery(items: readonly DiscoveryItem[]): DiscoverySummary {
  const count = (test: (item: DiscoveryItem) => boolean): number => items.filter(test).length;
  return {
    items: items.length,
    by_status: Object.fromEntries(DISCOVERY_STATUSES.map((status) => [status, count((item) => item.status === status)])) as DiscoverySummary['by_status'],
    by_classification: Object.fromEntries(
      DISCOVERY_CLASSES.map((name) => [name, count((item) => item.status !== 'stale' && item.classification === name)]),
    ) as DiscoverySummary['by_classification'],
    awaiting_decision: count((item) => item.status === 'pending' && item.classification !== 'in_docs_and_app'),
  };
}

/** The ledger's numbers for a report: undefined without a ledger, a problem when it cannot be trusted. Never throws. */
export function inspectDiscoveryLedger(workspaceDir: string): { summary: DiscoverySummary } | { problem: string } | undefined {
  try {
    const ledger = currentDiscoveryLedger(workspaceDir);
    return ledger === null ? undefined : { summary: summarizeDiscovery(ledger.items) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

function cell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`/g, '\\`');
}

export function renderDiscoveryLedgerMarkdown(items: readonly DiscoveryItem[]): string {
  const lines = [
    '# Discovery ledger',
    '',
    'What the application showed. Observed only: nothing here is a requirement until a person approves it with a statement of their own.',
    '',
    '| ID | Status | Class | Kind | Found | Why | Statements | Seen by | Owner answer |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  if (items.length === 0) lines.push('| _None_ | - | - | - | - | - | - | - | - |');
  for (const item of items) {
    lines.push(
      `| ${item.id} | ${item.status} | ${item.classification} | ${KIND_LABEL[item.kind]} | ${cell(item.key)} | ${cell(item.reason)} | ${cell(item.statements.join(', ')) || '-'} | ${cell(item.seen_by.join(', ')) || '-'} | ${item.owner_answer_id ?? '-'} |`,
    );
  }
  return lines.join('\n') + '\n';
}
