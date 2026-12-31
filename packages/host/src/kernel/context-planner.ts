import type { ChatMessage, ToolCall, ToolSpec } from './providers/types.js';
import {
  estimateChatMessagesSize, messageDigest, rebuildPaysOff,
} from './engine/context-cache-tracker.js';
import {
  imageSourceIdentity,
  MAX_CONTEXT_IMAGES,
  optimizeMessageImages,
  planContextImages,
  TOOL_SCREENSHOT_OBSERVATION_PREFIX,
} from './engine/image-context.js';
import {
  estimateMessagesTokens, pruneHistoricalToolResults, pruneToolMessagesForWindow, type PruneHistoricalToolResultsOptions,
} from './context-pruning.js';

export type ContextRebuildReason = 'none' | 'compacted' | 'image_batch_evicted' | 'tool_pruned' | 'window_stepped';
type ToolMessage = Extract<ChatMessage, { role: 'tool' }>;

export interface SentPrefixState {
  /** One source identity per wire position, even for an omitted image or a tool preview. */
  sourceHashes: string[];
  messages: ChatMessage[];
  rebuiltTokens: number;
  appends: number;
  compactionSeq?: number;
  prunedTools?: ReadonlyMap<string, ToolMessage>;
  tools?: ToolSpec[];
  baseToolCount?: number;
  model?: string;
  providerId?: string;
}

export interface ContextPlan {
  messages: ChatMessage[];
  nextSentState: SentPrefixState;
  rebuildReason: ContextRebuildReason;
  estimatedTokens: number;
  /** Resolve the actual candidate's image budget before each provider attempt. */
  selectMessagesForProvider: (maxImages?: number) => ChatMessage[];
}

interface ContextPlanOptions {
  previous?: SentPrefixState | null;
  maxContextTokens: number;
  compactionSeq?: number;
  signal?: AbortSignal;
  isCold?: (prefix: ChatMessage[]) => boolean;
  onEvictOversized?: PruneHistoricalToolResultsOptions['onEvictOversized'];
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

type CachedMessageDigestEntry =
  | {
      role: 'assistant';
      frozen: boolean;
      content: string;
      hasToolCalls: boolean;
      toolCalls: ToolCall[] | undefined;
      toolCallsFrozen: boolean;
      toolCallsChecks: TreeNodeCheck[] | null;
      digest: string;
    }
  | {
      role: 'tool';
      frozen: boolean;
      toolCallId: string;
      name: string;
      content: string;
      isError: boolean;
      digest: string;
    };

const stableMessageDigestMemo = new WeakMap<ChatMessage, CachedMessageDigestEntry>();

function isSafeMemoScalar(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function hasPlainDataProperties(obj: object, keys: readonly string[]): boolean {
  for (let i = 0; i < keys.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(obj, keys[i]!);
    if (desc && (desc.get || desc.set)) return false;
  }
  return true;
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
      checks.push({ kind: 'array', node, proto, length: node.length, values, children });
      for (let i = 0; i < node.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(node, i);
        if (!desc || desc.get || desc.set) {
          ancestors.delete(node);
          return false;
        }
        const item = desc.value;
        if (isSafeMemoScalar(item)) {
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
    checks.push({ kind: 'object', node: rec, proto, keys, values, children });
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const desc = Object.getOwnPropertyDescriptor(rec, k);
      if (!desc || desc.get || desc.set) {
        ancestors.delete(node);
        return false;
      }
      const prop = desc.value;
      if (isSafeMemoScalar(prop)) {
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

function verifyTreeChecks(checks: TreeNodeCheck[]): boolean {
  for (let i = 0; i < checks.length; i++) {
    const check = checks[i]!;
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

// The transcript contains neither the assistant's private thinking nor optional
// false flags. Keep those differences out of the *source* key only. The actual
// sent snapshot and provider cache tracker always use the full request.
export function stablePrefixMessageDigest(msg: ChatMessage): string {
  if (!msg || typeof msg !== 'object') {
    return messageDigest(msg);
  }
  if (msg.role === 'assistant') {
    const cached = stableMessageDigestMemo.get(msg);
    if (cached && cached.role === 'assistant') {
      if (cached.frozen) return cached.digest;
      if (
        Object.is(cached.content, msg.content) &&
        (cached.hasToolCalls
          ? msg.toolCalls === cached.toolCalls &&
            (cached.toolCallsFrozen || verifyTreeChecks(cached.toolCallsChecks!))
          : !msg.toolCalls)
      ) {
        return cached.digest;
      }
    }
    const digest = messageDigest({
      role: msg.role,
      content: msg.content,
      ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}),
    });
    const proto = Object.getPrototypeOf(msg);
    if (
      (proto === Object.prototype || proto === null) &&
      isSafeMemoScalar(msg.content) &&
      hasPlainDataProperties(msg, ['role', 'content', 'toolCalls'])
    ) {
      const hasToolCalls = Boolean(msg.toolCalls);
      if (!hasToolCalls) {
        stableMessageDigestMemo.set(msg, {
          role: 'assistant',
          frozen: Object.isFrozen(msg),
          content: msg.content,
          hasToolCalls: false,
          toolCalls: undefined,
          toolCallsFrozen: true,
          toolCallsChecks: null,
          digest,
        });
      } else if (typeof msg.toolCalls === 'object' && msg.toolCalls !== null) {
        const captured = captureTreeChecks(msg.toolCalls);
        if (captured) {
          stableMessageDigestMemo.set(msg, {
            role: 'assistant',
            frozen: Object.isFrozen(msg) && captured.frozen,
            content: msg.content,
            hasToolCalls: true,
            toolCalls: msg.toolCalls,
            toolCallsFrozen: captured.frozen,
            toolCallsChecks: captured.frozen ? null : captured.checks,
            digest,
          });
        }
      }
    }
    return digest;
  }
  if (msg.role === 'tool') {
    const cached = stableMessageDigestMemo.get(msg);
    if (cached && cached.role === 'tool') {
      if (cached.frozen) return cached.digest;
      if (
        Object.is(cached.toolCallId, msg.toolCallId) &&
        Object.is(cached.name, msg.name) &&
        Object.is(cached.content, msg.content) &&
        cached.isError === (msg.isError === true)
      ) {
        return cached.digest;
      }
    }
    const digest = messageDigest({
      role: msg.role,
      toolCallId: msg.toolCallId,
      name: msg.name,
      content: msg.content,
      ...(msg.isError === true ? { isError: true } : {}),
    });
    const proto = Object.getPrototypeOf(msg);
    if (
      (proto === Object.prototype || proto === null) &&
      isSafeMemoScalar(msg.toolCallId) &&
      isSafeMemoScalar(msg.name) &&
      isSafeMemoScalar(msg.content) &&
      isSafeMemoScalar(msg.isError) &&
      hasPlainDataProperties(msg, ['role', 'toolCallId', 'name', 'content', 'isError'])
    ) {
      stableMessageDigestMemo.set(msg, {
        role: 'tool',
        frozen: Object.isFrozen(msg),
        toolCallId: msg.toolCallId,
        name: msg.name,
        content: msg.content,
        isError: msg.isError === true,
        digest,
      });
    }
    return digest;
  }
  return messageDigest(msg);
}

// Only instructions inserted by the Host may survive a transcript reconstruction
// without a corresponding user row. Never infer provenance from user-controlled text.
const reminders = new WeakSet<ChatMessage>();
const syntheticTimeAnchors = new WeakSet<ChatMessage>();
export function contextReminder(message: ChatMessage): ChatMessage {
  reminders.add(message);
  return message;
}

export function isContextReminder(message: ChatMessage): boolean {
  return reminders.has(message);
}

export function markSyntheticTimeAnchor(message: ChatMessage): ChatMessage {
  syntheticTimeAnchors.add(message);
  return message;
}

export function isSyntheticTimeAnchor(message: ChatMessage): boolean {
  return syntheticTimeAnchors.has(message);
}

// A recovery notice starting a new turn is also a contextReminder, but must
// still end reasoning replay. Only mid-turn nudges carry this private marker.
export function turnReminder(message: ChatMessage): ChatMessage {
  return contextReminder(message.role === 'user' ? { ...message, turnContinuation: true } : message);
}

function sourceKey(message: ChatMessage): string {
  const digest = imageSourceIdentity(message) ?? stablePrefixMessageDigest(message);
  return reminders.has(message) ? 'reminder:' + digest : digest;
}

function snapshot(message: ChatMessage): ChatMessage {
  // Never cache references to the loop's mutable tool call accumulator.
  if (message.role === 'assistant') return structuredClone(message);
  if (message.role === 'user' && message.images) {
    return { ...message, images: message.images.map((image) => ({ ...image })) };
  }
  return { ...message };
}

/**
 * Shallow/safe clone for handoff/fork snapshots that preserves private WeakSet
 * provenance tags (`reminders` and synthetic time-anchor markers).
 */
export function cloneMessagePreservingMarkers(message: ChatMessage): ChatMessage {
  const copy = snapshot(message);
  if (reminders.has(message)) reminders.add(copy);
  if (syntheticTimeAnchors.has(message)) syntheticTimeAnchors.add(copy);
  return copy;
}

const IMAGE_OPTIMIZE_CONCURRENCY = 4;

async function optimizeMessageImagesBounded(
  images: ChatMessage[],
  startIndex: number,
  signal?: AbortSignal,
): Promise<ChatMessage[]> {
  let imageCount = 0;
  for (let i = startIndex; i < images.length; i++) {
    const m = images[i]!;
    if (m.role === 'user' && Array.isArray(m.images)) {
      imageCount += m.images.length;
    }
  }
  if (imageCount <= 1) {
    return optimizeMessageImages(images, { startIndex, prune: false, signal });
  }
  if ((process.env.ROKBOT_IMAGE_OPTIMIZE ?? process.env.GROKBOT_IMAGE_OPTIMIZE) === '0') {
    return images;
  }

  let lastAssistantIndex = -1;
  for (let i = images.length - 1; i >= 0; i--) {
    if (images[i]?.role === 'assistant') {
      lastAssistantIndex = i;
      break;
    }
  }
  let currentUserTurnStart = -1;
  for (let i = images.length - 1; i >= 0; i--) {
    const msg = images[i];
    if (msg?.role === 'user' && !msg.turnContinuation && !msg.content.startsWith(TOOL_SCREENSHOT_OBSERVATION_PREFIX)) {
      currentUserTurnStart = i;
      break;
    }
  }
  if (currentUserTurnStart !== -1) {
    while (currentUserTurnStart > 0) {
      const prev = images[currentUserTurnStart - 1];
      if (prev?.role === 'user' && !prev.turnContinuation && !prev.content.startsWith(TOOL_SCREENSHOT_OBSERVATION_PREFIX)) {
        currentUserTurnStart -= 1;
      } else {
        break;
      }
    }
  }

  const output = images.slice();
  let anyChanged = false;
  const imageJobs: Array<() => Promise<void>> = [];
  const messageCommits: Array<() => void> = [];
  for (let i = startIndex; i < images.length; i++) {
    const msg = images[i]!;
    if (msg.role !== 'user' || !Array.isArray(msg.images) || msg.images.length === 0) continue;
    const isToolScreenshot = msg.content.startsWith(TOOL_SCREENSHOT_OBSERVATION_PREFIX);
    const isCurrentTurn = isToolScreenshot ? i > lastAssistantIndex : currentUserTurnStart !== -1 && i >= currentUserTurnStart;
    const nextImages = msg.images.slice();
    let msgChanged = false;
    for (let j = 0; j < msg.images.length; j++) {
      const img = msg.images[j]!;
      imageJobs.push(async () => {
        signal?.throwIfAborted();
        const synthetic: ChatMessage[] = isCurrentTurn
          ? [{ role: 'assistant', content: '' }, { ...msg, images: [img] }]
          : [{ ...msg, images: [img] }, { role: 'assistant', content: '' }];
        const res = await optimizeMessageImages(synthetic, {
          startIndex: isCurrentTurn ? 1 : 0,
          prune: false,
          signal,
        });
        const outMsg = res[isCurrentTurn ? 1 : 0];
        const optimizedImg = outMsg?.role === 'user' ? outMsg.images?.[0] : undefined;
        if (optimizedImg && optimizedImg !== img) {
          nextImages[j] = optimizedImg;
          msgChanged = true;
        }
      });
    }
    messageCommits.push(() => {
      if (msgChanged) {
        output[i] = { ...msg, images: nextImages };
        anyChanged = true;
      }
    });
  }

  let cursor = 0;
  const workers = Math.min(IMAGE_OPTIMIZE_CONCURRENCY, imageJobs.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < imageJobs.length) {
        signal?.throwIfAborted();
        const job = imageJobs[cursor++]!;
        await job();
      }
    }),
  );
  for (const commit of messageCommits) commit();
  return anyChanged ? output : images;
}

/**
 * Plan exactly once per call. Only this function chooses a prefix, evicts images,
 * or replaces tool results. The caller commits nextSentState after a successful
 * stream, so failed attempts and cancelled generations cannot advance it.
 */
export async function planContext(raw: ChatMessage[], opts: ContextPlanOptions): Promise<ContextPlan> {
  opts.signal?.throwIfAborted();
  const compactionSeq = opts.compactionSeq ?? 0;
  const compacted = compactionSeq !== (opts.previous?.compactionSeq ?? 0);
  const prev = compacted ? null : opts.previous;
  const hashes = raw.map(sourceKey);
  let wire = 0;
  let source = 0;
  if (prev) {
    // Live steps include the reminders. A fresh transcript does not. Reuse only
    // the notices anchored to an unbroken sequence of verified source messages.
    const limit = Math.min(prev.messages.length, prev.sourceHashes.length);
    let verifiedWire = 0;
    let verifiedSource = 0;
    while (wire < limit) {
      const key = prev.sourceHashes[wire]!;
      if (source < hashes.length && key === hashes[source]) {
        source++;
        wire++;
        verifiedWire = wire;
        verifiedSource = source;
      } else if (key.startsWith('reminder:') && wire > 0) {
        wire++;
      } else {
        break;
      }
    }
    if (wire < limit || source >= hashes.length) {
      wire = verifiedWire;
      source = verifiedSource;
    }
  }
  const prefix = prev?.messages.slice(0, wire) ?? [];
  const sourceHashes = [...(prev?.sourceHashes.slice(0, wire) ?? []), ...hashes.slice(source)];
  const input = [...prefix, ...raw.slice(source)];
  let reason: ContextRebuildReason = compacted ? 'compacted'
    : prev && wire !== prev.messages.length ? 'window_stepped' : 'none';

  // Chat Completions and DeepSeek Messages only replay unsigned reasoning
  // within the current turn. Don't budget or fingerprint expired thoughts.
  // Signed/redacted blocks have their own provider-specific replay rules.
  const turnStart = input.findLastIndex(m => m.role === 'user' && !m.turnContinuation);
  for (let i = 0; i < turnStart; i++) {
    const msg = input[i]!;
    if (msg.role !== 'assistant' || msg.thinkingBlocks?.length) continue;
    if (msg.reasoning === undefined && msg.reasoningOrigin === undefined) continue;
    const format = msg.reasoningOrigin?.apiFormat;
    if (format === 'openai-responses') continue;
    const { reasoning, reasoningOrigin, ...visible } = msg;
    input[i] = visible;
  }

  // An edit or stepped transcript window may move a retained result to a
  // different offset. Its key includes call ID, tool name, error flag and payload.
  const prunedTools = new Map<string, ToolMessage>();
  if (prev?.prunedTools?.size) {
    for (let i = 0; i < input.length; i++) {
      if (input[i]!.role !== 'tool') continue;
      const key = sourceHashes[i]!;
      const preview = prev.prunedTools.get(key);
      if (preview) {
        input[i] = preview;
        prunedTools.set(key, preview);
      }
    }
  }

  const images = planContextImages(input, {
    onEvict: () => { if (reason === 'none') reason = 'image_batch_evicted'; },
  });
  const prepared = await optimizeMessageImagesBounded(images, wire, opts.signal);
  opts.signal?.throwIfAborted();
  const pruning = {
    maxContextTokens: opts.maxContextTokens,
    preserve: (i: number) => prunedTools.has(sourceHashes[i]!),
  };
  // Evaluate economics without writing spill files. Commit spill previews only
  // if the batch is actually selected. Never run an economic rebuild on raw
  // history: that would rehydrate earlier evictions or recompress sent images.
  let batch = pruneHistoricalToolResults(prepared, pruning);
  if (batch !== prepared && prev && reason === 'none') {
    const kept = estimateChatMessagesSize(prepared);
    const fresh = estimateChatMessagesSize(batch);
    if (kept.tokens < opts.maxContextTokens &&
        !rebuildPaysOff(kept, fresh, prev.rebuiltTokens, prev.appends, opts.isCold?.(input.slice(0, wire)) ?? false)) {
      batch = prepared;
    }
  }
  if (batch !== prepared && opts.onEvictOversized) {
    batch = pruneHistoricalToolResults(prepared, { ...pruning, onEvictOversized: opts.onEvictOversized });
  }
  let window = pruneToolMessagesForWindow(batch, {
    ...pruning,
    preserve: (i) => batch[i] !== prepared[i] || prunedTools.has(sourceHashes[i]!),
  });
  if (window.prunedCount > 0 && prev && reason === 'none') {
    // Match pruneToolMessagesForWindow's token estimator so numeric/punctuation-heavy
    // logs are not falsely treated as >= 90% full by the conservative char estimator.
    const keptEstTokens = estimateMessagesTokens(batch);
    const hardLimit = Math.floor(opts.maxContextTokens * 0.90);
    if (
      keptEstTokens < hardLimit &&
      !rebuildPaysOff(
        estimateChatMessagesSize(batch),
        estimateChatMessagesSize(window.messages),
        prev.rebuiltTokens,
        prev.appends,
        opts.isCold?.(input.slice(0, wire)) ?? false,
      )
    ) {
      window = { messages: batch, prunedCount: 0, estimatedTokens: keptEstTokens };
    }
  }
  const messages = window.messages.map((message, i) => {
    const sent = i < wire && message === prefix[i] ? message : snapshot(message);
    if (sent.role === 'tool' && message !== prepared[i]) {
      prunedTools.set(sourceHashes[i]!, sent);
      if (reason === 'none') reason = 'tool_pruned';
    }
    return sent;
  });
  const warm = prev && reason === 'none';
  const nextSentState: SentPrefixState = {
    sourceHashes, messages, compactionSeq,
    rebuiltTokens: warm ? prev.rebuiltTokens : estimateChatMessagesSize(messages).tokens,
    appends: warm ? prev.appends + 1 : 0,
    ...(prunedTools.size ? { prunedTools } : {}),
  };
  // Fallback candidates may impose a smaller limit. Always start from the
  // original plan, so a failed attempt cannot evict images for the next one.
  const base = { messages, nextSentState, rebuildReason: reason, estimatedTokens: window.estimatedTokens };
  const plan: ContextPlan = {
    ...base,
    selectMessagesForProvider(maxImages) {
      const selected = maxImages && maxImages > 0 && maxImages < MAX_CONTEXT_IMAGES
        ? planContextImages(messages, { maxImages }) : messages;
      if (selected === messages) {
        if (plan.messages !== messages) Object.assign(plan, base);
      } else {
        plan.messages = selected;
        plan.estimatedTokens = estimateMessagesTokens(selected);
        plan.rebuildReason = reason === 'none' ? 'image_batch_evicted' : reason;
        plan.nextSentState = {
          ...nextSentState, messages: selected, appends: 0, rebuiltTokens: estimateChatMessagesSize(selected).tokens,
        };
      }
      return plan.messages;
    },
  };
  return plan;
}
