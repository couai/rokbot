import { createHash } from 'node:crypto';
import { estimateImageTokens, extractImagePayload } from './image-context.mjs';
import { fileKind } from './model-common.mjs';

export const REBUILD_MIN_SAVED_TOKENS = 16_384;
export const REBUILD_MAX_STALE_IMAGES = 2;
export const UNCACHED_REBUILD_MIN_SAVED_TOKENS = 3_000;

const MAX_PREFIX_LOOKBACK = 256;

/**
 * Provider-neutral conservative text token estimate modeled on Rakazo's estimateTextTokens.
 */
export function estimateTextTokens(text) {
  if (typeof text !== 'string' || !text.length) return 0;
  let total = 0;
  let previous = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const kind =
      code >= 97 && code <= 122 ? 1
        : code >= 65 && code <= 90 ? 2
          : code >= 48 && code <= 57 ? 3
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

function safeJsonStringify(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/**
 * Estimate total tokens and image count for a CoreMessage array.
 */
export function estimateMessagesSize(messages) {
  if (!Array.isArray(messages) || !messages.length) return { tokens: 0, images: 0 };
  let tokens = 0;
  let images = 0;

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    tokens += 4;
    if (typeof message.content === 'string') {
      tokens += estimateTextTokens(message.content);
      continue;
    }
    if (!Array.isArray(message.content)) continue;

    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text') {
        tokens += estimateTextTokens(part.text);
      } else if (part.type === 'image' || (part.type === 'file' && fileKind(part) === 'image')) {
        images += 1;
        const payload = extractImagePayload(part);
        tokens += estimateImageTokens(payload?.bytes);
      } else if (part.type === 'tool-result') {
        if (part.result !== undefined) {
          tokens += estimateTextTokens(safeJsonStringify(part.result));
        }
        if (Array.isArray(part.experimental_content)) {
          for (const item of part.experimental_content) {
            if (item?.type === 'image') {
              images += 1;
              const payload = extractImagePayload(item);
              tokens += estimateImageTokens(payload?.bytes);
            } else {
              tokens += estimateTextTokens(safeJsonStringify(item));
            }
          }
        }
      } else {
        tokens += estimateTextTokens(safeJsonStringify(part));
      }
    }
  }

  return { tokens, images };
}

/**
 * Decide whether breaking the provider's KV prefix cache to drop stale content pays off.
 * Mirrors Rakazo's economic break-even model: stale^2 >= 25 * fresh * growth, plus a tight
 * stale-image cap because lingering images severely penalize TTFT.
 */
export function rebuildPaysOff(
  kept,
  fresh,
  rebuiltTokens,
  appends,
  cacheOff = false,
  {
    minSavedTokens = REBUILD_MIN_SAVED_TOKENS,
    maxStaleImages = REBUILD_MAX_STALE_IMAGES,
    uncachedMinSavedTokens = UNCACHED_REBUILD_MIN_SAVED_TOKENS,
  } = {},
) {
  const stale = Math.max(0, kept.tokens - fresh.tokens);
  const growth = Math.max(0, kept.tokens - rebuiltTokens) / (Math.max(0, appends) + 1);
  if (cacheOff && stale >= uncachedMinSavedTokens) return true;
  if (kept.images - fresh.images >= maxStaleImages) return true;
  return stale >= minSavedTokens && stale * stale >= 25 * Math.max(1, fresh.tokens) * growth;
}

export function messageDigest(message) {
  return createHash('sha256').update(safeJsonStringify(message) || 'null').digest('hex');
}

/**
 * Bounded in-memory prefix cache tracker storing only SHA-256 hashes and timestamps.
 */
export class ContextCacheTracker {
  constructor({ now = Date.now, maxEntries = 256 } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error('Invalid cache metadata limit');
    }
    this.now = now;
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  clear() {
    this.entries.clear();
  }

  get size() {
    return this.entries.size;
  }

  predict({ scope = '', prefixMessages = [], retentionMs } = {}) {
    if (!retentionMs || retentionMs <= 0 || !Number.isFinite(retentionMs)) return 'unknown';
    if (!this.entries.size) return 'likely-cold';

    const minCount = Math.max(0, prefixMessages.length - MAX_PREFIX_LOOKBACK);
    const hash = createHash('sha256').update(`${scope}\n`);
    let matched;
    if (minCount === 0) {
      matched = this.entries.get(hash.copy().digest('hex'));
    }
    for (let i = 0; i < prefixMessages.length; i++) {
      hash.update(`${messageDigest(prefixMessages[i])}\n`);
      const count = i + 1;
      if (count >= minCount) {
        const digestHex = count === prefixMessages.length
          ? hash.digest('hex')
          : hash.copy().digest('hex');
        const entry = this.entries.get(digestHex);
        if (entry) matched = entry;
      }
    }

    if (!matched) return 'likely-cold';
    return this.now() - matched.at < retentionMs ? 'likely-warm' : 'likely-cold';
  }

  record({ scope = '', prefixMessages = [], at } = {}, observedCacheReadTokens) {
    const hash = createHash('sha256').update(`${scope}\n`);
    for (let i = 0; i < prefixMessages.length; i++) {
      hash.update(`${messageDigest(prefixMessages[i])}\n`);
    }
    const key = hash.digest('hex');
    const timestamp = typeof at === 'number' && Number.isFinite(at) ? at : this.now();
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.entries.set(key, { scope, at: Math.max(previous.at, timestamp) });
    } else {
      this.entries.set(key, { scope, at: timestamp });
      while (this.entries.size > this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }
    return {
      observedReuse: observedCacheReadTokens == null ? null : observedCacheReadTokens > 0,
    };
  }
}
