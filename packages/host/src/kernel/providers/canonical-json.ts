import { createHash } from 'node:crypto';
import type { ToolSpec } from './types.js';

/** Recursively sort object keys lexicographically so JSON serialization stays byte-identical for KV caching. */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!value || typeof value !== 'object') return value;
  const src = value as Record<string, unknown>;
  // Parsed schemas and arguments may have a literal "__proto__" property.
  const sorted: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(src).sort()) {
    if (src[key] !== undefined) sorted[key] = canonicalizeJson(src[key]);
  }
  return sorted;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJson(value));
}

interface ToolCatalog {
  lastSelection?: { input: ToolSpec[]; wire: ToolSpec[]; order?: 'session' };
}

// Keep one canonical selection per immutable catalog. The kernel partitions
// catalogs into new arrays and providers receive those subsets independently.
const catalogs = new WeakMap<ToolSpec, ToolCatalog>();
const schemas = new WeakMap<ToolSpec['parameters'], ToolSpec['parameters']>();
const canonicalSchemas = new WeakMap<ToolSpec['parameters'], ToolSpec['parameters']>();

function freezeTree<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

/** Isolate callers from mutable plugin inputs without copying built-in schemas per agent. */
export function snapshotToolCatalog(tools: readonly ToolSpec[]): ToolSpec[] {
  const catalog: ToolCatalog = {};
  return tools.map((tool) => {
    const dynamic = tool.source === 'plugin' || tool.source === 'connector';
    let parameters = dynamic ? undefined : schemas.get(tool.parameters);
    if (!parameters) {
      parameters = freezeTree(structuredClone(tool.parameters));
      if (!dynamic) schemas.set(tool.parameters, parameters);
    }
    const snapshot = Object.freeze({ ...tool, parameters });
    catalogs.set(snapshot, catalog);
    return snapshot;
  });
}

function wireParameters(tool: ToolSpec): ToolSpec['parameters'] {
  const schema = tool.parameters;
  if (!catalogs.has(tool) || !schema || typeof schema !== 'object') {
    return canonicalizeJson(schema) as ToolSpec['parameters'];
  }
  let canonical = canonicalSchemas.get(schema);
  if (!canonical) {
    canonical = freezeTree(canonicalizeJson(schema) as ToolSpec['parameters']);
    canonicalSchemas.set(schema, canonical);
  }
  return canonical;
}

/** Standalone callers get name order. Host selections already have a canonical
 * base followed by explicitly activated tools in session order. */
export function sortToolsDeterministically(tools: readonly ToolSpec[], order?: 'session'): ToolSpec[] {
  const catalog = tools.length ? catalogs.get(tools[0]!) : undefined;
  const previous = catalog?.lastSelection;
  if (previous && previous.order === order && previous.input.length === tools.length &&
      tools.every((t, i) => t === previous.input[i])) {
    return previous.wire.slice();
  }
  const wire = tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: wireParameters(t),
  }));
  if (!order) wire.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  // Arbitrary caller-supplied schemas may mutate between serializations.
  if (catalog && tools.every((t) => catalogs.get(t) === catalog)) {
    catalog.lastSelection = { input: tools.slice(), wire: freezeTree(wire), order };
    return wire.slice();
  }
  return wire;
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

const COMPACTION_SUMMARY_SYSTEM_RE = /^Prior conversation summary(?::| \(as of )/;

export function isCompactionSummarySystemContent(content: string): boolean {
  return COMPACTION_SUMMARY_SYSTEM_RE.test(content);
}

/**
 * Extract only the reusable leading static system prompt text, excluding
 * cross-task volatile tails, per-bot/date suffixes past `cachePrefixLength`,
 * and compaction summary system messages.
 */
export function extractStaticSystemPrompt(
  messages: readonly { role?: string; content?: string; cachePrefixLength?: number; volatileTail?: true }[],
): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role !== 'system') break;
    if (m.volatileTail === true) continue;
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content) continue;
    if (isCompactionSummarySystemContent(content)) break;
    if (
      typeof m.cachePrefixLength === 'number' &&
      m.cachePrefixLength > 0 &&
      m.cachePrefixLength < content.length
    ) {
      parts.push(content.slice(0, m.cachePrefixLength));
      break;
    }
    parts.push(content);
  }
  return parts.join('\n\n');
}

/**
 * Tenant-isolated cohort routing key for cross-task KV-cache sharing.
 * Hashes only `[cohort-v1, model, mode, tenantKey, staticSystemPrompt]` so
 * unrelated bots/tasks sharing the exact static prefix hit the same backend cache.
 */
export function computeCohortPromptCacheKey(
  model: string,
  staticSystemPrompt: string,
  metadata?: Record<string, unknown>,
  toolsDigest?: string,
): string {
  const mode = metadata?.voiceCall ? 'voice' : 'chat';
  const tenantKey =
    typeof metadata?.tenantKey === 'string' && metadata.tenantKey.trim()
      ? metadata.tenantKey.trim()
      : typeof metadata?.userId === 'string' && metadata.userId.trim()
        ? metadata.userId.trim()
        : '';
  const tuple = toolsDigest
    ? ['cohort-v1', model, mode, tenantKey, staticSystemPrompt, toolsDigest]
    : ['cohort-v1', model, mode, tenantKey, staticSystemPrompt];
  return createHash('sha256')
    .update(JSON.stringify(tuple))
    .digest('hex')
    .slice(0, 48);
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
