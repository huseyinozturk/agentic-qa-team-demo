// What a test of this runner can do, and when an author may say that something is
// missing (docs/adr/stage5-95pct-visibility-and-stage7-sharding.md, EXP-P4-01 and EXP-P4-03).
//
// An author that leaves a case out costs its check. Some of the needs they name are
// none: a second user when two are declared, a phone, a download. The prompt says what
// the runner can do, and a claim against it is asked about once more. Nobody can prove
// such a claim wrong, so in the last attempt it stands, with a mark for whoever reads the
// report. A need that no browser and no request can meet, such as the clock of the
// server, is accepted at once.
import type { TargetProfile } from '../../profile.ts';
import { readJsonFile } from '../safe-fs.ts';
import { byteLength, byText, isPlainObject, safeLine } from './shared.ts';

/** Room for the scope of the actors in the prompt of an author, in UTF-8 bytes. */
export const MAX_ACTOR_SCOPE_BYTES = 300;
/** Room for the list of capabilities, in UTF-8 bytes. */
export const MAX_CAPABILITY_BYTES = 400;

/** What the workspace says about its own target. */
export type DeclaredCapabilities = { surfaces: string[]; actors: string[] };

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ENV_CAPABILITIES = 'inputs/env-capabilities.json';

/** The surfaces and actors that a real project lists for its agents. Null for a workspace of another kind, whose file has other fields. */
export function declaredCapabilities(workspaceDir: string): DeclaredCapabilities | null {
  let value: unknown;
  try {
    value = readJsonFile<unknown>(workspaceDir, ENV_CAPABILITIES);
  } catch {
    // A file that nobody can read lists nothing. It is a hint for a prompt and decides no result.
    return null;
  }
  if (!isPlainObject(value)) return null;
  const namesOf = (list: unknown): string[] | null => (Array.isArray(list) && list.every((name) => typeof name === 'string' && NAME_RE.test(name)) ? [...new Set(list as string[])].sort(byText) : null);
  const [surfaces, actors] = [namesOf(value.enabled_surfaces), namesOf(value.actors)];
  return surfaces === null || actors === null ? null : { surfaces, actors };
}

/** The declared actors that a test can sign in. The runner gives it the credentials of no other one. */
export const usableActors = (profile: TargetProfile): string[] =>
  Object.keys(profile.actors ?? {}).filter((name) => Boolean(profile.actors[name]?.user_env && profile.actors[name]?.secret_env)).sort(byText);

/** As many entries as fit behind `head`, and how many are left out. Null when not even one fits. */
function fitted(head: string, entries: readonly string[], tail: string, maxBytes: number, separator: string): string | null {
  for (let count = entries.length; count > 0; count -= 1) {
    const left = entries.length - count;
    const text = `${head}${entries.slice(0, count).join(separator)}${left === 0 ? '' : `${separator}${left} more`}${tail}`;
    if (byteLength(text) <= maxBytes) return text;
  }
  return null;
}

/** Who the declared actors are, in one line: the role of each and where the customer says it belongs. Null when no actor has either. */
export function actorScopeLine(profile: TargetProfile): string | null {
  const entries = Object.keys(profile.actors ?? {}).sort(byText).flatMap((name) => {
    const { role, attributes = {} } = profile.actors[name];
    const parts = [...(role === undefined ? [] : [safeLine(role, 60)]), ...Object.keys(attributes).sort(byText).map((key) => `${key}=${attributes[key]}`)];
    return parts.length === 0 ? [] : [`${name} → ${parts.join(', ')}`];
  });
  return fitted('- Actors, their role and scope: ', entries, '.', MAX_ACTOR_SCOPE_BYTES, '; ');
}

/** What every test of this runner can do, for any target, and what this target declares. */
export function capabilityLine(profile: TargetProfile, declared: DeclaredCapabilities | null): string {
  const table = [
    ...(usableActors(profile).length >= 2 ? ['several browser contexts, one per declared actor'] : []),
    'mobile emulation and viewport', 'downloads', 'file upload', 'the browser clock (`page.clock`)', 'keyboard and focus', 'arithmetic from stated values', 'a change as read before, act, read after',
  ];
  const core = `- A test here can do all of this, so none of it is a missing_need: ${table.join('; ')}.`;
  if (declared === null) return core;
  const { surfaces, actors } = declared;
  const head = `${core}${surfaces.length === 0 ? '' : ` Surfaces: ${surfaces.join(', ')}.`}`;
  return fitted(`${head} Actors: `, actors, '.', MAX_CAPABILITY_BYTES, ', ') ?? (byteLength(head) <= MAX_CAPABILITY_BYTES ? head : core);
}

/** The lines of an author prompt that say what its test can use. The plan counts them (`packetPromptOverheadTokens`). */
export const groundingLines = (profile: TargetProfile, declared: DeclaredCapabilities | null): string[] =>
  [actorScopeLine(profile), capabilityLine(profile, declared)].filter((line) => line !== null);

// ---------------------------------------------------------------- a need that an author names

/**
 * Needs that no browser and no request of a test can meet: the clock, the process and
 * the failures of the server, a message that arrives somewhere else, a real device. One
 * of them is enough, whatever else the sentence says.
 */
const GENUINE_NEEDS: readonly RegExp[] = [
  /\b(?:server|back-?end|system|database)(?:[- ]?side|'s)?\s+(?:clock|time|date)\b/i,
  /\btime[- ]travel/i,
  /\b(?:advance|change|control|freeze|move|set|shift)\w*\s+(?:the\s+)?(?:clock|time|date)\s+(?:of|on|in)\s+the\s+(?:server|back-?end|system|database)\b/i,
  /\b(?:restart|reboot|redeploy|shut(?:ting)?[- ]?down|crash|kill)\w*\b/i,
  /\b(?:fault|error|failure|latency)[- ]injection\b|\binject\w*\s+(?:an?\s+)?(?:\w+\s+)?(?:fault|error|failure|latency)/i,
  /\b(?:answer|forc|http|respon|return|simulat|status|trigger)\w*\b.*\b5\d\d\b|\b5\d\d\s+(?:answer|error|response|status)\b|\b5xx\b|\binternal server error\b/i,
  /\b(?:outage|unavailable|offline)\b.*\b(?:server|service|back-?end|provider|database)\b|\b(?:server|service|back-?end|provider|database)\b.*\b(?:outage|unavailable|offline)\b/i,
  /\b(?:mailbox(?:es)?|inbox(?:es)?|sms|text messages?|push notifications?|webhooks?)\b|\b(?:deliver|incoming|open|read|receiv)\w*\b.*\be-?mails?\b/i,
  /\b(?:third[- ]party|sandbox|payment (?:gateway|provider)|identity provider)\b/i,
  /\b(?:physical|real|actual)\s+(?:mobile\s+)?(?:device|phone|tablet|printer|scanner|camera)\b|\b(?:biometric|fingerprint|native app)\b/i,
];

/** Needs that the runner meets, each with what to do instead. `web` ones need a page. */
const STANDARD: ReadonlyArray<{ pattern: RegExp; web?: true; actors?: true; instead: string }> = [
  {
    pattern: /\b(?:(?:an)?other|second|third|multiple|two|several|different|additional|more than one)\s+(?:\w+\s+)?(?:users?|accounts?|actors?|sessions?|logins?|sign-?ins?|browser contexts?|browsers?)\b/i,
    actors: true, instead: 'sign in another declared actor, in a browser context or with a client of its own',
  },
  { pattern: /\b(?:mobile|viewport|screen (?:size|width)|responsive)\b/i, web: true, instead: 'set the viewport of the page' },
  { pattern: /\bdownload/i, instead: 'read what the download or the answer holds' },
  { pattern: /\bfile[- ]uploads?\b|\bupload(?:ing)?\s+(?:an?\s+)?(?:\w+\s+)?files?\b/i, instead: 'send a file that the test makes' },
  { pattern: /\bbrowser(?:'s)?\s+(?:clock|time|date)\b|\bclient[- ]side\s+(?:clock|time|date)\b/i, web: true, instead: 'use page.clock' },
  { pattern: /\bkeyboard\b|\bfocus (?:order|state|management)\b|\btab order\b/i, web: true, instead: 'use page.keyboard and toBeFocused' },
  { pattern: /\b(?:calculat|comput)\w*\b.*\b(?:amount|expected|sum|tax|total|value)s?\b/i, instead: 'calculate it from the values that the case states' },
  { pattern: /\b(?:initial|starting|baseline|previous)\s+(?:amount|balance|count|state|total|value)\b.*\b(?:unknown|not (?:known|given|stated))\b|\bunknown\s+(?:initial|starting|baseline)\b/i, instead: 'read the value before the action and again after it' },
];

/** Why a named need is none here, in words for the author; null when it may be one. */
export function contestedNeed(need: string, kind: 'api' | 'web', profile: TargetProfile): string | null {
  const text = need.replace(/\s+/g, ' ');
  if (GENUINE_NEEDS.some((pattern) => pattern.test(text))) return null;
  const actors = usableActors(profile);
  const found = STANDARD.find(({ pattern, web, actors: needsActors }) => pattern.test(text) && (!web || kind === 'web') && (!needsActors || actors.length >= 2));
  if (found === undefined) return null;
  const who = found.actors ? ` (declared: ${actors.slice(0, 8).map((name) => JSON.stringify(name)).join(', ')})` : '';
  return `${JSON.stringify(safeLine(need, 160))} is no missing capability: ${found.instead}${who}. Write the spec, or name what is missing beyond that`;
}
