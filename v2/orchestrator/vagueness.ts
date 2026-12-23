// Vague requirements become questions, not tests.
//
// "Users can manage invoices" does not say which operations exist, who may do
// each one, in which state, or within which limits. "The list loads quickly"
// has no number to check. A model that turns such a sentence into a rule has
// to invent the missing part. This module finds the wording with the
// profile's cue packs and names the standard questions, which are the same in
// every language.
import type { TargetProfile } from '../profile.ts';
import { VAGUENESS_AXES, type AreaCasesOutput, type StatementPart, type VaguenessAxis } from '../schemas.ts';
import { informativeWords, isConcreteVagueReason, isDeferredPart, isMeaningfulExemptReason } from '../schemas-v3.ts';
import { activeCuePacks, comparableText, escapeRegExp, normalizeSourceText, textHoldsPhrase, type LanguageCuePack } from './cue-packs.ts';

export type VagueCueKind = 'operational_verb' | 'unmeasurable_qualifier';

export type VagueCue = { kind: VagueCueKind; cue: string };

export type VagueQuestion = { axis: VaguenessAxis; question: string };

/** The questions each kind of vague wording leaves open, in the order they are asked. */
const AXES_OF: Record<VagueCueKind, readonly VaguenessAxis[]> = {
  operational_verb: ['operations', 'actors', 'states', 'limits'],
  unmeasurable_qualifier: ['threshold', 'conditions'],
};

const QUESTION_OF: Record<VaguenessAxis, string> = {
  operations: 'Which operations does it include (create, read, update, delete, archive or others)?',
  actors: 'Which role may perform each operation, and who is refused?',
  states: 'In which states is each operation allowed, and which state follows?',
  limits: 'Which limits and validation rules apply (amounts, lengths, formats, counts)?',
  threshold: 'Which number and unit make it pass or fail?',
  conditions: 'Under which conditions is it measured (data size, load, device, network, environment)?',
};

/** The whole question catalogue, for the method guide and the Analyst prompt. */
export function standardVaguenessQuestions(): Array<{ wording: string; questions: VagueQuestion[] }> {
  return [
    { wording: 'a verb that names no operation ("manage", "handle", "process", "support", "maintain")', questions: questionsFor(AXES_OF.operational_verb) },
    { wording: 'a quality without a number ("quickly", "securely", "user-friendly", "properly")', questions: questionsFor(AXES_OF.unmeasurable_qualifier) },
  ];
}

export type VagueStatementCheck = {
  statement_id: string;
  cues: VagueCue[];
  axes: VaguenessAxis[];
  /** Gap clarifications that take up the vague parts. */
  clarification_ids: string[];
  /** Reasons given for reading the wording as concrete. */
  exempt_reasons: string[];
  /** Reasons given for reading a vague part as no requirement; a person should look at them. */
  informational_reasons: string[];
  status: 'ok' | 'informational (warning)' | 'incomplete';
};

export type VaguenessResult = { errors: string[]; warnings: string[]; statements: VagueStatementCheck[] };

/** Hide quoted labels and code: a button called "Manage" is not a requirement to manage. */
function maskQuoted(text: string): string {
  return text.replace(/`[^`]*`|"[^"]*"|“[^”]*”|«[^»]*»/gu, (match) => ' '.repeat(match.length));
}

/** The clause around an index: a number elsewhere in the text does not measure this word. */
function clauseAround(text: string, index: number): string {
  const isEnd = (at: number): boolean => /[;\n]/u.test(text[at]) || (/[.!?]/u.test(text[at]) && !/\S/u.test(text[at + 1] ?? ' '));
  let start = index;
  while (start > 0 && !isEnd(start - 1)) start -= 1;
  let end = index;
  while (end < text.length && !isEnd(end)) end += 1;
  return text.slice(start, end);
}

/** A vague wording and where it stands in the composed text. */
type VagueSpan = VagueCue & { at: number; end: number };

function spansOfPack(original: string, pack: LanguageCuePack): VagueSpan[] {
  const folded = pack.fold(maskQuoted(original));
  const found: VagueSpan[] = [];
  const scan = (kind: VagueCueKind, patterns: readonly RegExp[]): void => {
    for (const pattern of patterns) {
      for (const match of folded.matchAll(new RegExp(pattern.source, 'giu'))) {
        if (kind === 'unmeasurable_qualifier' && pack.vague.measure.test(clauseAround(folded, match.index))) continue;
        const end = match.index + match[0].length;
        found.push({ kind, cue: original.slice(match.index, end), at: match.index, end });
      }
    }
  };
  scan('operational_verb', pack.vague.verbs);
  scan('unmeasurable_qualifier', pack.vague.qualifiers);
  return found.sort((a, b) => a.at - b.at);
}

function vagueSpans(text: string, packs: readonly LanguageCuePack[]): VagueSpan[] {
  const original = normalizeSourceText(text);
  return packs.flatMap((pack) => spansOfPack(original, pack));
}

/** Each wording once, however often and in whatever case it is written. */
function uniqueCues(cues: readonly VagueCue[], packs: readonly LanguageCuePack[]): VagueCue[] {
  const byKey = new Map<string, VagueCue>();
  for (const { kind, cue } of cues) {
    const key = `${kind}\u0000${comparableText(cue, packs)}`;
    if (!byKey.has(key)) byKey.set(key, { kind, cue });
  }
  return [...byKey.values()];
}

/** Vague operational verbs and unmeasurable qualifiers in one text, in reading order. */
export function detectVagueCues(text: string, profile?: TargetProfile): VagueCue[] {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const packs = activeCuePacks(profile);
  return uniqueCues(vagueSpans(text, packs), packs);
}

/** What the vague wording leaves out. */
export function vaguenessAxes(cues: readonly VagueCue[]): VaguenessAxis[] {
  const needed = new Set(cues.flatMap((cue) => AXES_OF[cue.kind]));
  return VAGUENESS_AXES.filter((axis) => needed.has(axis));
}

/** The standard questions for one statement; empty when nothing in it is vague. */
export function vaguenessQuestions(text: string, profile?: TargetProfile): VagueQuestion[] {
  return questionsFor(vaguenessAxes(detectVagueCues(text, profile)));
}

function questionsFor(axes: readonly VaguenessAxis[]): VagueQuestion[] {
  return axes.map((axis) => ({ axis, question: QUESTION_OF[axis] }));
}

/** A part and where its words start and end in the composed statement text. */
export type PartSpan = { part: StatementPart; at: number; end: number };

/**
 * Which part each stretch of the statement belongs to. The parts repeat the
 * statement's words in order, so a wording that the split cuts in two ("as
 * soon" + "as possible") still has its parts. Null when they do not line up.
 */
export function partSpans(text: string, parts: readonly StatementPart[]): PartSpan[] | null {
  const tokens = (value: string): Array<{ at: number; end: number; value: string }> =>
    [...normalizeSourceText(value).matchAll(/[\p{L}\p{N}]+/gu)].map((match) => ({
      at: match.index,
      end: match.index + match[0].length,
      value: match[0].toLowerCase(),
    }));
  const given = tokens(text);
  const spans: PartSpan[] = [];
  let cursor = 0;
  for (const part of parts) {
    const own = tokens(part.text);
    if (own.length === 0 || own.some((token, index) => given[cursor + index]?.value !== token.value)) return null;
    spans.push({ part, at: given[cursor].at, end: given[cursor + own.length - 1].end });
    cursor += own.length;
  }
  return cursor === given.length ? spans : null;
}

/** An informational part is no requirement: its reason names what it is instead. */
const NON_REQUIREMENT_RE = new RegExp(
  '(?<![\\p{L}\\p{N}_])(?:headings?|headers?|titles?|labels?|captions?|examples?|samples?|illustrations?|illustrates?|cross-?\\s?references?|refers?|references?|' +
    'see\\s+also|backgrounds?|contexts?|introduct\\p{L}*|intro|overviews?|summar\\p{L}*|purpose|goals?|vision|motivation|rationale|glossary|' +
    'history|historical|duplicates?|repeats?|repeated|restates?|table\\s+of\\s+contents|marketing|out\\s+of\\s+scope|non-?normative|' +
    '(?:no|not\\s+a)\\s+requirement|' +
    'başlik\\p{L}*|başliğ\\p{L}*|örne[kğ]\\p{L}*|atif\\p{L}*|referans\\p{L}*|bkz|bağlam\\p{L}*|giriş|özet\\p{L}*|genel\\s+bakiş|amaç\\p{L}*|amac\\p{L}*|' +
    'sözlük\\p{L}*|tekrar\\p{L}*|içindekiler|kapsam\\s+dişi|gereksinim\\s+değil\\p{L}*)(?![\\p{L}\\p{N}_])',
  'iu',
);

/** Known statement ids that a reason names, the statement itself left out. */
function namedStatements(reason: string, ownId: string, texts: ReadonlyMap<string, string>): string[] {
  return [...texts.keys()].filter(
    (id) => id !== ownId && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(id)}(?![\\p{L}\\p{N}]|\\.\\d|-\\p{L})`, 'u').test(reason),
  );
}

function isNonRequirementReason(reason: unknown, ownId: string, texts: ReadonlyMap<string, string>): reason is string {
  if (!isMeaningfulExemptReason(reason)) return false;
  return NON_REQUIREMENT_RE.test(reason.replace(/[İIı]/gu, 'i')) || namedStatements(reason, ownId, texts).length > 0;
}

/**
 * The reason uses a word or number of the vague statement, or of another
 * statement it names. The vague wording itself proves nothing.
 */
function repeatsSource(
  reason: string,
  ownId: string,
  texts: ReadonlyMap<string, string>,
  cues: readonly VagueCue[],
  packs: readonly LanguageCuePack[],
): boolean {
  const named = namedStatements(reason, ownId, texts);
  const vague = informativeWords(cues.map((cue) => cue.cue).join(' '));
  const isSame = (a: string, b: string): boolean => a === b || packs.some((pack) => pack.sameWord(a, b));
  const withoutIds = [ownId, ...named].reduce((text, id) => text.replaceAll(id, ' '), reason);
  const given = informativeWords(withoutIds).filter((word) => !vague.some((entry) => isSame(entry, word)));
  return [ownId, ...named].some((id) =>
    informativeWords(texts.get(id) ?? '').some((word) => !vague.includes(word) && given.some((entry) => isSame(word, entry))),
  );
}

/**
 * Every vague statement of an area is taken up by a gap clarification that
 * cites it and asks its standard questions. A testable part keeps vague wording
 * only with a `vague_exempt` reason that repeats what the source makes concrete,
 * and an informational part only with a reason why it is no requirement. A
 * wording that runs over two parts is the business of both.
 */
export function checkVagueStatements(
  out: AreaCasesOutput,
  statementTexts: ReadonlyMap<string, string>,
  profile?: TargetProfile,
): VaguenessResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const statements: VagueStatementCheck[] = [];
  const gaps = new Map(out.clarifications.filter((entry) => entry.kind === 'gap').map((entry) => [entry.id, entry]));
  const packs = activeCuePacks(profile);
  const list = (cues: readonly VagueCue[]): string => cues.map((cue) => `"${cue.cue}"`).join(', ');

  for (const decomposition of out.statement_parts ?? []) {
    const id = decomposition.statement_id;
    const text = statementTexts.get(id) ?? decomposition.parts.map((part) => part.text).join(' ');
    const spans = vagueSpans(text, packs);
    if (spans.length === 0) continue;
    const before = errors.length;
    const cues = uniqueCues(spans, packs);
    const aligned = partSpans(text, decomposition.parts);
    const cuesOf = (part: StatementPart): VagueCue[] =>
      uniqueCues(
        spans.filter((span) =>
          aligned
            ? aligned.some((entry) => entry.part === part && entry.at < span.end && span.at < entry.end)
            : textHoldsPhrase(maskQuoted(part.text), span.cue, packs),
        ),
        packs,
      );
    const open: VagueCue[] = [];
    const invented: VagueCue[] = [];
    const exemptReasons = new Set<string>();
    const informationalReasons = new Set<string>();
    const clarificationIds = new Set<string>();
    for (const part of decomposition.parts) {
      const held = cuesOf(part);
      if (held.length === 0) continue;
      if (part.kind === 'needs_clarification') {
        open.push(...held);
        if (part.clarification_id) clarificationIds.add(part.clarification_id);
      } else if (part.kind === 'testable') {
        const reason = part.vague_exempt?.reason;
        if (!isConcreteVagueReason(reason)) {
          invented.push(...held);
          continue;
        }
        exemptReasons.add(reason.trim());
        if (!repeatsSource(reason, id, statementTexts, held, packs)) {
          errors.push(
            `statement ${id} uses vague wording (${list(held)}), and vague_exempt.reason "${reason.trim()}" repeats nothing the source says; ` +
              'use its own words or numbers, from this statement or from another one that the reason names by id, or ask the owner',
          );
        }
      } else {
        if (typeof part.reason === 'string' && part.reason.trim() !== '') informationalReasons.add(part.reason.trim());
        warnings.push(
          `statement ${id} is marked informational but uses vague wording (${list(held)}); check that no requirement is dropped`,
        );
        if (!isDeferredPart(part) && !isNonRequirementReason(part.reason, id, statementTexts)) {
          errors.push(
            `statement ${id} uses vague wording (${list(held)}) in an informational part whose reason does not say why it is no requirement ` +
              '(a heading, an example, background, or a repeat of another statement it names by id); ' +
              `otherwise mark that part needs_clarification with a gap clarification whose asks lists ${vaguenessAxes(held).join(', ')}`,
          );
        }
      }
    }

    if (invented.length > 0) {
      const axes = vaguenessAxes(invented);
      errors.push(
        `statement ${id} uses vague wording (${list(uniqueCues(invented, packs))}) in a testable part; ` +
          `mark that part needs_clarification with a gap clarification whose asks lists ${axes.join(', ')}: ` +
          questionsFor(axes).map((entry) => entry.question).join(' ') +
          ' If the source itself makes the wording concrete, say how in vague_exempt.reason',
      );
    }
    if (open.length > 0) {
      const asked = new Set([...clarificationIds].flatMap((entry) => gaps.get(entry)?.asks ?? []));
      const missing = vaguenessAxes(open).filter((axis) => !asked.has(axis));
      if (missing.length > 0) {
        errors.push(
          `statement ${id} uses vague wording (${list(uniqueCues(open, packs))}); ` +
            `gap clarification ${[...clarificationIds].join(', ') || '(missing)'} must also ask about ${missing.join(', ')} and list them in asks: ` +
            questionsFor(missing).map((entry) => entry.question).join(' '),
        );
      }
      for (const entry of clarificationIds) {
        const gap = gaps.get(entry);
        if (gap && !(gap.sources ?? []).includes(id)) {
          errors.push(`gap clarification ${entry} asks about the vague wording of statement ${id}, so its sources must include ${id}`);
        }
      }
    }
    statements.push({
      statement_id: id,
      cues,
      axes: vaguenessAxes(cues),
      clarification_ids: [...clarificationIds],
      exempt_reasons: [...exemptReasons],
      informational_reasons: [...informationalReasons],
      status: errors.length > before ? 'incomplete' : informationalReasons.size > 0 ? 'informational (warning)' : 'ok',
    });
  }
  return { errors, warnings: [...new Set(warnings)], statements };
}
