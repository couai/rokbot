/**
 * Anthropic Messages API streaming adapter (`apiFormat: 'anthropic'`).
 * POSTs to `{baseUrl}/messages` with `x-api-key` and `anthropic-version: 2023-06-01`.
 *
 * Hardened with `claudeTraits` (Claude 4.6+ adaptive thinking + `output_config.effort`,
 * Claude 3.7-4.5 `budget_tokens`), all-or-nothing signed thinking replay with provenance
 * isolation, `redacted_thinking` / empty-thinking signature support, 4-slot prompt cache
 * breakpoints with canonicalized JSON schemas, and optional-param / replay 400 fallback.
 */

import { isOpenRouterBaseUrl } from '../model-catalog.js';
import {
  canonicalizeJson,
  isCompactionSummarySystemContent,
  isLoopbackBaseUrl,
  sortToolsDeterministically,
} from './canonical-json.js';
import { isReplayRejectedError, isValidFunctionName, redactApiKey } from './model-errors.js';
import { claudeTraits, explicitEffort, normalizeModelId, supportedClaudeEffort } from './model-policy.js';
import {
  driveSseStream,
  joinUrl,
  makeCallId,
  parseCompleteToolArgs,
  parseToolArgs,
  pickErrorMessage,
  safeJson,
  type DoneReason,
  type SseEvent,
  type StreamDecoder,
} from './sse-lines.js';
import { ThinkTagSplitter } from './think-tag-filter.js';
import {
  createProviderAdaptationState,
  ProviderError,
  type ChatMessage,
  type FetchLike,
  type LlmProvider,
  type ProviderAdaptationState,
  type ProviderConfig,
  type StreamEvent,
  type StreamRequest,
  type ThinkingBlock,
  type ToolSpec,
  type Usage,
} from './types.js';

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

interface CanonicalJsonMemo {
  frozen: boolean;
  checks: TreeNodeCheck[];
  canonical: unknown;
}

type AnthropicCacheControl = { type: 'ephemeral'; ttl?: '1h' };

interface AnthropicMappedTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: AnthropicCacheControl;
}

interface AnthropicCachedToolBundle {
  arrayFrozen: boolean;
  snapshot: ToolSpec[];
  allFrozen: boolean;
  toolChecks: Array<{ frozen: boolean; checks: TreeNodeCheck[] }> | null;
  unsortedTools?: readonly AnthropicMappedTool[];
  sortedToolOrder?: 'session';
  sortedBaseTools?: readonly AnthropicMappedTool[];
  withCacheControl5m?: readonly AnthropicMappedTool[];
  withCacheControl1h?: readonly AnthropicMappedTool[];
}

const canonicalArgsMemo = new WeakMap<object, CanonicalJsonMemo>();
const frozenTreeCache = new WeakMap<object, boolean>();
const mappedWireToolCache = new WeakMap<ToolSpec, AnthropicMappedTool>();
const anthropicToolBundleCache = new WeakMap<readonly ToolSpec[], AnthropicCachedToolBundle>();

function isSafeMemoScalar(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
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

function freezeCanonicalTree<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeCanonicalTree(child);
    Object.freeze(value);
  }
  return value;
}

/** Memoize canonical JSON normalization for immutable or verified-unchanged argument trees. */
function cachedCanonicalizeJson(value: unknown): unknown {
  if (!value || typeof value !== 'object') {
    return canonicalizeJson(value);
  }
  const cached = canonicalArgsMemo.get(value);
  if (cached && (cached.frozen || verifyTreeChecks(cached.checks))) {
    return cached.canonical;
  }
  const captured = captureTreeChecks(value);
  const canonical = canonicalizeJson(value);
  if (captured) {
    canonicalArgsMemo.set(value, {
      frozen: captured.frozen,
      checks: captured.checks,
      canonical: freezeCanonicalTree(canonical),
    });
  }
  return canonical;
}

function isDeeplyFrozen(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== 'object') return true;
  if (frozenTreeCache.get(value) === true) return true;
  if (seen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  seen.add(value);
  for (const child of Object.values(value)) {
    if (!isDeeplyFrozen(child, seen)) return false;
  }
  seen.delete(value);
  frozenTreeCache.set(value, true);
  return true;
}

function mapAnthropicWireTool(t: ToolSpec): AnthropicMappedTool {
  if (Object.isFrozen(t)) {
    const cached = mappedWireToolCache.get(t);
    if (cached) return cached;
    const mapped: AnthropicMappedTool = Object.freeze({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    });
    mappedWireToolCache.set(t, mapped);
    return mapped;
  }
  return Object.freeze({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  });
}

function appendCacheControlToLastTool(
  baseTools: readonly AnthropicMappedTool[],
  cacheControl: AnthropicCacheControl,
): readonly AnthropicMappedTool[] {
  if (baseTools.length === 0) return baseTools;
  const out = baseTools.slice();
  const lastIdx = out.length - 1;
  out[lastIdx] = Object.freeze({
    ...out[lastIdx]!,
    cache_control: Object.freeze({ ...cacheControl }),
  });
  return Object.freeze(out);
}

function resolveAnthropicTools(
  tools: readonly ToolSpec[] | undefined,
  toolOrder: 'session' | undefined,
  cacheControl: AnthropicCacheControl | null,
): readonly AnthropicMappedTool[] {
  if (!tools || tools.length === 0) {
    return [];
  }
  const existing = anthropicToolBundleCache.get(tools);
  if (
    existing &&
    (existing.arrayFrozen ||
      (existing.snapshot.length === tools.length &&
        existing.snapshot.every((t, i) => t === tools[i]))) &&
    (existing.allFrozen ||
      (existing.toolChecks !== null &&
        existing.toolChecks.every((tc) => tc.frozen || verifyTreeChecks(tc.checks))))
  ) {
    if (!cacheControl) {
      if (!existing.unsortedTools) {
        existing.unsortedTools = Object.freeze(tools.map(mapAnthropicWireTool));
      }
      return existing.unsortedTools;
    }
    if (existing.sortedBaseTools === undefined || existing.sortedToolOrder !== toolOrder) {
      existing.sortedBaseTools = Object.freeze(
        sortToolsDeterministically(tools, toolOrder).map(mapAnthropicWireTool),
      );
      existing.sortedToolOrder = toolOrder;
      existing.withCacheControl5m = undefined;
      existing.withCacheControl1h = undefined;
    }
    if (cacheControl.ttl === '1h') {
      if (!existing.withCacheControl1h) {
        existing.withCacheControl1h = appendCacheControlToLastTool(existing.sortedBaseTools, cacheControl);
      }
      return existing.withCacheControl1h;
    }
    if (!existing.withCacheControl5m) {
      existing.withCacheControl5m = appendCacheControlToLastTool(existing.sortedBaseTools, cacheControl);
    }
    return existing.withCacheControl5m;
  }

  const arrayFrozen = Object.isFrozen(tools);
  const allFrozen = tools.every((t) => isDeeplyFrozen(t));
  let toolChecks: Array<{ frozen: boolean; checks: TreeNodeCheck[] }> | null = null;
  if (!allFrozen) {
    const capturedList: Array<{ frozen: boolean; checks: TreeNodeCheck[] }> = [];
    let ok = true;
    for (const t of tools) {
      const cap = captureTreeChecks(t);
      if (!cap) {
        ok = false;
        break;
      }
      capturedList.push(cap);
    }
    if (ok) toolChecks = capturedList;
  }

  const bundle: AnthropicCachedToolBundle = {
    arrayFrozen,
    snapshot: arrayFrozen ? [] : tools.slice(),
    allFrozen,
    toolChecks,
  };

  let result: readonly AnthropicMappedTool[];
  if (!cacheControl) {
    const unsorted = Object.freeze(tools.map(mapAnthropicWireTool));
    bundle.unsortedTools = unsorted;
    result = unsorted;
  } else {
    const sortedBase = Object.freeze(
      sortToolsDeterministically(tools, toolOrder).map(mapAnthropicWireTool),
    );
    bundle.sortedBaseTools = sortedBase;
    bundle.sortedToolOrder = toolOrder;
    const withCc = appendCacheControlToLastTool(sortedBase, cacheControl);
    if (cacheControl.ttl === '1h') {
      bundle.withCacheControl1h = withCc;
    } else {
      bundle.withCacheControl5m = withCc;
    }
    result = withCc;
  }

  if (allFrozen || toolChecks !== null) {
    anthropicToolBundleCache.set(tools, bundle);
  }

  return result;
}

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;
const INTERLEAVED_BETA = 'interleaved-thinking-2025-05-14';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

const THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32000,
  ultra: 32000,
  persistent: 32000,
};

const OPTIONAL_PARAMS = ['fallbacks', 'thinking.display', 'output_config'] as const;

interface PendingToolBlock {
  index: number;
  id: string;
  name: string;
  argsJson: string;
  initialInput?: Record<string, unknown>;
}

function completedToolCall(pending: PendingToolBlock, args: Record<string, unknown>, providerId: string): StreamEvent {
  if (!isValidFunctionName(pending.name)) {
    throw new ProviderError('Model response included an invalid function name', 502, false, providerId);
  }
  return { type: 'tool-call', call: { id: pending.id, name: pending.name, arguments: args } };
}

interface PendingThinkingBlock {
  thinking: string;
  signature: string;
  redacted?: boolean;
}

function resolveCacheControl(req: StreamRequest): { type: 'ephemeral'; ttl?: '1h' } | null {
  if (!req.promptCache) return null;
  const raw =
    req.cacheTtl ??
    process.env.ROKBOT_ANTHROPIC_CACHE_TTL ??
    process.env.ROKBOT_CACHE_TTL ??
    '';
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === '1h') return { type: 'ephemeral', ttl: '1h' };
  return { type: 'ephemeral' };
}

function isAnthropicThinkingBlock(tb: ThinkingBlock, providerId: string, model: string): boolean {
  const origin = tb.origin;
  if (origin?.providerId && origin.providerId !== providerId) return false;
  const route = origin?.requestModel ?? origin?.model;
  if (route && route !== model) return false;
  if (origin?.apiFormat) return origin.apiFormat === 'anthropic';
  return Boolean(tb.signature || tb.redactedData);
}

type Block = Record<string, unknown>;

function isThinking(block: Block): boolean {
  return block.type === 'thinking' || block.type === 'redacted_thinking';
}

function buildMessagesAndSystem(
  messages: ChatMessage[],
  opts: {
    providerId: string;
    stripThinking: boolean;
    model: string;
    deepSeek: boolean;
    cacheControl: { type: 'ephemeral'; ttl?: '1h' } | null;
  },
): {
  system?: string | Array<Record<string, unknown>>;
  mapped: Array<{ role: string; content: unknown }>;
  replayedThinking: boolean;
} {
  // All-or-nothing signed thinking replay: only replay if EVERY Anthropic thinking block carries a signature/data.
  const anthropicBlocks: ThinkingBlock[] = [];
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.thinkingBlocks) continue;
    for (const tb of m.thinkingBlocks) {
      if (isAnthropicThinkingBlock(tb, opts.providerId, opts.model)) {
        anthropicBlocks.push(tb);
      }
    }
  }
  const replayThinking =
    !opts.stripThinking &&
    anthropicBlocks.length > 0 &&
    anthropicBlocks.every((tb) =>
      tb.redactedData ? tb.redactedData.length > 0 : typeof tb.signature === 'string' && tb.signature.length > 0,
    );

  // DeepSeek can stream unsigned thinking. Only replay it for an active
  // tool loop on the exact route that produced it, never as visible text.
  const lastUser = opts.deepSeek
    ? messages.findLastIndex(m => m.role === 'user' && !m.turnContinuation) : -1;
  let replayedThinking = false;
  let systemPrefixLength = 0;
  const systemParts: string[] = [];
  const pendingVolatile: string[] = [];
  let firstUser: Block | undefined;
  let lastStable: Block | undefined;
  const mapped: Array<{ role: string; content: unknown }> = [];
  const flushVolatile = () => {
    if (pendingVolatile.length === 0) return;
    const wrapped = `<system-reminder>\n${pendingVolatile.join('\n\n')}\n</system-reminder>`;
    pendingVolatile.length = 0;
    pushMerged('user', [{ type: 'text', text: wrapped }], true);
  };
  const toBlocks = (c: unknown): Record<string, unknown>[] => {
    if (Array.isArray(c)) return c as Record<string, unknown>[];
    if (typeof c === 'string' && c.length > 0) return [{ type: 'text', text: c }];
    return [];
  };
  const pushMerged = (role: 'user' | 'assistant', content: string | Block[], continuation = false) => {
    const blocks = Array.isArray(content) ? content : content.length > 0 ? [{ type: 'text', text: content }] : [];
    if (blocks.length === 0) return;
    if (opts.cacheControl && !continuation) {
      let sawEligibleTextOrToolResult = false;
      let lastMediaBlock: Block | undefined;
      for (const block of blocks) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() &&
            !/^\s*<system[-_](?:reminder|message)\b/i.test(block.text)) {
          if (role === 'user') firstUser ??= block;
          lastStable = block;
          sawEligibleTextOrToolResult = true;
        } else if (block.type === 'tool_result' && block.content) {
          lastStable = block;
          sawEligibleTextOrToolResult = true;
        } else if (role === 'user' && (block.type === 'image' || block.type === 'document')) {
          lastMediaBlock = block;
        }
      }
      if (role === 'user' && !sawEligibleTextOrToolResult && lastMediaBlock) {
        firstUser ??= lastMediaBlock;
        lastStable = lastMediaBlock;
      }
    }
    const prev = mapped[mapped.length - 1];
    if (prev && prev.role === role) {
      const merged = toBlocks(prev.content);
      // Tool results must precede *all* text and images, even if guidance
      // was interleaved with parallel results. Keep both groups in order.
      if (role === 'user' && blocks[0]?.type === 'tool_result' && merged.at(-1)?.type !== 'tool_result') {
        merged.splice(merged.findIndex(b => b.type !== 'tool_result'), 0, ...blocks);
      } else if (role === 'assistant' && blocks.some(isThinking)) {
        merged.push(...blocks);
        prev.content = [...merged.filter(isThinking), ...merged.filter(b => !isThinking(b))];
        return;
      } else {
        merged.push(...blocks);
      }
      prev.content = merged;
      return;
    }
    if (!Array.isArray(content) && !opts.cacheControl) {
      mapped.push({ role, content });
    } else {
      mapped.push({ role, content: blocks });
    }
  };

  for (const [index, m] of messages.entries()) {
    switch (m.role) {
      case 'system':
        if (
          opts.cacheControl &&
          (m.volatileTail || isCompactionSummarySystemContent(m.content))
        ) {
          if (m.content) pendingVolatile.push(m.content);
          break;
        }
        if (m.content) {
          if (!systemParts.length) {
            const end = m.cachePrefixLength;
            systemPrefixLength = end && end > 0 && end < m.content.length ? end : m.content.length;
          }
          systemParts.push(m.content);
        }
        break;
      case 'user': {
        flushVolatile();
        if (!m.images || m.images.length === 0) {
          pushMerged('user', m.content || '', m.turnContinuation);
        } else {
          const blocks: Record<string, unknown>[] = m.images.map((img) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.mimeType,
              data: img.base64,
            },
          }));
          if (m.content !== '') {
            blocks.push({ type: 'text', text: m.content });
          }
          pushMerged('user', blocks, m.turnContinuation);
        }
        break;
      }
      case 'assistant': {
        flushVolatile();
        const hasReplayableThinking =
          replayThinking &&
          Boolean(m.thinkingBlocks?.some((tb) => isAnthropicThinkingBlock(tb, opts.providerId, opts.model)));
        const hasToolCalls = Boolean(m.toolCalls && m.toolCalls.length > 0);
        const origin = m.reasoningOrigin;
        const unsigned = opts.deepSeek && !opts.stripThinking && hasToolCalls &&
          !m.thinkingBlocks?.length && lastUser >= 0 && index > lastUser &&
          origin?.apiFormat === 'anthropic' && origin.providerId === opts.providerId &&
          origin.model === opts.model && m.reasoning;
        if (!hasToolCalls && !hasReplayableThinking) {
          if (m.content.length > 0) {
            pushMerged('assistant', m.content);
          }
        } else {
          const blocks: Record<string, unknown>[] = [];
          if (unsigned) blocks.push({ type: 'thinking', thinking: unsigned });
          if (hasReplayableThinking && m.thinkingBlocks) {
            for (const tb of m.thinkingBlocks) {
              if (!isAnthropicThinkingBlock(tb, opts.providerId, opts.model)) continue;
              if (tb.redactedData) {
                blocks.push(
                  tb.origin?.emptyThinking
                    ? { type: 'thinking', thinking: '', signature: tb.redactedData }
                    : { type: 'redacted_thinking', data: tb.redactedData },
                );
              } else if (tb.thinking || tb.signature) {
                blocks.push({
                  type: 'thinking',
                  thinking: tb.thinking,
                  ...(tb.signature ? { signature: tb.signature } : {}),
                });
              }
            }
          }
          if (blocks.length) replayedThinking = true;
          if (m.content !== '') {
            blocks.push({ type: 'text', text: m.content });
          }
          for (const tc of m.toolCalls ?? []) {
            blocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: opts.cacheControl ? cachedCanonicalizeJson(tc.arguments) : tc.arguments,
            });
          }
          pushMerged('assistant', blocks);
        }
        break;
      }
      case 'tool': {
        flushVolatile();
        const block: Record<string, unknown> = {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: m.content,
        };
        if (m.isError) block.is_error = true;
        pushMerged('user', [block]);
        break;
      }
    }
  }
  flushVolatile();

  // Anthropic Messages API requires the first message to use the "user" role.
  if (mapped.length > 0 && mapped[0]!.role === 'assistant') {
    mapped.unshift({
      role: 'user',
      content: opts.cacheControl ? [{ type: 'text', text: '[Conversation started]' }] : '[Conversation started]',
    });
  }

  let system: string | Array<Record<string, unknown>> | undefined;
  if (systemParts.length > 0) {
    const joined = systemParts.join('\n\n');
    if (opts.cacheControl) {
      // Keep bot/session details and later compaction summaries out of the
      // shared cache entry. Preserve the exact original text and separators.
      system = [{ type: 'text', text: joined.slice(0, systemPrefixLength), cache_control: { ...opts.cacheControl } }];
      if (systemPrefixLength < joined.length) {
        const suffix = joined.slice(systemPrefixLength);
        system.push({
          type: 'text',
          text: suffix,
          ...(!firstUser && suffix.trim().length > 0 ? { cache_control: { ...opts.cacheControl } } : {}),
        });
      }
    } else {
      system = joined;
    }
  }

  if (opts.cacheControl) {
    // Four slots at most: tools, shared system, initial request, and the
    // latest completed block for Claude's backward prefix lookup. DeepSeek
    // caches implicitly: moving a no-op marker only changes replayed history.
    if (firstUser) firstUser.cache_control = { ...opts.cacheControl };
    if (lastStable && !opts.deepSeek) lastStable.cache_control = { ...opts.cacheControl };
  }

  return {
    system,
    mapped,
    replayedThinking,
  };
}

function mapStopReason(raw: unknown, sawToolUse: boolean, finished: boolean): DoneReason {
  switch (raw) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'pause_turn':
    case 'refusal':
    case 'content_filter':
      return 'error';
    case undefined:
    case null:
      if (!finished) return 'error';
      return sawToolUse ? 'tool_calls' : 'stop';
    default:
      return 'error';
  }
}

function isRetryableStreamError(data: Record<string, unknown>): boolean {
  const err = data.error as Record<string, unknown> | undefined;
  const kind = typeof err?.type === 'string' ? err.type : undefined;
  if (
    kind === 'invalid_request_error' ||
    kind === 'authentication_error' ||
    kind === 'permission_error' ||
    kind === 'not_found_error'
  ) {
    return false;
  }
  return true;
}

class AnthropicDecoder implements StreamDecoder {
  finished = false;
  private readonly pendingBlocks = new Map<number, PendingToolBlock>();
  private readonly pendingThinking = new Map<number, PendingThinkingBlock>();
  private readonly thinkSplitter = new ThinkTagSplitter();
  private sawToolUse = false;
  private stopReason: unknown;
  private rawUncachedInput = 0;
  pendingUsage?: Usage;
  private responseModel: string;
  private toolCallStartEmitted = false;
  private pendingToolCallStartName?: string;

  constructor(
    private readonly providerId: string,
    private readonly requestModel: string,
    private readonly apiKey?: string,
  ) {
    this.responseModel = requestModel;
  }

  consumeStartedToolCallName(): string | undefined {
    const name = this.pendingToolCallStartName;
    this.pendingToolCallStartName = undefined;
    return name;
  }

  private thinkingOrigin() {
    return {
      apiFormat: 'anthropic' as const,
      providerId: this.providerId,
      model: this.responseModel,
      ...(this.responseModel !== this.requestModel ? { requestModel: this.requestModel } : {}),
    };
  }

  private mergeUsage(raw: Record<string, unknown>): void {
    const prev = this.pendingUsage ?? { input: 0, output: 0 };
    if (typeof raw.input_tokens === 'number' && Number.isFinite(raw.input_tokens)) {
      this.rawUncachedInput = raw.input_tokens;
    }
    const cacheRead =
      typeof raw.cache_read_input_tokens === 'number'
        ? raw.cache_read_input_tokens
        : prev.cacheRead;
    const creation = raw.cache_creation as Record<string, unknown> | undefined;
    const creation5m =
      typeof creation?.ephemeral_5m_input_tokens === 'number' ? creation.ephemeral_5m_input_tokens : 0;
    const creation1h =
      typeof creation?.ephemeral_1h_input_tokens === 'number' ? creation.ephemeral_1h_input_tokens : 0;
    const rawCacheWrite =
      typeof raw.cache_creation_input_tokens === 'number' ? raw.cache_creation_input_tokens : undefined;
    const breakdownSum = creation5m + creation1h;
    const cacheWrite =
      rawCacheWrite !== undefined || breakdownSum > 0
        ? Math.max(rawCacheWrite ?? 0, breakdownSum)
        : prev.cacheWrite;
    const next: Usage = {
      input: this.rawUncachedInput + (cacheRead ?? 0) + (cacheWrite ?? 0),
      output: typeof raw.output_tokens === 'number' ? raw.output_tokens : prev.output,
    };
    if (cacheRead !== undefined) next.cacheRead = cacheRead;
    if (cacheWrite !== undefined) next.cacheWrite = cacheWrite;
    // Some Messages gateways report this subset of output separately.
    // Never infer a zero count from an absent field or add it to output.
    const details = raw.output_tokens_details as Record<string, unknown> | undefined;
    const completion = raw.completion_tokens_details as Record<string, unknown> | undefined;
    const reasoning = [completion?.reasoning_tokens, raw.reasoning_tokens,
      details?.reasoning_tokens, raw.reasoning_output_tokens].find(
      (n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
    ) ?? prev.reasoning;
    if (reasoning !== undefined) next.reasoning = reasoning;
    this.pendingUsage = next;
  }

  push(ev: SseEvent): StreamEvent[] {
    const trimmed = ev.data.trim();
    if (!trimmed) return [];

    const parsed = safeJson(trimmed);
    if (!parsed || typeof parsed !== 'object') return [];
    const data = parsed as Record<string, unknown>;
    const eventType =
      typeof data.type === 'string' && data.type
        ? data.type
        : data.error ? 'error' : ev.event ?? '';

    switch (eventType) {
      case 'message_start': {
        const msg = data.message as Record<string, unknown> | undefined;
        if (typeof msg?.model === 'string' && msg.model) {
          this.responseModel = msg.model;
        }
        if (msg?.usage && typeof msg.usage === 'object') {
          this.mergeUsage(msg.usage as Record<string, unknown>);
        }
        return [];
      }

      case 'content_block_start': {
        const index = typeof data.index === 'number' ? data.index : 0;
        const block = data.content_block as Record<string, unknown> | undefined;
        if (!block) return [];
        switch (block.type) {
          case 'tool_use': {
            this.sawToolUse = true;
            const flushed = this.thinkSplitter.finish();
            const toolName = typeof block.name === 'string' ? block.name : '';
            if (!this.toolCallStartEmitted && isValidFunctionName(toolName)) {
              this.toolCallStartEmitted = true;
              this.pendingToolCallStartName = toolName;
            }
            this.pendingBlocks.set(index, {
              index,
              id: typeof block.id === 'string' && block.id ? block.id : makeCallId('toolu'),
              name: toolName,
              argsJson: '',
              initialInput: block.input && typeof block.input === 'object' && !Array.isArray(block.input)
                ? block.input as Record<string, unknown> : undefined,
            });
            return flushed;
          }
          case 'text':
            if (typeof block.text === 'string' && block.text.length > 0) {
              return this.thinkSplitter.push(block.text);
            }
            return [];
          case 'thinking':
          case 'thought':
          case 'reasoning': {
            const sig = typeof block.signature === 'string' ? block.signature : '';
            const txt =
              typeof block.thinking === 'string'
                ? block.thinking
                : typeof block.thought === 'string'
                  ? block.thought
                  : typeof block.reasoning === 'string'
                    ? block.reasoning
                    : typeof block.text === 'string'
                      ? block.text
                      : '';
            this.pendingThinking.set(index, { thinking: txt, signature: sig });
            if (txt.length > 0) {
              return [{ type: 'reasoning', delta: txt }];
            }
            return [];
          }
          case 'redacted_thinking': {
            const redacted = typeof block.data === 'string' ? block.data : '';
            if (redacted) {
              return [
                {
                  type: 'reasoning-signature',
                  signature: '',
                  redactedData: redacted,
                  origin: this.thinkingOrigin(),
                },
              ];
            }
            return [];
          }
          default:
            return [];
        }
      }

      case 'content_block_delta': {
        const index = typeof data.index === 'number' ? data.index : 0;
        const delta = data.delta as Record<string, unknown> | undefined;
        if (!delta) return [];
        switch (delta.type) {
          case 'text_delta':
            if (typeof delta.text === 'string' && delta.text.length > 0) {
              return this.thinkSplitter.push(delta.text);
            }
            return [];
          case 'thinking_delta':
          case 'thought_delta':
          case 'reasoning_delta': {
            const chunk =
              typeof delta.thinking === 'string'
                ? delta.thinking
                : typeof delta.thought === 'string'
                  ? delta.thought
                  : typeof delta.reasoning === 'string'
                    ? delta.reasoning
                    : typeof delta.text === 'string'
                      ? delta.text
                      : '';
            if (chunk.length > 0) {
              const cur = this.pendingThinking.get(index) ?? { thinking: '', signature: '' };
              cur.thinking += chunk;
              this.pendingThinking.set(index, cur);
              return [{ type: 'reasoning', delta: chunk }];
            }
            return [];
          }
          case 'signature_delta': {
            if (typeof delta.signature === 'string' && delta.signature.length > 0) {
              const cur = this.pendingThinking.get(index) ?? { thinking: '', signature: '' };
              cur.signature += delta.signature;
              this.pendingThinking.set(index, cur);
            }
            return [];
          }
          case 'input_json_delta': {
            const pending = this.pendingBlocks.get(index);
            if (pending && typeof delta.partial_json === 'string') {
              pending.argsJson += delta.partial_json;
            }
            return [];
          }
          default:
            return [];
        }
      }

      case 'content_block_stop': {
        const index = typeof data.index === 'number' ? data.index : 0;
        const think = this.pendingThinking.get(index);
        if (think) {
          this.pendingThinking.delete(index);
          if (think.signature) {
            if (think.thinking) {
              return [
                {
                  type: 'reasoning-signature',
                  signature: think.signature,
                  thinking: think.thinking,
                  origin: this.thinkingOrigin(),
                },
              ];
            }
            return [
              {
                type: 'reasoning-signature',
                signature: think.signature,
                redactedData: think.signature,
                origin: { ...this.thinkingOrigin(), emptyThinking: true },
              },
            ];
          }
          return [];
        }
        const pending = this.pendingBlocks.get(index);
        if (!pending) return this.thinkSplitter.finish();
        // A block can close mid-JSON before max_tokens arrives. Only prefetch
        // complete inputs. Relays may supply the whole object at block start.
        const args = pending.argsJson.trim() ? parseCompleteToolArgs(pending.argsJson) : pending.initialInput ?? {};
        if (!args) return [];
        this.pendingBlocks.delete(index);
        return [completedToolCall(pending, args, this.providerId)];
      }

      case 'message_delta': {
        const delta = data.delta as Record<string, unknown> | undefined;
        if (delta?.stop_reason !== undefined && delta.stop_reason !== null) {
          this.stopReason = delta.stop_reason;
          if (delta.stop_reason === 'model_context_window_exceeded') {
            throw new ProviderError(
              'Model context window exceeded',
              400,
              false,
              this.providerId,
              { code: 'context_length_exceeded' },
            );
          }
        }
        if (data.usage && typeof data.usage === 'object') {
          this.mergeUsage(data.usage as Record<string, unknown>);
        }
        return [];
      }

      case 'message_stop':
        if (data.usage && typeof data.usage === 'object') this.mergeUsage(data.usage as Record<string, unknown>);
        this.finished = true;
        return [];

      case 'error': {
        const msg = redactApiKey(pickErrorMessage(data) ?? 'Anthropic stream error', this.apiKey);
        throw new ProviderError(msg, null, isRetryableStreamError(data), this.providerId);
      }

      default:
        return [];
    }
  }

  finish(): { events: StreamEvent[]; stopReason: DoneReason } {
    if (
      this.stopReason === 'max_tokens' ||
      this.stopReason === 'pause_turn' ||
      this.stopReason === 'refusal' ||
      this.stopReason === 'content_filter'
    ) {
      this.pendingBlocks.clear();
    }
    // Some relays omit content_block_stop but still terminate the message.
    // A bare disconnect must never execute a start-only tool input.
    if (this.pendingBlocks.size && !this.finished && this.stopReason !== 'tool_use') {
      throw new ProviderError('Anthropic stream ended during tool input', null, true, this.providerId);
    }
    const events: StreamEvent[] = [...this.thinkSplitter.finish()];
    const remaining = [...this.pendingBlocks.values()].sort((a, b) => a.index - b.index);
    for (const pending of remaining) {
      const args = pending.argsJson.trim() ? parseToolArgs(pending.argsJson) : pending.initialInput ?? {};
      events.push(completedToolCall(pending, args, this.providerId));
    }
    this.pendingBlocks.clear();
    // message_delta counters are cumulative. The Host adds every usage
    // event to the turn and persists it, so emit a single merged sample.
    if (this.pendingUsage) events.push({ type: 'usage', usage: this.pendingUsage });
    return {
      events,
      stopReason: mapStopReason(this.stopReason, this.sawToolUse, this.finished),
    };
  }
}

export function buildAnthropicMessagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/messages')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.pathname === '' ||
      parsed.pathname === '/' ||
      (isOpenRouterBaseUrl(trimmed) && parsed.pathname === '/api')
    ) {
      return `${trimmed}/v1/messages`;
    }
  } catch {
    // non-URL relative base path
  }
  return joinUrl(trimmed, '/messages');
}

export function createAnthropicProvider(
  cfg: ProviderConfig,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
): LlmProvider {
  const url = buildAnthropicMessagesUrl(cfg.baseUrl);
  const defaultAdaptation: ProviderAdaptationState = createProviderAdaptationState();

  return {
    id: cfg.id,
    apiFormat: 'anthropic',
    stream(req: StreamRequest): AsyncIterable<StreamEvent> {
      const adaptation = req.providerAdaptation ?? defaultAdaptation;
      const cacheControl = resolveCacheControl(req);
      const traits = claudeTraits(req.model);
      const level = explicitEffort(req.effort);
      const deepSeek = /^deepseek-(?:v4|flash)(?:[.-]|$)/.test(normalizeModelId(req.model));

      const convertedTools = resolveAnthropicTools(req.tools, req.toolOrder, cacheControl);

      let lastReplayedThinking = false;
      const buildPayload = (): Record<string, unknown> => {
        const { system, mapped, replayedThinking } = buildMessagesAndSystem(req.messages, {
          providerId: cfg.id,
          stripThinking: adaptation.stripReasoning || (deepSeek && level === 'none'),
          model: req.model,
          deepSeek,
          cacheControl,
        });
        lastReplayedThinking = replayedThinking;

        let maxTokens: number;
        const thinkingOpts: Record<string, unknown> = {};
        const hasStrippedToolUse =
          adaptation.stripReasoning &&
          mapped.some(
            (m) =>
              m.role === 'assistant' &&
              Array.isArray(m.content) &&
              (m.content as Record<string, unknown>[]).some((b) => b.type === 'tool_use') &&
              !(m.content as Record<string, unknown>[]).some(
                (b) => b.type === 'thinking' || b.type === 'redacted_thinking',
              ),
          );

        if (deepSeek && level) {
          maxTokens = req.maxOutputTokens ?? Math.min(16_384, traits.maxOutput);
          thinkingOpts.thinking = { type: level === 'none' ? 'disabled' : 'enabled' };
          if (level !== 'none') {
            const effort = level === 'minimal' || level === 'low' ? 'low'
              : ['max', 'ultra', 'persistent'].includes(level) ? 'max' : 'high';
            thinkingOpts.output_config = { effort };
          }
        } else if (hasStrippedToolUse) {
          maxTokens = req.maxOutputTokens ?? Math.min(16_384, traits.maxOutput);
        } else if (level === 'none' && traits.disable !== 'never') {
          maxTokens = req.maxOutputTokens ?? Math.min(16_384, traits.maxOutput);
          if (traits.known && (traits.disable === 'disabled' || traits.disable === 'between_tools')) {
            thinkingOpts.thinking = { type: traits.disable };
          }
        } else if (traits.adaptive && traits.known) {
          maxTokens =
            req.maxOutputTokens !== undefined
              ? Math.min(req.maxOutputTokens, traits.maxOutput)
              : Math.min(64_000, traits.maxOutput);
          thinkingOpts.thinking = { type: 'adaptive', display: 'summarized' };
          if (level) {
            const supEffort = supportedClaudeEffort(level === 'none' ? 'low' : level, traits.efforts);
            if (supEffort) {
              thinkingOpts.output_config = { effort: supEffort };
            }
          }
        } else if (traits.budget && level && level !== 'none') {
          const budget = THINKING_BUDGETS[level] ?? 2048;
          if (req.maxOutputTokens !== undefined && req.maxOutputTokens <= 1024) {
            maxTokens = req.maxOutputTokens;
          } else {
            maxTokens =
              req.maxOutputTokens !== undefined
                ? req.maxOutputTokens
                : Math.max(DEFAULT_MAX_TOKENS, Math.min(traits.maxOutput, budget + 4096));
            const clampedBudget = Math.max(1024, Math.min(budget, Math.max(1024, maxTokens - 2048)));
            if (maxTokens <= clampedBudget) {
              maxTokens = clampedBudget + 1;
            }
            thinkingOpts.thinking = {
              type: 'enabled',
              budget_tokens: clampedBudget,
            };
            const supEffort = supportedClaudeEffort(level, traits.efforts);
            if (supEffort) {
              thinkingOpts.output_config = { effort: supEffort };
            }
          }
        } else {
          maxTokens = req.maxOutputTokens ?? Math.min(16_384, traits.maxOutput);
        }

        const payload: Record<string, unknown> = {
          model: req.model,
          messages: mapped,
          max_tokens: maxTokens,
          stream: true,
          ...thinkingOpts,
        };
        if (system !== undefined) {
          payload.system = system;
        }
        if (convertedTools.length > 0) {
          payload.tools = convertedTools;
        }
        if (thinkingOpts.thinking === undefined && req.temperature !== undefined) {
          payload.temperature = req.temperature;
        }
        return payload;
      };

      const buildHeaders = (body: Record<string, unknown>): Record<string, string> => {
        const headers: Record<string, string> = {
          'anthropic-version': ANTHROPIC_VERSION,
        };
        const betas: string[] = [];
        if (cfg.authMode === 'oauth') {
          if (cfg.apiKey) {
            headers.Authorization = `Bearer ${cfg.apiKey}`;
          }
          betas.push('oauth-2025-04-20');
        } else if (cfg.apiKey) {
          headers['x-api-key'] = cfg.apiKey;
          if (isOpenRouterBaseUrl(cfg.baseUrl)) {
            headers.Authorization = `Bearer ${cfg.apiKey}`;
          }
        }
        if (body.fallbacks) {
          betas.push(FALLBACK_BETA);
        }
        const thinking = body.thinking as Record<string, unknown> | undefined;
        if (!deepSeek && req.promptCache && thinking?.type === 'enabled') {
          betas.push(INTERLEAVED_BETA);
        }
        if (cfg.headers) {
          for (const [hk, hv] of Object.entries(cfg.headers)) {
            if (hk.toLowerCase() === 'anthropic-beta') {
              for (const tok of String(hv).split(',').map((s) => s.trim()).filter(Boolean)) {
                if (!betas.includes(tok)) betas.push(tok);
              }
            } else if (hk.toLowerCase() === 'authorization' && (!String(hv ?? '').trim() || headers.Authorization)) {
              continue;
            } else {
              headers[hk] = hv;
            }
          }
        }
        if (betas.length > 0) {
          headers['anthropic-beta'] = betas.join(',');
        }
        if (process.env.ROKBOT_BENCH_WIRE_META === '1' && isLoopbackBaseUrl(cfg.baseUrl)) {
          const explicitRole =
            typeof req.metadata?.benchRole === 'string' && /^[a-z0-9_-]{1,32}$/i.test(req.metadata.benchRole)
              ? req.metadata.benchRole
              : '';
          const isVoiceCall =
            req.metadata?.scenario === 'voiceCall' ||
            req.metadata?.voiceCall === true ||
            Boolean(req.metadata?.voiceCallId);
          const rawAgentId = typeof req.metadata?.agentId === 'string' ? req.metadata.agentId.trim() : '';
          const rawBotId = typeof req.metadata?.botId === 'string' ? req.metadata.botId.trim() : '';
          const rawGroupId =
            (typeof req.metadata?.conversationId === 'string' && req.metadata.conversationId.trim()) ||
            (typeof req.metadata?.groupId === 'string' && req.metadata.groupId.trim()) ||
            (typeof req.metadata?.conversationAgentId === 'string' && req.metadata.conversationAgentId.trim()) ||
            '';
          const benchRole =
            explicitRole ||
            (isVoiceCall
              ? 'voiceCall'
              : req.metadata?.sidecar === true
                ? 'sidecar'
                : (typeof req.metadata?.subagentId === 'string' && req.metadata.subagentId.trim()) ||
                    (typeof req.metadata?.subagentType === 'string' && req.metadata.subagentType.trim())
                  ? 'subagent'
                  : rawAgentId
                    ? 'main'
                    : '');
          if (benchRole) {
            headers['x-rokbot-bench-role'] = benchRole;
          }
          const speakerId = rawBotId || rawAgentId;
          const benchAgent =
            rawGroupId && rawGroupId !== rawAgentId
              ? `group:${rawGroupId}:${speakerId}`
              : req.metadata?.isGroup === true && rawAgentId
                ? rawBotId && rawBotId !== rawAgentId
                  ? `group:${rawAgentId}:${rawBotId}`
                  : `group:${rawAgentId}`
                : rawAgentId;
          if (benchAgent && /^[A-Za-z0-9._:-]{1,128}$/.test(benchAgent)) {
            headers['x-rokbot-bench-agent'] = benchAgent;
          }
        }
        return headers;
      };

      const fallbacks = [
        {
          name: 'retry without replayed thinking',
          applies: (err: ProviderError) =>
            lastReplayedThinking &&
            isReplayRejectedError({ status: err.status, code: err.code, message: err.message }),
          apply: () => {
            adaptation.stripReasoning = true;
          },
        },
      ];

      return driveSseStream(
        {
          providerId: cfg.id,
          fetchImpl,
          url,
          headers: buildHeaders,
          buildPayload,
          apiKey: cfg.apiKey,
          // A rejected replay ("invalid signature in thinking block") is
          // not a rejection of the user's top-level thinking switch.
          optionalParams: OPTIONAL_PARAMS,
          adaptation,
          fallbacks,
          signal: req.signal,
          idleTimeoutMs: req.idleTimeoutMs,
          onToolCallStart: req.onToolCallStart,
        },
        new AnthropicDecoder(cfg.id, req.model, cfg.apiKey),
      );
    },
  };
}
