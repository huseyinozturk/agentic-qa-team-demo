// OpenAI Chat Completions compatible driver (/v1/chat/completions).
// Used directly for self-hosted OpenAI-compatible endpoints (Ollama, vLLM,
// loopback stubs) and wrapped by openai.ts with OpenAI's default base_url.
import type { ResolvedProviderConfig } from '../../roles.ts';
import {
  asNumber,
  asString,
  emptyNativeUsage,
  parseProviderJsonBody,
  toolCallFromArguments,
  postProviderJson,
  type NativeDriver,
  type NativeDriverContext,
  type NativeToolCall,
  type NativeTurnRequest,
  type NativeTurnResponse,
} from './driver.ts';

export type OpenAICompatibleOptions = {
  driverName?: string;
  defaultBaseUrl?: string;
  missingKeyLabel?: string;
  /**
   * The request field for the output-token limit. OpenAI's Chat Completions
   * deprecated `max_tokens` (refused by o-series and newer reasoning models)
   * in favour of `max_completion_tokens`; most OpenAI-compatible servers
   * (Ollama, vLLM) still read `max_tokens`.
   */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
};

export function buildOpenAICompatibleMessages(req: NativeTurnRequest): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (req.system) messages.push({ role: 'system', content: req.system });
  for (const message of req.messages) {
    if (message.role === 'system') {
      messages.push({ role: 'system', content: message.content });
    } else if (message.role === 'user') {
      messages.push({ role: 'user', content: message.content });
    } else if (message.role === 'assistant') {
      const assistant: Record<string, unknown> = { role: 'assistant', content: message.content ?? '' };
      if (message.toolCalls && message.toolCalls.length > 0) {
        assistant.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        }));
      }
      messages.push(assistant);
    } else {
      messages.push({
        role: 'tool',
        tool_call_id: message.toolCallId,
        content: message.content,
      });
    }
  }
  return messages;
}

export class OpenAICompatibleDriver implements NativeDriver {
  readonly driver: string;
  private readonly defaultBaseUrl?: string;
  private readonly missingKeyLabel: string;
  private readonly maxTokensField: 'max_tokens' | 'max_completion_tokens';

  constructor(opts: OpenAICompatibleOptions = {}) {
    this.driver = opts.driverName ?? 'openai-compatible';
    this.defaultBaseUrl = opts.defaultBaseUrl;
    this.maxTokensField = opts.maxTokensField ?? 'max_tokens';
    this.missingKeyLabel = opts.missingKeyLabel ?? (this.driver === 'openai' ? 'OpenAI' : 'OpenAI-compatible');
  }

  async complete(req: NativeTurnRequest, ctx: NativeDriverContext): Promise<NativeTurnResponse> {
    const apiKey = ctx.provider.resolveApiKey?.();
    if (ctx.provider.api_key_env && !apiKey) {
      return {
        ok: false,
        status: 'error',
        text: '',
        toolCalls: [],
        usage: emptyNativeUsage(),
        error: `missing ${this.missingKeyLabel} API key: set ${ctx.provider.api_key_env}`,
      };
    }
    const provider: ResolvedProviderConfig = {
      ...ctx.provider,
      base_url: ctx.provider.base_url ?? this.defaultBaseUrl,
    };
    if (!provider.base_url) {
      return {
        ok: false,
        status: 'error',
        text: '',
        toolCalls: [],
        usage: emptyNativeUsage(),
        error: `${this.missingKeyLabel} provider "${ctx.provider.alias}" has no base_url configured`,
      };
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const body: Record<string, unknown> = {
      model: req.model,
      messages: buildOpenAICompatibleMessages(req),
      [this.maxTokensField]:
        req.maxOutputTokens ??
        (typeof req.options?.max_tokens === 'number' ? req.options.max_tokens : 4096),
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
    }
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    for (const key of ['top_p', 'stop', 'seed', 'presence_penalty', 'frequency_penalty'] as const) {
      if (req.options?.[key] !== undefined) body[key] = req.options[key];
    }

    const result = await postProviderJson(
      { ...ctx, provider },
      '/v1/chat/completions',
      headers,
      body,
    );
    if ('error' in result) {
      return {
        ok: false,
        status: result.rateLimited ? 'rate_limited' : 'error',
        text: '',
        toolCalls: [],
        usage: emptyNativeUsage(),
        ...(result.status === undefined ? {} : { httpStatus: result.status }),
        error: result.error,
      };
    }
    const parsed = parseProviderJsonBody(result.response.body);
    if ('error' in parsed) {
      return { ok: false, status: 'error', text: '', toolCalls: [], usage: emptyNativeUsage(), error: parsed.error };
    }
    const data = parsed.value;
    if (data.error !== undefined && data.error !== null) {
      const err = data.error as Record<string, unknown> | string;
      const message = typeof err === 'string' ? err : asString(err?.message, JSON.stringify(err));
      return {
        ok: false,
        status: 'error',
        text: '',
        toolCalls: [],
        usage: emptyNativeUsage(),
        error: `${this.missingKeyLabel} API error: ${message}`,
      };
    }
    const usageRaw = data.usage as Record<string, unknown> | undefined;
    const details = usageRaw?.prompt_tokens_details as Record<string, unknown> | undefined;
    // prompt_tokens already includes prompt_tokens_details.cached_tokens.
    // inputTokens is the uncached part (the Anthropic convention), so the
    // cached tokens are priced once, at the cache-read rate.
    const promptTokens = asNumber(usageRaw?.prompt_tokens);
    const cachedTokens = Math.min(asNumber(details?.cached_tokens), promptTokens);
    const usage = {
      inputTokens: promptTokens - cachedTokens,
      outputTokens: asNumber(usageRaw?.completion_tokens),
      cacheReadTokens: cachedTokens,
      cacheCreationTokens: 0,
    };
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const choice = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : {};
    const message =
      choice.message && typeof choice.message === 'object' ? (choice.message as Record<string, unknown>) : {};
    let text = '';
    if (typeof message.content === 'string') text = message.content;
    else if (Array.isArray(message.content)) {
      text = message.content
        .map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string' ? ((part as Record<string, unknown>).text as string) : ''))
        .join('');
    }
    const toolCalls: NativeToolCall[] = [];
    if (Array.isArray(message.tool_calls)) {
      let index = 0;
      for (const rawCall of message.tool_calls) {
        if (!rawCall || typeof rawCall !== 'object') continue;
        const call = rawCall as Record<string, unknown>;
        const fn = call.function && typeof call.function === 'object' ? (call.function as Record<string, unknown>) : {};
        toolCalls.push(toolCallFromArguments(asString(call.id, `call_${index + 1}`), asString(fn.name), fn.arguments));
        index += 1;
      }
    }
    return {
      ok: true,
      status: 'ok',
      text,
      toolCalls,
      usage,
      ...(typeof choice.finish_reason === 'string' ? { stopReason: choice.finish_reason } : {}),
      httpStatus: result.response.status,
    };
  }
}

export const openAICompatibleDriver = new OpenAICompatibleDriver();
