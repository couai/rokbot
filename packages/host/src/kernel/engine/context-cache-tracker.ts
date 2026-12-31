/**
 * KV prefix-cache tracking and economic rebuild break-even decision.
 * Ported and trimmed from `host/runtime/context-cache-tracker.mjs`.
 */

import { createHash, type Hash } from 'node:crypto';
import type { ChatMessage } from '../providers/types.js';
import { estimateImageTokens, MAX_CONTEXT_IMAGES } from './image-context.js';

export const REBUILD_MIN_SAVED_TOKENS = 16_384;
export const REBUILD_MAX_STALE_IMAGES = MAX_CONTEXT_IMAGES;
export const UNCACHED_REBUILD_MIN_SAVED_TOKENS = 3_000;
export const MAX_OBSERVED_RETENTION_MS = 60 * 60_000;
const MAX_PREFIX_LOOKBACK = 256;
const DEFAULT_MAX_OBSERVED_SCOPES = 128;
const MIN_OBSERVED_HIT_TOKENS = 4_096;
const MIN_OBSERVED_HIT_RATIO = 0.5;
const MIN_COLD_MISS_INPUT_TOKENS = 8_192;
const MAX_COLD_MISS_RATIO = 0.1;
const MIN_COLD_MISS_ELAPSED_MS = 60_000;
const OBSERVED_TTL_PADDING_MS = 60_000;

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

const SCALAR_DIGEST_KEYS = new Set([
  'role',
  'content',
  'cachePrefixLength',
  'volatileTail',
  'turnContinuation',
  'toolCallId',
  'name',
  'isError',
  'reasoning',
]);

interface ScalarMessageDigestMemo {
  proto: object | null;
  keyCount: number;
  role: unknown;
  content: string;
  cachePrefixLength: unknown;
  volatileTail: unknown;
  turnContinuation: unknown;
  toolCallId: unknown;
  name: unknown;
  isError: unknown;
  reasoning: unknown;
  digest: string;
}

const CHILD_SLOT = Symbol('child');
const MAX_MEMO_NODES = 256;
const MAX_MEMO_KEYS_PER_NODE = 64;

type TreeNodeCheck =
  | {
      kind: 'array';
      node: unknown[];
      proto: object | null;
      length: number;
      values: unknown[];
      children: object[];
    }
  | {
      kind: 'object';
      node: Record<string, unknown>;
      proto: object | null;
      keys: string[];
      values: unknown[];
      children: object[];
    };

interface TreeDigestMemo {
  frozen: boolean;
  checks: TreeNodeCheck[];
  digest: string;
}

const scalarDigestMemo = new WeakMap<object, ScalarMessageDigestMemo>();
const treeDigestMemo = new WeakMap<object, TreeDigestMemo>();

function isSafeScalar(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function updateCanonicalHash(hash: Hash, value: unknown, seen: Set<object>): void {
  if (value === null || value === undefined) {
    hash.update('N');
    return;
  }
  switch (typeof value) {
    case 'boolean':
      hash.update(value ? 'T' : 'F');
      return;
    case 'number':
      hash.update('D');
      if (Number.isFinite(value)) {
        hash.update(value === 0 ? '0' : String(value));
      } else {
        hash.update('null');
      }
      return;
    case 'string':
      hash.update('S');
      hash.update(String(value.length));
      hash.update(':');
      hash.update(value);
      return;
    case 'object': {
      const obj = value as Record<string, unknown>;
      if (seen.has(obj)) {
        hash.update('C');
        return;
      }
      seen.add(obj);
      if (typeof (obj as { toJSON?: unknown }).toJSON === 'function') {
        updateCanonicalHash(hash, (obj as { toJSON: () => unknown }).toJSON(), seen);
        seen.delete(obj);
        return;
      }
      if (Array.isArray(obj)) {
        hash.update('[');
        hash.update(String(obj.length));
        hash.update(':');
        for (let i = 0; i < obj.length; i++) {
          updateCanonicalHash(hash, obj[i], seen);
          hash.update(',');
        }
        hash.update(']');
        seen.delete(obj);
        return;
      }
      const keys = Object.keys(obj).sort();
      hash.update('{');
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        const prop = obj[k];
        if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
        hash.update(String(k.length));
        hash.update(':');
        hash.update(k);
        hash.update('=');
        updateCanonicalHash(hash, prop, seen);
        hash.update(';');
      }
      hash.update('}');
      seen.delete(obj);
      return;
    }
    default:
      hash.update('N');
  }
}

function computeCanonicalDigest(value: unknown): string {
  const hash = createHash('sha256');
  updateCanonicalHash(hash, value, new Set());
  return hash.digest('hex');
}

function captureTreeChecks(root: object): { frozen: boolean; checks: TreeNodeCheck[] } | null {
  const checks: TreeNodeCheck[] = [];
  const ancestors = new Set<object>();
  const visited = new Set<object>();
  let allFrozen = true;

  const visit = (node: object): boolean => {
    if (ancestors.has(node)) return false;
    if (visited.has(node)) return true;
    if (checks.length >= MAX_MEMO_NODES) return false;
    const proto = Object.getPrototypeOf(node);
    if (Array.isArray(node)) {
      if (proto !== Array.prototype) return false;
      const keys = Object.keys(node);
      if (keys.length !== node.length) return false;
      ancestors.add(node);
      visited.add(node);
      if (!Object.isFrozen(node)) allFrozen = false;
      const values: unknown[] = new Array(node.length);
      const children: object[] = [];
      const check: TreeNodeCheck = {
        kind: 'array',
        node,
        proto,
        length: node.length,
        values,
        children,
      };
      checks.push(check);
      for (let i = 0; i < node.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(node, i);
        if (!desc || desc.get || desc.set) {
          ancestors.delete(node);
          return false;
        }
        const item = desc.value;
        if (isSafeScalar(item)) {
          values[i] = item;
        } else if (item && typeof item === 'object') {
          values[i] = CHILD_SLOT;
          children.push(item as object);
          if (!visit(item as object)) {
            ancestors.delete(node);
            return false;
          }
        } else {
          ancestors.delete(node);
          return false;
        }
      }
      ancestors.delete(node);
      return true;
    }

    if (proto !== Object.prototype && proto !== null) return false;
    const rec = node as Record<string, unknown>;
    if (typeof rec.toJSON === 'function') return false;
    const keys = Object.keys(rec);
    if (keys.length > MAX_MEMO_KEYS_PER_NODE) return false;
    ancestors.add(node);
    visited.add(node);
    if (!Object.isFrozen(node)) allFrozen = false;
    const values: unknown[] = new Array(keys.length);
    const children: object[] = [];
    const check: TreeNodeCheck = {
      kind: 'object',
      node: rec,
      proto,
      keys,
      values,
      children,
    };
    checks.push(check);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const desc = Object.getOwnPropertyDescriptor(rec, k);
      if (!desc || desc.get || desc.set) {
        ancestors.delete(node);
        return false;
      }
      const prop = desc.value;
      if (isSafeScalar(prop)) {
        values[i] = prop;
      } else if (prop && typeof prop === 'object') {
        values[i] = CHILD_SLOT;
        children.push(prop as object);
        if (!visit(prop as object)) {
          ancestors.delete(node);
          return false;
        }
      } else {
        ancestors.delete(node);
        return false;
      }
    }
    ancestors.delete(node);
    return true;
  };

  if (!visit(root)) return null;
  return { frozen: allFrozen, checks };
}

function verifyTreeMemo(memo: TreeDigestMemo): boolean {
  if (memo.frozen) return true;
  for (let i = 0; i < memo.checks.length; i++) {
    const check = memo.checks[i]!;
    if (Object.getPrototypeOf(check.node) !== check.proto) return false;
    if (check.kind === 'array') {
      const arr = check.node;
      if (arr.length !== check.length) return false;
      let childIdx = 0;
      for (let j = 0; j < check.length; j++) {
        const expected = check.values[j];
        const actual = arr[j];
        if (expected === CHILD_SLOT) {
          if (actual !== check.children[childIdx++]) return false;
        } else if (!Object.is(actual, expected)) {
          return false;
        }
      }
    } else {
      const obj = check.node;
      const keys = Object.keys(obj);
      if (keys.length !== check.keys.length) return false;
      let childIdx = 0;
      for (let j = 0; j < keys.length; j++) {
        const k = keys[j]!;
        if (k !== check.keys[j]) return false;
        const expected = check.values[j];
        const actual = obj[k];
        if (expected === CHILD_SLOT) {
          if (actual !== check.children[childIdx++]) return false;
        } else if (!Object.is(actual, expected)) {
          return false;
        }
      }
    }
  }
  return true;
}

export function messageDigest(message: unknown): string {
  if (message && typeof message === 'object') {
    if (!Array.isArray(message)) {
      const rec = message as Record<string, unknown>;
      const proto = Object.getPrototypeOf(message);
      if ((proto === Object.prototype || proto === null) && typeof rec.content === 'string') {
        const keys = Object.keys(rec);
        if (
          keys.length <= SCALAR_DIGEST_KEYS.size &&
          keys.every((k) => SCALAR_DIGEST_KEYS.has(k) && isSafeScalar(rec[k]))
        ) {
          const cached = scalarDigestMemo.get(message);
          if (
            cached &&
            cached.proto === proto &&
            cached.keyCount === keys.length &&
            Object.is(cached.role, rec.role) &&
            cached.content === rec.content &&
            Object.is(cached.cachePrefixLength, rec.cachePrefixLength) &&
            Object.is(cached.volatileTail, rec.volatileTail) &&
            Object.is(cached.turnContinuation, rec.turnContinuation) &&
            Object.is(cached.toolCallId, rec.toolCallId) &&
            Object.is(cached.name, rec.name) &&
            Object.is(cached.isError, rec.isError) &&
            Object.is(cached.reasoning, rec.reasoning)
          ) {
            return cached.digest;
          }
          const digest = computeCanonicalDigest(message);
          scalarDigestMemo.set(message, {
            proto,
            keyCount: keys.length,
            role: rec.role,
            content: rec.content,
            cachePrefixLength: rec.cachePrefixLength,
            volatileTail: rec.volatileTail,
            turnContinuation: rec.turnContinuation,
            toolCallId: rec.toolCallId,
            name: rec.name,
            isError: rec.isError,
            reasoning: rec.reasoning,
            digest,
          });
          return digest;
        }
      }
    }

    const cachedTree = treeDigestMemo.get(message);
    if (cachedTree && verifyTreeMemo(cachedTree)) {
      return cachedTree.digest;
    }
    const captured = captureTreeChecks(message);
    const digest = computeCanonicalDigest(message);
    if (captured) {
      treeDigestMemo.set(message, {
        frozen: captured.frozen,
        checks: captured.checks,
        digest,
      });
    }
    return digest;
  }
  return computeCanonicalDigest(message);
}

/** Bounded in-memory prefix cache tracker storing only SHA-256 hashes and timestamps. */
export class ContextCacheTracker {
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly maxObservedTtlScopes: number;
  private readonly entries = new Map<string, { scope: string; at: number; count: number }>();
  private readonly countRefs = new Map<number, number>();
  private readonly observedWarmTtlByScope = new Map<string, number>();

  constructor(opts: { now?: () => number; maxEntries?: number; maxObservedTtlScopes?: number } = {}) {
    const maxEntries = opts.maxEntries ?? 256;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error('Invalid cache metadata limit');
    }
    const maxObservedTtlScopes = opts.maxObservedTtlScopes ?? DEFAULT_MAX_OBSERVED_SCOPES;
    if (!Number.isInteger(maxObservedTtlScopes) || maxObservedTtlScopes < 1) {
      throw new Error('Invalid observed TTL scope limit');
    }
    this.now = opts.now ?? Date.now;
    this.maxEntries = maxEntries;
    this.maxObservedTtlScopes = maxObservedTtlScopes;
  }

  clear(): void {
    this.entries.clear();
    this.countRefs.clear();
    this.observedWarmTtlByScope.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  /** Effective retention combines nominal provider TTL with any longer warm hit observed for `scope`. */
  resolveEffectiveRetentionMs(scope: string, baseRetentionMs: number): number {
    if (!Number.isFinite(baseRetentionMs) || baseRetentionMs <= 0) return 0;
    const learned = this.observedWarmTtlByScope.get(scope);
    if (learned !== undefined) {
      this.observedWarmTtlByScope.delete(scope);
      this.observedWarmTtlByScope.set(scope, learned);
    }
    return Math.max(baseRetentionMs, learned ?? 0);
  }

  private setObservedWarmTtl(scope: string, ttlMs: number): void {
    this.observedWarmTtlByScope.delete(scope);
    this.observedWarmTtlByScope.set(scope, ttlMs);
    while (this.observedWarmTtlByScope.size > this.maxObservedTtlScopes) {
      const oldest = this.observedWarmTtlByScope.keys().next().value;
      if (oldest === undefined) break;
      this.observedWarmTtlByScope.delete(oldest);
    }
  }

  private incrementCount(count: number): void {
    this.countRefs.set(count, (this.countRefs.get(count) ?? 0) + 1);
  }

  private decrementCount(count: number): void {
    const next = (this.countRefs.get(count) ?? 0) - 1;
    if (next <= 0) this.countRefs.delete(count);
    else this.countRefs.set(count, next);
  }

  private matchPrefix(
    scope: string,
    items: readonly unknown[],
    isDigests: boolean,
    needFullKey: boolean,
  ): { key: string; matched?: { scope: string; at: number; count: number } } | null {
    const len = items.length;
    const minCount = Math.max(0, len - MAX_PREFIX_LOOKBACK);
    let hasCandidateLength = false;
    if (this.entries.size > 0) {
      for (const c of this.countRefs.keys()) {
        if (c >= minCount && c <= len) {
          hasCandidateLength = true;
          break;
        }
      }
    }
    if (!hasCandidateLength && !needFullKey) return null;

    const hash = createHash('sha256').update(`${scope}\n`);
    let matched: { scope: string; at: number; count: number } | undefined;
    let key = '';

    if (hasCandidateLength && minCount === 0 && this.countRefs.has(0)) {
      const digestHex = len === 0 ? hash.digest('hex') : hash.copy().digest('hex');
      if (len === 0) key = digestHex;
      const entry = this.entries.get(digestHex);
      if (entry) matched = entry;
    }

    for (let i = 0; i < len; i++) {
      const itemDigest = isDigests
        ? (items as readonly string[])[i]!
        : messageDigest((items as readonly unknown[])[i]);
      hash.update(`${itemDigest}\n`);
      const count = i + 1;
      const isLast = count === len;
      if (hasCandidateLength && count >= minCount && this.countRefs.has(count)) {
        const digestHex = isLast ? hash.digest('hex') : hash.copy().digest('hex');
        if (isLast) key = digestHex;
        const entry = this.entries.get(digestHex);
        if (entry) matched = entry;
      } else if (isLast && needFullKey) {
        key = hash.digest('hex');
      }
    }

    if (!key && needFullKey) {
      key = hash.digest('hex');
    }
    return { key, matched };
  }

  predict(opts: {
    scope?: string;
    prefixMessages?: readonly unknown[];
    retentionMs?: number;
  } = {}): 'unknown' | 'likely-warm' | 'likely-cold' {
    const retentionMs = opts.retentionMs;
    if (!retentionMs || retentionMs <= 0 || !Number.isFinite(retentionMs)) return 'unknown';
    if (this.entries.size === 0) return 'likely-cold';

    const result = this.matchPrefix(opts.scope ?? '', opts.prefixMessages ?? [], false, false);
    const matched = result?.matched;
    if (!matched) return 'likely-cold';
    return this.now() - matched.at < retentionMs ? 'likely-warm' : 'likely-cold';
  }

  record(
    opts: { scope?: string; at?: number } & (
      | { prefixMessages?: readonly unknown[]; prefixDigests?: never }
      | { prefixDigests: readonly string[]; prefixMessages?: never }
    ) = {},
    observedCacheReadTokens?: number | null,
    observedInputTokens?: number | null,
  ): { observedReuse: boolean | null } {
    const scope = opts.scope ?? '';
    const isDigests = Boolean(opts.prefixDigests);
    const items = opts.prefixDigests ?? opts.prefixMessages ?? [];
    const count = items.length;
    const { key, matched } = this.matchPrefix(scope, items, isDigests, true)!;

    const timestamp = typeof opts.at === 'number' && Number.isFinite(opts.at) ? opts.at : this.now();
    const hasCacheReadTokens =
      typeof observedCacheReadTokens === 'number' &&
      Number.isFinite(observedCacheReadTokens) &&
      observedCacheReadTokens >= 0;
    const hasInputTokens =
      typeof observedInputTokens === 'number' &&
      Number.isFinite(observedInputTokens) &&
      observedInputTokens > 0;

    if (matched && hasCacheReadTokens) {
      const elapsedMs = timestamp - matched.at;
      const prevTtl = this.observedWarmTtlByScope.get(scope) ?? 0;
      const isSignificantHit =
        observedCacheReadTokens >= MIN_OBSERVED_HIT_TOKENS &&
        (!hasInputTokens || observedCacheReadTokens / observedInputTokens! >= MIN_OBSERVED_HIT_RATIO);
      if (isSignificantHit && elapsedMs > 0) {
        const nextTtl = Math.min(
          MAX_OBSERVED_RETENTION_MS,
          Math.max(prevTtl, elapsedMs + OBSERVED_TTL_PADDING_MS),
        );
        this.setObservedWarmTtl(scope, nextTtl);
      } else {
        const isExplicitColdMiss =
          observedCacheReadTokens === 0 ||
          (hasInputTokens &&
            observedInputTokens! >= MIN_COLD_MISS_INPUT_TOKENS &&
            observedCacheReadTokens < MAX_COLD_MISS_RATIO * observedInputTokens!);
        if (
          isExplicitColdMiss &&
          prevTtl > 0 &&
          elapsedMs >= MIN_COLD_MISS_ELAPSED_MS &&
          elapsedMs < prevTtl
        ) {
          this.observedWarmTtlByScope.delete(scope);
        }
      }
    }

    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.entries.set(key, { scope, at: Math.max(previous.at, timestamp), count: previous.count });
    } else {
      this.entries.set(key, { scope, at: timestamp, count });
      this.incrementCount(count);
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        const removed = this.entries.get(oldest);
        this.entries.delete(oldest);
        if (removed) this.decrementCount(removed.count);
      }
    }
    return {
      observedReuse: observedCacheReadTokens == null ? null : observedCacheReadTokens > 0,
    };
  }
}
