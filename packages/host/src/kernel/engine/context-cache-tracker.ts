/**
 * KV prefix-cache tracking and economic rebuild break-even decision.
 * Ported and trimmed from `host/runtime/context-cache-tracker.mjs`.
 */

import { createHash } from 'node:crypto';
import type { ChatMessage } from '../providers/types.js';
import { estimateImageTokens, MAX_CONTEXT_IMAGES } from './image-context.js';

export const REBUILD_MIN_SAVED_TOKENS = 16_384;
export const REBUILD_MAX_STALE_IMAGES = MAX_CONTEXT_IMAGES;
export const UNCACHED_REBUILD_MIN_SAVED_TOKENS = 3_000;
const MAX_PREFIX_LOOKBACK = 256;

export interface MessagesSize {
  tokens: number;
  images: number;
}

/** Provider-neutral conservative text token estimate. */
export function estimateTextTokens(text: string): number {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let total = 0;
  let previous = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const kind =
      code >= 97 && code <= 122
        ? 1
        : code >= 65 && code <= 90
          ? 2
          : code >= 48 && code <= 57
            ? 3
            : 0;
    if (code >= 128) total += code < 0x0590 ? 0.6 : 1.25;
    else if (kind === 3) total += 1;
    else if (kind === 0 && code > 32 && code < 127) total += 0.4;
    else total += 0.3;
    if (
      (previous === 1 && kind === 2) ||
      (previous === 3 && (kind === 1 || kind === 2)) ||
      ((previous === 1 || previous === 2) && kind === 3)
    ) {
      total += 1;
    }
    previous = kind;
  }
  return Math.min(Math.ceil(total), Buffer.byteLength(text, 'utf8'));
}

function safeJsonStringify(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/** Estimate total tokens and image count for a `ChatMessage[]`. */
export function estimateChatMessagesSize(messages: readonly ChatMessage[]): MessagesSize {
  if (!Array.isArray(messages) || messages.length === 0) return { tokens: 0, images: 0 };
  let tokens = 0;
  let images = 0;
  for (const m of messages) {
    tokens += 4 + estimateTextTokens(m.content ?? '');
    if (m.role === 'user' && m.images) {
      for (const img of m.images) {
        images += 1;
        const buf = img.base64 ? Buffer.from(img.base64.slice(0, 128), 'base64') : null;
        tokens += estimateImageTokens(buf);
      }
    } else if (m.role === 'assistant') {
      if (m.reasoning) tokens += estimateTextTokens(m.reasoning);
      if (m.toolCalls) tokens += estimateTextTokens(safeJsonStringify(m.toolCalls));
    }
  }
  return { tokens, images };
}

/**
 * Decide whether breaking the provider's KV prefix cache to drop stale content pays off:
 * `stale^2 >= 25 * fresh * growth`, plus a tight stale-image cap.
 */
export function rebuildPaysOff(
  kept: MessagesSize,
  fresh: MessagesSize,
  rebuiltTokens: number,
  appends: number,
  cacheOff = false,
  opts: {
    minSavedTokens?: number;
    maxStaleImages?: number;
    uncachedMinSavedTokens?: number;
  } = {},
): boolean {
  const minSavedTokens = opts.minSavedTokens ?? REBUILD_MIN_SAVED_TOKENS;
  const maxStaleImages = opts.maxStaleImages ?? REBUILD_MAX_STALE_IMAGES;
  const uncachedMinSavedTokens = opts.uncachedMinSavedTokens ?? UNCACHED_REBUILD_MIN_SAVED_TOKENS;
  const stale = Math.max(0, kept.tokens - fresh.tokens);
  const growth = Math.max(0, kept.tokens - rebuiltTokens) / (Math.max(0, appends) + 1);
  if (cacheOff && stale >= uncachedMinSavedTokens) return true;
  // This is an absolute resident-image limit, independent of batch size.
  if (kept.images > maxStaleImages && fresh.images < kept.images) return true;
  return stale >= minSavedTokens && stale * stale >= 25 * Math.max(1, fresh.tokens) * growth;
}

const ALLOWED_DIGEST_KEYS = new Set(['role', 'content', 'toolCallId', 'name', 'isError', 'reasoning']);
const messageDigestMemo = new WeakMap<object, { role: unknown; content: string; toolCallId: unknown; name: unknown; isError: unknown; reasoning: unknown; keyCount: number; digest: string }>();

export function messageDigest(message: unknown): string {
  if (message && typeof message === 'object' && !Array.isArray(message)) {
    const rec = message as Record<string, unknown>;
    const keys = Object.keys(rec);
    // Only memoize simple scalar-content messages with whitelisted keys so nested mutations or extra flags never hit stale hashes.
    if (typeof rec.content === 'string' && keys.length <= ALLOWED_DIGEST_KEYS.size && keys.every((k) => ALLOWED_DIGEST_KEYS.has(k))) {
      const cached = messageDigestMemo.get(message);
      if (
        cached &&
        cached.keyCount === keys.length &&
        cached.role === rec.role &&
        cached.content === rec.content &&
        cached.toolCallId === rec.toolCallId &&
        cached.name === rec.name &&
        cached.isError === rec.isError &&
        cached.reasoning === rec.reasoning
      ) {
        return cached.digest;
      }
      const digest = createHash('sha256').update(safeJsonStringify(message) || 'null').digest('hex');
      messageDigestMemo.set(message, {
        role: rec.role,
        content: rec.content,
        toolCallId: rec.toolCallId,
        name: rec.name,
        isError: rec.isError,
        reasoning: rec.reasoning,
        keyCount: keys.length,
        digest,
      });
      return digest;
    }
  }
  return createHash('sha256').update(safeJsonStringify(message) || 'null').digest('hex');
}

/** Bounded in-memory prefix cache tracker storing only SHA-256 hashes and timestamps. */
export class ContextCacheTracker {
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, { scope: string; at: number }>();

  constructor(opts: { now?: () => number; maxEntries?: number } = {}) {
    const maxEntries = opts.maxEntries ?? 256;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error('Invalid cache metadata limit');
    }
    this.now = opts.now ?? Date.now;
    this.maxEntries = maxEntries;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  predict(opts: {
    scope?: string;
    prefixMessages?: readonly unknown[];
    retentionMs?: number;
  } = {}): 'unknown' | 'likely-warm' | 'likely-cold' {
    const retentionMs = opts.retentionMs;
    if (!retentionMs || retentionMs <= 0 || !Number.isFinite(retentionMs)) return 'unknown';
    if (this.entries.size === 0) return 'likely-cold';

    const scope = opts.scope ?? '';
    const prefixMessages = opts.prefixMessages ?? [];
    const minCount = Math.max(0, prefixMessages.length - MAX_PREFIX_LOOKBACK);
    const hash = createHash('sha256').update(`${scope}\n`);
    let matched: { scope: string; at: number } | undefined;
    if (minCount === 0) {
      matched = this.entries.get(hash.copy().digest('hex'));
    }
    for (let i = 0; i < prefixMessages.length; i++) {
      hash.update(`${messageDigest(prefixMessages[i])}\n`);
      const count = i + 1;
      if (count >= minCount) {
        const digestHex =
          count === prefixMessages.length ? hash.digest('hex') : hash.copy().digest('hex');
        const entry = this.entries.get(digestHex);
        if (entry) matched = entry;
      }
    }
    if (!matched) return 'likely-cold';
    return this.now() - matched.at < retentionMs ? 'likely-warm' : 'likely-cold';
  }

  record(
    opts: { scope?: string; at?: number } & (
      | { prefixMessages?: readonly unknown[]; prefixDigests?: never }
      | { prefixDigests: readonly string[]; prefixMessages?: never }
    ) = {},
    observedCacheReadTokens?: number | null,
  ): { observedReuse: boolean | null } {
    const scope = opts.scope ?? '';
    const digests = opts.prefixDigests ?? (opts.prefixMessages ?? []).map(messageDigest);
    const hash = createHash('sha256').update(`${scope}\n`);
    for (const digest of digests) hash.update(`${digest}\n`);
    const key = hash.digest('hex');
    const timestamp = typeof opts.at === 'number' && Number.isFinite(opts.at) ? opts.at : this.now();
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.entries.set(key, { scope, at: Math.max(previous.at, timestamp) });
    } else {
      this.entries.set(key, { scope, at: timestamp });
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    return {
      observedReuse: observedCacheReadTokens == null ? null : observedCacheReadTokens > 0,
    };
  }
}
