/**
 * Provider registry and public exports for the LLM wire adapters.
 */

import { createAnthropicProvider } from './anthropic.js';
import { createOpenAiChatProvider } from './openai-chat.js';
import { createOpenAiResponsesProvider } from './openai-responses.js';
import type { FetchLike, LlmProvider, ProviderConfig } from './types.js';

export { createAnthropicProvider } from './anthropic.js';
export { createOpenAiChatProvider } from './openai-chat.js';
export { createOpenAiResponsesProvider } from './openai-responses.js';
export { parseSse, type SseEvent } from './sse-lines.js';
export * from './decision.js';
export * from './model-errors.js';
export * from './model-policy.js';
export * from './types.js';

export function createProvider(cfg: ProviderConfig, fetchImpl?: FetchLike): LlmProvider {
  switch (cfg.apiFormat) {
    case 'openai':
      return createOpenAiChatProvider(cfg, fetchImpl);
    case 'openai-responses':
      return createOpenAiResponsesProvider(cfg, fetchImpl);
    case 'anthropic':
      return createAnthropicProvider(cfg, fetchImpl);
    case 'demo':
      throw new Error('Demo provider is not created via createProvider()');
    default:
      throw new Error(`Unsupported apiFormat: ${String(cfg.apiFormat)}`);
  }
}
