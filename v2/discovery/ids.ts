// Discovery ids, and the rule that a discovery is never a requirement source
// (real, Phase 3 of docs/adr/startup-onboarding-roadmap.md).
//
// An observed route, form or operation gets an id made of what it is, never of
// what a page says: the same surface keeps its id, so a human decision stays
// with it, and an application cannot move a decision to something else.
//
// Pure and without imports from the rest of the package, so that the gates can
// recognize a discovery id without loading the crawler.
import crypto from 'node:crypto';

export const DISCOVERY_KINDS = ['route', 'form', 'api_operation', 'graphql_operation'] as const;
export type DiscoveryKind = (typeof DISCOVERY_KINDS)[number];

/** What the comparison with the documents says about an item (v2/discovery/diff.ts). */
export const DISCOVERY_CLASSES = ['in_docs_and_app', 'only_in_app', 'conflict'] as const;
export type DiscoveryClass = (typeof DISCOVERY_CLASSES)[number];

/** A discovery step that was refused or failed; the message is safe to show. */
export class DiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscoveryError';
  }
}

/** The id of one observed surface. `key` is its normalized route or operation, without any page text. */
export function discoveryId(kind: DiscoveryKind, key: string): string {
  return `DISC-${crypto.createHash('sha256').update(`${kind}\n${key}`).digest('hex').slice(0, 12)}`;
}

/** How an owner answer names the discovery it confirms (`origin_ref`). */
export function discoveryOriginRef(id: string): string {
  return `discovery:${id}`;
}

/**
 * A discovered item (`DISC-...`), a citation of the form `discovery:<anything>`,
 * or the ledger. The word alone is ordinary prose, and a tracker may have a
 * project called DISC, so `DISC-123` stays an ordinary ticket key.
 */
const DISCOVERY_RE = /(?<![A-Za-z0-9])(?:DISC-?[0-9a-f]{12}(?![A-Za-z0-9])|discovery(?:\s*:|[-_\s]*ledger))/i;
const SOFT_HYPHEN_RE = /\u{AD}/gu;

/** Other dashes, look-alikes of a dash and invisible characters must not make an id look like something else. */
function plain(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\p{Pd}\u{AD}\u{2212}\u{2D7}\u{2043}]/gu, '-')
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
}

/**
 * Whether a text names a discovery: what is observed is not required, so it can
 * never be a requirement source. A soft hyphen shows as a dash or not at all, so
 * the text is read both ways.
 */
export function namesDiscovery(text: string): boolean {
  return DISCOVERY_RE.test(plain(text)) || DISCOVERY_RE.test(plain(text.replace(SOFT_HYPHEN_RE, '')));
}

/** Every place in a value that names a discovery, as `path (text)`. */
export function discoveryCitations(value: unknown, where: string): string[] {
  if (typeof value === 'string') {
    return namesDiscovery(value) ? [`${where} (${JSON.stringify(value.length > 80 ? `${value.slice(0, 79)}…` : value)})`] : [];
  }
  if (Array.isArray(value)) return value.flatMap((item, index) => discoveryCitations(item, `${where}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => discoveryCitations(item, `${where}.${key}`));
}

/**
 * The same for the decomposed statements of an area. Only the `text` of a part
 * is left out: it repeats the document word for word, so the words are the
 * document's own. An old output may hold anything here, so nothing is assumed.
 */
export function decompositionCitations(statementParts: unknown): string[] {
  return (Array.isArray(statementParts) ? statementParts : []).flatMap((entry: unknown, index) => {
    const where = `statement_parts[${index}]`;
    const parts = (entry as { parts?: unknown } | null)?.parts;
    if (!Array.isArray(parts)) return discoveryCitations(entry, where);
    const unquoted = parts.map((part: unknown) =>
      part && typeof part === 'object' && !Array.isArray(part) ? Object.fromEntries(Object.entries(part).filter(([key]) => key !== 'text')) : part);
    return discoveryCitations({ ...(entry as object), parts: unquoted }, where);
  });
}
