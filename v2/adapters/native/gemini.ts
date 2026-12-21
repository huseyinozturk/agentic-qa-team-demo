// Google Gemini generateContent API driver
// (/v1beta/models/<model>:generateContent). Zero dependencies.
import {
  asNumber,
  asString,
  emptyNativeUsage,
  parseProviderJsonBody,
  postProviderJson,
  safeModelPathSegment,
  toolCallFromArguments,
  type NativeDriver,
  type NativeDriverContext,
  type NativeToolCall,
  type NativeTurnRequest,
  type NativeTurnResponse,
} from './driver.ts';

type GeminiPart = Record<string, unknown>;
type GeminiContent = { role: 'user' | 'model'; parts: GeminiPart[] };

function functionResponseValue(content: string, isError?: boolean): Record<string, unknown> {
  if (isError) return { error: content };
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { result: parsed };
  } catch {
    return { content };
  }
}

export function buildGeminiContents(req: NativeTurnRequest): GeminiContent[] {
  const contents: GeminiContent[] = [];
  const callNames = new Map<string, string>();
  const appendParts = (role: 'user' | 'model', parts: GeminiPart[]): void => {
    if (parts.length === 0) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };
  for (const message of req.messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      appendParts('user', [{ text: message.content }]);
    } else if (message.role === 'assistant') {
      const parts: GeminiPart[] = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.toolCalls ?? []) {
        callNames.set(call.id, call.name);
        parts.push({ functionCall: { name: call.name, args: call.arguments ?? {} } });
      }
      appendParts('model', parts);
    } else {
      const name = message.name ?? callNames.get(message.toolCallId) ?? 'tool';
      appendParts('user', [
        {
          functionResponse: {
            name,
            response: functionResponseValue(message.content, message.isError),
          },
        },
      ]);
    }
  }
  return contents;
}

export class GeminiDriver implements NativeDriver {
  readonly driver = 'gemini';

  async complete(req: NativeTurnRequest, ctx: NativeDriverContext): Promise<NativeTurnResponse> {
    const apiKey = ctx.provider.resolveApiKey?.();
    if (!apiKey) {
      const envName = ctx.provider.api_key_env ?? 'QA_KEY_GEMINI';
      return {
        ok: false,
        status: 'error',
        text: '',
        toolCalls: [],
        usage: emptyNativeUsage(),
        error: `missing Gemini API key: set ${envName}`,
      };
    }
    const systemParts: string[] = [];
    if (req.system) systemParts.push(req.system);
    for (const message of req.messages) {
      if (message.role === 'system' && message.content) systemParts.push(message.content);
    }
    const body: Record<string, unknown> = {
      contents: buildGeminiContents(req),
      generationConfig: {
        maxOutputTokens:
          req.maxOutputTokens ??
          (typeof req.options?.max_tokens === 'number' ? req.options.max_tokens : 4096),
      },
    };
    if (systemParts.length > 0) {
      body.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
    }
    const generationConfig = body.generationConfig as Record<string, unknown>;
    if (typeof req.temperature === 'number') generationConfig.temperature = req.temperature;
    if (typeof req.options?.top_p === 'number') generationConfig.topP = req.options.top_p;
    if (typeof req.options?.top_k === 'number') generationConfig.topK = req.options.top_k;
    if (Array.isArray(req.options?.stop_sequences)) generationConfig.stopSequences = req.options.stop_sequences;
    if (req.tools && req.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          })),
        },
      ];
    }

    // The model id becomes one URL path segment: refuse anything but a plain
    // id so it cannot add segments, a query, a fragment or a dot-segment.
    const modelPath = safeModelPathSegment(req.model.trim().replace(/^models\//, ''));
    if (modelPath === null) {
      return {
        ok: false,
        status: 'error',
        text: '',
        toolCalls: [],
        usage: emptyNativeUsage(),
        error: 'Gemini model id must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ (optionally prefixed with models/)',
      };
    }
    const result = await postProviderJson(
      ctx,
      `/v1beta/models/${modelPath}:generateContent`,
      {
        'x-goog-api-key': apiKey,
        'content-type': 'application/json',
      },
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
        error: `Gemini API error: ${message}`,
      };
    }
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    const candidate = candidates[0] && typeof candidates[0] === 'object' ? (candidates[0] as Record<string, unknown>) : {};
    const content = candidate.content && typeof candidate.content === 'object' ? (candidate.content as Record<string, unknown>) : {};
    const parts = Array.isArray(content.parts) ? content.parts : [];
    const textParts: string[] = [];
    const toolCalls: NativeToolCall[] = [];
    let index = 0;
    for (const rawPart of parts) {
      if (!rawPart || typeof rawPart !== 'object') continue;
      const part = rawPart as Record<string, unknown>;
      if (typeof part.text === 'string') textParts.push(part.text);
      if (part.functionCall && typeof part.functionCall === 'object') {
        const fc = part.functionCall as Record<string, unknown>;
        toolCalls.push(toolCallFromArguments(asString(fc.id, `call_${index + 1}`), asString(fc.name), fc.args ?? {}));
        index += 1;
      }
    }
    const usageRaw = data.usageMetadata as Record<string, unknown> | undefined;
    // promptTokenCount already includes cachedContentTokenCount; inputTokens
    // is the uncached part so cached tokens are priced once, at the cache rate.
    const promptTokens = asNumber(usageRaw?.promptTokenCount);
    const cachedTokens = Math.min(asNumber(usageRaw?.cachedContentTokenCount), promptTokens);
    return {
      ok: true,
      status: 'ok',
      text: textParts.join('\n'),
      toolCalls,
      usage: {
        inputTokens: promptTokens - cachedTokens,
        // Thinking models report thought tokens apart from candidates; they
        // are billed at the output rate, so the cap counts them as output.
        outputTokens: asNumber(usageRaw?.candidatesTokenCount) + asNumber(usageRaw?.thoughtsTokenCount),
        cacheReadTokens: cachedTokens,
        cacheCreationTokens: 0,
      },
      ...(typeof candidate.finishReason === 'string' ? { stopReason: candidate.finishReason } : {}),
      httpStatus: result.response.status,
    };
  }
}

export const geminiDriver = new GeminiDriver();
