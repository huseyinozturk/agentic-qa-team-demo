// Does the source close the rule, or leave the rest open?
//
// "Only admins can delete invoices" closes the rule: every other actor is
// refused, and a refusal case has a source. "Admins can delete invoices" does
// not: whether anyone else is refused is a question for the owner, and a
// refusal test would be invented. This module reads the closing phrase from
// the cited text; the design checks turn the answer into obligations.
//
// A phrase that names who is let through ("only admins", "yöneticiler dışında
// hiç kimse") is compared with the rule's allowed actors: an actor the text
// lets through is never refused, and a rule that says otherwise is a problem.
import type { TargetProfile } from '../profile.ts';
import type { AtomicRule, RbacDesign, StateTransitionDesign } from '../schemas.ts';
import {
  activeCuePacks,
  actorNames,
  clauseWords,
  comparableText,
  normalizeSourceText,
  textHasWords,
  textHoldsPhrase,
  textNamesActor,
  termMatches,
  textStatesTerm,
  type ClauseWord,
  type ClosureAxis,
  type LanguageCuePack,
} from './cue-packs.ts';

export type CitedText = { id: string; text: string };

export type RuleClosure = {
  /**
   * `stated`: cited sources decide every actor or pair. `open`: some are a
   * question for the owner. `ambiguous`: a phrase refuses something, but not
   * clearly this rule, so the rule must say how it reads the phrase.
   */
  status: 'stated' | 'open' | 'ambiguous';
  /** The phrase that closes the rule, as the source writes it. */
  cue: string | null;
  cue_source: string | null;
  /** Actors, or "<from>-><event>" pairs, that a cited source refuses. */
  refused: string[];
  /** Actors or pairs that no cited source decides. */
  unstated: string[];
  /** Gap clarification that asks the owner about the unstated ones. */
  clarification_id?: string;
  problems: string[];
};

type Finding = {
  /** A plain statement that nothing else is allowed; the rule cannot call itself open. */
  exclusive: boolean;
  cue: string;
  source: string;
  /** What the phrase refuses; null when the text does not say. */
  refuses: string[] | null;
  /** What quoting an unclear phrase may refuse at most; everything deniable when omitted. */
  atMost?: string[];
};

type Reading = { findings: Finding[]; problems: string[] };

/** Actor names of the profile plus anonymous: everybody a permission rule can decide about. */
export function profileActorUniverse(profile?: TargetProfile): string[] {
  return Array.from(new Set(['anonymous', ...Object.keys(profile?.actors ?? {})])).sort();
}

export function profileStateWords(profile?: TargetProfile): string[] {
  return Object.values(profile?.domain?.state_sets ?? {}).flat();
}

export function transitionPairKey(from: string, event: string): string {
  return `${from}->${event}`;
}

/** Clauses of a text; a full stop inside "$50.00" does not end one. */
function clausesOf(text: string): string[] {
  return normalizeSourceText(text)
    .split(/[;\n]+|[.!?](?=\s|$)/u)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

/** The part of a clause around `at`, cut where "but" sets two halves against each other. */
function contrastPart(clause: string, at: number, pack: LanguageCuePack): string {
  let start = 0;
  let end = clause.length;
  for (const match of pack.fold(clause).matchAll(new RegExp(pack.contrast.source, 'giu'))) {
    if (match.index < at) start = match.index + match[0].length;
    else if (end === clause.length) end = match.index;
  }
  return clause.slice(start, end);
}

/** The rule's side of a check, for either axis. */
type RuleReading = {
  deniable: string[];
  allowed: string[];
  states: string[];
  namedIn: (clause: string) => string[];
  stateLimit: (clause: string) => string[];
  /** The rule's action, for a permission rule. */
  action: string;
  ownSource: string;
};

/** The cells of a permission table row ("Employee: No; Finance: Yes"). */
function readTable(
  cited: CitedText,
  profile: TargetProfile | undefined,
  packs: readonly LanguageCuePack[],
  rule: RuleReading,
): Reading {
  const actors = profileActorUniverse(profile).filter((actor) => actor !== 'anonymous');
  const cells = normalizeSourceText(cited.text)
    .split(/[;|\n]/u)
    .map((cell) => /^\s*([^:]+):\s*(.+?)[\s.]*$/su.exec(cell))
    .filter((match): match is RegExpExecArray => match !== null);
  const denied = new Set<string>();
  const granted = new Set<string>();
  const listed = new Set<string>();
  const problems: string[] = [];
  // Another row of the same table is about another permission.
  const isOwnRow = cited.id === rule.ownSource || textHasWords(cited.text, rule.action, packs);
  let cue: string | null = null;
  for (const [whole, head, value] of cells) {
    // One heading can stand for two actors ("Yönetici" is an admin and a manager).
    const named = Array.from(new Set(['anonymous', ...actors, ...rule.allowed])).filter((actor) =>
      packs.some((pack) => {
        const key = (text: string): string => comparableText(text, [pack]).replace(/[_-]/g, ' ');
        return actorNames(actor, profile, [pack]).some((name) => key(name) === key(head));
      }),
    );
    if (named.length === 0) continue;
    for (const actor of named) listed.add(actor);
    const allowedHere = named.filter((actor) => rule.allowed.includes(actor));
    if (packs.some((pack) => pack.closure.matrixDenial.test(pack.fold(value)))) {
      for (const actor of named) denied.add(actor);
      cue ??= whole.trim();
      if (isOwnRow && allowedHere.length === named.length) {
        problems.push(`the permission table in ${cited.id} contradicts design.allowed_actors: it refuses ${named.join(', ')} ("${whole.trim()}")`);
      }
    } else if (packs.some((pack) => pack.closure.matrixAllowance.test(pack.fold(value)))) {
      for (const actor of named) granted.add(actor);
      if (isOwnRow && allowedHere.length === 0) {
        problems.push(
          `the permission table in ${cited.id} contradicts design.allowed_actors: it allows ${named.join(' or ')} ("${whole.trim()}"), which the rule leaves out`,
        );
      }
    }
  }
  if (cue === null) return { findings: [], problems };
  // A row with a cell for every profile actor is the whole table: nobody it
  // leaves out (a signed-out visitor) has the permission either. A cell that
  // says anything but "no" refuses nobody.
  const complete = actors.every((actor) => listed.has(actor));
  const refuses = rule.deniable.filter((actor) => !granted.has(actor) && (denied.has(actor) || (complete && !listed.has(actor))));
  return { findings: [{ exclusive: complete, cue, source: cited.id, refuses }], problems };
}

type Clause = { statement: CitedText; text: string; before: string };

/** The word names an actor of its own, not people in general ("user", "role"). */
const isSpecific = (word: ClauseWord, pack: LanguageCuePack): boolean => word.actors.length > 0 && !pack.anyActor.test(word.text);

/** In "users with the admin role" the role counts, not the general words around it. */
function actorsLetThrough(through: readonly ClauseWord[], pack: LanguageCuePack): string[] {
  const specific = through.filter((word) => isSpecific(word, pack));
  return Array.from(new Set((specific.length > 0 ? specific : through).flatMap((word) => word.actors)));
}

/**
 * A phrase that lets named actors through ("only admins"), read against the
 * rule. `through` are the actor words of the phrase.
 */
function readActorLimit(
  through: readonly ClauseWord[],
  cue: string,
  clause: Clause,
  others: readonly Clause[],
  rule: RuleReading,
  names: { inText: (text: string) => string[] },
  pack: LanguageCuePack,
  packs: readonly LanguageCuePack[],
): Reading {
  const source = clause.statement.id;
  const isAllowed = (actor: string): boolean => rule.allowed.includes(actor);
  const groups = through.filter((word) => isSpecific(word, pack)).map((word) => word.actors);
  const letThrough = new Set(actorsLetThrough(through, pack));
  const rest = rule.deniable.filter((actor) => !letThrough.has(actor));
  const unclear: Reading = { findings: [{ exclusive: false, cue, source, refuses: null, atMost: rest }], problems: [] };
  const closes: Reading = { findings: [{ exclusive: true, cue, source, refuses: rest }], problems: [] };

  if (groups.length === 0) {
    // "Only managers", when the profile knows no manager, and "only signed-in
    // users" may mean an actor the rule leaves out. They close the rule only
    // when it allows everybody who signs in, or the very actor they name.
    const known = through.every((word) => word.actors.length > 0 || pack.anyActor.test(word.text));
    const covered = letThrough.size > 0 ? [...letThrough].some(isAllowed) : rule.deniable.every((actor) => actor === 'anonymous');
    return known && covered ? closes : unclear;
  }

  // Is this clause about the rule's own action, or about another one?
  const statesAction = (text: string): boolean => textHasWords(text, rule.action, packs);
  const own = statesAction(clause.text);
  const elsewhere = !own && others.some((other) => statesAction(other.text));
  const maybeElsewhere = !own && others.some((other) => names.inText(other.text).some(isAllowed));
  const contradiction = (text: string): string => `cited statement ${source} contradicts design.allowed_actors: "${cue}" in "${clause.text}" ${text}`;

  if (!groups.some((group) => group.some(isAllowed))) {
    if (names.inText(clause.text).some((actor) => isAllowed(actor) && !letThrough.has(actor))) return unclear;
    if (elsewhere) return { findings: [], problems: [] };
    if (maybeElsewhere) return unclear;
    return {
      findings: [{ exclusive: true, cue, source, refuses: rest }],
      problems: [contradiction(`lets only ${[...new Set(groups.flat())].join(', ')} through, but the rule allows ${rule.allowed.join(', ') || 'nobody'}`)],
    };
  }

  if (!elsewhere && !maybeElsewhere) {
    const omitted = groups.filter((group) => !group.some(isAllowed));
    if (omitted.length > 0) {
      closes.problems.push(contradiction(`also lets ${omitted.map((group) => group.join(' or ')).join(', ')} through, whom the rule leaves out`));
    }
    const cited = [clause, ...others].map((entry) => entry.text).join('\n');
    const refused = rule.allowed.filter((actor) => !letThrough.has(actor) && !names.inText(cited).includes(actor));
    if (refused.length > 0 && !through.some((word) => pack.anyActor.test(word.text))) {
      closes.problems.push(contradiction(`does not let ${refused.join(', ')} through, whom the rule allows`));
    }
  }
  return closes;
}

function readClosures(
  axis: ClosureAxis,
  cited: readonly CitedText[],
  packs: readonly LanguageCuePack[],
  profile: TargetProfile | undefined,
  rule: RuleReading,
): Reading {
  const findings: Finding[] = [];
  const problems: string[] = [];
  const add = (reading: Reading): void => {
    findings.push(...reading.findings);
    problems.push(...reading.problems);
  };
  const actors = Array.from(new Set([...profileActorUniverse(profile), ...rule.allowed])).map((actor) => ({
    actor,
    names: actorNames(actor, profile, packs),
  }));
  const inText = (text: string): string[] => actors.filter(({ actor }) => textNamesActor(text, actor, profile, packs)).map(({ actor }) => actor);
  const clauses = cited.flatMap((statement) => {
    const texts = clausesOf(statement.text);
    return texts.map((text, index): Clause => ({ statement, text, before: texts.slice(0, index).join('\n') }));
  });

  for (const statement of cited) if (axis === 'actors') add(readTable(statement, profile, packs, rule));
  for (const clause of clauses) {
    const { statement, text } = clause;
    for (const pack of packs) {
      const folded = pack.fold(text);
      const slice = (at: number, length: number): string => text.slice(at, at + length);
      const words = clauseWords(text, { actors, states: rule.states }, pack);

      /** Actors a limiting phrase of this clause lets through. */
      const letThrough = new Set<string>();
      let limitsActors = false;
      // "Viewers can delete invoices; nobody else can" does not refuse
      // viewers, and says nothing clear about a rule for admins.
      const nobodyElse = (at: number, cue: string): Finding => {
        const named = axis === 'actors' ? inText(`${clause.before}\n${text.slice(0, at)}`) : [];
        const isClear = named.length === 0 || named.some((actor) => rule.allowed.includes(actor));
        if (!isClear) for (const actor of named) letThrough.add(actor);
        const refuses = rule.deniable.filter((entry) => !letThrough.has(entry));
        return isClear
          ? { exclusive: true, cue, source: statement.id, refuses }
          : { exclusive: false, cue, source: statement.id, refuses: null, atMost: refuses };
      };
      for (const phrase of pack.closure.limits) {
        if (!phrase.closes.includes(axis)) continue;
        for (const match of folded.matchAll(new RegExp(phrase.pattern.source, 'giu'))) {
          const end = match.index + match[0].length;
          const from = words.findIndex((word) => word.at + word.text.length > match.index);
          const after = words.findIndex((word) => word.at >= end);
          const target = phrase.read(words, from, after < 0 ? words.length : after);
          const cue = slice(match.index, match[0].length);
          const unclear: Finding = { exclusive: false, cue, source: statement.id, refuses: null };
          if (target.kind === 'unknown') {
            findings.push(unclear);
          } else if (axis === 'actors' && target.kind === 'actor') {
            limitsActors = true;
            if (target.words.length === 0) {
              findings.push(nobodyElse(match.index, cue));
              continue;
            }
            for (const actor of actorsLetThrough(target.words, pack)) letThrough.add(actor);
            const others = clauses.filter((other) => other !== clause);
            add(readActorLimit(target.words, cue, clause, others, rule, { inText }, pack, packs));
          } else if (axis === 'transitions' && target.kind === 'state') {
            findings.push({ exclusive: true, cue, source: statement.id, refuses: rule.stateLimit(text) });
          } else if (axis === 'transitions' && target.kind === 'condition') {
            findings.push(unclear);
          }
        }
      }

      for (const phrase of pack.closure.phrases) {
        if (!phrase.closes.includes(axis)) continue;
        const exclusive = phrase.strength === 'exclusive';
        // A single word that is itself a state ("moves to denied") refuses nothing.
        const isState = (word: string): boolean =>
          !/\s/u.test(word) && rule.states.some((state) => textStatesTerm(word, state, [pack], { contiguous: true }));
        const match = [...folded.matchAll(new RegExp(phrase.pattern.source, 'giu'))].find((entry) => exclusive || !isState(entry[0]));
        if (!match) continue;
        const finding = { cue: slice(match.index, match[0].length), source: statement.id };
        if (exclusive) {
          findings.push(nobodyElse(match.index, finding.cue));
          continue;
        }
        const part = contrastPart(text, match.index, pack);
        const inPart = rule.namedIn(part);
        // "Viewers can read them but admins cannot" refuses no viewer.
        const isAboutAllowed = axis === 'actors' && inPart.length === 0 && inText(part).length > 0;
        const refuses = (inPart.length > 0 || isAboutAllowed ? inPart : rule.namedIn(text)).filter((entry) => !letThrough.has(entry));
        if (refuses.length > 0) findings.push({ ...finding, exclusive, refuses });
        // In "nobody except admins can …" the denial belongs to the phrase read above.
        else if (!limitsActors) findings.push({ ...finding, exclusive, refuses: null });
      }
    }
  }
  return { findings, problems: Array.from(new Set(problems)) };
}

/**
 * Read from the cited texts which actors or transitions a rule refuses, and
 * combine that with what the rule declares (`closure`, `closure_quote`).
 * Returns null for a rule kind that has no open remainder.
 */
export function resolveRuleClosure(
  rule: AtomicRule,
  cited: readonly CitedText[],
  profile?: TargetProfile,
): RuleClosure | null {
  if (rule.rule_kind !== 'rbac' && rule.rule_kind !== 'state_transition') return null;
  if (!rule.design || typeof rule.design !== 'object') return null;
  const packs = activeCuePacks(profile);
  const declared = rule.design as RbacDesign | StateTransitionDesign;

  let axis: ClosureAxis;
  let deniable: string[];
  let reading: Reading;
  if (rule.rule_kind === 'rbac') {
    axis = 'actors';
    const permission = declared as RbacDesign;
    const allowed = Array.isArray(permission.allowed_actors) ? permission.allowed_actors : [];
    deniable = profileActorUniverse(profile).filter((actor) => !allowed.includes(actor));
    reading = readClosures(axis, cited, packs, profile, {
      deniable,
      allowed,
      states: profileStateWords(profile),
      namedIn: (clause) => deniable.filter((actor) => textNamesActor(clause, actor, profile, packs)),
      stateLimit: () => [],
      action: typeof permission.action === 'string' ? permission.action : '',
      ownSource: rule.source,
    });
  } else {
    axis = 'transitions';
    const machine = declared as StateTransitionDesign;
    const states = Array.isArray(machine.states) ? machine.states : [];
    const events = Array.isArray(machine.events) ? machine.events : [];
    const known = new Set((Array.isArray(machine.transitions) ? machine.transitions : []).map((t) => transitionPairKey(t.from, t.event)));
    const pairs = states
      .flatMap((from) => events.map((event) => ({ from, event, key: transitionPairKey(from, event) })))
      .filter((pair) => !known.has(pair.key));
    deniable = pairs.map((pair) => pair.key);
    // In "a sent invoice cannot be edited" the word "sent" is the state, not
    // also the event `send`: a pair needs its own words for each.
    const namesPair = (clause: string, from: string, event: string): boolean =>
      packs.some((pack) => {
        const eventMatches = termMatches(clause, event, pack, { contiguous: false });
        return termMatches(clause, from, pack, { contiguous: true }).some((state) =>
          eventMatches.some((words) => words.every((position) => !state.includes(position))),
        );
      });
    reading = readClosures(axis, cited, packs, profile, {
      deniable,
      allowed: [],
      states: [...states, ...profileStateWords(profile)],
      namedIn: (clause) =>
        pairs.filter((pair) => namesPair(clause, pair.from, pair.event)).map((pair) => pair.key),
      // "Only draft invoices can be edited" refuses the event it names in every
      // state it does not name.
      stateLimit: (clause) => {
        const others = pairs.filter((pair) => !namesPair(clause, pair.from, pair.event));
        const named = others.filter((pair) => textStatesTerm(clause, pair.event, packs, { contiguous: false }));
        return (named.length > 0 ? named : others).map((pair) => pair.key);
      },
      action: '',
      ownSource: rule.source,
    });
  }

  const { findings, problems } = reading;
  const refusing = (finding: Finding): boolean => (finding.refuses?.length ?? 0) > 0;
  const quote = typeof declared.closure_quote === 'string' ? declared.closure_quote : null;
  const saysStated = declared.closure === 'stated' || (declared.closure === undefined && quote !== null);
  const what = axis === 'actors' ? 'the other actors' : 'the other transitions';

  let used = findings;
  if (declared.closure === 'open') {
    // "Open" settles an unclear phrase. What the source plainly refuses stays refused.
    used = findings.filter(refusing);
    const everything = new Set(used.flatMap((finding) => finding.refuses ?? []));
    if (deniable.length > 0 && deniable.every((entry) => everything.has(entry))) {
      const closing = used.find((finding) => finding.exclusive) ?? used[0];
      problems.push(`declares closure "open", but cited statement ${closing.source} closes the rule ("${closing.cue}")`);
    }
  } else if (quote !== null) {
    const holders = cited.filter((statement) => textHoldsPhrase(statement.text, quote, packs));
    const quoted = findings.filter(
      (finding) => holders.some((holder) => holder.id === finding.source) && textHoldsPhrase(quote, finding.cue, packs),
    );
    if (holders.length === 0) {
      problems.push(`closure_quote "${quote}" is not in a cited statement (quote whole words exactly)`);
    } else if (quoted.length === 0) {
      // A rule that allows everybody has nobody left to refuse.
      if (deniable.length > 0) problems.push(`closure_quote "${quote}" holds no phrase that refuses ${what}`);
    } else {
      // Quoting an unclear phrase is the rule's answer: it closes this rule.
      used = [
        ...findings.filter((finding) => !quoted.includes(finding)),
        ...quoted.map((finding) => ({ ...finding, refuses: finding.refuses ?? finding.atMost ?? deniable })),
      ];
    }
  } else if (saysStated && deniable.length > 0 && !findings.some((finding) => finding.refuses !== null)) {
    problems.push(`declares closure "stated" without a closure_quote, and no cited statement clearly refuses ${what}`);
  }

  const refusedSet = new Set(used.flatMap((finding) => finding.refuses ?? []));
  const refused = deniable.filter((entry) => refusedSet.has(entry));
  const unstated = deniable.filter((entry) => !refusedSet.has(entry));
  const lead = used.find(refusing) ?? used[0];
  const unclear = used.some((finding) => finding.refuses === null);
  return {
    status: unstated.length === 0 ? 'stated' : unclear && !saysStated ? 'ambiguous' : 'open',
    cue: lead?.cue ?? null,
    cue_source: lead?.source ?? null,
    refused,
    unstated,
    ...(typeof declared.clarification_id === 'string' ? { clarification_id: declared.clarification_id } : {}),
    problems,
  };
}
