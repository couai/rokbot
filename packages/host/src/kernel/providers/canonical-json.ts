import { createHash } from 'node:crypto';
import type { ToolSpec } from './types.js';

/** Recursively sort object keys lexicographically so JSON serialization stays byte-identical for KV caching. */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!value || typeof value !== 'object') return value;
  const src = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(src).sort()) {
    if (src[key] !== undefined) sorted[key] = canonicalizeJson(src[key]);
  }
  return sorted;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJson(value));
}

/** Return a shallow copy of tools sorted deterministically by name with canonicalized parameter schemas. */
export function sortToolsDeterministically(tools: readonly ToolSpec[]): ToolSpec[] {
  return tools
    .map((t) => ({
      ...t,
      parameters: canonicalizeJson(t.parameters) as Record<string, unknown>,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Derive a stable prompt-cache routing key bound to the conversation/agent when metadata carries `agentId`,
 * falling back to hashing the first user message when called without session metadata.
 */
export function computeSessionPromptCacheKey(
  model: string,
  instructions: string | undefined,
  inputFirstUser: unknown,
  metadata?: Record<string, unknown>,
): string {
  const agentId = typeof metadata?.agentId === 'string' ? metadata.agentId.trim() : '';
  if (agentId) {
    const botId = typeof metadata?.botId === 'string' ? metadata.botId : '';
    const mode = metadata?.voiceCall ? 'voice' : 'chat';
    return createHash('sha256')
      .update(JSON.stringify([model, agentId, botId, mode, instructions ?? '']))
      .digest('hex')
      .slice(0, 48);
  }
  return createHash('sha256')
    .update(JSON.stringify([model, instructions ?? '', inputFirstUser ?? null]))
    .digest('hex')
    .slice(0, 48);
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
