// What the author of a packet handed in for one case, and a draft fix that is
// under way (docs/adr/stage5-packet-decomposition.md, "Resume").
//
// The ledger says what the checks found. This record says where a draft came
// from, so a resumed run asks no model for a file it already has, and it holds the
// text to go back to when a fix is refused, used up or interrupted. It lies in the
// control folder, which no role can write.
import { warningOptOutProblems, type WarningOptOut } from '../../schemas.ts';
import { readOptionalRegularFileBytes, removeRegularFileIfPresent, writeRegularFileAtomic } from '../safe-fs.ts';
import { byteLength, CASE_ID_RE, isPlainObject, SHA256_RE, SPEC_FILE_RE } from './shared.ts';

export const DRAFTS_DIR = 'stage5-drafts';
export const MAX_DRAFT_BYTES = 4 * 1024 * 1024;

/**
 * A failure that triage hears of when no fix is accepted, because the application may be
 * at fault. A later round fails somewhere else and says nothing of it, and a run that is
 * paused in between would forget it. `event_refused`: the application refused the event.
 */
export type KeptFailure = { reason: string; event_refused?: true };

/** What a round of the draft fix leaves for the next one. */
export type RoundOutcome = {
  /** The fix moved the failure to a later step. */
  advanced: boolean;
  /** Why the fix was refused, for the next round. */
  feedback: string[];
  /** What the fix found out instead of a patch, for this text and this build. The question is answered, so nobody asks it again. */
  finding: { spec_sha256: string; app_build_sha256: string | null; text: string } | null;
  /** What the guard allowed although no document explains it (`DraftFixVerdict.driftNotes`). It belongs to the text that the round left. */
  drift_notes?: string[];
  /** How often code changed the draft without a round: an import it forgot, or a locator that repaired another draft. */
  code_fixes?: number;
  /** Stays from the round that met it until the draft has no round left. */
  kept_failure?: KeptFailure;
};

/** The outcome in it is that of the last closed round. */
export type DraftRecord = RoundOutcome & {
  version: 1;
  case_id: string;
  area: string;
  kind: 'api' | 'web';
  spec_path: string;
  /** Hash of what decided the author's work for this case. Another value asks the author again, unless the spec was accepted. */
  author_sha256: string;
  /** The technical need the author named instead of a spec. */
  missing_need: string | null;
  /** Set when the author stood by a need that the runner meets (`contestedNeed`). */
  missing_need_contested?: true;
  /** The spec as the author left it, with the import it forgot; null when there was no file. A fix that leads nowhere goes back to it. */
  source: string | null;
  warning_opt_outs: WarningOptOut[];
  /**
   * An open round and the spec before it. `outcome` is written before the ledger counts
   * the round and taken over after it, so a run that is killed in between can finish it.
   * `shown_sha256` is the hash of the error, the page and the answers that its fix was shown.
   */
  pending: { round: number; source: string; shown_sha256?: string; outcome?: RoundOutcome } | null;
  /**
   * The one round that adds checks to a draft which passed without its event. `outcome`
   * is null while it is open: then the file may hold the new text, and only the ledger
   * says whether it was accepted. It is written last.
   */
  strengthening?: { outcome: string | null };
};

/** The record once its open round came to its end. A failure that the outcome does not keep is not kept. */
export const closedBy = (draft: DraftRecord, outcome: RoundOutcome): DraftRecord => ({ ...draft, kept_failure: undefined, ...outcome, pending: null });

/** How the record names a round of that kind whose text was accepted. */
export const STRENGTHENED = 'accepted';

const fileOf = (caseId: string): string => {
  if (!CASE_ID_RE.test(caseId)) throw new Error(`case id ${JSON.stringify(caseId.slice(0, 120))} cannot be part of a file name`);
  return `${DRAFTS_DIR}/${caseId}.json`;
};

const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const textOrNull = (value: unknown): boolean => value === null || typeof value === 'string';

const isKeptFailure = (value: unknown): value is KeptFailure => isPlainObject(value) && typeof value.reason === 'string' && value.reason !== ''
  && (value.event_refused === undefined || value.event_refused === true);

const isOutcome = (value: Record<string, unknown>): boolean => typeof value.advanced === 'boolean' && isTexts(value.feedback)
  && (value.kept_failure === undefined || isKeptFailure(value.kept_failure))
  && (value.drift_notes === undefined || isTexts(value.drift_notes)) && (value.code_fixes === undefined || Number.isSafeInteger(value.code_fixes))
  && (value.finding === null || (isPlainObject(value.finding) && typeof value.finding.spec_sha256 === 'string' && textOrNull(value.finding.app_build_sha256) && typeof value.finding.text === 'string'));

function isDraft(value: unknown, caseId: string): value is DraftRecord {
  return isPlainObject(value) && value.version === 1 && value.case_id === caseId && typeof value.area === 'string'
    && (value.kind === 'api' || value.kind === 'web') && typeof value.spec_path === 'string' && SPEC_FILE_RE.test(value.spec_path)
    && typeof value.author_sha256 === 'string' && SHA256_RE.test(value.author_sha256)
    && textOrNull(value.missing_need) && (value.missing_need_contested === undefined || (value.missing_need_contested === true && value.missing_need !== null)) && textOrNull(value.source) && isOutcome(value)
    && Array.isArray(value.warning_opt_outs) && warningOptOutProblems(value.warning_opt_outs).length === 0
    && (value.pending === null || (isPlainObject(value.pending) && Number.isSafeInteger(value.pending.round) && (value.pending.round as number) > 0 && typeof value.pending.source === 'string'
      && (value.pending.shown_sha256 === undefined || (typeof value.pending.shown_sha256 === 'string' && SHA256_RE.test(value.pending.shown_sha256)))
      && (value.pending.outcome === undefined || (isPlainObject(value.pending.outcome) && isOutcome(value.pending.outcome)))))
    && (value.strengthening === undefined || (isPlainObject(value.strengthening) && textOrNull(value.strengthening.outcome)));
}

/** The record of a case, or null. A damaged one is an error: it may hold the only copy of a draft that a fix was changing. */
export function loadDraft(controlDir: string, caseId: string): DraftRecord | null {
  const file = fileOf(caseId);
  const bytes = readOptionalRegularFileBytes(controlDir, file, { maxBytes: MAX_DRAFT_BYTES });
  if (bytes === null) return null;
  let value: unknown = null;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch { /* reported below */ }
  if (!isDraft(value, caseId)) throw new Error(`${file} in the control folder is damaged. Delete it to have the draft of ${caseId} written again`);
  return value;
}

export function saveDraft(controlDir: string, record: DraftRecord): DraftRecord {
  const { case_id: caseId } = record;
  if (!isDraft(record, caseId)) throw new Error(`refusing to save a draft record of ${caseId} that nobody could read again`);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (byteLength(text) > MAX_DRAFT_BYTES) throw new Error(`refusing to save the draft record of ${caseId}: it has ${byteLength(text)} bytes, and nobody could read more than ${MAX_DRAFT_BYTES} again`);
  writeRegularFileAtomic(controlDir, fileOf(caseId), text);
  return record;
}

/** Writes a spec back, also over a link that a job left in its place. */
export function restoreSpec(workspaceDir: string, specPath: string, source: string): void {
  if (!SPEC_FILE_RE.test(specPath)) throw new Error(`not a spec file: ${specPath}`);
  // A link is removed and never followed; anything else stays until the rename replaces it.
  if (readRegularOrNull(workspaceDir, specPath) === null) removeRegularFileIfPresent(workspaceDir, specPath);
  writeRegularFileAtomic(workspaceDir, specPath, source);
}

function readRegularOrNull(workspaceDir: string, specPath: string): Buffer | null {
  try {
    return readOptionalRegularFileBytes(workspaceDir, specPath);
  } catch {
    return null;
  }
}
