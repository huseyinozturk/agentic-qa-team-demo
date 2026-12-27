// Step 5.3: what the checks said about each case, under the hash of everything
// that decided it (docs/adr/stage5-packet-decomposition.md).
//
// `accepted_once` is the boundary to owner-approved repair. The first acceptance
// sets it and nothing takes it back: not a later failure, not a changed spec, not
// a new build. A spec that was accepted once never enters the draft fix again;
// its failure is a signal for the owner (docs/adr/repair-proposals-owner-approved.md).
//
// The file lies in the control folder, which no role can write. A damaged file is
// an error and never an empty ledger, because an empty one would forget the marks.
import { VERIFICATION_MODES, type VerificationMode } from '../../schemas.ts';
import type { StimulusDeletionStatus } from '../mapping.ts';
import { readOptionalRegularFileBytes, writeRegularFileAtomic } from '../safe-fs.ts';
import { byText, CASE_ID_RE, isPlainObject, safeLine, SHA256_RE, SPEC_FILE_RE } from './shared.ts';

export const LEDGER_FILE = 'stage5-ledger.json';
const MAX_LEDGER_BYTES = 32 * 1024 * 1024;

export const LEDGER_STATUSES = ['verified', 'verified-shared', 'failed', 'unverified'] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];

/** What an accepted result rests on. A new value of any of them asks for a new check. */
export type LedgerHashes = {
  /** The case with all its fields. */
  case_sha256: string;
  spec_sha256: string;
  /** The helpers the spec loads. */
  helper_sha256: string;
  app_build_sha256: string;
};

export type LedgerEntry = {
  case_id: string;
  area: string;
  kind: 'api' | 'web';
  spec_path: string;
  case_sha256: string;
  /** Null when the author left no file. */
  spec_sha256: string | null;
  helper_sha256: string | null;
  /** Null when the build is not known; such an entry is never current. */
  app_build_sha256: string | null;
  /** How the two runs were made; null before both passed. */
  verification_mode: VerificationMode | null;
  status: LedgerStatus;
  accepted_once: boolean;
  run_ids: string[];
  evidence_refs: string[];
  checked_rules: string[];
  /** Null for a case without a stimulus contract. */
  deletion_verdict: StimulusDeletionStatus | null;
  draft_fix_rounds: number;
  /** Step of the case at which the last run failed, counted from 0. */
  last_failed_step_index: number | null;
  unverified_reason: string | null;
  updated_at: string;
};

export type Stage5Ledger = { version: 1; entries: Record<string, LedgerEntry> };

/** An update names every field but the two the ledger decides itself. `accepted_once: false` in it has no effect. */
export type LedgerUpdate = Omit<LedgerEntry, 'accepted_once' | 'updated_at'> & { accepted_once?: boolean };

const ENTRY_KEYS: ReadonlySet<string> = new Set([
  'case_id', 'area', 'kind', 'spec_path', 'case_sha256', 'spec_sha256', 'helper_sha256', 'app_build_sha256', 'verification_mode', 'status',
  'accepted_once', 'run_ids', 'evidence_refs', 'checked_rules', 'deletion_verdict', 'draft_fix_rounds', 'last_failed_step_index',
  'unverified_reason', 'updated_at',
] satisfies Array<keyof LedgerEntry>);
const DELETION_VERDICTS: readonly unknown[] = ['sensitive', 'blind', 'inconclusive', 'not-run', 'not-applicable'] satisfies StimulusDeletionStatus[];
/** Names every object inherits. None of them can be a case. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export const isAccepted = (status: LedgerStatus): status is 'verified' | 'verified-shared' => status === 'verified' || status === 'verified-shared';

const MODE_OF: Readonly<Record<'verified' | 'verified-shared', VerificationMode>> = { verified: 'fresh+repeat', 'verified-shared': 'shared-repeat' };

// ---------------------------------------------------------------- validation

const isHash = (value: unknown): boolean => typeof value === 'string' && SHA256_RE.test(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isStep = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

function entryProblems(value: unknown, key: string): string[] {
  if (!isPlainObject(value)) return ['is not an object'];
  const e = value;
  const problems = Object.keys(e).filter((name) => !ENTRY_KEYS.has(name)).map((name) => `has the unknown field ${JSON.stringify(name.slice(0, 80))}`);
  const need = (ok: boolean, text: string): void => {
    if (!ok) problems.push(text);
  };
  need(CASE_ID_RE.test(key) && !PROTOTYPE_KEYS.has(key), 'has no usable case id as its key');
  need(e.case_id === key, 'names another case than its key');
  need(isText(e.area), 'needs area');
  need(e.kind === 'api' || e.kind === 'web', 'needs kind api or web');
  need(typeof e.spec_path === 'string' && SPEC_FILE_RE.test(e.spec_path), 'needs spec_path, a spec file directly in e2e/web');
  need(isHash(e.case_sha256), 'needs case_sha256');
  for (const field of ['spec_sha256', 'helper_sha256', 'app_build_sha256'] as const) need(e[field] === null || isHash(e[field]), `needs ${field}, a hash or null`);
  need((LEDGER_STATUSES as readonly unknown[]).includes(e.status), `needs a status of ${LEDGER_STATUSES.join(', ')}`);
  need(typeof e.accepted_once === 'boolean', 'needs accepted_once');
  need(e.verification_mode === null || (VERIFICATION_MODES as readonly unknown[]).includes(e.verification_mode), 'has an unknown verification_mode');
  for (const field of ['run_ids', 'evidence_refs', 'checked_rules'] as const) need(isTexts(e[field]), `needs ${field}, a list of texts`);
  need(e.deletion_verdict === null || DELETION_VERDICTS.includes(e.deletion_verdict), 'has an unknown deletion_verdict');
  need(isStep(e.draft_fix_rounds), 'needs draft_fix_rounds');
  need(e.last_failed_step_index === null || isStep(e.last_failed_step_index), 'has a last_failed_step_index that is no step');
  need(isText(e.updated_at) && Number.isFinite(Date.parse(e.updated_at)), 'needs updated_at');
  need(e.status === 'unverified' ? isText(e.unverified_reason) : e.unverified_reason === null, 'needs unverified_reason for status unverified, and for no other');
  if (problems.length > 0) return problems;
  // Two passed runs of a spec that exists, and a check that notices a missing stimulus: less is no acceptance.
  if (isAccepted(e.status as LedgerStatus)) {
    need(e.accepted_once === true, 'is accepted without accepted_once');
    need(e.verification_mode === MODE_OF[e.status as 'verified'], `with status ${String(e.status)} needs verification_mode ${MODE_OF[e.status as 'verified']}`);
    need(new Set(e.run_ids as string[]).size >= 2, 'is accepted without two runs');
    need(e.spec_sha256 !== null && e.helper_sha256 !== null, 'is accepted without the hashes of its spec and helpers');
    need(e.deletion_verdict !== 'blind' && e.deletion_verdict !== 'not-run', `is accepted although its stimulus deletion is ${String(e.deletion_verdict)}`);
  }
  return problems;
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(`${LEDGER_FILE}: ${message}`);
    this.name = 'LedgerError';
  }
}

export const emptyLedger = (): Stage5Ledger => ({ version: 1, entries: {} });

function assertLedger(value: unknown): asserts value is Stage5Ledger {
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.entries) || Object.keys(value).some((key) => key !== 'version' && key !== 'entries')) {
    throw new LedgerError('is not a ledger of version 1');
  }
  for (const [key, entry] of Object.entries(value.entries)) {
    const problems = entryProblems(entry, key);
    if (problems.length > 0) throw new LedgerError(`entry ${JSON.stringify(key.slice(0, 120))} ${problems.join('; ')}`);
  }
}

// ---------------------------------------------------------------- the file

/** The ledger of a run. No file is an empty ledger; a link, broken JSON or a wrong entry throws. */
export function loadLedger(controlDir: string): Stage5Ledger {
  const bytes = readOptionalRegularFileBytes(controlDir, LEDGER_FILE, { maxBytes: MAX_LEDGER_BYTES });
  if (bytes === null) return emptyLedger();
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new LedgerError(`is not JSON (${(error as Error).message})`);
  }
  assertLedger(value);
  return value;
}

export function ledgerEntry(ledger: Stage5Ledger, caseId: string): LedgerEntry | undefined {
  return Object.hasOwn(ledger.entries, caseId) ? ledger.entries[caseId] : undefined;
}

/** The ledger with one new result. The given ledger does not change. */
export function withLedgerUpdate(ledger: Stage5Ledger, update: LedgerUpdate, now: Date = new Date()): Stage5Ledger {
  const previous = ledgerEntry(ledger, update.case_id);
  const entry: LedgerEntry = {
    ...update,
    // The only place that decides the mark: it can be set here and never cleared.
    accepted_once: previous?.accepted_once === true || update.accepted_once === true || isAccepted(update.status),
    unverified_reason: update.unverified_reason === null ? null : safeLine(update.unverified_reason, 1_000),
    updated_at: now.toISOString(),
  };
  const problems = entryProblems(entry, update.case_id);
  if (problems.length > 0) throw new LedgerError(`entry ${JSON.stringify(String(update.case_id).slice(0, 120))} ${problems.join('; ')}`);
  return { version: 1, entries: { ...ledger.entries, [entry.case_id]: entry } };
}

/**
 * Saves a ledger. What the file already holds counts too: a case that is missing
 * in the given ledger stays, and a mark of the file survives a writer that read
 * an older copy. So no order of writes can take `accepted_once` back.
 */
export function saveLedger(controlDir: string, ledger: Stage5Ledger): Stage5Ledger {
  assertLedger(ledger);
  const saved = loadLedger(controlDir);
  const entries = { ...saved.entries, ...ledger.entries };
  const merged: Stage5Ledger = {
    version: 1,
    entries: Object.fromEntries(Object.keys(entries).sort(byText).map((id) => [id, { ...entries[id], accepted_once: entries[id].accepted_once || ledgerEntry(saved, id)?.accepted_once === true }])),
  };
  writeRegularFileAtomic(controlDir, LEDGER_FILE, `${JSON.stringify(merged, null, 2)}\n`);
  return merged;
}

/** Reads, updates and saves in one go. */
export const recordResult = (controlDir: string, update: LedgerUpdate, now?: Date): Stage5Ledger =>
  saveLedger(controlDir, withLedgerUpdate(loadLedger(controlDir), update, now));

// ---------------------------------------------------------------- questions

/**
 * Whether the draft fix may touch the spec of this case at all. Only a draft
 * that failed and was never accepted; without an entry nothing is proven, so no.
 */
export function canEnterDraftFix(entry: LedgerEntry | undefined): boolean {
  return entry !== undefined && entry.accepted_once === false && entry.status === 'failed';
}

/**
 * Whether one more round of the draft fix is allowed: the rounds of the profile,
 * and one more when the last fix moved the failure to a later step
 * (`didFailureAdvance`). A profile with 0 rounds turns the draft fix off.
 */
export function mayStartDraftFix(entry: LedgerEntry | undefined, maxRounds: number, failureAdvanced: boolean): boolean {
  if (entry === undefined || !canEnterDraftFix(entry) || maxRounds < 1) return false;
  return entry.draft_fix_rounds < maxRounds || (failureAdvanced && entry.draft_fix_rounds === maxRounds);
}

/** Whether an accepted result still holds for exactly these inputs, so 5.3 can skip the case. */
export function isLedgerEntryCurrent(entry: LedgerEntry | undefined, hashes: LedgerHashes): boolean {
  return entry !== undefined && isAccepted(entry.status)
    && (['case_sha256', 'spec_sha256', 'helper_sha256', 'app_build_sha256'] as const).every((field) => isHash(entry[field]) && entry[field] === hashes[field]);
}
