import type { ChatMessage, ToolSpec } from './providers/types.js';
import {
  estimateChatMessagesSize, messageDigest, rebuildPaysOff,
} from './engine/context-cache-tracker.js';
import { imageSourceIdentity, MAX_CONTEXT_IMAGES, optimizeMessageImages, planContextImages } from './engine/image-context.js';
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

// The transcript contains neither the assistant's private thinking nor optional
// false flags. Keep those differences out of the *source* key only. The actual
// sent snapshot and provider cache tracker always use the full request.
export function stablePrefixMessageDigest(msg: ChatMessage): string {
  if (msg.role === 'assistant') {
    return messageDigest({ role: msg.role, content: msg.content, ...(msg.toolCalls ? { toolCalls: msg.toolCalls } : {}) });
  }
  if (msg.role === 'tool') {
    return messageDigest({
      role: msg.role, toolCallId: msg.toolCallId, name: msg.name, content: msg.content,
      ...(msg.isError === true ? { isError: true } : {}),
    });
  }
  return messageDigest(msg);
}

// Only instructions inserted by the Host may survive a transcript reconstruction
// without a corresponding user row. Never infer provenance from user-controlled text.
const reminders = new WeakSet<ChatMessage>();
export function contextReminder(message: ChatMessage): ChatMessage {
  reminders.add(message);
  return message;
}

export function isContextReminder(message: ChatMessage): boolean {
  return reminders.has(message);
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
    while (wire < prev.messages.length) {
      const key = prev.sourceHashes[wire]!;
      if (key === hashes[source]) source++;
      else if (!key.startsWith('reminder:') || wire === 0) break;
      wire++;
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
    const format = msg.reasoningOrigin?.apiFormat;
    if (format !== 'openai' && format !== 'anthropic') continue;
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
  const prepared = await optimizeMessageImages(images, { startIndex: wire, prune: false, signal: opts.signal });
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
