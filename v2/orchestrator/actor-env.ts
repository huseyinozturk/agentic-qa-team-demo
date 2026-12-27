// Runner-only test accounts and credential scrubbing.
//
// A target profile declares where test-account credentials live in the host
// environment (`actors.<name>.user_env` / `secret_env`). Those values are
// resolved only for the runner jail (Stage 6 execution, the broker `spec_run`
// tool and the `aria_snapshot` worker) and exposed there under neutral
// `QA_ACTOR_<NAME>_USER` / `QA_ACTOR_<NAME>_SECRET` names. They are never
// placed in an LLM agent jail, never written to a workspace file, and every
// resolved value is scrubbed from runner output, evidence packets and
// archives.
import type { TargetProfile } from '../profile.ts';

/**
 * The stdout line of a signed-in capture worker that a session may exist from
 * here on. It lives here because this file is the one both sides load: the
 * jailed worker (v2/broker/capture-auth.ts) and the host
 * (v2/orchestrator/capture-session.ts).
 */
export const CAPTURE_SESSION_STARTED = '{"capture_session":"started"}';

export type ResolvedActorEnv = {
  env: Record<string, string>;
  secrets: string[];
};

/** Normalize an actor name into the upper-case segment of its runner env key. */
export function actorEnvSegment(actorName: string): string {
  return actorName.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

export function actorEnvKey(actorName: string, kind: 'USER' | 'SECRET'): string {
  return `QA_ACTOR_${actorEnvSegment(actorName)}_${kind}`;
}

/**
 * Resolve the profile's runner-only actor environment from the host process
 * environment. Only the declared user/secret environment variables of the
 * profile actors are read; `QA_KEY_*` and `*_API_KEY` are never touched.
 */
export function resolveActorEnv(
  profile: TargetProfile | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedActorEnv {
  const out: Record<string, string> = {};
  const secrets = new Set<string>();
  if (!profile) return { env: out, secrets: [] };
  for (const [name, actor] of Object.entries(profile.actors ?? {})) {
    if (typeof actor?.user_env === 'string') {
      const value = env[actor.user_env];
      if (typeof value === 'string' && value.length > 0) {
        out[actorEnvKey(name, 'USER')] = value;
        secrets.add(value);
      }
    }
    if (typeof actor?.secret_env === 'string') {
      const value = env[actor.secret_env];
      if (typeof value === 'string' && value.length > 0) {
        out[actorEnvKey(name, 'SECRET')] = value;
        secrets.add(value);
      }
    }
  }
  // Longest first so one credential that contains another is replaced whole.
  const ordered = [...secrets].filter((value) => value.length > 0).sort((a, b) => b.length - a.length);
  return { env: out, secrets: ordered };
}

const REDACTED = '[REDACTED:actor-credential]';

/**
 * Characters nobody sees: C0 and C1 controls, zero-width, bidi and format
 * characters, and whatever else Unicode ignores by default. Tab and line breaks
 * are not among them. It holds every other character of `UNSAFE_TEXT_RE`
 * (v2/profile.ts); a jailed worker loads this file alone, so it stands here.
 */
const INVISIBLE_CLASS =
  '[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\u2028\\u2029\\ufff9-\\ufffb\\p{Default_Ignorable_Code_Point}]';
const INVISIBLE_RE = new RegExp(INVISIBLE_CLASS, 'gu');

export const withoutInvisible = (text: string): string => text.replace(INVISIBLE_RE, '');

/** What can stand inside a credential without a reader noticing: an invisible character, or a control as YAML or JSON writes it (`\\x85`, `\\u0007`). */
const HIDDEN = `(?:${INVISIBLE_CLASS}|\\\\(?:x|u00)(?:[01][0-9a-f]|7f|[89][0-9a-f]))`;
const HIDDEN_RE = new RegExp(HIDDEN, 'gu');

const collapsed = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** A value inside a double-quoted YAML scalar, as Playwright's aria snapshot escapes it. */
const yamlEscaped = (text: string): string =>
  text.replace(/[\\"\u0000-\u001f\u007f-\u009f]/g, (char) => {
    const short = { '\\': '\\\\', '"': '\\"', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' }[char];
    return short ?? `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });

/**
 * The encoded forms a credential takes in runner output and archives: the raw
 * value, its JSON string escape (a value with a quote, backslash or control
 * character inside a JSON report, tool trace or output file), that escape
 * escaped again (JSON stored inside a JSON string), its escape in the YAML of a
 * page snapshot, and its URL and HTML encodings (request logs, query strings and
 * page snapshots). Each also as a reader sees it: without invisible characters,
 * and with white space collapsed.
 */
export function secretForms(secret: string): string[] {
  const visible = withoutInvisible(secret);
  const bases = new Set([secret, collapsed(secret), visible, collapsed(visible), withoutInvisible(collapsed(secret))].filter((base) => base.trim() !== ''));
  if (bases.size === 0) bases.add(secret);
  const forms = new Set<string>();
  for (const base of bases) {
    forms.add(base);
    const jsonOnce = JSON.stringify(base).slice(1, -1);
    forms.add(jsonOnce);
    forms.add(JSON.stringify(jsonOnce).slice(1, -1));
    const yaml = yamlEscaped(base);
    forms.add(yaml);
    forms.add(JSON.stringify(yaml).slice(1, -1));
    try {
      const uri = encodeURIComponent(base);
      forms.add(uri);
      forms.add(uri.replace(/%20/g, '+'));
    } catch {
      // A lone surrogate has no URI form; the other forms still apply.
    }
    forms.add(
      base
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    );
  }
  // Playwright ARIA YAML single-quoted keys double every internal apostrophe.
  for (const form of [...forms]) {
    if (form.includes("'")) forms.add(form.replaceAll("'", "''"));
  }
  return [...forms].filter((form) => form.length > 0);
}

/** Replace every resolved runner credential value, in each of its encoded forms, with a stable placeholder. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  if (typeof text !== 'string' || text === '') return text;
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    for (const form of secretForms(secret)) forms.add(form);
  }
  // Longest first so a form that contains another is replaced whole.
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  let out = text;
  for (const form of ordered) {
    if (out.includes(form)) out = out.split(form).join(REDACTED);
  }
  // `ali<zero width space>ce` is no match above, and whoever cleans the text later would show it whole.
  const seen = out.replace(HIDDEN_RE, '');
  if (seen === out) return out;
  for (const form of ordered) {
    if (!seen.includes(form)) continue;
    const spread = [...form].map((char) => char.replace(/[\\^$.*+?()[\]{}|/]/, '\\$&')).join(`${HIDDEN}*`);
    out = out.replace(new RegExp(spread, 'gu'), REDACTED);
  }
  return out;
}

/** Recursively scrub runner credential values from JSON-like data. */
export function scrubSecretsDeep<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  if (typeof value === 'string') return scrubSecrets(value, secrets) as T;
  if (Array.isArray(value)) return value.map((item) => scrubSecretsDeep(item, secrets)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[scrubSecrets(key, secrets)] = scrubSecretsDeep(item, secrets);
    }
    return out as T;
  }
  return value;
}
