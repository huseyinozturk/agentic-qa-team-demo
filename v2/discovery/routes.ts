// Which address the discovery crawler may open, and what counts as the same
// route (real, Phase 3 of docs/adr/startup-onboarding-roadmap.md).
//
// The jailed worker decides with these rules before a request leaves, and the
// host uses the same rules on what comes back. Pure and without imports: the
// worker can read only a few files inside its jail.
//
// The deny-list prefers to skip too much. A skipped page is reported and a
// person can open it; a page that was opened by mistake may have ended the
// session or deleted a record.

/** Limits of one crawl: the default and the highest accepted value. */
export const CRAWL_LIMITS = {
  maxRoutes: { default: 30, min: 1, max: 200 },
  maxDepth: { default: 3, min: 0, max: 10 },
  maxDurationMs: { default: 60_000, min: 1_000, max: 300_000 },
} as const;

export type CrawlLimits = { maxRoutes: number; maxDepth: number; maxDurationMs: number };

// ---------------------------------------------------------------- deny-list

/** Denied wherever they stand in a word: `logout`, `userLogoutNow`, `iptalet`. */
const DENIED_ANYWHERE = [
  'logout', 'logoff', 'signout', 'signoff', 'delete', 'remove', 'destroy', 'cancel', 'revoke', 'deactivate', 'unsubscribe',
  'checkout', 'purchase', 'transfer', 'closeaccount', 'passwordreset', 'factoryreset',
  'cikis', 'iptal', 'sifirla', 'satinal', 'kaldir',
];
/** Short words that other words contain (`preset`, `swipe`, `node`), so they are denied only at the start of a word. */
const DENIED_PREFIX = ['reset', 'purge', 'wipe', 'pay', 'ode', 'sil'];
const DENIED_SUFFIX = ['pay', 'sil'];
/** Two words in a row: `log-out`, `sign_out`, `close account`, `oturumu kapat`. */
const DENIED_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['log', 'out'], ['log', 'off'], ['sign', 'out'], ['sign', 'off'], ['close', 'account'], ['un', 'subscribe'], ['check', 'out'],
  ['end', 'session'], ['session', 'end'], ['oturumu', 'kapat'], ['hesabi', 'kapat'], ['hesabimi', 'kapat'], ['satin', 'al'],
];
/**
 * Whole words that name an action when they stand in an address
 * (`/orders/7/approve`, `/siparis/7/onayla`). A link text uses them for
 * harmless pages too ("How to send money"), so they count in addresses only.
 */
const DENIED_ACTIONS = new Set([
  'approve', 'archive', 'ban', 'block', 'clear', 'confirm', 'disable', 'disconnect', 'drop', 'empty', 'erase', 'exit', 'invalidate',
  'kill', 'publish', 'quit', 'refund', 'reject', 'resend', 'send', 'submit', 'suspend', 'terminate', 'trash', 'unlink', 'unpublish',
  'void', 'withdraw',
  'arsivle', 'bosalt', 'engelle', 'gonder', 'iade', 'kapat', 'onayla', 'reddet', 'sonlandir', 'temizle', 'yayinla',
]);
const MAX_DECODINGS = 5;

/** Percent-decoded until nothing changes; null when an escape is broken or hides too many layers. */
export function fullyDecoded(text: string): string | null {
  let current = text;
  for (let round = 0; round < MAX_DECODINGS; round += 1) {
    if (!current.includes('%')) return current;
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  return null;
}

/** Lower-case words: accents and Turkish letters folded, `camelCase` split, invisible characters removed. */
export function foldedWords(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .replace(/ı/g, 'i')
    .replace(/(\p{Ll}|\p{N})(?=\p{Lu})/gu, '$1 ')
    .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, '$1 ')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** The denied word a text holds, or null. */
export function deniedWord(text: string): string | null {
  const words = foldedWords(text);
  // `LOGOUT` and `logOut` alike: the words are also read without the camelCase split.
  for (const word of [...words, ...foldedWords(text.toLowerCase())]) {
    const denied =
      DENIED_ANYWHERE.find((entry) => word.includes(entry)) ??
      DENIED_PREFIX.find((entry) => word.startsWith(entry)) ??
      DENIED_SUFFIX.find((entry) => word.endsWith(entry));
    if (denied) return denied;
  }
  const pair = DENIED_PAIRS.find(([first, second]) => words.some((word, index) => word === first && words[index + 1] === second));
  return pair ? pair.join(' ') : null;
}

/** The path below the app's base path; the base itself is the owner's choice and never a reason to skip. */
function belowBase(pathname: string, basePath: string): string {
  return basePath !== '' && (pathname === basePath || pathname.startsWith(`${basePath}/`)) ? pathname.slice(basePath.length) : pathname;
}

/** Why an address must not be opened (path, query or fragment holds a denied word); null when it may. */
export function deniedAddress(url: URL, basePath = ''): string | null {
  const decoded = fullyDecoded(`${belowBase(url.pathname, basePath)} ${url.search} ${url.hash}`.replaceAll('+', ' '));
  if (decoded === null) return 'an address that cannot be decoded';
  return deniedWord(decoded) ?? foldedWords(decoded).find((word) => DENIED_ACTIONS.has(word)) ?? null;
}

// ---------------------------------------------------------------- routes

/** Files a browser would download; they are no route of the app. */
const FILE_RE = /\.(?:pdf|zip|gz|tgz|tar|rar|7z|csv|tsv|xlsx?|docx?|pptx?|odt|ods|txt|xml|json|ya?ml|ics|vcf|eml|dmg|exe|msi|apk|png|jpe?g|gif|webp|avif|svg|ico|bmp|mp3|mp4|webm|mov|wav|ogg|woff2?|ttf|otf|eot|css|m?js|map|wasm)$/i;

export function isFilePath(pathname: string): boolean {
  return FILE_RE.test(pathname);
}

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const HEX_RUN_RE = /(?<![A-Za-z0-9])[0-9a-f]{16,}(?![A-Za-z0-9])/i;
/** One acronym in a camelCase name: `CSV` in `exportOrdersCSV`, `API` in `listAPIKeys`. */
const ACRONYM_RE = /[A-Z]{2,4}(?![a-z])/;
/** Words with a vowel each, the second one and those after it with a capital. */
const CAMEL_WORDS_RE = /^(?:(?=[a-z]*[aeiouy])[a-z]+)?(?:(?=[AEIOUY]|[A-Z][a-z]*[aeiouy])[A-Z][a-z]+)*$/;

/** Whether letters are words, also in camelCase, and not a random mix of cases: about 1 of 400 random runs of 20 letters passes. */
export function readsAsWords(letters: string): boolean {
  return CAMEL_WORDS_RE.test(letters.replace(ACRONYM_RE, ''));
}

/**
 * Whether a decoded path segment holds a key or a token: a session, a hash, the
 * code of a reset link. It says yes too often rather than too seldom. Words, also
 * long ones in camelCase, and numbers are none.
 */
export function looksLikeToken(segment: string): boolean {
  if (UUID_RE.test(segment) || HEX_RUN_RE.test(segment)) return true;
  if ((segment.match(/[A-Za-z0-9_=~]{12,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run))) return true;
  // The base64url alphabet has "-" too, as words in an address do. Only a mix of cases tells them apart.
  return (segment.match(/[A-Za-z0-9_=~-]{12,}/g) ?? []).some((run: string) =>
    /[A-Z]/.test(run) && /[a-z]/.test(run) &&
    (run.length >= 20 || (run === segment && /\d/.test(run))) &&
    !run.split(/[^A-Za-z0-9]+/).every((part) => readsAsWords(part.replace(/\d+$/, ''))));
}

/** A segment that names one record (`42`, a UUID, `ORD-1042`, a long key), not a screen. An escape makes no difference. */
function isRecordSegment(segment: string): boolean {
  const text = fullyDecoded(segment) ?? segment;
  return /^\d+$/.test(text) || /^[A-Z]{2,8}-\d{2,}$/.test(text) || looksLikeToken(text);
}

/**
 * Whether a path holds a `.` or `..` segment once it is decoded. A browser
 * resolves the plain ones itself; a server may resolve `..%2F` and `%252e%252e`
 * too, and so leave the folder the path seems to be in. A path that cannot be
 * decoded is on the deny-list already.
 */
function hasDotSegment(pathname: string): boolean {
  return (fullyDecoded(pathname) ?? '').split(/[/\\]/).some((segment) => /^\.{1,2}(?:;|$)/.test(segment));
}

/** A readable segment: percent-decoded when that gives plain visible text. */
function readable(segment: string): string {
  try {
    const decoded = decodeURIComponent(segment);
    return /^\.{1,2}$|[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}/?#%\\]/u.test(decoded) ? segment : decoded;
  } catch {
    return segment;
  }
}

/** One path without empty segments and with `:id` for every record: `/orders/42/` is `/orders/:id`. */
export function routeTemplate(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean).map((segment) => (isRecordSegment(segment) ? ':id' : readable(segment)));
  return `/${segments.join('/')}`;
}

/** The hash route of a fragment (`#/orders`, `#!/orders`), or null for an anchor on the page. */
function hashRoute(hash: string): string | null {
  const match = /^#!?(\/[^?#]*)/.exec(hash);
  return match ? match[1]! : null;
}

/**
 * What identifies a route: its path below the base path, plus its hash route.
 * The query is left out, so a list and its second page are one route. Null when
 * the address is outside the app's base path, or could lead there because it
 * hides a `..`.
 */
export function routeKey(url: URL, basePath = ''): string | null {
  if (basePath !== '' && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return null;
  const hash = hashRoute(url.hash);
  if (hasDotSegment(url.pathname) || (hash !== null && hasDotSegment(hash))) return null;
  const route = routeTemplate(belowBase(url.pathname, basePath));
  return hash === null || routeTemplate(hash) === '/' ? route : `${route === '/' ? '/' : route}#${routeTemplate(hash)}`;
}

/** The address to open for a link: an anchor on the page is dropped, a hash route stays. */
export function navigationAddress(url: URL): string {
  const address = new URL(url);
  if (hashRoute(address.hash) === null) address.hash = '';
  return address.href;
}
