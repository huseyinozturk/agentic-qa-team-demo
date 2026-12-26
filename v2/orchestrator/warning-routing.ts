// Warnings that go back to the writer once (real).
//
// Two deterministic checks find output that is valid and still proves nothing:
//   - `unstimulated-reread` (mapping-ast.ts): a value is read twice with nothing
//     done in between, so the check cannot see a change;
//   - blocked-only rules: a rule that only blocked cases cover is never tested.
// Neither is an error, because both can be right. The first output with such a
// finding is therefore sent back, once per job and input: the writer fixes the
// finding or says why it stands. A reason is recorded in the mapping, the run
// report and work/prd-analysis.md, never dropped. After that round the finding
// is a warning only, so no writer is forced to invent an action or a requirement.
//
// This module holds what the gates, spec_lint, validate_output and the reports
// share, so every one of them says the same.
import ts from 'typescript';
import { getItemSources, type AreaCasesOutput, type Clarification, type TestCase, type WarningOptOut } from '../schemas.ts';
import { informativeWords, isMeaningfulExemptReason } from '../schemas-v3.ts';
import { escapeRegExp } from './cue-packs.ts';
import type { AstFinding } from './mapping-ast.ts';
import { plainObjects, readRegularFile } from './safe-fs.ts';

export const REREAD_FLAG = 'unstimulated-reread';
export const MIN_OPT_OUT_REASON_CHARS = 15;
/** A reason reaches Markdown tables and the auditor's input: one bounded line. */
const MAX_SHOWN_REASON_CHARS = 300;

/**
 * Words that claim a finding is fine, or only repeat what the flag says ("the
 * check reads the same value"), without saying why. "never", "changes" and
 * "nothing" are left out on purpose: they state the rule of a read that must
 * not change anything.
 */
const HOLLOW_OPT_OUT_WORDS = new Set(
  (
    'intentional intentionally intended deliberate deliberately expected expectation false positive behavior behaviour design works working ' +
    'required requires require necessary check checks checked flag flagged warning warnings ignore ignored safe opt out blocked blocking block ' +
    'clarification clarifications case cases ready unavoidable possible impossible bilerek kasitli beklenen gerekli uyari blokeli ' +
    // What a repeated read or a blocked case looks like, in general words.
    'read reads reading reread rereads rereading twice two second time times again repeat repeats repeated double both same identical equal value ' +
    'values assert asserts asserted assertion assertions compare compares compared comparison verify verifies verified verifying verification ' +
    'validate validated validation purpose purposely purposefully designed because since due therefore missing lack lacks lacking absent ' +
    'unavailable unknown unclear undefined undocumented unspecified information info detail details wait waits waiting pending answer answered ' +
    'cannot can could will would should must may might does don doesn didn isn wasn won wouldn couldn currently now yet until still also when ' +
    'while where which what why how who get gets got gives there these those their them they into about over without within ' +
    'okuma oku okunur okunuyor iki ikinci kez kere defa tekrar tekrarli ayni değer değeri değerler kontrol çünkü eksik amaçli bilinçli ' +
    'davraniş doğrulama doğrulanamaz doğrulanamiyor bilinmiyor bekliyor bekleniyor bilgi cevap yanit için kadar'
  ).split(' '),
);

/** A letter word of at least three characters that is no repeated-character filler such as "aaaaaaaa" or "abababab". */
function isRealWord(word: string): boolean {
  if (!/\p{L}/u.test(word)) return false;
  const chars = [...word];
  if (chars.length < 3 || /^(.{1,4})\1{2,}$/u.test(word)) return false;
  // Long words repeat letters, so more than four different ones are never asked for.
  return new Set(chars).size >= (chars.length === 3 ? 2 : Math.min(4, Math.max(3, Math.ceil(chars.length / 3))));
}

/** Why a reason explains nothing, or null when it does. */
export function optOutReasonProblem(reason: unknown): string | null {
  if (typeof reason !== 'string' || reason.trim() === '') return 'it gives no reason';
  // Characters a reader cannot see would let a reason look longer, or other, than it is.
  if (/[^\P{Cc}\t\r\n]|\p{Cf}/u.test(reason)) return 'its reason contains control or invisible characters';
  const clean = reason.replace(/\s+/gu, ' ').trim();
  if (clean.length < MIN_OPT_OUT_REASON_CHARS) return `its reason is shorter than ${MIN_OPT_OUT_REASON_CHARS} characters`;
  const words = informativeWords(clean).filter((word) => isRealWord(word) && !HOLLOW_OPT_OUT_WORDS.has(word));
  if (!isMeaningfulExemptReason(clean) || words.length < 2) {
    return 'its reason is generic and names nothing from the rule';
  }
  return null;
}

/** Writer text as one bounded line without control or formatting characters. */
export function shownReason(reason: string): string {
  const line = reason.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return line.length > MAX_SHOWN_REASON_CHARS ? `${line.slice(0, MAX_SHOWN_REASON_CHARS)}...` : line;
}

// ------------------------------------------------------------------ unstimulated-reread

/** One flagged check. `opt_out` is the writer's accepted reason; `refused` says why one was not accepted. */
export type RereadFlag = {
  file: string;
  line: number;
  spec_path: string;
  item_id?: string;
  message: string;
  opt_out?: { reason: string; via: 'comment' | 'output' };
  refused?: string;
};

const INLINE_OPT_OUT = /(?:\/\/|\/\*|^\s*\*)\s*opt-out:\s*unstimulated-reread(?![\w-])\s*[—–:-]*\s*(.*?)\s*(?:\*\/\s*)?$/iu;

/** Whether a position lies in a string, template, regular expression or JSX text, where `//` starts no comment. */
function insideLiteral(sf: ts.SourceFile, pos: number): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found || pos < node.getFullStart() || pos >= node.getEnd()) return;
    if (ts.isLiteralExpression(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node)) {
      found = pos >= node.getStart(sf);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * The reason of an opt-out comment for the check that starts on `line`: at the
 * end of that line, or in the comment lines directly above it. Undefined
 * without a comment; a comment of another check never counts.
 */
export function inlineOptOutReason(source: string, line: number): string | undefined {
  const lines = source.split('\n');
  const candidates = [line - 1];
  for (let i = line - 2; i >= 0 && /^\s*(?:\/\/|\/\*|\*)/.test(lines[i]); i -= 1) candidates.push(i);
  let sf: ts.SourceFile | undefined;
  for (const index of candidates) {
    const match = INLINE_OPT_OUT.exec((lines[index] ?? '').replace(/\r$/, ''));
    if (!match) continue;
    sf ??= ts.createSourceFile('spec.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const start = lines.slice(0, index).reduce((sum, text) => sum + text.length + 1, 0);
    if (!insideLiteral(sf, start + match.index + match[0].search(/opt-out/i))) return match[1];
  }
  return undefined;
}

/** The unstimulated-reread findings of one spec, each with the writer's opt-out when there is one. */
export function rereadFlags(
  findings: readonly AstFinding[],
  workspaceDir: string,
  specPath: string,
  optOuts: readonly WarningOptOut[] = [],
): RereadFlag[] {
  const texts = new Map<string, string>();
  const textOf = (file: string): string => {
    if (!texts.has(file)) texts.set(file, readRegularFile(workspaceDir, file) ?? '');
    return texts.get(file)!;
  };
  return findings.filter((finding) => finding.rule === REREAD_FLAG).map((finding) => {
    const flag: RereadFlag = {
      file: finding.file,
      line: finding.line,
      spec_path: specPath,
      ...(finding.item_id === undefined ? {} : { item_id: finding.item_id }),
      message: finding.message,
    };
    const inline = inlineOptOutReason(textOf(finding.file), finding.line);
    const given = [
      ...(inline === undefined ? [] : [{ reason: inline, via: 'comment' as const }]),
      ...plainObjects<WarningOptOut>(optOuts).filter((entry) => matchesOptOut(entry, flag)).map((entry) => ({ reason: entry.reason, via: 'output' as const })),
    ];
    const accepted = given.find(({ reason }) => optOutReasonProblem(reason) === null);
    if (accepted) flag.opt_out = { reason: shownReason(accepted.reason), via: accepted.via };
    else if (given.length > 0) flag.refused = optOutReasonProblem(given[0].reason)!;
    return flag;
  });
}

const matchesOptOut = (entry: WarningOptOut, flag: RereadFlag): boolean =>
  entry.flag === REREAD_FLAG && entry.spec_path === flag.spec_path && entry.item_id === flag.item_id;

/** One entry per flagged line: a check that carries several item ids is one place to fix. */
function byPlace(flags: readonly RereadFlag[]): Array<{ first: RereadFlag; where: string; itemIds: string[] }> {
  const places = new Map<string, RereadFlag[]>();
  for (const flag of flags) {
    const key = `${flag.file}:${flag.line}`;
    places.set(key, [...(places.get(key) ?? []), flag]);
  }
  return [...places].map(([place, group]) => {
    const itemIds = [...new Set(group.flatMap((flag) => flag.item_id ?? []))];
    return { first: group[0], where: `${place}${itemIds.length > 0 ? ` (${itemIds.join(', ')})` : ''}`, itemIds };
  });
}

/** What the writer reads when flagged checks go back: one message per place, with both ways out. */
export function rereadFeedback(flags: readonly RereadFlag[]): Array<{ line: number; message: string }> {
  return byPlace(flags.filter((flag) => !flag.opt_out)).map(({ first, where, itemIds }) => ({
    line: first.line,
    message: `flag:${REREAD_FLAG} in ${where}: ${first.message}.` +
      (first.refused ? ` The opt-out here is not accepted: ${first.refused}.` : '') +
      ' Do one of two things. (1) Add the missing state-changing action between the two reads, so the check exercises the rule.' +
      ' (2) Only when the rule itself asks for two identical reads, for example that reading changes nothing, keep the check and write' +
      ` "// opt-out: ${REREAD_FLAG} — <reason>" on its line or directly above it` +
      (itemIds.length > 0
        ? `, or add ${JSON.stringify({ spec_path: first.spec_path, item_id: itemIds[0], flag: REREAD_FLAG, reason: '<reason>' })} to warning_opt_outs[] in your output JSON, one entry per item`
        : '') +
      `. The reason needs at least ${MIN_OPT_OUT_REASON_CHARS} characters and names what the rule asks for; the run report and the auditor see it.` +
      ' This is sent back once.',
  }));
}

/**
 * What stays in the run report: flagged checks without an accepted reason,
 * accepted reasons, and opt-outs that match nothing. `open: false` leaves the
 * first group out, for a caller that reports it as problems.
 */
export function rereadWarnings(
  flags: readonly RereadFlag[],
  optOuts: readonly WarningOptOut[] = [],
  { open = true }: { open?: boolean } = {},
): Array<{ line: number; message: string }> {
  return [
    ...byPlace(flags.filter((flag) => open && !flag.opt_out)).map(({ first, where }) => ({
      line: first.line,
      message: `flag:${REREAD_FLAG} in ${where} stands without an accepted opt-out${first.refused ? ` (${first.refused})` : ''}: ${first.message}`,
    })),
    ...byPlace(flags.filter((flag) => flag.opt_out)).map(({ first, where }) => ({
      line: first.line,
      message: `flag:${REREAD_FLAG} in ${where} kept by the writer's opt-out: ${JSON.stringify(first.opt_out!.reason)}`,
    })),
    ...optOuts.filter((entry) => !flags.some((flag) => matchesOptOut(entry, flag))).map((entry) => ({
      line: 1,
      message: `warning_opt_outs entry for ${entry.item_id} in ${entry.spec_path} matches no flagged check`,
    })),
  ];
}

// ------------------------------------------------------------------ Blocked-only rules

export type BlockedOnlyRule = {
  area: string;
  rule_id: string;
  blocked_cases: string[];
  /** The questions its blocked cases wait for, in the order of the clarifications. */
  clarifications: Array<{ id: string; title: string }>;
  acknowledged: boolean;
  /** The analyst's reason, when it is accepted. */
  reason?: string;
  /** Why an acknowledgement was not accepted. */
  refused?: string;
};

type Acknowledgement = Pick<Clarification, 'blocked_only_acknowledged' | 'blocked_only_reason' | 'unblock_attempted'>;

/** Undefined when nothing is acknowledged; otherwise the accepted reason or why it is refused. */
function acknowledgement(entry: Acknowledgement): { reason: string } | { refused: string } | undefined {
  if (entry.blocked_only_acknowledged !== true) return undefined;
  const reasons = [entry.blocked_only_reason, entry.unblock_attempted].filter((reason) => reason !== undefined);
  const accepted = reasons.filter((reason): reason is string => optOutReasonProblem(reason) === null);
  if (accepted.length > 0) return { reason: shownReason(accepted.join(' / ')) };
  return { refused: optOutReasonProblem(reasons[0])! };
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []);

/**
 * Rules that only blocked cases cover: the coverage check counts them as
 * covered, but no test of theirs ever runs. A rule is acknowledged by its own
 * entry, or when every question that blocks it is. Reads a case file as far as
 * it goes, since the reports open files that no gate has just checked.
 */
export function blockedOnlyRules(out: AreaCasesOutput): BlockedOnlyRule[] {
  const cases = plainObjects<TestCase>(out.cases).filter((c) => typeof c.id === 'string');
  const clarifications = plainObjects<Clarification>(out.clarifications).filter((cl) => typeof cl.id === 'string' && cl.id.length > 0);
  const ready = new Set(cases.filter((c) => c.status === 'ready').flatMap((c) => strings(c.covers_rules)));
  return plainObjects<AreaCasesOutput['rules'][number]>(out.rules).flatMap((rule): BlockedOnlyRule[] => {
    const blocked = cases.filter((c) => c.status === 'blocked' && strings(c.covers_rules).includes(rule.rule_id));
    if (blocked.length === 0 || ready.has(rule.rule_id)) return [];
    // `blocks_cases` is optional, so a case may name its question only in its reason or sources.
    const asked = clarifications.filter((cl) => blocked.some((c) => strings(cl.blocks_cases).includes(c.id) || waitsFor(c, cl.id)));
    const own = acknowledgement(rule);
    const questions = asked.map(acknowledgement);
    const byQuestions = questions.length > 0 && questions.every((entry) => entry && 'reason' in entry)
      ? { reason: shownReason(questions.map((entry) => (entry as { reason: string }).reason).join(' / ')) }
      : questions.find((entry) => entry && 'refused' in entry);
    const verdict = own && 'reason' in own ? own : byQuestions && 'reason' in byQuestions ? byQuestions : own ?? byQuestions;
    return [{
      area: out.area,
      rule_id: rule.rule_id,
      blocked_cases: blocked.map((c) => c.id),
      clarifications: asked.map(({ id, title }) => ({ id, title: shownReason(typeof title === 'string' ? title : '') })),
      acknowledged: verdict !== undefined && 'reason' in verdict,
      ...verdict,
    }];
  });
}

/** Whether a case names a clarification in its blocked reason or cites it as a source. */
function waitsFor(c: TestCase, clarificationId: string): boolean {
  if (typeof clarificationId !== 'string' || clarificationId.length === 0) return false;
  const source = `Clarification ${clarificationId}`;
  return new RegExp(`\\b${escapeRegExp(clarificationId)}\\b`).test(typeof c.blocked_reason === 'string' ? c.blocked_reason : '') ||
    plainObjects<TestCase['steps'][number]>(c.steps).some((s) => strings(s.sources).includes(source) ||
      plainObjects<TestCase['steps'][number]['items'][number]>(s.items).some((it) => getItemSources(it).includes(source)));
}

/** What the run report keeps for one area, whether or not the analyst acknowledged the rules. */
export function blockedOnlyWarnings(rules: readonly BlockedOnlyRule[], out: AreaCasesOutput): string[] {
  if (rules.length === 0) return [];
  const cases = new Set(rules.flatMap((rule) => rule.blocked_cases));
  const asked = new Set(rules.flatMap((rule) => rule.clarifications.map((cl) => cl.id)));
  const questions = out.clarifications.filter((cl) => asked.has(cl.id)).map((cl) => `${cl.id} "${shownReason(cl.title)}"`).join(', ');
  return [
    `${rules.length} of ${out.rules.length} rule(s) in area "${out.area}" are covered only by blocked cases, so no test checks them: ` +
      `${rules.map((rule) => rule.rule_id).join(', ')} (${cases.size} blocked case(s)${questions ? `; waiting for ${questions}` : ''})`,
    ...rules.flatMap((rule) =>
      rule.reason !== undefined ? [`rule ${rule.rule_id} is untested (blocked-only), acknowledged by the analyst: ${JSON.stringify(rule.reason)}`]
      : rule.refused !== undefined ? [`rule ${rule.rule_id} is untested (blocked-only), and its acknowledgement is not accepted: ${rule.refused}`]
      : []),
  ];
}

/** What the analyst reads when unacknowledged blocked-only rules go back: one message per area. */
export function blockedOnlyFeedback(rules: readonly BlockedOnlyRule[]): string[] {
  const open = rules.filter((rule) => !rule.acknowledged);
  if (open.length === 0) return [];
  const each = open.map((rule) => {
    const waiting = rule.clarifications.length > 0 ? `waiting for ${rule.clarifications.map((cl) => cl.id).join(', ')}` : 'no clarification names them';
    return `${rule.rule_id} (blocked: ${rule.blocked_cases.join(', ')}; ${waiting}${rule.refused ? `; acknowledgement not accepted: ${rule.refused}` : ''})`;
  });
  return [
    `blocked-only rules in area "${open[0].area}": no ready case covers ${each.join(', ')}, so nothing tests them. For each rule do one of two things. ` +
      '(1) Move every part that the sources do define into its own ready case, so one open question does not silence the rest. ' +
      '(2) When no ready case can be written without inventing an expectation, keep it blocked and set "blocked_only_acknowledged": true with ' +
      '"blocked_only_reason" or "unblock_attempted" on the rule, or on every clarification that blocks it. ' +
      `The text needs at least ${MIN_OPT_OUT_REASON_CHARS} characters and says what is missing; the run report and work/prd-analysis.md list the rule as untested. ` +
      'Never invent a requirement to unblock a case. This is sent back once.',
  ];
}
