// OpenAI Chat Completions driver: a thin wrapper over the OpenAI-compatible
// driver with OpenAI's default base_url and prompt_tokens_details.cached_tokens
// usage mapping.
import { OpenAICompatibleDriver } from './openai-compatible.ts';

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

export class OpenAIDriver extends OpenAICompatibleDriver {
  constructor() {
    super({
      driverName: 'openai',
      defaultBaseUrl: OPENAI_DEFAULT_BASE_URL,
      missingKeyLabel: 'OpenAI',
      maxTokensField: 'max_completion_tokens',
    });
  }
}

export const openAIDriver = new OpenAIDriver();
