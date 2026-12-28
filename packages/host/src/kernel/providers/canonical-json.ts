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
      name: t.name,
      description: t.description,
      parameters: canonicalizeJson(t.parameters) as Record<string, unknown>,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Derive a stable prompt-cache routing key bound to the conversation/agent when metadata carries `agentId`,
 * falling back to hashing the first user message when called without session metadata.
 */
function buildSessionScopeTuple(
  model: string,
  instructions: string | undefined,
  inputFirstUser: unknown,
  metadata?: Record<string, unknown>,
): unknown[] {
  const agentId = typeof metadata?.agentId === 'string' ? metadata.agentId.trim() : '';
  if (agentId) {
    const botId = typeof metadata?.botId === 'string' ? metadata.botId : '';
    const mode = metadata?.voiceCall ? 'voice' : 'chat';
    const subagentId =
      metadata?.forkShareParentCache === true
        ? ''
        : typeof metadata?.subagentId === 'string'
          ? metadata.subagentId.trim()
          : '';
    return subagentId
      ? [model, agentId, botId, mode, subagentId, instructions ?? '']
      : [model, agentId, botId, mode, instructions ?? ''];
  }
  return [model, instructions ?? '', inputFirstUser ?? null];
}

export function computeSessionPromptCacheKey(
  model: string,
  instructions: string | undefined,
  inputFirstUser: unknown,
  metadata?: Record<string, unknown>,
): string {
  return createHash('sha256')
    .update(JSON.stringify(buildSessionScopeTuple(model, instructions, inputFirstUser, metadata)))
    .digest('hex')
    .slice(0, 48);
}

/**
 * Derive a deterministic RFC-4122 UUID v4-formatted session ID for Codex backend affinity
 * (`session-id` / `session_id` / `prompt_cache_key`), matching Codex CLI's UUID ThreadId format.
 */
export function computeCodexSessionId(
  model: string,
  instructions: string | undefined,
  inputFirstUser: unknown,
  metadata?: Record<string, unknown>,
): string {
  const buf = Buffer.from(
    createHash('sha256')
      .update(JSON.stringify(buildSessionScopeTuple(model, instructions, inputFirstUser, metadata)))
      .digest()
      .subarray(0, 16),
  );
  // Set RFC-4122 version 4 and variant 10xx bits for strict UUID validators.
  buf[6] = (buf[6]! & 0x0f) | 0x40;
  buf[8] = (buf[8]! & 0x3f) | 0x80;
  const hex = buf.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
