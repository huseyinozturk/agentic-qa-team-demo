// Every write to the owner-answers source (real, Phase 1c of
// docs/adr/startup-onboarding-roadmap.md).
//
// Adding, editing and revoking an answer changes a requirement, exactly like a
// new version of a document. Each change is therefore one transaction
// (`commitInputsChange`): the source file, the statement inventory, the
// question it settles, the inputs fingerprint in `meta.json` and the verify
// stamp move together, and any error restores all of them. A change starts only
// when the source file and the inventory agree: a file deleted or replaced by
// hand is refused, so no id is handed out twice and no answer is lost.
//
// What depends on the old text goes stale through the files themselves: the
// inputs fingerprint invalidates the verify stamp, the changed document hash
// invalidates a skipped Analyst, and the answer hash recorded on each area's
// Analyst job keeps the cases that cite the answer out of publication until an
// Analyst has read the new one.
//
// The owner's words are checked for control, bidi and invisible characters
// first and redacted before they are hashed or written.
import {
  MAX_OWNER_ANSWERS,
  MAX_OWNER_ANSWER_CHARS,
  MAX_OWNER_QUESTION_CHARS,
  OWNER_ANSWERS_FILE,
  OWNER_ANSWER_ID_RE,
  OWNER_ANSWER_PREFIX,
  answerSha256,
  approverProblem,
  originRefProblem,
  safeLineProblem,
  serializeOwnerAnswers,
  type OwnerAnswerEntry,
  type OwnerAnswerOrigin,
  type OwnerAnswers,
} from './owner-answers.ts';
import {
  ONBOARDING_QUESTIONS_FILE,
  currentOnboardingQuestions,
  loadOnboardingQuestionsFailClosed,
  reopenQuestionsOf,
  serializeOnboardingQuestions,
  tracksOnboardingQuestions,
  type OnboardingQuestion,
  type OnboardingQuestions,
} from './onboarding-questions.ts';
import {
  commitInputsChange,
  inventoryWithOwnerAnswers,
  loadOwnerAnswersForChange,
  openInputsTarget,
  redactedSingleLine,
} from './requirements-intake.ts';

export const DEFAULT_APPROVER = 'human:owner';

export type OwnerAnswerChangeOptions = { by?: string; now?: string };

function approver(value: string | undefined): string {
  const by = value ?? DEFAULT_APPROVER;
  const problem = approverProblem(by);
  if (problem) throw new Error(`--by ${problem}`);
  return by;
}

/** The owner's text as it will be stored: checked, redacted, one line, and still saying something. */
function ownerLine(value: unknown, label: string, max: number): string {
  const raw = typeof value === 'string' ? value.trim() : value;
  const problem = safeLineProblem(raw, max);
  if (problem) throw new Error(`${label} ${problem}`);
  const line = redactedSingleLine(raw as string);
  const after = safeLineProblem(line, max);
  if (after) throw new Error(`${label} ${after} after secrets were removed`);
  // `password=` or `Authorization: Bearer` in front of a removed secret states nothing either.
  if (!/[\p{L}\p{N}]/u.test(line.replace(/(?:[\w-]+\s*[=:]\s*)?(?:bearer\s+)?\[REDACTED:[^\]]*\]/gi, ''))) {
    throw new Error(`${label} says nothing once its secrets are removed; state the requirement without the secret`);
  }
  return line;
}

function commit(
  workspaceDir: string,
  answers: OwnerAnswers,
  questions: OnboardingQuestions | null,
  controlFiles: Record<string, string> = {},
): void {
  const target = openInputsTarget(workspaceDir);
  // Everything is computed and validated before the first byte is written.
  const answersText = serializeOwnerAnswers(answers);
  const inventory = inventoryWithOwnerAnswers(target.wsAbs, answers);
  const questionsText = questions === null ? null : serializeOnboardingQuestions(questions);
  commitInputsChange(target, (tx) => {
    tx.createDirectory(['inputs', 'docs']);
    tx.writeWorkspaceFile(OWNER_ANSWERS_FILE, answersText);
    tx.writeWorkspaceFile('inputs/statement-inventory.json', inventory);
    if (questionsText !== null) tx.writeControlFile(ONBOARDING_QUESTIONS_FILE, questionsText);
    for (const [name, text] of Object.entries(controlFiles)) tx.writeControlFile(name, text);
  });
}

function newEntry(
  answers: OwnerAnswers,
  input: { origin: OwnerAnswerOrigin; originRef: string; question: string; answer: string },
  by: string,
  now: string,
  label = '--answer',
): OwnerAnswerEntry {
  if (answers.entries.length >= MAX_OWNER_ANSWERS) throw new Error(`${OWNER_ANSWERS_FILE} already holds ${MAX_OWNER_ANSWERS} entries`);
  const refProblem = originRefProblem(input.originRef);
  if (refProblem) throw new Error(`origin_ref ${refProblem}`);
  const answer = ownerLine(input.answer, label, MAX_OWNER_ANSWER_CHARS);
  return {
    id: `${OWNER_ANSWER_PREFIX} A${answers.entries.length + 1}`,
    origin: input.origin,
    origin_ref: input.originRef,
    question: ownerLine(input.question, 'question', MAX_OWNER_QUESTION_CHARS),
    answer,
    approved_by: by,
    approved_at: now,
    status: 'active',
    sha256: answerSha256(answer),
  };
}

/**
 * Record an approved requirement that no queued question asked for, such as a
 * confirmed discovery. `controlFiles` returns further control files that belong
 * to the same change (v2/discovery/ledger.ts); `label` names the text in errors.
 */
export function addOwnerAnswer(
  workspaceDir: string,
  input: { origin: OwnerAnswerOrigin; originRef: string; question: string; answer: string },
  opts: OwnerAnswerChangeOptions & { label?: string; controlFiles?: (entry: OwnerAnswerEntry) => Record<string, string> } = {},
): OwnerAnswerEntry {
  const answers = loadOwnerAnswersForChange(workspaceDir);
  const entry = newEntry(answers, input, approver(opts.by), opts.now ?? new Date().toISOString(), opts.label);
  commit(workspaceDir, { version: 1, entries: [...answers.entries, entry] }, null, opts.controlFiles?.(entry));
  return entry;
}

/** The open question an owner names by its id, or by `<area>:C<n>` when that is unambiguous. */
function openQuestion(questions: OnboardingQuestions, reference: string): OnboardingQuestion {
  const byId = questions.items.find((item) => item.id === reference);
  if (byId) {
    if (byId.status === 'open') return byId;
    const hint = byId.answer_id ? ` (${byId.answer_id}); change that answer with owner-answers --edit` : '';
    throw new Error(`onboarding question ${byId.id} is ${byId.status}, not open${hint}`);
  }
  const byRef = questions.items.filter((item) => item.origin_ref === reference && item.status === 'open');
  if (byRef.length === 1) return byRef[0]!;
  if (byRef.length > 1) throw new Error(`${reference} names ${byRef.length} open questions; use one of ${byRef.map((item) => item.id).join(', ')}`);
  throw new Error(`no open onboarding question ${JSON.stringify(reference)}; list them with onboarding-questions`);
}

/** The owner answers one question: the answer becomes a citable requirement and the question is settled. */
export function answerOnboardingQuestion(
  workspaceDir: string,
  reference: string,
  answer: string,
  opts: OwnerAnswerChangeOptions = {},
): { question: OnboardingQuestion; entry: OwnerAnswerEntry } {
  if (!tracksOnboardingQuestions(workspaceDir)) {
    throw new Error('this workspace keeps no onboarding questions: it was not created from a target profile');
  }
  const by = approver(opts.by);
  const now = opts.now ?? new Date().toISOString();
  // Checked first: with a lost answers file its questions would look open again.
  const answers = loadOwnerAnswersForChange(workspaceDir);
  const questions = currentOnboardingQuestions(workspaceDir, now);
  const asked = openQuestion(questions, reference);
  const entry = newEntry(answers, { origin: 'clarification', originRef: asked.origin_ref, question: asked.question, answer }, by, now);
  const question: OnboardingQuestion = {
    ...asked, status: 'answered', answer_id: entry.id, answered_by: by, answered_at: now, updated_at: now,
  };
  commit(
    workspaceDir,
    { version: 1, entries: [...answers.entries, entry] },
    { version: 1, items: questions.items.map((item) => (item.id === question.id ? question : item)) },
  );
  return { question, entry };
}

function activeEntry(answers: OwnerAnswers, id: string): OwnerAnswerEntry {
  if (!OWNER_ANSWER_ID_RE.test(id)) throw new Error(`"${id}" is no owner answer id (expected "${OWNER_ANSWER_PREFIX} A<n>")`);
  const entry = answers.entries.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`unknown owner answer ${id}`);
  if (entry.status === 'revoked') throw new Error(`${id} is revoked; a revoked answer is never changed or used again, record a new one`);
  return entry;
}

const withEntry = (answers: OwnerAnswers, entry: OwnerAnswerEntry): OwnerAnswers => ({
  version: 1,
  entries: answers.entries.map((candidate) => (candidate.id === entry.id ? entry : candidate)),
});

/** Replace the text of an active answer. The id stays, the hash changes. */
export function editOwnerAnswer(workspaceDir: string, id: string, answer: string, opts: OwnerAnswerChangeOptions = {}): OwnerAnswerEntry {
  const by = approver(opts.by);
  const answers = loadOwnerAnswersForChange(workspaceDir);
  const before = activeEntry(answers, id);
  const text = ownerLine(answer, '--answer', MAX_OWNER_ANSWER_CHARS);
  if (text === before.answer) throw new Error(`${id} already says exactly this`);
  const entry: OwnerAnswerEntry = {
    ...before, answer: text, sha256: answerSha256(text), approved_by: by, approved_at: opts.now ?? new Date().toISOString(),
  };
  commit(workspaceDir, withEntry(answers, entry), null);
  return entry;
}

/** Withdraw an answer. The question it settled is open again, so a release waits for a new answer. */
export function revokeOwnerAnswer(
  workspaceDir: string,
  id: string,
  opts: { now?: string } = {},
): { entry: OwnerAnswerEntry; reopened: string[] } {
  const answers = loadOwnerAnswersForChange(workspaceDir);
  const entry: OwnerAnswerEntry = { ...activeEntry(answers, id), status: 'revoked' };
  let questions: OnboardingQuestions | null = null;
  let reopened: string[] = [];
  if (tracksOnboardingQuestions(workspaceDir)) {
    const before = loadOnboardingQuestionsFailClosed(workspaceDir);
    reopened = before.items.filter((item) => item.status === 'answered' && item.answer_id === id).map((item) => item.id);
    if (reopened.length > 0) questions = reopenQuestionsOf(before, id, opts.now ?? new Date().toISOString());
  }
  commit(workspaceDir, withEntry(answers, entry), questions);
  return { entry, reopened };
}
