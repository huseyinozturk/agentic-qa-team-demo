// Normalized native provider driver contract shared by the Anthropic, OpenAI,
// OpenAI-compatible and Gemini drivers. Drivers only speak HTTP JSON through the
// job's EgressProxy; they hold no key except the one resolved from the role's
// own QA_KEY_* environment variable right before the request.
import type { ModelPrice, ResolvedProviderConfig } from '../../roles.ts';
import { providerAllowedHosts, providerBaseUrlPort } from '../../broker/egress-proxy.ts';
import {
  postJsonViaProxy,
  type ProxyEndpoint,
  type ProxyHttpResponse,
} from './http-proxy-client.ts';

export type NativeUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
};

export type NativeToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type NativeToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Set when the model sent arguments that are not a JSON object. The call is
   * kept (so the provider sees a matching tool result) and the adapter answers
   * it with a structured tool error instead of ending the turn loop.
   */
  argumentsError?: string;
};

export type NativeTurnMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: NativeToolCall[] }
  | { role: 'tool'; toolCallId: string; name?: string; content: string; isError?: boolean };

export type NativeTurnRequest = {
  model: string;
  system?: string;
  messages: NativeTurnMessage[];
  tools?: NativeToolDefinition[];
  maxOutputTokens?: number;
  temperature?: number;
  options?: Record<string, unknown>;
  timeoutMs?: number;
};

export type NativeTurnResponse = {
  ok: boolean;
  status: 'ok' | 'rate_limited' | 'error';
  text: string;
  toolCalls: NativeToolCall[];
  usage: NativeUsage;
  stopReason?: string;
  error?: string;
  httpStatus?: number;
};

export type NativeDriverContext = {
  provider: ResolvedProviderConfig;
  proxy: ProxyEndpoint;
  jobId: string;
  auditLog?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

export interface NativeDriver {
  readonly driver: string;
  complete(req: NativeTurnRequest, ctx: NativeDriverContext): Promise<NativeTurnResponse>;
}

export function emptyNativeUsage(): NativeUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
}

export function computeApiCostUsd(
  usage: Pick<NativeUsage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens'>,
  price?: ModelPrice,
): number {
  if (!price) return 0;
  const cost =
    usage.inputTokens * price.input_per_mtok +
    usage.outputTokens * price.output_per_mtok +
    usage.cacheReadTokens * (price.cache_read_per_mtok ?? 0) +
    usage.cacheCreationTokens * (price.cache_write_per_mtok ?? 0);
  return Number((cost / 1_000_000).toFixed(10));
}

/** Join a provider base URL and an API path without doubling /v1 or /v1beta. */
export function joinApiUrl(baseUrl: string, apiPath: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const path = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  try {
    const basePath = new URL(base).pathname.replace(/\/+$/, '');
    for (const version of ['/v1beta', '/v1']) {
      if (basePath.endsWith(version) && path.startsWith(`${version}/`)) {
        return `${base}${path.slice(version.length)}`;
      }
    }
  } catch {
    // The URL parser catches malformed base URLs at profile validation time.
  }
  return `${base}${path}`;
}

export type ProviderHttpResult =
  | { ok: true; response: ProxyHttpResponse }
  | { ok: false; error: string; status?: number; rateLimited?: boolean };

function errorExcerpt(body: string): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const error = parsed?.error;
    if (typeof error === 'string') return error.slice(0, 300);
    if (error && typeof error === 'object') {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === 'string') return message.slice(0, 300);
    }
    const message = parsed?.message;
    if (typeof message === 'string') return message.slice(0, 300);
  } catch {
    // Fall back to raw body excerpt.
  }
  return body.trim().slice(0, 300);
}

export async function postProviderJson(
  ctx: NativeDriverContext,
  apiPath: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<ProviderHttpResult> {
  const baseUrl = ctx.provider.base_url;
  if (!baseUrl) return { ok: false, error: `provider "${ctx.provider.alias}" has no base_url configured` };
  let url: string;
  let allowedHosts: string[];
  let allowedPorts: number[];
  try {
    url = joinApiUrl(baseUrl, apiPath);
    allowedHosts = providerAllowedHosts(baseUrl);
    allowedPorts = [providerBaseUrlPort(baseUrl)];
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const response = await postJsonViaProxy({
      url,
      method: 'POST',
      headers: { ...(ctx.provider.headers ?? {}), ...headers },
      body: JSON.stringify(body),
      proxy: ctx.proxy,
      job: ctx.jobId,
      allowedHosts,
      allowedPorts,
      auditLog: ctx.auditLog,
      timeoutMs: ctx.timeoutMs,
      maxResponseBytes: ctx.maxResponseBytes,
    });
    if (response.status === 429) {
      return { ok: false, status: 429, rateLimited: true, error: `provider returned HTTP 429 rate limit: ${errorExcerpt(response.body)}` };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        status: response.status,
        error: `provider returned HTTP ${response.status}: ${errorExcerpt(response.body)}`,
      };
    }
    return { ok: true, response };
  } catch (error) {
    // A 429 is a normal response handled above; a thrown error is a transport
    // or policy failure (timeout, egress denial, redirect, oversize), never a
    // rate limit, even when its text happens to contain "429".
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message };
  }
}

export function parseProviderJsonBody(body: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'provider response is not a JSON object' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: `provider response is not valid JSON (${(error as Error).message})` };
  }
}

export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Validate a provider model id before it is placed in a URL path segment. */
export function safeModelPathSegment(model: string): string | null {
  const trimmed = model.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed)) return null;
  return trimmed;
}

/** A tool call whose arguments could not be parsed, answered later with a tool error. */
export function toolCallFromArguments(
  id: string,
  name: string,
  rawArguments: unknown,
): NativeToolCall {
  const args = parseJsonObjectArguments(rawArguments);
  if ('error' in args) return { id, name, arguments: {}, argumentsError: args.error };
  return { id, name, arguments: args.value };
}

export function parseJsonObjectArguments(value: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ok: true, value: value as Record<string, unknown> };
  }
  if (typeof value !== 'string' || value.trim() === '') return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'tool arguments must be a JSON object' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: `tool arguments are not valid JSON (${(error as Error).message})` };
  }
}
