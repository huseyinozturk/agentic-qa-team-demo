// Anthropic Messages API driver (https://api.anthropic.com/v1/messages).
// Zero dependencies: the request goes through postProviderJson -> EgressProxy.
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

type AnthropicBlock = Record<string, unknown>;
type AnthropicMessage = { role: 'user' | 'assistant'; content: AnthropicBlock[] };

function appendBlocks(messages: AnthropicMessage[], role: 'user' | 'assistant', blocks: AnthropicBlock[]): void {
  if (blocks.length === 0) return;
  const last = messages[messages.length - 1];
  if (last && last.role === role) last.content.push(...blocks);
  else messages.push({ role, content: [...blocks] });
}

export function buildAnthropicMessages(req: NativeTurnRequest): AnthropicMessage[] {
  const messages: AnthropicMessage[] = [];
  for (const message of req.messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      appendBlocks(messages, 'user', [{ type: 'text', text: message.content }]);
    } else if (message.role === 'assistant') {
      const blocks: AnthropicBlock[] = [];
      if (message.content) blocks.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments ?? {} });
      }
      appendBlocks(messages, 'assistant', blocks);
    } else {
      appendBlocks(messages, 'user', [
        {
          type: 'tool_result',
          tool_use_id: message.toolCallId,
          content: message.content,
          ...(message.isError ? { is_error: true } : {}),
        },
      ]);
    }
  }
  if (messages.length === 0) messages.push({ role: 'user', content: [{ type: 'text', text: '' }] });
  return messages;
}

export class AnthropicDriver implements NativeDriver {
  readonly driver = 'anthropic';

  async complete(req: NativeTurnRequest, ctx: NativeDriverContext): Promise<NativeTurnResponse> {
    const apiKey = ctx.provider.resolveApiKey?.();
    if (!apiKey) {
      const envName = ctx.provider.api_key_env ?? 'QA_KEY_ANTHROPIC';
      return {
        ok: false,
        status: 'error',
        text: '',
        toolCalls: [],
        usage: emptyNativeUsage(),
        error: `missing Anthropic API key: set ${envName}`,
      };
    }
    const systemParts: string[] = [];
    if (req.system) systemParts.push(req.system);
    for (const message of req.messages) {
      if (message.role === 'system' && message.content) systemParts.push(message.content);
    }
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens:
        req.maxOutputTokens ??
        (typeof req.options?.max_tokens === 'number' ? req.options.max_tokens : 4096),
      messages: buildAnthropicMessages(req),
    };
    if (systemParts.length > 0) body.system = systemParts.join('\n\n');
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }));
    }
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    for (const key of ['top_p', 'top_k', 'stop_sequences'] as const) {
      if (req.options?.[key] !== undefined) body[key] = req.options[key];
    }

    const result = await postProviderJson(
      ctx,
      '/v1/messages',
      {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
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
    if (data.type === 'error') {
      const err = data.error as Record<string, unknown> | undefined;
      return {
        ok: false,
        status: 'error',
        text: '',
        toolCalls: [],
        usage: emptyNativeUsage(),
        error: `Anthropic API error: ${asString(err?.message, JSON.stringify(data.error ?? data))}`,
      };
    }
    const textParts: string[] = [];
    const toolCalls: NativeToolCall[] = [];
    const content = Array.isArray(data.content) ? data.content : [];
    let callIndex = 0;
    for (const rawBlock of content) {
      if (!rawBlock || typeof rawBlock !== 'object') continue;
      const block = rawBlock as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
      } else if (block.type === 'tool_use') {
        toolCalls.push(toolCallFromArguments(asString(block.id, `toolu_${callIndex + 1}`), asString(block.name), block.input ?? {}));
        callIndex += 1;
      }
    }
    const usage = data.usage as Record<string, unknown> | undefined;
    return {
      ok: true,
      status: 'ok',
      text: textParts.join('\n'),
      toolCalls,
      usage: {
        inputTokens: asNumber(usage?.input_tokens),
        outputTokens: asNumber(usage?.output_tokens),
        cacheReadTokens: asNumber(usage?.cache_read_input_tokens),
        cacheCreationTokens: asNumber(usage?.cache_creation_input_tokens),
      },
      ...(typeof data.stop_reason === 'string' ? { stopReason: data.stop_reason } : {}),
      httpStatus: result.response.status,
    };
  }
}

export const anthropicDriver = new AnthropicDriver();
