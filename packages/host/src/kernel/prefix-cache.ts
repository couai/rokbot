import type { HostDatabase } from '../storage/db.js';
import type { ChatHistory } from './chat-history.js';
import type { RequestFingerprint } from './context-observations.js';
import { planContext, type SentPrefixState } from './context-planner.js';
import type { ContextCacheTracker, ToolSpillStore } from './engine/index.js';
import type { ChatMessage } from './providers/types.js';
import type { TurnLifecycle } from './turn-lifecycle.js';

/** Keep the normalized request (including post-pruning previews) separate from
 * transcript projections. Reinsert on access so iteration yields the oldest entries first. */
export function rememberPrefixEntry<T>(entries: Map<string, T>, key: string, value: T): void {
  entries.delete(key);
  entries.set(key, value);
}

export function getSentPrefixState(entries: Map<string, SentPrefixState>, key: string): SentPrefixState | null {
  const existing = entries.get(key);
  if (!existing) return null;
  rememberPrefixEntry(entries, key, existing);
  return existing;
}

/** A running conversation pins its prefix and fingerprint. If all keys are
 * pinned the final queued generation will trim again on settlement. */
export function trimPrefixEntries(entries: Map<string, unknown>, limit: number, turns: TurnLifecycle): void {
  if (entries.size <= limit) return;
  const active = Array.from(turns.busyIds(), id => `${id}:`);
  for (const key of entries.keys()) {
    if (!active.some(prefix => key.startsWith(prefix))) entries.delete(key);
    if (entries.size <= limit) break;
  }
}

export function invalidatePrefixCaches(
  agentId: string, sent: Map<string, SentPrefixState>, fingerprints: Map<string, RequestFingerprint>,
  history: ChatHistory, db: HostDatabase, reason: 'reset' | 'overflow' = 'reset',
): void {
  const prefix = `${agentId}:`;
  for (const entries of [sent, fingerprints]) {
    for (const key of entries.keys()) {
      if (key.startsWith(prefix)) entries.delete(key);
    }
  }
  // An overflow retries the same turn with the same system and tool catalog.
  // Keep explicit discoveries even when their ToolSearch receipt was archived.
  if (reason !== 'overflow') history.clearActivatedTools(agentId);
  try {
    // A baseline that depended on archived deltas must be refreshed, including
    // removals. An unchanged baseline can still receive new deltas normally.
    db.clearPromptBaselines(agentId, { changedOnly: reason === 'overflow' });
  } catch {
    // non-fatal during shutdown/tests with closed DB
  }
}

export function planRequestContext(
  contextCacheTracker: ContextCacheTracker, toolSpills: ToolSpillStore,
  agentId: string, messages: ChatMessage[], previous: SentPrefixState | null,
  maxContextTokens: number, signal: AbortSignal, scope: string, retentionMs: number,
  compactionSeq = 0,
) {
  const effectiveRetentionMs =
    contextCacheTracker.resolveEffectiveRetentionMs?.(scope, retentionMs) ?? retentionMs;
  return planContext(messages, {
    previous, maxContextTokens, signal, compactionSeq,
    isCold: (prefixMessages) => effectiveRetentionMs <= 0 ||
      contextCacheTracker.predict({ scope, prefixMessages, retentionMs: effectiveRetentionMs }) === 'likely-cold',
    onEvictOversized: (message) => {
      const record = toolSpills.save(agentId, message.name || 'tool', message.content);
      return toolSpills.formatPreview(message.content, record, { headChars: 400, tailChars: 200 });
    },
  });
}
