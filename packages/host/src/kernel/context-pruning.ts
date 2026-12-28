import type { ChatMessage } from './providers/types.js';
import { getToolHints } from './engine/tool-hints.js';
import { sliceEndUtf16Safe, truncateUtf16Safe } from '../util/text-safe.js';

/**
 * Context-window budget estimation and KV-cache-preserving historical tool-output pruning.
 *
 * Includes:
 * - `pruneToolMessagesForWindow`: emergency window-budget trimmer (backward-compatible).
 * - `pruneHistoricalToolResults`: two-phase fixed-batch eviction ported from `host/runtime/context-pruning.mjs`
 *   (Phase 1: superseding page-state/snapshot outputs; Phase 2: general oversized outputs with head+tail preview).
 */

export const OMITTED_TOOL_RESULT_MARKER = '[Earlier tool output omitted';
export const OMITTED_PAGE_STATE_NOTE =
  '[Earlier page/screen snapshot omitted; later tool results supersede it.]';

const PAGE_STATE_TOOL_RE =
  /(?:^|[._:/-])(?:browser_(?:navigate|snapshot|act)|computer_(?:observe|zoom|act|window)|playwright_(?:navigate|snapshot|click|type)|cua_(?:get_window_state|get_desktop_state|list_windows|list_apps|observe|zoom|act)|box_(?:screenshot|gui_action)|browsersnapshot|computeruse|screenshot)$/i;

const DEFAULT_PAGE_STATE_KEEP = 3;
const DEFAULT_PAGE_STATE_BATCH = 2;
const STALE_PAGE_STATE_MIN_CHARS = 1_000;

const DEFAULT_MAX_CHARS = 8_000;
const DEFAULT_KEEP_MIN = 4;
const DEFAULT_PRUNE_BATCH = 4;
const DEFAULT_PREVIEW_CHARS = 600;

export function isPageStateTool(toolName: string): boolean {
  if (typeof toolName !== 'string' || !toolName) return false;
  const policy = getToolHints(toolName)?.pruningPolicy;
  if (policy === 'ephemeral-snapshot') return true;
  if (policy === 'keep') return false;
  return PAGE_STATE_TOOL_RE.test(toolName);
}

export function estimateMessageTokens(msg: ChatMessage): number {
  let chars = (msg.content ?? '').length + 16;
  if (msg.role === 'assistant') {
    if (msg.reasoning) chars += msg.reasoning.length;
    if (msg.toolCalls) chars += JSON.stringify(msg.toolCalls).length;
  }
  const textTokens = Math.ceil(chars / 3.5);
  const imgTokens = msg.role === 'user' && msg.images ? msg.images.length * 1000 : 0;
  return textTokens + imgTokens;
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  let sum = 0;
  for (const m of messages) sum += estimateMessageTokens(m);
  return sum;
}

export function pruneToolMessagesForWindow(
  messages: ChatMessage[],
  opts: { maxContextTokens?: number; protectTailMessages?: number; maxOldToolChars?: number; preserve?: (index: number) => boolean } = {},
): { messages: ChatMessage[]; prunedCount: number; estimatedTokens: number } {
  const maxTokens = Math.max(8_000, opts.maxContextTokens ?? 128_000);
  const protectTail = Math.max(4, opts.protectTailMessages ?? 12);
  const maxOldChars = Math.max(200, opts.maxOldToolChars ?? 600);

  const initialTokens = estimateMessagesTokens(messages);
  if (initialTokens <= Math.floor(maxTokens * 0.78)) {
    return { messages, prunedCount: 0, estimatedTokens: initialTokens };
  }

  const cutoff = Math.max(1, messages.length - protectTail);
  let prunedCount = 0;
  const out = messages.map((m, idx) => {
    if (idx < cutoff && m.role === 'tool' && m.content.length > maxOldChars && !opts.preserve?.(idx)) {
      prunedCount += 1;
      const head = truncateUtf16Safe(m.content, Math.floor(maxOldChars * 0.7));
      return {
        ...m,
        content: `${head}\n...[pruned old tool output (${m.content.length} chars) to preserve context budget]`,
      };
    }
    return m;
  });

  return {
    messages: out,
    prunedCount,
    estimatedTokens: estimateMessagesTokens(out),
  };
}

// ---------------------------------------------------------------------------
// Two-phase KV-cache-preserving batch eviction (`host/runtime/context-pruning.mjs`)
// ---------------------------------------------------------------------------

function isAlreadyOmitted(text: string): boolean {
  return text.includes(OMITTED_TOOL_RESULT_MARKER) || text.includes(OMITTED_PAGE_STATE_NOTE);
}

function isToolResultError(msg: Extract<ChatMessage, { role: 'tool' }>): boolean {
  if (msg.isError === true) return true;
  const content = msg.content;
  if (content && content.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const err = parsed?.error;
      if (parsed && typeof parsed === 'object' && err !== undefined && err !== null && err !== '' && err !== false) {
        return true;
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return false;
}

function formatOmittedToolResult(text: string, previewChars: number): string {
  const origKb = (text.length / 1024).toFixed(1);
  const headChars = Math.max(0, Math.round(previewChars * (2 / 3)));
  const tailChars = Math.max(0, previewChars - headChars);
  const head = headChars > 0 ? truncateUtf16Safe(text, headChars) : '';
  const tail = tailChars > 0 ? sliceEndUtf16Safe(text, tailChars) : '';
  const marker = `${OMITTED_TOOL_RESULT_MARKER} (${origKb} KB -> ${previewChars} chars) to reduce context size; re-run the tool if needed.]`;
  return `${head}\n...\n${marker}\n...\n${tail}`;
}

function findProtectedBoundary(messages: readonly ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return i;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') return i;
  }
  return -1;
}

function selectBatchEvictions(
  indices: number[],
  protectedBoundary: number,
  minKeep: number,
  batchSize: number,
): number[] {
  const total = indices.length;
  if (total <= minKeep + batchSize) return [];
  const rawEvict = Math.floor((total - minKeep) / batchSize) * batchSize;
  if (rawEvict <= 0) return [];

  let protectedCount = 0;
  for (const idx of indices) {
    if (idx > protectedBoundary) protectedCount++;
  }
  const evictCount = Math.min(rawEvict, total - protectedCount);
  if (evictCount <= 0) return [];
  return indices.slice(0, evictCount).filter((idx) => idx <= protectedBoundary);
}

export interface PruneHistoricalToolResultsOptions {
  enabled?: boolean;
  pageStateKeep?: number;
  pageStateBatch?: number;
  maxChars?: number;
  minKeep?: number;
  batchSize?: number;
  previewChars?: number;
  maxContextTokens?: number;
  phase2ActivateRatio?: number;
  preserve?: (index: number) => boolean;
  onEvictOversized?: (msg: Extract<ChatMessage, { role: 'tool' }>, index: number) => string | undefined;
}

/**
 * Evict superseding page-state snapshots and oversized historical tool results in fixed batches
 * so prompt prefixes remain identical across turns, preserving KV prompt caching.
 */
export function pruneHistoricalToolResults(
  messages: ChatMessage[],
  options: PruneHistoricalToolResultsOptions = {},
): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const envOff = process.env.ROKBOT_TOOL_RESULT_PRUNE === '0';
  if (options.enabled === false || (options.enabled !== true && envOff)) {
    return messages;
  }

  const protectedBoundary = findProtectedBoundary(messages);

  // Phase 1: Superseding page-state / snapshot results.
  const pageStateKeep = Math.max(1, options.pageStateKeep ?? DEFAULT_PAGE_STATE_KEEP);
  const pageStateBatch = Math.max(1, options.pageStateBatch ?? DEFAULT_PAGE_STATE_BATCH);
  const pageStateIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== 'tool' || options.preserve?.(i)) continue;
    if (isToolResultError(m)) continue;
    if (!isPageStateTool(m.name)) continue;
    if (m.content.length >= STALE_PAGE_STATE_MIN_CHARS && !isAlreadyOmitted(m.content)) {
      pageStateIndices.push(i);
    }
  }
  const evictedPages = new Set(
    selectBatchEvictions(pageStateIndices, protectedBoundary, pageStateKeep, pageStateBatch),
  );
  const afterPageState =
    evictedPages.size > 0
      ? messages.map((m, idx) =>
          evictedPages.has(idx) && m.role === 'tool'
            ? { ...m, content: OMITTED_PAGE_STATE_NOTE }
            : m,
        )
      : messages;

  // Phase 2: General oversized tool outputs (> maxChars).
  if (
    typeof options.maxContextTokens === 'number' &&
    Number.isFinite(options.maxContextTokens) &&
    options.maxContextTokens > 0
  ) {
    const activateRatio =
      typeof options.phase2ActivateRatio === 'number' &&
      Number.isFinite(options.phase2ActivateRatio) &&
      options.phase2ActivateRatio > 0
        ? Math.min(1, options.phase2ActivateRatio)
        : 0.55;
    if (estimateMessagesTokens(afterPageState) < Math.floor(options.maxContextTokens * activateRatio)) {
      return afterPageState;
    }
  }
  const maxChars = Math.max(100, options.maxChars ?? DEFAULT_MAX_CHARS);
  const minKeep = Math.max(1, options.minKeep ?? DEFAULT_KEEP_MIN);
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_PRUNE_BATCH);
  const previewChars = Math.max(32, options.previewChars ?? DEFAULT_PREVIEW_CHARS);

  const largeIndices: number[] = [];
  for (let i = 0; i < afterPageState.length; i++) {
    const m = afterPageState[i]!;
    if (m.role !== 'tool' || options.preserve?.(i)) continue;
    if (isToolResultError(m)) continue;
    if (m.content.length > maxChars && !isAlreadyOmitted(m.content)) {
      largeIndices.push(i);
    }
  }
  const evictedLarge = new Set(
    selectBatchEvictions(largeIndices, protectedBoundary, minKeep, batchSize),
  );
  if (evictedLarge.size === 0) return afterPageState;

  return afterPageState.map((m, idx) => {
    if (!evictedLarge.has(idx) || m.role !== 'tool') return m;
    if (options.onEvictOversized && !m.content.includes('spillId="')) {
      try {
        const custom = options.onEvictOversized(m, idx);
        if (custom) return { ...m, content: custom };
      } catch {
        // fall back to inline preview
      }
    }
    return { ...m, content: formatOmittedToolResult(m.content, previewChars) };
  });
}
