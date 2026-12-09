// Shared adapter types, subscription-only environment isolation, rate-limit
// detection, and robust JSON extraction.
import fs from 'node:fs';
import type { ProviderId, RoleSpec } from '../roles.ts';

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
  provider: ProviderId;
  model: string;
  options?: Record<string, unknown>;
  timeoutMs?: number;
};

export type AdapterUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  basis: 'api-equivalent' | 'fake';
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

export const EMPTY_USAGE = (basis: 'api-equivalent' | 'fake' = 'api-equivalent'): AdapterUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  costUsd: 0,
  basis,
  turns: 0,
  durationMs: 0,
});

// Every known API key variable is stripped unconditionally so v2 can NEVER
// fall back to billed API usage.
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

export function cleanSubscriptionEnv(base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (STRIPPED_API_KEYS.has(k)) continue;
    if (/_API_KEY$/i.test(k)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (STRIPPED_API_KEYS.has(k) || /_API_KEY$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

const RATE_LIMIT_RE =
  /\b(rate[- ]?limit|usage limit|5[- ]hour limit|quota exceeded|too many requests|hit your limit|plan limit|http 429|\b429\b)\b/i;

export function isRateLimitMessage(text: string): boolean {
  return RATE_LIMIT_RE.test(text);
}

// Extracts the first valid JSON object/value from raw model output (plain JSON,
// ```json fenced block, or JSON embedded inside prose).
export function extractJsonObject(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: 'empty output' };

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

  return { ok: false, error: 'no valid JSON object found in model output' };
}

export function readJsonIfExists(absPath: string): { exists: boolean; value?: unknown; error?: string } {
  if (!fs.existsSync(absPath)) return { exists: false };
  try {
    return { exists: true, value: JSON.parse(fs.readFileSync(absPath, 'utf8')) };
  } catch (e) {
    return { exists: true, error: (e as Error).message };
  }
}
