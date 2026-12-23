// Per-language cue packs for the deterministic test-design checks.
//
// A pack holds every language-bound pattern the checks read from source text:
// which statements call for a design technique, which phrases close a rule,
// which words are too vague to test, how actor names appear and how words
// inflect. Packs are plain data plus pure functions: no model, no network.
//
// The target profile picks its packs with `test_design.languages`; a profile
// that omits the field gets English only. Adding a language means adding one
// pack here, not touching the checks.
import type { TargetProfile } from '../profile.ts';

export const LANGUAGE_PACK_IDS = ['en', 'tr'] as const;
export type LanguagePackId = (typeof LANGUAGE_PACK_IDS)[number];

export const DEFAULT_LANGUAGES: readonly LanguagePackId[] = ['en'];

/** What a closing phrase closes: who may act, which state changes exist, or either. */
export type ClosureAxis = 'actors' | 'transitions';

/**
 * `exclusive`: the phrase leaves nothing open ("nobody else", "nothing else").
 * `denial`: the phrase refuses something ("cannot", "forbidden"), which may be
 * narrower than the whole rule.
 */
export type ClosureStrength = 'exclusive' | 'denial';

export type ClosurePhrase = {
  closes: readonly ClosureAxis[];
  strength: ClosureStrength;
  pattern: RegExp;
};

/** One word of a clause, with what the target profile and the pack know about it. */
export type ClauseWord = {
  at: number;
  /** Folded and in lower case. */
  text: string;
  /** The actors this word may name; one word can stand for several ("yönetici"). */
  actors: string[];
  /** A word for people or roles in general ("user", "role"). */
  person: boolean;
  /** The noun ending an actor or person word carries; empty for the bare word. */
  ending: string;
  /** A state of the rule or the profile. */
  state: boolean;
  /** A comma, colon or bracket sets the word off from the one before it. */
  setOff: boolean;
};

/** What "only" or "nobody except" limits; `words` are the actor words it lets through. */
export type LimitTarget =
  | { kind: 'actor'; words: ClauseWord[] }
  | { kind: 'state' }
  | { kind: 'condition' }
  | { kind: 'action' }
  | { kind: 'unknown' };

export type LimitingPhrase = {
  closes: readonly ClosureAxis[];
  pattern: RegExp;
  /** Reads the target from the words around the phrase, which is `words[from]` up to `words[to]`. */
  read: (words: readonly ClauseWord[], from: number, to: number) => LimitTarget;
};

export type LanguageCuePack = {
  id: LanguagePackId;
  /** Same-length case folding, so an index in the folded text is an index in the original. */
  fold: (text: string) => string;
  /** Numeric, monetary, duration and date limits. */
  boundary: RegExp;
  /** Wording that names a lifecycle beyond the profile's own state words. */
  stateTransition: readonly RegExp[];
  /** Wording that names a permission beyond the profile's own actor words. */
  rbac: readonly RegExp[];
  /**
   * How far the profile's own words reach when they trigger a technique. A
   * profile names actors and states in English, so English text is matched on
   * the words themselves; another language needs its endings and its own names.
   */
  profileWords: { inflectedStates: boolean; actorAliases: boolean };
  /** Hints reported as warnings, never as errors. */
  advisory: { equivalence: readonly RegExp[]; decision_table: readonly RegExp[] };
  closure: {
    phrases: readonly ClosurePhrase[];
    /** "Only" and wording that means it; what it closes depends on the words around it. */
    limits: readonly LimitingPhrase[];
    /** The cell value of a refused actor in a permission table. */
    matrixDenial: RegExp;
    /** The whole cell value of an allowed actor in a permission table; "Yes, own only" is a condition. */
    matrixAllowance: RegExp;
  };
  vague: {
    verbs: readonly RegExp[];
    qualifiers: readonly RegExp[];
    /** A number with a unit: a qualifier next to it is measured, not vague. */
    measure: RegExp;
  };
  /** Words that join two clauses of one sentence ("and", "but"). */
  clauseJoiners: RegExp;
  /** Where the next clause is set against the one before it: "but", or the comma in "admins can, viewers cannot". */
  contrast: RegExp;
  /** Words for people and roles in general ("user", "role"), as pattern source. */
  actorNouns: string;
  /** The actor nouns that name nobody in particular. */
  anyActor: RegExp;
  /** How a profile actor key is written in this language. */
  actorAliases: Readonly<Record<string, readonly string[]>>;
  /** Pattern source for the endings a noun may carry. */
  nounSuffix: string;
  /** Pattern source for one name word, with the last letter as it may change. */
  nounStem: (escapedWord: string) => string;
  /** The text word is a form of the design word ("submitted" for "submit"). */
  sameWord: (textWord: string, designWord: string) => boolean;
  /** Rewrite numbers, months and currency words the way the value checks read them. */
  normalizeValues?: (text: string) => string;
};

const LETTER = '\\p{L}\\p{N}_';
const START = `(?<![${LETTER}])`;
const END = `(?![${LETTER}])`;

/** Whole-word pattern from alternatives. */
function words(...alternatives: string[]): RegExp {
  return new RegExp(`${START}(?:${alternatives.join('|')})${END}`, 'iu');
}

const isActorWord = (word: ClauseWord): boolean => word.actors.length > 0 || word.person;

/**
 * The list of actors that starts at the first word: "admins, managers or the
 * owner". `describes` joins a general word (`general`) to the role behind it
 * ("users with the admin role").
 */
function actorPhrase(words: readonly ClauseWord[], joins: RegExp, role?: { describes: RegExp; general: RegExp }): ClauseWord[] {
  if (words.length === 0 || !isActorWord(words[0])) return [];
  const phrase: ClauseWord[] = [];
  for (const word of words) {
    if (isActorWord(word)) phrase.push(word);
    else if (!joins.test(word.text) && !(role?.describes.test(word.text) && role.general.test(phrase.at(-1)?.text ?? ''))) break;
  }
  return phrase;
}

// ------------------------------------------------------------------ English

const EN_REFUSED = '(?:refused|rejected|denied|forbidden|blocked|prohibited|disallowed|not\\s+(?:allowed|permitted)|cannot|can\\s*not|can[\'’]t|must\\s+not|may\\s+not|40[13])';
const EN_ACTOR_NOUNS =
  '(?:users?|persons?|people|roles?|actors?|accounts?|members?|staff|teams?|employees?|admins?|administrators?|managers?|owners?|customers?|visitors?|guests?|operators?|editors?|viewers?)';

const EN_TRANSITION_NOUNS =
  '(?:events?|actions?|transitions?|(?:state\\s+|status\\s+)?changes?|states?|status(?:es)?|moves?|operations?|steps?)';

const EN_IRREGULAR: Readonly<Record<string, string>> = {
  sent: 'send',
  paid: 'pay',
  held: 'hold',
  withdrawn: 'withdraw',
  withdrew: 'withdraw',
  begun: 'begin',
  began: 'begin',
  made: 'make',
  given: 'give',
  gave: 'give',
  taken: 'take',
  took: 'take',
  written: 'write',
  wrote: 'write',
  lost: 'lose',
  found: 'find',
  bought: 'buy',
  sold: 'sell',
  brought: 'bring',
  left: 'leave',
  chosen: 'choose',
  chose: 'choose',
  frozen: 'freeze',
  froze: 'freeze',
  hidden: 'hide',
  undone: 'undo',
  kept: 'keep',
  submission: 'submit',
  resubmission: 'resubmit',
};

const EN_ENDINGS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['s', ['']],
  ['es', ['']],
  ['d', ['']],
  ['ed', ['']],
  ['ing', ['', 'e']],
  ['al', ['', 'e']],
  ['ment', ['']],
  ['ion', ['', 'e']],
  ['ation', ['', 'e']],
  ['ies', ['y']],
  ['ied', ['y']],
];

/** Every base form an English word may come from. */
function englishBases(word: string): Set<string> {
  const bases = new Set([word]);
  const irregular = Object.prototype.hasOwnProperty.call(EN_IRREGULAR, word) ? EN_IRREGULAR[word] : undefined;
  if (irregular) bases.add(irregular);
  for (const [ending, replacements] of EN_ENDINGS) {
    if (!word.endsWith(ending)) continue;
    const stem = word.slice(0, -ending.length);
    if (stem.length < 3) continue;
    for (const replacement of replacements) bases.add(stem + replacement);
    // "cancelled", "submitting": the doubled consonant belongs to the ending.
    if (/([bcdfgklmnprtvz])\1$/.test(stem)) bases.add(stem.slice(0, -1));
  }
  return bases;
}

/** Words after "only" that start a condition, not a list of actors ("only when"). */
const EN_CONDITIONS = new Set(['in', 'on', 'when', 'if', 'while', 'from', 'after', 'before', 'until', 'once', 'during', 'at']);
/** Words after "only" that introduce the actor ("only be deleted by …"). */
const EN_AGENTS = new Set(['by', 'for', 'to', 'with', 'as']);
/** "Can only delete" limits what an actor does, not who acts. */
const EN_MODALS = new Set(['can', 'could', 'may', 'might', 'must', 'shall', 'should', 'will', 'would']);
/** In "only be sent", "sent" is the action, not a state. */
const EN_PASSIVES = new Set(['be', 'been', 'being', 'is', 'are', 'was', 'were', 'get', 'gets']);
const EN_LIST = /^(?:and|or|nor|the|an?|by)$/u;
const EN_ANY_ACTOR = /^(?:users?|persons?|people|roles?|actors?|accounts?)$/u;
const EN_ROLE = { describes: /^(?:with|having|in)$/u, general: EN_ANY_ACTOR };

/** English "only" limits what follows it, or the actor right before it ("admins only"). */
function readEnglishLimit(words: readonly ClauseWord[], from: number, to: number): LimitTarget {
  const next = words.slice(to, to + 7);
  let agent = false;
  let modal = false;
  let condition = false;
  for (const [index, word] of next.entries()) {
    const isAction = index > 0 && EN_PASSIVES.has(next[index - 1].text);
    if (!isAction && word.state) return { kind: 'state' };
    if (EN_CONDITIONS.has(word.text)) condition = true;
    if (EN_MODALS.has(word.text)) modal = true;
    if (EN_AGENTS.has(word.text) && !modal) agent = true;
    if (condition || !(index < 3 || agent)) continue;
    if (!isActorWord(word)) continue;
    // "Admins can only manage viewers": the viewers are not the ones who act.
    if (index > 0 && !agent && from > 0 && EN_MODALS.has(words[from - 1].text)) return { kind: 'action' };
    return { kind: 'actor', words: actorPhrase(words.slice(to + index), EN_LIST, EN_ROLE) };
  }
  const before = actorPhrase(words.slice(0, from).reverse(), EN_LIST);
  if (before.length > 0) return { kind: 'actor', words: before };
  if (next[0] && EN_CONDITIONS.has(next[0].text)) return { kind: 'condition' };
  if (from > 0 && EN_MODALS.has(words[from - 1].text)) return { kind: 'action' };
  return { kind: 'unknown' };
}

const EN: LanguageCuePack = {
  id: 'en',
  fold: (text) => text,
  boundary: new RegExp(
    [
      '\\p{Sc}',
      '%',
      '\\b(?:cents?|percent)\\b',
      '\\bat\\s+(?:least|most)\\b',
      '\\b(?:over|under|above|below|between|within)\\b',
      '\\bexceed(?:s|ed|ing)?\\b',
      '\\b(?:more|less|fewer|greater)\\s+than\\b',
      '\\bup\\s+to\\b',
      '\\b(?:minimum|maximum|min|max)\\b',
      '\\blimit(?:s|ed)?\\b',
      '\\b(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|characters?)\\b',
      '\\b\\d{4}-\\d{2}-\\d{2}\\b',
      '\\b\\d+\\s*(?:-|–|to)\\s*\\d+\\b',
      '<=|>=|≥|≤|>|<',
    ].join('|'),
    'iu',
  ),
  // English documents name the profile's own state and actor words, so no
  // extra trigger is needed; generic ones ("state", "user") only add noise.
  stateTransition: [],
  rbac: [],
  profileWords: { inflectedStates: false, actorAliases: false },
  advisory: {
    equivalence: [
      words('one\\s+of', '(?:allowed|accepted|supported|valid)\\s+(?:values?|types?|formats?|options?)'),
      words('valid\\s+(?:e-?mail|phone|url|address|format|date)'),
    ],
    decision_table: [
      words('if[^.;]*(?:and|or|unless|otherwise)', 'both[^.;]*and', 'either[^.;]*or', 'depend(?:s|ing)\\s+on', 'combinations?'),
    ],
  },
  closure: {
    phrases: [
      {
        closes: ['actors'],
        strength: 'exclusive',
        pattern: words(
          '(?:nobody|no\\s+one|no-one|noone)\\s+else',
          `(?:everyone|everybody|anyone|anybody)\\s+else\\b[^.;]*${EN_REFUSED}`,
          `no\\s+others?\\s+(?:\\p{L}+\\s+)?${EN_ACTOR_NOUNS}`,
          `(?:(?:every|any|all)\\s+)?other\\s+(?:\\p{L}+\\s+)?${EN_ACTOR_NOUNS}\\b[^.;]*${EN_REFUSED}`,
          `(?:all\\s+)?others\\s+(?:are\\s+|is\\s+|get\\s+|receive\\s+)?${EN_REFUSED}`,
          'exclusively\\s+(?:by|for|to)',
        ),
      },
      {
        closes: ['transitions'],
        strength: 'exclusive',
        pattern: words(
          'nothing\\s+else',
          `no\\s+other\\s+(?:\\p{L}+\\s+){0,2}${EN_TRANSITION_NOUNS}`,
          `(?:any|every|all)\\s+(?:other\\s+)?(?:\\p{L}+\\s+)?${EN_TRANSITION_NOUNS}\\b[^.;]*(?:not\\s+(?:valid|allowed|permitted|listed|defined)|invalid|${EN_REFUSED})`,
        ),
      },
      {
        // "Any other request is rejected" refuses something this list cannot
        // name, so the rule has to quote it.
        closes: ['actors', 'transitions'],
        strength: 'denial',
        pattern: words(
          `(?:any|every|all)\\s+others?\\b(?!\\s+(?:\\p{L}+\\s+)?(?:${EN_ACTOR_NOUNS}|${EN_TRANSITION_NOUNS})(?![${LETTER}]))[^.;]*${EN_REFUSED}`,
        ),
      },
      {
        closes: ['actors', 'transitions'],
        strength: 'denial',
        pattern: words(
          'cannot',
          'can\\s+not',
          'can[\'’]t',
          'must\\s+not',
          'mustn[\'’]t',
          'may\\s+not',
          'shall\\s+not',
          'not\\s+(?:allowed|permitted|authori[sz]ed)',
          'forbidden',
          'denied',
          'refused',
          'prohibited',
          'disallowed',
          'never',
        ),
      },
    ],
    limits: [
      {
        // "No one except admins" limits the actor after it exactly as "only
        // admins" does; "not only admins" limits nobody.
        closes: ['actors', 'transitions'],
        pattern:
          /(?<![\p{L}\p{N}_-])(?<!\bnot\s+)(?:only|solely|(?:nobody|no\s+one|no-one|noone|none)\s+(?:but|besides|except(?:\s+for)?|other\s+than))(?![\p{L}\p{N}_-])/iu,
        read: readEnglishLimit,
      },
      {
        // "Requests from non-admins are refused" lets admins through.
        closes: ['actors'],
        pattern: words(
          `${EN_REFUSED}[^.;]*\\bnon-?\\s?${EN_ACTOR_NOUNS}`,
          `non-?\\s?${EN_ACTOR_NOUNS}\\b[^.;]*${EN_REFUSED}`,
        ),
        read: (clause, from, to) => {
          const non = clause.findIndex((word, index) => index >= from && index < to && word.text === 'non');
          return { kind: 'actor', words: non < 0 ? [] : actorPhrase(clause.slice(non + 1), EN_LIST) };
        },
      },
    ],
    matrixDenial: /^(?:no|not\s+allowed|denied|refused|forbidden|never|✗|✘|❌)(?![\p{L}\p{N}_])/iu,
    matrixAllowance: /^(?:yes|allowed|permitted|✓|✔|✅)$/iu,
  },
  vague: {
    verbs: [
      words('manag(?:e|es|ed|ing)', 'handl(?:e|es|ed|ing)', 'maintain(?:s|ed|ing)?'),
      // "process" and "support" are also nouns: only a verb position counts.
      words(
        '(?<=(?:can|could|may|might|must|shall|should|will|would|to|and|or|not)\\s+)(?:process|support)',
        'process(?=\\s+(?:the|an?|all|any|every|each|their|its|these|those|new|incoming)(?![\\p{L}]))',
        'process(?:es)(?=\\s+(?:the|an?|all|any|every|each|their|its|these|those|\\p{L}+s)(?![\\p{L}]))',
        // People as the subject: "Agents process refunds", not "business process rules".
        '(?<=\\p{L}(?:ers|ors|ists|ins|ees|gents|ients|tants)\\s+)(?:process|support)(?=\\s+\\p{L}+s(?![\\p{L}]))',
        '(?<=(?:is|are|be|been|being|gets?)\\s+(?:\\p{L}+ly\\s+)?)(?:processed|supported)',
        'supports',
      ),
    ],
    qualifiers: [
      words(
        'quickly',
        'fast(?:er)?',
        'rapidly',
        'promptly',
        'as\\s+soon\\s+as\\s+possible',
        'in\\s+a\\s+(?:timely|reasonable)\\s+\\p{L}+',
        'securely',
        'user[\\s-]?friendly',
        'easily|easy\\s+to\\s+use',
        'intuitive(?:ly)?',
        'seamless(?:ly)?',
        'smoothly',
        'properly',
        'appropriate(?:ly)?',
        'efficient(?:ly)?',
        'reasonable|reasonably',
      ),
    ],
    measure: /\d[\d.,]*\s*(?:ms|milliseconds?|s|secs?|seconds?|minutes?|hours?|%|percent|clicks?|steps?|kb|mb|bits?)(?![\p{L}\p{N}_])/iu,
  },
  clauseJoiners: words('and', 'but', 'or', 'while', 'whereas'),
  contrast: new RegExp(`${words('but', 'while', 'whereas', 'however').source}|(?<=${START}(?:can|may)\\s+(?!not)[^,]*),`, 'iu'),
  actorNouns: EN_ACTOR_NOUNS,
  anyActor: EN_ANY_ACTOR,
  actorAliases: {
    admin: ['administrator'],
    administrator: ['admin'],
    anonymous: ['unauthenticated', 'signed-out', 'logged-out', 'not signed in', 'not logged in', 'guest', 'visitor'],
  },
  nounSuffix: "(?:s|es|['’]s)?",
  nounStem: (word) => word,
  sameWord: (textWord, designWord) => {
    const designBases = englishBases(designWord);
    for (const base of englishBases(textWord)) if (designBases.has(base)) return true;
    return false;
  },
};

// ------------------------------------------------------------------ Turkish

/**
 * Case folding for matching only: the four Turkish i letters become "i", so
 * "YALNIZCA", "Yalnızca" and "yalnizca" are one word and a code word such as
 * "ADMIN" is still found. One character in, one character out.
 */
function foldTurkish(text: string): string {
  let out = '';
  for (const char of text) {
    const folded = char === 'İ' || char === 'I' || char === 'ı' ? 'i' : char.toLowerCase();
    out += folded.length === char.length ? folded : char;
  }
  return out;
}

/** Whole-word Turkish pattern, written in normal spelling and folded like the text. */
function trWords(...alternatives: string[]): RegExp {
  return words(...alternatives.map((entry) => entry.replaceAll('ı', 'i')));
}

// Case, plural and possessive endings of a noun (folded). Derivations such as
// "-lik" ("üyelik", membership) or "-lama" are different words and stay out.
const TR_NOUN_SUFFIX =
  "(?:['’]?(?:l[ae]r)?(?:s?[iuü]n[ae]|s?[iuü]nd[ae](?:n|ki)?|s?[iuü]n[iuü]n?|n[iuü]n|[iuü]n|y?[iuü]|s[iuü]|n?[ae]|y[ae]|[dt][ae](?:n|ki)?|y?l[ae]|[iuü]m[iuü]z)?)";

const TR_ACTOR_NOUNS =
  '(?:kullanici|kişi|kimse|herkes|rol|aktör|hesap|üye|personel|çalişan|yönetici|admin|müdür|müşteri|ziyaretçi|misafir|operatör|editör|sahib|sahip|yetkili|ekip)';

const TR_REFUSED =
  '(?:reddedil\\p{L}*|reddolun\\p{L}*|yasak\\p{L}*|engellen\\p{L}*|izin\\s+veril?me[zdy]\\p{L}*|izni?\\s+yok\\p{L}*|yetkisi\\s+yok\\p{L}*|\\p{L}{2,}[ae]m[ae]z(?:l[ae]r)?)';

const TR_NUMBER_WORDS = '(?:\\d[\\d.,]*|bir|iki|üç|dört|beş|alti|yedi|sekiz|dokuz|on|yirmi|otuz|kirk|elli|altmiş|yüz|bin)';

const TR_MONTHS: ReadonlyArray<readonly [string, string]> = [
  ['ocak', 'January'],
  ['şubat', 'February'],
  ['mart', 'March'],
  ['nisan', 'April'],
  ['mayıs', 'May'],
  ['haziran', 'June'],
  ['temmuz', 'July'],
  ['ağustos', 'August'],
  ['eylül', 'September'],
  ['ekim', 'October'],
  ['kasım', 'November'],
  ['aralık', 'December'],
];

/** "5.000,50 TL" -> "5,000.50 TRY", "31 Aralık 2026" -> "31 December 2026". */
function normalizeTurkishValues(text: string): string {
  let out = text.replace(
    /(?<![\d.,])(?:(\d{1,3}(?:\.\d{3})+)(?:,(\d+))?|(\d+),(\d+))(?![\d.,]*\d)/gu,
    (_match, grouped: string | undefined, groupedFraction: string | undefined, plain: string | undefined, plainFraction: string | undefined) =>
      grouped !== undefined
        ? `${grouped.replaceAll('.', ',')}${groupedFraction === undefined ? '' : `.${groupedFraction}`}`
        : `${plain}.${plainFraction}`,
  );
  out = out.replace(/(?<=\d\s?)(?:TL|[Ll]ira)(?:['’]?\p{L}*)/gu, ' TRY').replace(/(?<=\d)\s+TRY/gu, ' TRY');
  out = out.replace(/(?<=\d\s?)[Kk]uruş\p{L}*/gu, ' cents');
  for (const [turkish, english] of TR_MONTHS) {
    out = out.replace(new RegExp(`(?<=\\d\\s+)${turkish}(?=\\s+\\d{4})`, 'giu'), english);
    out = out.replace(new RegExp(`(?<=\\d\\s+)${turkish.toLocaleUpperCase('tr')}(?=\\s+\\d{4})`, 'gu'), english);
  }
  return out;
}

/** Words between the actors of one list, or between an actor and its role ("yönetici yetkisine sahip"). */
const TR_LIST = /^(?:ve|veya|veyahut|ya|da|de|ile|olan|yetki\p{L}*)$/u;
/** Words that start another clause without punctuation. */
const TR_CONTRAST = /^(?:ama|ancak|fakat|lakin|oysa)$/u;
/** A word with one of these behind it is not the subject ("müşteriler için"). */
const TR_POSTPOSITION =
  /^(?:için|ile|hakkinda|adina|arasinda|arasindan|içinde|içinden|gibi|kadar|üzerinde|üzerinden|göre|değil|dişinda|dişindaki|haricinde|haricindeki|hariç)$/u;
/** "Apart from them": the actors the text named before. */
const TR_ANAPHORA =
  /^(?:bunlarin|bunun|onlarin|onun|bunlardan|bundan|onlardan|ondan|kendisinin|kendisinden|kendilerinin|kendilerinden)$/u;
const TR_PLURAL = /^l[ae]r$/u;
const TR_ABILITY_VERB = /(?:[ae]bilir|[ae]m[ae]z)(?:l[ae]r)?$/u;
/** "Silinebilir", can be deleted: the noun before it is what the action is done to. The "il" of "-ebilir" is no passive. */
const TR_PASSIVE_VERB =
  /[aeiuüoö]\p{L}*(?:(?<![ae]b)[iuü][ln]|(?<!kul)l[ae]n)(?:[ae]bilir|[ae]?m[ae]z|[iuü]r|m[ae]li(?:dir)?)(?:l[ae]r)?$/u;

/** The actors of a phrase; in "yönetici yetkisine sahip" (having it) "sahip" is no owner. */
function turkishActors(words: readonly ClauseWord[], phrase: readonly ClauseWord[]): ClauseWord[] {
  return phrase.filter((word) => word.text !== 'sahip' || !/n[ae]$/u.test(words[words.indexOf(word) - 1]?.text ?? ''));
}

/**
 * Turkish "sadece" and "yalnızca" limit what follows them. "Yöneticiler sadece
 * faturaları silebilir" has its subject before the word, so it limits what
 * admins do; "faturaları sadece yöneticiler silebilir" limits who acts.
 */
function readTurkishOnly(words: readonly ClauseWord[], from: number, to: number): LimitTarget {
  const segmentStart = (end: number): number => {
    let start = end;
    while (start > 0 && !(start < end && words[start].setOff) && !TR_CONTRAST.test(words[start - 1].text)) start -= 1;
    return start;
  };
  let lead = words[from].setOff ? [] : words.slice(segmentStart(from), from);
  if (words[from].setOff) {
    // "Yöneticiler, sadece …": a comma may stand between the subject and the rest.
    const before = words.slice(segmentStart(from), from);
    if (before.every((word) => isActorWord(word) || TR_LIST.test(word.text))) lead = before;
  }
  const hasSubject = lead.some(
    (word, index) =>
      isActorWord(word) &&
      (TR_PLURAL.test(word.ending) || (word.ending === '' && index === lead.length - 1)) &&
      !TR_POSTPOSITION.test(lead[index + 1]?.text ?? ''),
  );

  const next = words.slice(to, to + 7);
  let object = false;
  for (const [index, word] of next.entries()) {
    if (TR_CONTRAST.test(word.text)) break;
    if (word.state) return { kind: 'state' };
    if (!isActorWord(word)) {
      // "Sadece faturaları yöneticiler …": the plural noun is what it limits.
      if (/l[ae]r(?:[iuü]n?[iuü]?)?$/u.test(word.text)) object = true;
      continue;
    }
    if (object || index > 3) continue;
    const phrase = actorPhrase(words.slice(to + index), TR_LIST);
    const head = phrase[phrase.length - 1];
    const tail = words.slice(words.indexOf(head) + 1);
    const cut = tail.findIndex((entry) => entry.setOff || TR_CONTRAST.test(entry.text));
    const rest = cut < 0 ? tail : tail.slice(0, cut);
    const follower = rest[0]?.text ?? '';
    const byActor = follower === 'tarafindan';
    if (follower === 'değil') return { kind: 'action' };
    if (hasSubject) {
      const isSubject = byActor || (TR_PLURAL.test(head.ending) && !TR_POSTPOSITION.test(follower));
      return isSubject ? { kind: 'actor', words: turkishActors(words, phrase) } : { kind: 'action' };
    }
    // "Sadece müşteri faturaları silinebilir" and "sadece kullanıcıları
    // silebilir" are about what is deleted, not about who deletes it.
    const isObject =
      (!byActor && /^(?:l[ae]r)?$/u.test(head.ending) && TR_PASSIVE_VERB.test(rest.at(-1)?.text ?? '')) ||
      (index === 0 && phrase.length === 1 && /^l[ae]ri$/u.test(head.ending));
    return isObject ? { kind: 'unknown' } : { kind: 'actor', words: turkishActors(words, phrase) };
  }
  if (hasSubject) return { kind: 'action' };
  // "Faturaları sadece silebilir": it limits the verb itself.
  if (next.length === 1 && TR_ABILITY_VERB.test(next[0].text)) return { kind: 'action' };
  return { kind: 'unknown' };
}

/** "Yöneticiler dışında hiç kimse": the actors stand right before the phrase. */
function readTurkishExclusion(words: readonly ClauseWord[], from: number): LimitTarget {
  if (from > 0 && TR_ANAPHORA.test(words[from - 1].text)) return { kind: 'actor', words: [] };
  const phrase = actorPhrase(words.slice(0, from).reverse(), TR_LIST);
  return phrase.length > 0 ? { kind: 'actor', words: turkishActors(words, phrase) } : { kind: 'unknown' };
}

/** The verb or noun stem of a Turkish design word: "gönderildi" and "göndermek" give "gönder". */
function turkishStem(word: string): string {
  for (const ending of [/(?:me|ma)k$/u, /(?:[iuü]?l|[iuü]?n)?(?:[dt][iuü]|m[iuü]ş)$/u, /(?:m[ae]|[iuü]m|[iuü]ş)$/u]) {
    const stem = word.replace(ending, '');
    if (stem !== word && stem.length >= 3) return stem;
  }
  return word;
}

const TR_SOFTENING: Readonly<Record<string, string>> = { k: '[kğg]', p: '[pb]', ç: '[çc]', t: '[td]' };

/** The last consonant of a Turkish word may soften before an ending ("taslak", "taslağı"). */
function softenLast(word: string): string {
  const last = word.at(-1) ?? '';
  const softened = Object.prototype.hasOwnProperty.call(TR_SOFTENING, last) ? TR_SOFTENING[last] : undefined;
  return softened ? `${word.slice(0, -1)}${softened}` : word;
}

// Endings that inflect a word without making another one of it. "Açıklama"
// (explanation), "taslaklık" and "satıcı" are derivations of "açık", "taslak"
// and "sat", so "-la", "-lık" and "-cı" are not here.
const TR_COPULA = '(?:[dt][iuü]r(?:l[ae]r)?|(?:(?<=[aeiuü])y|(?<![aeiuü]))(?:[dt][iuü]|m[iuü]ş|s[ae]|ken))?';
const TR_TENSES = [
  '',
  '[aeiuü]?r',
  'z',
  '[iuü]yor',
  '[dt][iuü]',
  'm[iuü]ş',
  'y?[ae]c[ae][kğ]',
  'm[ae]l[iuü]',
  's[ae]',
  's[iuü]n',
  'm[ae]kt[ae]',
  'y?[ae]n',
  '[dt][iuü][kğ]',
  'y?[iuü]p',
  'y?[iuü]nc[ae]',
  'y?[ae]r[ae]k',
  'd[ae]n',
  'm[ae]k?',
  'y?[iuü][mş]',
];
const TR_VERB_ENDING = [
  // Passive and reflexive: "-n" after a vowel, "-il" or "-in" after a consonant.
  '(?:(?<=[aeiuüoö])n(?:[iuü]l)?|(?<![aeiuüoö])[iuü][ln](?:[iuü][ln])?)?',
  // Negation, inability and ability.
  '(?:y?[ae]m[ae]|m[ae])?(?:y?[ae]bil)?',
  `(?:${TR_TENSES.join('|')})`,
].join('');

/** The text word is the design word with noun endings, or its verb stem with verb endings. */
function isTurkishForm(textWord: string, designWord: string): boolean {
  if (textWord === designWord) return true;
  const isForm = (stem: string, endings: string): boolean =>
    new RegExp(`^${stem}${endings}${TR_NOUN_SUFFIX}${TR_COPULA}$`, 'u').test(textWord);
  if (designWord.length >= 3 && isForm(softenLast(escapeRegExp(designWord)), '')) return true;
  const stem = turkishStem(designWord);
  if (stem.length < 3) return false;
  if (isForm(softenLast(escapeRegExp(stem)), TR_VERB_ENDING)) return true;
  // The last vowel narrows before "-yor": "onayla", "onaylıyor".
  return /[ae]$/u.test(stem) && isForm(escapeRegExp(stem.slice(0, -1)), '[iuü]yor');
}

const TR: LanguageCuePack = {
  id: 'tr',
  fold: foldTurkish,
  boundary: new RegExp(
    [
      '\\p{Sc}',
      '%',
      '<=|>=|≥|≤|>|<',
      '\\b\\d{4}-\\d{2}-\\d{2}\\b',
      '\\b\\d+\\s*(?:-|–)\\s*\\d+\\b',
      ...[
        'yüzde',
        '(?:tl|lira|kuruş)(?:[\'’]?\\p{L}*)',
        'en\\s+(?:fazla|az|çok|geç|erken)',
        '(?:maksimum|minimum|azami|asgari|maks|min|max)',
        '(?:üstü|alti)n(?:da|dan|daki|a)',
        '(?:ve|veya|ya\\s+da)\\s+(?:üstü|üzeri|alti)',
        '\\d[\\d.,]*\\s*(?:\\p{L}+\\s*)?(?:[\'’]\\p{L}+\\s*)?üzeri(?:nde|ndeki|ne)?',
        'aş(?:an|ar|arsa|amaz|mamali\\p{L}*|abilir|ilamaz|ildiğinda|iyorsa|masi|tiğinda)',
        '\\p{L}*[\'’]?[dt][ae]n\\s+(?:fazla|az|çok|büyük|küçük|uzun|kisa)',
        'arasi(?:nda|ndaki)?',
        '\\d[\\d.,]*\\s*(?:\\p{L}+\\s*)?(?:[\'’]?\\p{L}+\\s+)?(?:kadar|içinde)',
        'sinir(?:i|ini|lari|li|lidir)?',
        'limit\\p{L}*',
        `${TR_NUMBER_WORDS}\\s+(?:saniye|dakika|saat|gün|hafta|ay|yil|karakter|adet|hane)\\p{L}*`,
        'karakter\\p{L}*',
      ].map((entry) => `${START}(?:${entry.replaceAll('ı', 'i')})${END}`),
    ].join('|'),
    'iu',
  ),
  stateTransition: [
    // "durum" is a status, but "bu durumda" is "in this case" and
    // "… olması durumunda" is "in the event of …".
    new RegExp(
      `(?<!(?:bu|o|şu|her|aksi|hiçbir|bazi|böyle\\s+bir|m[ae]s[iuü])\\s+)${START}(?:durum|statü)${TR_NOUN_SUFFIX}${END}`,
      'iu',
    ),
    trWords('geçiş\\p{L}*'),
  ],
  rbac: [
    trWords('yetki(?:si|li|siz|ye|sine|ler|leri|lendirme\\p{L}*)?', `yönetici${TR_NOUN_SUFFIX}`),
    trWords(`(?:yalnız(?:ca)?|sadece)\\s+(?:\\p{L}+\\s+){0,2}${TR_ACTOR_NOUNS}${TR_NOUN_SUFFIX}`),
  ],
  profileWords: { inflectedStates: true, actorAliases: true },
  advisory: {
    equivalence: [trWords('(?:türlerinden|değerlerinden|seçeneklerinden|formatlarından)\\s+bir\\p{L}*', 'geçerli\\s+bir', 'desteklenen\\s+\\p{L}+')],
    decision_table: [trWords('eğer[^.;]*(?:ve|veya|ya\\s+da|aksi\\s+halde|aksi\\s+takdirde)', 'hem[^.;]*hem', 'göre\\s+değişir', 'aksi\\s+(?:halde|takdirde)')],
  },
  closure: {
    phrases: [
      {
        closes: ['actors'],
        strength: 'exclusive',
        pattern: trWords(
          // "Yöneticilerden başka hiç kimse" names who is let through; see `limits`.
          `(?<![dt][ae]n\\s+)başka\\s+(?:(?:hiç\\s*)?kimse\\p{L}*|hiçbir\\s+${TR_ACTOR_NOUNS}${TR_NOUN_SUFFIX})`,
          `diğer\\s+(?:tüm\\s+|bütün\\s+)?(?:\\p{L}+\\s+)?${TR_ACTOR_NOUNS}${TR_NOUN_SUFFIX}[^.;]*${TR_REFUSED}`,
          `diğerleri\\p{L}*[^.;]*${TR_REFUSED}`,
        ),
      },
      {
        closes: ['transitions'],
        strength: 'exclusive',
        pattern: trWords(
          'başka\\s+hiçbir\\s+(?:\\p{L}+\\s+)?(?:şey|olay|işlem|eylem|geçiş|durum|değişiklik|adım)\\p{L}*',
          `diğer\\s+(?:tüm\\s+|bütün\\s+)?(?:\\p{L}+\\s+)?(?:olay|işlem|eylem|geçiş|durum)\\p{L}*[^.;]*${TR_REFUSED}`,
        ),
      },
      {
        // "başka hiçbir …" with a noun neither list names: the rule has to quote it.
        closes: ['actors', 'transitions'],
        strength: 'denial',
        pattern: trWords(
          `başka\\s+hiçbir\\s+(?!(?:\\p{L}+\\s+)?(?:şey|olay|işlem|eylem|geçiş|durum|değişiklik|adım|${TR_ACTOR_NOUNS}))\\p{L}+`,
        ),
      },
      {
        closes: ['actors', 'transitions'],
        strength: 'denial',
        pattern: trWords(TR_REFUSED, 'asla'),
      },
    ],
    limits: [
      {
        closes: ['actors', 'transitions'],
        pattern: /(?<![\p{L}\p{N}_-])(?:yalnizca|yalniz|sadece)(?![\p{L}\p{N}_-])/iu,
        read: readTurkishOnly,
      },
      {
        closes: ['actors'],
        pattern: trWords(
          `(?:dışında|dışındaki|haricinde|haricindeki|hariç(?:\\s+olmak\\s+üzere)?)\\s+(?:(?:hiç\\s*)?kimse\\p{L}*|(?:(?:hiçbir|tüm|bütün|diğer)\\s+){0,2}${TR_ACTOR_NOUNS}${TR_NOUN_SUFFIX}[^.;]*${TR_REFUSED})`,
          `(?:dışındakiler|haricindekiler)\\p{L}*[^.;]*${TR_REFUSED}`,
          `(?<=[dt][ae]n\\s+)başka\\s+(?:(?:hiç\\s*)?kimse\\p{L}*|hiçbir\\s+${TR_ACTOR_NOUNS}${TR_NOUN_SUFFIX})`,
        ),
        read: readTurkishExclusion,
      },
    ],
    matrixDenial: /^(?:hayir|yok|yasak|reddedilir|✗|✘|❌)(?![\p{L}\p{N}_])/iu,
    matrixAllowance: /^(?:evet|var|serbest|izinli|✓|✔|✅)$/iu,
  },
  vague: {
    verbs: [
      trWords(
        // "yönetici" is a person, "yönetim" and "yönetmelik" are nouns.
        'yönet(?!ici|im|men|melik|meliğ)\\p{L}*',
        'işle(?:n)?(?:y?ebil|(?:y?[ae]c[ae][kğ])|m[ae]li|mekte|iyor)\\p{L}*',
        'işlenir(?:ler)?',
        'işler(?=\\s*(?:[.,;!]|$)|\\s+ve(?![\\p{L}]))',
        'işle',
        'destekle(?!n[ae]n|yici|me(?:si)?(?![\\p{L}]))\\p{L}*',
        'ele\\s+al(?:ir|abil|in|m[ae]li|iyor|acak)\\p{L}*',
        'idare\\s+ed\\p{L}*',
        'sürdürür(?:ler)?',
        'sürdür(?:ebil|ül|meli)\\p{L}*',
      ),
    ],
    qualifiers: [
      trWords(
        'hızlı(?:ca)?',
        'hızla',
        'çabuk(?:ça)?',
        'en\\s+kısa\\s+sürede',
        'mümkün\\s+olan\\s+en\\s+kısa\\s+\\p{L}+',
        'güvenli(?:ce)?',
        'güvenle',
        'kullanıcı\\s+dostu(?:dur)?',
        'kolay(?:ca|lıkla)?',
        'uygun\\s+(?:şekilde|biçimde|olarak)',
        'düzgün(?:ce)?',
        'sorunsuz(?:ca)?',
        'verimli',
        'sezgisel',
        'makul',
      ),
    ],
    // Only a whole unit word takes endings ("5 saniyede", "3 saniyelik"): with
    // endings on the short forms, the "s" of "5 sistem" would read as seconds.
    measure: new RegExp(
      `\\d[\\d.,]*\\s*(?:(?:ms|sn?|dk|kb|mb|%)|(?:milisaniye|saniye|dakika|saat|adim|tiklama|bit)(?:l[iuü]k)?${TR_NOUN_SUFFIX})${END}`,
      'iu',
    ),
  },
  clauseJoiners: trWords('ve', 'veya', 'ama', 'ancak', 'fakat', 'oysa'),
  contrast: new RegExp(`${trWords('ama', 'ancak', 'fakat', 'lakin', 'oysa').source}|(?<=[ae]bilir(?:l[ae]r)?),`, 'iu'),
  actorNouns: TR_ACTOR_NOUNS,
  anyActor: /^(?:kullanici|kişi|kimse|herkes|rol|aktör|hesa[pb])/u,
  actorAliases: {
    admin: ['yönetici', 'sistem yöneticisi'],
    administrator: ['yönetici', 'sistem yöneticisi'],
    manager: ['yönetici', 'müdür'],
    anonymous: ['anonim', 'ziyaretçi', 'misafir', 'oturum açmamış', 'giriş yapmamış', 'kimliği doğrulanmamış'],
    guest: ['misafir', 'ziyaretçi'],
    visitor: ['ziyaretçi'],
    user: ['kullanıcı'],
    member: ['üye'],
    customer: ['müşteri'],
    client: ['müşteri'],
    employee: ['çalışan', 'personel'],
    staff: ['personel', 'çalışan'],
    viewer: ['görüntüleyici', 'izleyici'],
    editor: ['editör', 'düzenleyici'],
    owner: ['sahip', 'sahib'],
    approver: ['onaylayan', 'onaylayıcı', 'onaycı'],
    auditor: ['denetçi'],
    finance: ['finans', 'muhasebe'],
    accountant: ['muhasebeci'],
    supplier: ['tedarikçi'],
    seller: ['satıcı'],
    buyer: ['alıcı'],
    support: ['destek ekibi', 'destek personeli'],
    operator: ['operatör'],
    student: ['öğrenci'],
    teacher: ['öğretmen'],
    doctor: ['doktor'],
    patient: ['hasta'],
  },
  nounSuffix: TR_NOUN_SUFFIX,
  nounStem: softenLast,
  sameWord: isTurkishForm,
  normalizeValues: normalizeTurkishValues,
};

const PACKS: Readonly<Record<LanguagePackId, LanguageCuePack>> = { en: EN, tr: TR };

export function isLanguagePackId(value: unknown): value is LanguagePackId {
  return typeof value === 'string' && (LANGUAGE_PACK_IDS as readonly string[]).includes(value);
}

/** The languages a profile chose, or English when it says nothing. */
export function profileLanguages(profile?: TargetProfile): readonly LanguagePackId[] {
  const chosen = profile?.test_design?.languages;
  return chosen && chosen.length > 0 ? chosen : DEFAULT_LANGUAGES;
}

export function cuePack(id: LanguagePackId): LanguageCuePack {
  return PACKS[id];
}

/** The cue packs the checks use for this profile. */
export function activeCuePacks(profile?: TargetProfile): LanguageCuePack[] {
  return profileLanguages(profile).map(cuePack);
}

// ------------------------------------------------------- shared text helpers

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Composed Unicode, so "ü" typed as two characters still matches. */
export function normalizeSourceText(text: string): string {
  return text.normalize('NFC');
}

function nameWords(name: string): string[] {
  return name.trim().split(/[_\s-]+/).filter(Boolean);
}

/**
 * The text as the active languages compare it: composed, folded, in lower case
 * and with single spaces, so "YALNIZCA YÖNETİCİLER" and "Yalnızca yöneticiler"
 * are the same words.
 */
export function comparableText(text: string, packs: readonly LanguageCuePack[]): string {
  return packs
    .reduce((folded, pack) => pack.fold(folded), normalizeSourceText(text))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** The text holds the phrase as whole words: "commonly" does not hold "only". */
export function textHoldsPhrase(text: string, phrase: string, packs: readonly LanguageCuePack[]): boolean {
  const wanted = comparableText(phrase, packs);
  if (wanted === '') return false;
  const letter = new RegExp(`[${LETTER}]`, 'u');
  const before = letter.test(wanted[0]) ? START : '';
  const after = letter.test(wanted[wanted.length - 1]) ? END : '';
  return new RegExp(`${before}${escapeRegExp(wanted)}${after}`, 'u').test(comparableText(text, packs));
}

type NameMatch = { at: number; length: number; ending: string };

/**
 * Where the name (an actor, role or state word) stands in the text as whole
 * words. `_`, `-` and a space are the same separator, and the last word may
 * carry the language's noun endings.
 */
function nameMatches(text: string, name: string, pack: LanguageCuePack, opts: { inflected?: boolean } = {}): NameMatch[] {
  const parts = nameWords(pack.fold(normalizeSourceText(name)));
  if (parts.length === 0) return [];
  const inflected = opts.inflected !== false;
  const source = parts
    .map((part, index) => {
      const escaped = escapeRegExp(part);
      return inflected && index === parts.length - 1 ? pack.nounStem(escaped) : escaped;
    })
    .join('[\\s_-]+');
  const re = new RegExp(`${START}${source}(${inflected ? pack.nounSuffix : ''})${END}`, 'giu');
  return [...pack.fold(normalizeSourceText(text)).matchAll(re)].map((match) => ({
    at: match.index,
    length: match[0].length,
    ending: match[1].toLowerCase(),
  }));
}

export function textNames(text: string, name: string, pack: LanguageCuePack, opts: { inflected?: boolean } = {}): boolean {
  return nameMatches(text, name, pack, opts).length > 0;
}

/** The words of a clause, marked with the actors, people and states they name. */
export function clauseWords(
  clause: string,
  names: { actors: ReadonlyArray<{ actor: string; names: readonly string[] }>; states: readonly string[] },
  pack: LanguageCuePack,
): ClauseWord[] {
  // Character by character: a capital "İ" grows in lower case and would move the offsets.
  const folded = Array.from(pack.fold(clause), (char) => {
    const lower = char.toLowerCase();
    return lower.length === char.length ? lower : char;
  }).join('');
  let previousEnd = 0;
  // "Signed-in" is one word; "non-admins" is "non" and the actor.
  const words = [...folded.matchAll(/non(?=-)|[\p{L}\p{N}_'’][\p{L}\p{N}_'’-]*/gu)].map((match): ClauseWord => {
    const setOff = /[,:()]/u.test(folded.slice(previousEnd, match.index));
    previousEnd = match.index + match[0].length;
    return { at: match.index, text: match[0], actors: [], person: false, ending: '', state: false, setOff };
  });
  const mark = (match: NameMatch, apply: (word: ClauseWord) => void): void => {
    const end = match.at + match.length;
    for (const word of words) {
      if (word.at < match.at || word.at + word.text.length > end) continue;
      apply(word);
      if (word.at + word.text.length === end && match.ending !== '') word.ending = match.ending;
    }
  };
  for (const { actor, names: written } of names.actors) {
    for (const name of written) {
      for (const match of nameMatches(clause, name, pack)) {
        mark(match, (word) => {
          if (!word.actors.includes(actor)) word.actors.push(actor);
        });
      }
    }
  }
  for (const match of folded.matchAll(new RegExp(`${START}${pack.actorNouns}(${pack.nounSuffix})${END}`, 'giu'))) {
    mark({ at: match.index, length: match[0].length, ending: match[1] }, (word) => {
      word.person = true;
    });
  }
  for (const state of names.states) {
    const offsets = new Set(nameMatches(clause, state, pack).map((match) => match.at));
    for (const word of words) if (offsets.has(word.at)) word.state = true;
  }
  return words;
}

/** Every way a profile actor may be written: its key, its role and the packs' names for both. */
export function actorNames(actor: string, profile: TargetProfile | undefined, packs: readonly LanguageCuePack[]): string[] {
  const actors = profile?.actors;
  const role =
    actors && Object.prototype.hasOwnProperty.call(actors, actor) && typeof actors[actor]?.role === 'string'
      ? actors[actor].role
      : undefined;
  const names = new Set([actor, ...(role && role.trim() !== '' ? [role] : [])]);
  for (const base of [...names]) {
    const key = base.trim().toLowerCase();
    for (const pack of packs) {
      if (!Object.prototype.hasOwnProperty.call(pack.actorAliases, key)) continue;
      for (const alias of pack.actorAliases[key]) names.add(alias);
    }
  }
  return [...names];
}

/** The text names the actor in one of the active languages. */
export function textNamesActor(
  text: string,
  actor: string,
  profile: TargetProfile | undefined,
  packs: readonly LanguageCuePack[],
): boolean {
  const names = actorNames(actor, profile, packs);
  return packs.some((pack) => names.some((name) => textNames(text, name, pack)));
}

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

function textTokens(text: string, pack: LanguageCuePack): string[] {
  const folded = pack.fold(normalizeSourceText(text)).toLowerCase();
  return folded.match(TOKEN_RE) ?? [];
}

/**
 * Where the text states a design term (a state or an event), as the word
 * positions of each match. Each word may be inflected ("sent" grounds `send`).
 * A state's words must follow one another; an event's words keep their order
 * but may have words between them ("Mark an approved expense as reimbursed"
 * grounds `mark_reimbursed`).
 */
export function termMatches(text: string, term: string, pack: LanguageCuePack, opts: { contiguous: boolean }): number[][] {
  const wanted = textTokens(term.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'), pack);
  const given = textTokens(text, pack);
  if (wanted.length === 0) return [];
  const matches: number[][] = [];
  for (let start = 0; start < given.length; start += 1) {
    if (!pack.sameWord(given[start], wanted[0])) continue;
    const positions = [start];
    for (let at = start + 1; at < given.length && positions.length < wanted.length; at += 1) {
      if (pack.sameWord(given[at], wanted[positions.length])) positions.push(at);
      else if (opts.contiguous) break;
    }
    if (positions.length === wanted.length) matches.push(positions);
  }
  return matches;
}

export function textStatesTerm(
  text: string,
  term: string,
  packs: readonly LanguageCuePack[],
  opts: { contiguous: boolean },
): boolean {
  return packs.some((pack) => termMatches(text, term, pack, opts).length > 0);
}

/** Every word of the term stands somewhere in the text, in any order and form. */
export function textHasWords(text: string, term: string, packs: readonly LanguageCuePack[]): boolean {
  return packs.some((pack) => {
    const wanted = textTokens(term.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'), pack);
    const given = textTokens(text, pack);
    return wanted.length > 0 && wanted.every((word) => given.some((entry) => pack.sameWord(entry, word)));
  });
}
