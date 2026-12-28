// Shared adapter types, subscription-only environment isolation, rate-limit
// detection, and robust JSON extraction.
import fs from 'node:fs';
import type { ModelPrice, ProviderId, ResolvedProviderConfig, RoleSpec } from '../roles.ts';
import type { TestCase } from '../schemas.ts';

export type JobRequest = {
  jobId: string;
  role: RoleSpec;
  area?: string;
  date?: string;
  attempt: number;
  workspaceDir: string;
  controlDir: string;
  outputPath: string; // relative to workspaceDir
  prompt: string;
  contextFiles: string[]; // relative to workspaceDir
  /**
   * Deterministic gate inputs pinned by the orchestrator for `validate_output`.
   * It stays in broker memory (never in the workspace), so the agent cannot
   * change what its own validation gate checks.
   */
  gateContext?: Record<string, unknown>;
  /** The only specs this job may write, each with its one case (Stage 5 in packets). `spec_lint` answers for these alone. */
  specCases?: Readonly<Record<string, TestCase>>;
  /** CLI `--allow-remote-target`: required before a non-loopback https target may run. */
  allowRemoteTarget?: boolean;
  provider: ProviderId;
  model: string;
  /** Resolved provider config (driver, base_url, lazy key resolver); never a raw secret. */
  providerConfig?: ResolvedProviderConfig;
  /** Per-million-token price table entry for `model`, when configured. */
  modelPrice?: ModelPrice;
  options?: Record<string, unknown>;
  timeoutMs?: number;
  /** Inactivity watchdog (ms of zero stdout/stderr output). 0 disables. */
  idleTimeoutMs?: number;
  /** Per-job turn cap (manifest budget); the native tool loop enforces it itself. */
  jobTurnCap?: number;
  /**
   * Tokens this role may still spend: the manifest role_token_cap minus what
   * the role's earlier jobs already used. The native tool loop stops at it.
   */
  roleTokenCap?: number;
  /**
   * USD an api-capped role may still spend in this job: the smaller of the
   * role's and the run's remaining caps. The native tool loop stops before a
   * turn once its metered cost reaches it, so one job cannot overrun the cap.
   */
  usdBudgetRemaining?: number;
};

export type AdapterUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  basis: 'api-equivalent' | 'api-billed' | 'self-hosted' | 'fake';
  turns: number;
  durationMs: number;
};

export type AdapterResult = {
  status: 'ok' | 'rate_limited' | 'error' | 'pending_external';
  rawOutput?: string;
  parsed?: unknown;
  error?: string;
  usage: AdapterUsage;
  toolTrace: { tool: string; input: string }[];
  denials: string[];
  openedFiles?: string[];
  missingMetrics?: string[];
  provider: ProviderId;
  model: string;
  externalRequestPath?: string;
};

export interface ModelAdapter {
  readonly id: ProviderId;
  run(req: JobRequest): Promise<AdapterResult>;
}

export const EMPTY_USAGE = (
  basis: AdapterUsage['basis'] = 'api-equivalent',
): AdapterUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  costUsd: 0,
  basis,
  turns: 0,
  durationMs: 0,
});

// Every known API key variable and every QA_KEY_* role key is stripped
// unconditionally: a sandboxed child process must never see a model key.
const STRIPPED_API_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'CLAUDE_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
]);

function isStrippedKey(key: string): boolean {
  return (
    STRIPPED_API_KEYS.has(key) ||
    /_API_KEY$/i.test(key) ||
    /^QA_KEY_/.test(key) ||
    /^QA_TEST_CRED_/.test(key) ||
    /^QA_ACTOR_/.test(key)
  );
}

export function cleanSubscriptionEnv(base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (isStrippedKey(k)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (isStrippedKey(k)) continue;
    out[k] = v;
  }
  return out;
}

const RATE_LIMIT_RE =
  /\b(rate[- ]?limit|usage limit|5[- ]hour limit|quota exceeded|too many requests|hit your limit|plan limit|http 429|\b429\b)\b/i;

export function isRateLimitMessage(text: string): boolean {
  return RATE_LIMIT_RE.test(text);
}

const EMPTY_OUTPUT = 'empty output';
const NO_JSON_OUTPUT = 'no valid JSON object found in model output';

/** Whether an attempt ended without an answer anybody can read: nothing at all, or a text or file without JSON. */
export const isMissingAnswer = (error: string | undefined): boolean =>
  error !== undefined && (error === EMPTY_OUTPUT || error === NO_JSON_OUTPUT || error.startsWith('invalid JSON at '));

/** Whether the error of an attempt says that its time was up. */
export const isTimeoutMessage = (error: string | undefined): boolean => /timed out/i.test(error ?? '');

/**
 * Whether an attempt ran out of time before the model finished a turn or called a tool:
 * the provider stalled, and the model did no work that a second call would repeat. An
 * attempt with a turn or a tool call behind it is a slow or a lost one, and is none.
 */
export const isZeroTurnTimeout = (res: Pick<AdapterResult, 'error' | 'usage' | 'toolTrace'> & { status: string }): boolean =>
  (res.status === 'timeout' || (res.status === 'error' && isTimeoutMessage(res.error))) && res.usage.turns === 0 && res.toolTrace.length === 0;

// Extracts the first valid JSON object/value from raw model output (plain JSON,
// ```json fenced block, or JSON embedded inside prose).
export function extractJsonObject(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: EMPTY_OUTPUT };

  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // continue
  }

  // Try fenced ```json ... ``` or ``` ... ``` blocks (prefer the last block)
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    try {
      return { ok: true, value: JSON.parse(fenced[i][1].trim()) };
    } catch {
      // continue
    }
  }

  // Fallback: locate outermost balanced { ... }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return { ok: true, value: JSON.parse(trimmed.slice(start, end + 1)) };
    } catch {
      // continue
    }
  }

  return { ok: false, error: NO_JSON_OUTPUT };
}

export function readJsonIfExists(absPath: string): { exists: boolean; value?: unknown; error?: string } {
  if (!fs.existsSync(absPath)) return { exists: false };
  try {
    return { exists: true, value: JSON.parse(fs.readFileSync(absPath, 'utf8')) };
  } catch (e) {
    return { exists: true, error: (e as Error).message };
  }
}
