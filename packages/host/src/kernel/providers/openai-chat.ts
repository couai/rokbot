/**
 * OpenAI Chat Completions streaming adapter (`apiFormat: 'openai'`).
 * POSTs to `{baseUrl}/chat/completions` and decodes SSE `chat.completion.chunk` deltas.
 *
 * Hardened with reasoning_content provenance replay (active turn + same origin only),
 * DeepSeek `thinking` switch, malformed function-name guard, `delta.refusal`,
 * `max_tokens` <-> `max_completion_tokens` 400 fallback, and optional-param auto-strip.
 */

import { createHash, randomUUID } from 'node:crypto';
import { isOpenRouterBaseUrl } from '../model-catalog.js';
import {
  canonicalJsonStringify,
  computeCohortPromptCacheKey,
  computeSessionPromptCacheKey,
  extractStaticSystemPrompt,
  isCompactionSummarySystemContent,
  isLoopbackBaseUrl,
  sortToolsDeterministically,
} from './canonical-json.js';
import { isValidFunctionName, redactApiKey, rejectedOptionalParam } from './model-errors.js';
import { explicitEffort } from './model-policy.js';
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

interface CanonicalStringifyMemo {
  frozen: boolean;
  checks: TreeNodeCheck[];
  json: string;
}

interface OpenAiMappedTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface CachedToolBundle {
  toolOrder?: 'session';
  baseToolCount?: number;
  arrayFrozen: boolean;
  snapshot: ToolSpec[];
  allFrozen: boolean;
  toolChecks: Array<{ frozen: boolean; checks: TreeNodeCheck[] }> | null;
  mappedTools: OpenAiMappedTool[];
  toolsDigest?: string;
}

const canonicalArgsMemo = new WeakMap<object, CanonicalStringifyMemo>();
const frozenTreeCache = new WeakMap<object, boolean>();
const mappedWireToolCache = new WeakMap<ToolSpec, OpenAiMappedTool>();
const toolBundleCache = new WeakMap<readonly ToolSpec[], CachedToolBundle>();
const COHORT_KEY_CACHE_MAX_BUCKETS = 64;
const COHORT_KEY_CACHE_MAX_PER_BUCKET = 4;
const cohortKeyCache = new Map<string, Array<{ staticSys: string; key: string }>>();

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

/** Memoize canonical JSON stringification for immutable or verified-unchanged argument trees. */
function cachedCanonicalJsonStringify(value: unknown): string {
  if (!value || typeof value !== 'object') {
    return canonicalJsonStringify(value);
  }
  const cached = canonicalArgsMemo.get(value);
  if (cached && (cached.frozen || verifyTreeChecks(cached.checks))) {
    return cached.json;
  }
  const json = canonicalJsonStringify(value);
  const captured = captureTreeChecks(value);
  if (captured) {
    canonicalArgsMemo.set(value, { frozen: captured.frozen, checks: captured.checks, json });
  }
  return json;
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

function mapWireTool(t: ToolSpec): OpenAiMappedTool {
  if (Object.isFrozen(t)) {
    const cached = mappedWireToolCache.get(t);
    if (cached) return cached;
    const mapped: OpenAiMappedTool = {
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    };
    mappedWireToolCache.set(t, mapped);
    return mapped;
  }
  return {
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  };
}

function resolveMappedToolsAndDigest(
  tools: readonly ToolSpec[] | undefined,
  toolOrder: 'session' | undefined,
  baseToolCount: number | undefined,
  needDigest: boolean,
): { mappedTools: OpenAiMappedTool[] | undefined; toolsDigest: string | undefined } {
  if (!tools || tools.length === 0) {
    return { mappedTools: undefined, toolsDigest: undefined };
  }
  const effectiveBaseCount =
    toolOrder === 'session' &&
    typeof baseToolCount === 'number' &&
    Number.isInteger(baseToolCount) &&
    baseToolCount > 0 &&
    baseToolCount <= tools.length
      ? baseToolCount
      : undefined;
  const cached = toolBundleCache.get(tools);
  if (
    cached &&
    cached.toolOrder === toolOrder &&
    cached.baseToolCount === effectiveBaseCount &&
    (cached.arrayFrozen ||
      (cached.snapshot.length === tools.length &&
        cached.snapshot.every((t, i) => t === tools[i]))) &&
    (cached.allFrozen ||
      (cached.toolChecks !== null &&
        cached.toolChecks.every((tc) => tc.frozen || verifyTreeChecks(tc.checks))))
  ) {
    if (needDigest && cached.toolsDigest === undefined) {
      const digestTarget =
        effectiveBaseCount !== undefined
          ? cached.mappedTools.slice(0, effectiveBaseCount)
          : cached.mappedTools;
      cached.toolsDigest = createHash('sha256')
        .update(JSON.stringify(digestTarget))
        .digest('hex')
        .slice(0, 24);
    }
    return {
      mappedTools: cached.mappedTools,
      toolsDigest: needDigest ? cached.toolsDigest : undefined,
    };
  }

  const mappedTools = sortToolsDeterministically(tools, toolOrder).map(mapWireTool);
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

  const digestTarget =
    effectiveBaseCount !== undefined ? mappedTools.slice(0, effectiveBaseCount) : mappedTools;
  const toolsDigest = needDigest
    ? createHash('sha256').update(JSON.stringify(digestTarget)).digest('hex').slice(0, 24)
    : undefined;

  if (allFrozen || toolChecks !== null) {
    toolBundleCache.set(tools, {
      toolOrder,
      baseToolCount: effectiveBaseCount,
      arrayFrozen,
      snapshot: arrayFrozen ? [] : tools.slice(),
      allFrozen,
      toolChecks,
      mappedTools,
      ...(toolsDigest !== undefined ? { toolsDigest } : {}),
    });
  }

  return { mappedTools, toolsDigest };
}

function getCachedCohortPromptCacheKey(
  model: string,
  staticSys: string,
  metadata: Record<string, unknown> | undefined,
  tenantKey: string,
  toolsDigest: string | undefined,
): string {
  const mode = metadata?.voiceCall ? 'voice' : 'chat';
  const bucketKey = `${model}\0${mode}\0${tenantKey}\0${toolsDigest ?? ''}`;
  let bucket = cohortKeyCache.get(bucketKey);
  if (bucket) {
    for (let i = 0; i < bucket.length; i++) {
      const entry = bucket[i]!;
      if (entry.staticSys === staticSys) {
        cohortKeyCache.delete(bucketKey);
        cohortKeyCache.set(bucketKey, bucket);
        return entry.key;
      }
    }
  }
  const key = computeCohortPromptCacheKey(model, staticSys, metadata, toolsDigest);
  if (!bucket) {
    bucket = [];
    if (cohortKeyCache.size >= COHORT_KEY_CACHE_MAX_BUCKETS) {
      const oldest = cohortKeyCache.keys().next().value;
      if (oldest !== undefined) cohortKeyCache.delete(oldest);
    }
    cohortKeyCache.set(bucketKey, bucket);
  }
  bucket.push({ staticSys, key });
  if (bucket.length > COHORT_KEY_CACHE_MAX_PER_BUCKET) {
    bucket.shift();
  }
  return key;
}

const OPTIONAL_PARAMS = [
  'stream_options',
  'reasoning_effort',
  'thinking',
  'max_completion_tokens',
  'prompt_cache_key',
  'cache_control',
] as const;

interface PendingToolCall {
  index: number;
  id: string;
  name: string;
  args: string;
  nameComplete?: boolean;
  lastFailedArgsLen?: number;
  extraContent?: Record<string, unknown>;
}

function shouldReplayChatReasoning(
  msg: Extract<ChatMessage, { role: 'assistant' }>,
  model: string,
  providerId: string,
): boolean {
  if (!msg.reasoning) return false;
  const origin = msg.reasoningOrigin;
  if (!origin) return true;
  if (origin.apiFormat !== 'openai') return false;
  if (origin.model && origin.model !== model) return false;
  if (origin.providerId && origin.providerId !== providerId) return false;
  return true;
}

function mapMessages(
  messages: ChatMessage[],
  opts: {
    model: string;
    providerId: string;
    replayReasoning: boolean;
    mergeLeadingSystem?: boolean;
    emitVolatileTailInUser?: boolean;
  },
): Record<string, unknown>[] {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    // A progress/verification nudge uses the user role on the wire. It must
    // not retroactively strip reasoning_content from an already sent prefix.
    const message = messages[i]!;
    if (message.role === 'user' && !message.turnContinuation) {
      lastUserIndex = i;
      break;
    }
  }

  const skippedToolCalls = new Set<string>();
  const emittedToolCalls = new Set<string>();
  const pendingVolatile: string[] = [];
  const out: Record<string, unknown>[] = [];
  const takeVolatileWrapper = (): string | null => {
    if (pendingVolatile.length === 0) return null;
    const wrapped = `<system-reminder>\n${pendingVolatile.join('\n\n')}\n</system-reminder>`;
    pendingVolatile.length = 0;
    return wrapped;
  };

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const m = messages[msgIndex]!;
    switch (m.role) {
      case 'system':
        if (
          opts.emitVolatileTailInUser &&
          (m.volatileTail === true || isCompactionSummarySystemContent(m.content))
        ) {
          if (m.content) pendingVolatile.push(m.content);
          break;
        }
        if (opts.mergeLeadingSystem && out.length > 0 && out.every((prev) => prev.role === 'system')) {
          const prev = out[out.length - 1]!;
          if (typeof prev.content === 'string') {
            prev.content =
              prev.content && m.content ? `${prev.content}\n\n${m.content}` : prev.content || m.content;
            break;
          }
        }
        out.push({ role: 'system', content: m.content });
        break;
      case 'user': {
        const wrapped = takeVolatileWrapper();
        if (!m.images || m.images.length === 0) {
          out.push({
            role: 'user',
            content: wrapped ? (m.content ? `${wrapped}\n\n${m.content}` : wrapped) : m.content,
          });
          break;
        }
        const textParts: string[] = [];
        if (wrapped) textParts.push(wrapped);
        if (m.content !== '') textParts.push(m.content);
        const parts: Record<string, unknown>[] = [];
        if (textParts.length > 0) {
          parts.push({ type: 'text', text: textParts.join('\n\n') });
        }
        for (const img of m.images) {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          });
        }
        out.push({ role: 'user', content: parts });
        break;
      }
      case 'assistant': {
        const wrapped = takeVolatileWrapper();
        if (wrapped) {
          out.push({ role: 'user', content: wrapped });
        }
        const validCalls = (m.toolCalls ?? []).filter((tc) => {
          if (isValidFunctionName(tc.name)) return true;
          if (tc.id) skippedToolCalls.add(tc.id);
          return false;
        });
        const rec: Record<string, unknown> = {
          role: 'assistant',
          content: m.content === '' && validCalls.length > 0 ? null : m.content,
        };
        if (
          opts.replayReasoning &&
          msgIndex > lastUserIndex &&
          shouldReplayChatReasoning(m, opts.model, opts.providerId)
        ) {
          rec.reasoning_content = m.reasoning;
        }
        if (validCalls.length > 0) {
          rec.tool_calls = validCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: cachedCanonicalJsonStringify(tc.arguments),
            },
            ...(tc.extraContent ? { extra_content: tc.extraContent } : {}),
          }));
        }
        for (const tc of validCalls) {
          if (tc.id) emittedToolCalls.add(tc.id);
        }
        out.push(rec);
        break;
      }
      case 'tool': {
        const wrapped = takeVolatileWrapper();
        if (wrapped) {
          out.push({ role: 'user', content: wrapped });
        }
        if (skippedToolCalls.has(m.toolCallId) || !emittedToolCalls.has(m.toolCallId)) break;
        out.push({
          role: 'tool',
          tool_call_id: m.toolCallId,
          content: m.content,
        });
        break;
      }
    }
  }
  const trailingWrapped = takeVolatileWrapper();
  if (trailingWrapped) {
    out.push({ role: 'user', content: trailingWrapped });
  }
  return out;
}

function mapFinishReason(raw: unknown, hasToolCalls: boolean, finished: boolean, sawRefusal: boolean): DoneReason {
  if (sawRefusal && raw !== 'tool_calls' && raw !== 'function_call' && raw !== 'length') {
    return 'error';
  }
  switch (raw) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'stop':
      return 'stop';
    case 'content_filter':
    case 'refusal':
    case 'pause_turn':
      return 'error';
    case undefined:
    case null:
      if (!finished) return 'error';
      return hasToolCalls ? 'tool_calls' : 'stop';
    default:
      return 'error';
  }
}

function mayBeCompleteJsonObject(raw: string): boolean {
  let i = 0;
  while (i < raw.length && raw.charCodeAt(i) <= 32) i++;
  if (i >= raw.length || raw.charCodeAt(i) !== 123 /* '{' */) return false;
  let j = raw.length - 1;
  while (j > i && raw.charCodeAt(j) <= 32) j--;
  return raw.charCodeAt(j) === 125 /* '}' */;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Extract provider/relay-reported USD cost from an OpenAI-compatible usage payload. */
export function extractReportedUsageCostUsd(raw: Record<string, unknown>): number | undefined {
  const costDetails =
    raw.cost_details && typeof raw.cost_details === 'object'
      ? (raw.cost_details as Record<string, unknown>)
      : undefined;
  const upstreamCost = finiteNonNegative(costDetails?.upstream_inference_cost);
  if ((raw.is_byok === true || costDetails?.is_byok === true) && upstreamCost !== undefined) {
    return upstreamCost;
  }
  return finiteNonNegative(raw.cost) ?? finiteNonNegative(raw.total_cost) ?? upstreamCost;
}

function parseUsage(raw: Record<string, unknown>): Usage {
  const rawInput = typeof raw.prompt_tokens === 'number' && Number.isFinite(raw.prompt_tokens) ? raw.prompt_tokens : 0;
  const output =
    typeof raw.completion_tokens === 'number' && Number.isFinite(raw.completion_tokens) ? raw.completion_tokens : 0;
  const promptDetails = raw.prompt_tokens_details as Record<string, unknown> | undefined;
  const completionDetails = raw.completion_tokens_details as Record<string, unknown> | undefined;

  const cacheRead =
    typeof raw.prompt_cache_hit_tokens === 'number'
      ? raw.prompt_cache_hit_tokens
      : typeof promptDetails?.cached_tokens === 'number'
        ? promptDetails.cached_tokens
        : undefined;
  const cacheWrite =
    typeof raw.cache_creation_input_tokens === 'number'
      ? raw.cache_creation_input_tokens
      : typeof promptDetails?.cache_creation_tokens === 'number'
        ? promptDetails.cache_creation_tokens
        : typeof promptDetails?.cache_write_tokens === 'number'
          ? promptDetails.cache_write_tokens
          : undefined;

  // Some OpenAI-compatible gateways report uncached-only prompt_tokens alongside a larger cached token count.
  const input =
    cacheRead !== undefined && cacheRead > rawInput
      ? rawInput + cacheRead + (cacheWrite ?? 0)
      : rawInput;

  const usage: Usage = { input, output };
  if (cacheRead !== undefined) usage.cacheRead = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWrite = cacheWrite;
  if (typeof completionDetails?.reasoning_tokens === 'number') {
    usage.reasoning = completionDetails.reasoning_tokens;
  }
  const costUsd = extractReportedUsageCostUsd(raw);
  if (costUsd !== undefined) {
    usage.costUsd = costUsd;
  }
  return usage;
}

function extractReasoningDelta(container: Record<string, unknown>): string {
  if (typeof container.reasoning_content === 'string' && container.reasoning_content) {
    return container.reasoning_content;
  }
  if (typeof container.reasoning_text === 'string' && container.reasoning_text) {
    return container.reasoning_text;
  }
  if (typeof container.reasoning === 'string' && container.reasoning) {
    return container.reasoning;
  }
  if (typeof container.thinking === 'string' && container.thinking) {
    return container.thinking;
  }
  if (typeof container.thought === 'string' && container.thought) {
    return container.thought;
  }
  if (Array.isArray(container.reasoning_details)) {
    const parts: string[] = [];
    for (const item of container.reasoning_details) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const t =
        typeof rec.text === 'string'
          ? rec.text
          : typeof rec.summary === 'string'
            ? rec.summary
            : typeof rec.content === 'string'
              ? rec.content
              : '';
      if (t) parts.push(t);
    }
    if (parts.length > 0) return parts.join('');
  }
  return '';
}

class OpenAiChatDecoder implements StreamDecoder {
  finished = false;
  pendingUsage?: Usage;
  private readonly pendingCalls = new Map<number, PendingToolCall>();
  private readonly rawIndexRemap = new Map<number, number>();
  private readonly emittedIndices = new Set<number>();
  private nextEmitIndex = 0;
  private maxPendingIndex = -1;
  private activeToolIndex?: number;
  private readonly thinkSplitter = new ThinkTagSplitter();
  private finishReason: unknown;
  private sawRefusal = false;
  private toolCallStartEmitted = false;
  private pendingToolCallStartName?: string;

  constructor(
    private readonly providerId: string,
    private readonly apiKey?: string,
  ) {}

  consumeStartedToolCallName(): string | undefined {
    const name = this.pendingToolCallStartName;
    this.pendingToolCallStartName = undefined;
    return name;
  }

  private findPendingIndexById(id: string): number | undefined {
    if (!id) return undefined;
    for (const p of this.pendingCalls.values()) {
      if (p.id === id) return p.index;
    }
    return undefined;
  }

  private maybeEmitToolCallStart(out: StreamEvent[], force = false): void {
    if (this.toolCallStartEmitted || this.pendingCalls.size === 0) return;
    let lowest: PendingToolCall | undefined;
    for (const tc of this.pendingCalls.values()) {
      if (force && tc.name) tc.nameComplete = true;
      if (!lowest || tc.index < lowest.index) {
        lowest = tc;
      }
    }
    if (!lowest || !lowest.name || !lowest.nameComplete) return;
    for (const part of this.thinkSplitter.finish()) {
      out.push(part);
    }
    this.toolCallStartEmitted = true;
    this.pendingToolCallStartName = lowest.name;
  }

  private mergePendingUsage(next: Usage): void {
    if (!this.pendingUsage) {
      this.pendingUsage = next;
      return;
    }
    const cacheRead = next.cacheRead ?? this.pendingUsage.cacheRead;
    const cacheWrite = next.cacheWrite ?? this.pendingUsage.cacheWrite;
    const reasoning = next.reasoning ?? this.pendingUsage.reasoning;
    const costUsd = next.costUsd ?? this.pendingUsage.costUsd;
    this.pendingUsage = {
      input: next.input || this.pendingUsage.input,
      output: next.output || this.pendingUsage.output,
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
  }

  private flushReadyContiguousToolCalls(out: StreamEvent[]): void {
    while (this.pendingCalls.has(this.nextEmitIndex)) {
      const tc = this.pendingCalls.get(this.nextEmitIndex)!;
      if (this.maxPendingIndex <= tc.index || this.emittedIndices.has(tc.index)) break;
      if (!tc.id || !isValidFunctionName(tc.name)) break;
      if (tc.lastFailedArgsLen === tc.args.length || !mayBeCompleteJsonObject(tc.args)) break;
      const args = parseCompleteToolArgs(tc.args);
      if (!args) {
        tc.lastFailedArgsLen = tc.args.length;
        break;
      }
      for (const part of this.thinkSplitter.finish()) {
        out.push(part);
      }
      this.emittedIndices.add(tc.index);
      this.nextEmitIndex += 1;
      out.push({
        type: 'tool-call',
        call: {
          id: tc.id,
          name: tc.name,
          arguments: args,
          ...(tc.extraContent ? { extraContent: tc.extraContent } : {}),
        },
      });
    }
  }

  private flushTerminalToolCalls(out: StreamEvent[]): void {
    const isTruncated = !this.finished && (this.finishReason === undefined || this.finishReason === null);
    if (
      isTruncated ||
      this.finishReason === 'content_filter' ||
      this.finishReason === 'refusal' ||
      this.finishReason === 'pause_turn'
    ) {
      return;
    }
    const sorted = [...this.pendingCalls.values()].sort((a, b) => a.index - b.index);
    let flushedSplitter = false;
    for (const tc of sorted) {
      if (this.emittedIndices.has(tc.index)) continue;
      const args = this.finishReason === 'length' ? parseCompleteToolArgs(tc.args) : parseToolArgs(tc.args);
      if (!args) continue;
      if (!isValidFunctionName(tc.name)) {
        throw new ProviderError('Model response included an invalid function name', 502, false, this.providerId);
      }
      if (!flushedSplitter) {
        for (const part of this.thinkSplitter.finish()) {
          out.push(part);
        }
        flushedSplitter = true;
      }
      this.emittedIndices.add(tc.index);
      out.push({
        type: 'tool-call',
        call: {
          id: tc.id || makeCallId(),
          name: tc.name,
          arguments: args,
          ...(tc.extraContent ? { extraContent: tc.extraContent } : {}),
        },
      });
    }
  }

  push(ev: SseEvent): StreamEvent[] {
    const trimmed = ev.data.trim();
    if (!trimmed) return [];
    if (trimmed === '[DONE]') {
      this.finished = true;
      const out: StreamEvent[] = [];
      if (
        this.finishReason !== 'content_filter' &&
        this.finishReason !== 'refusal' &&
        this.finishReason !== 'pause_turn'
      ) {
        this.maybeEmitToolCallStart(out, true);
      }
      return out;
    }

    const parsed = safeJson(trimmed);
    if (!parsed || typeof parsed !== 'object') return [];
    const chunk = parsed as Record<string, unknown>;

    if (chunk.error) {
      const msg = redactApiKey(pickErrorMessage(chunk) ?? 'Upstream stream error', this.apiKey);
      throw new ProviderError(msg, null, true, this.providerId);
    }

    const out: StreamEvent[] = [];
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    const choice = choices[0] as Record<string, unknown> | undefined;
    if (choice) {
      const delta =
        (choice.delta && typeof choice.delta === 'object' ? (choice.delta as Record<string, unknown>) : undefined) ??
        (choice.message && typeof choice.message === 'object'
          ? (choice.message as Record<string, unknown>)
          : undefined);
      if (delta) {
        const reasoning = extractReasoningDelta(delta);
        if (reasoning) {
          out.push({ type: 'reasoning', delta: reasoning });
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          for (const part of this.thinkSplitter.push(delta.content)) {
            out.push(part);
          }
        } else if (Array.isArray(delta.content)) {
          for (const rawPart of delta.content) {
            if (typeof rawPart === 'string' && rawPart.length > 0) {
              for (const part of this.thinkSplitter.push(rawPart)) {
                out.push(part);
              }
              continue;
            }
            if (!rawPart || typeof rawPart !== 'object') continue;
            const partObj = rawPart as Record<string, unknown>;
            const partType = typeof partObj.type === 'string' ? partObj.type.toLowerCase() : '';
            if (
              partObj.thought === true ||
              partType === 'thinking' ||
              partType === 'reasoning' ||
              partType === 'thought' ||
              partType === 'redacted_thinking'
            ) {
              const r =
                typeof partObj.thinking === 'string'
                  ? partObj.thinking
                  : typeof partObj.thought === 'string'
                    ? partObj.thought
                    : typeof partObj.reasoning === 'string'
                      ? partObj.reasoning
                      : typeof partObj.text === 'string'
                        ? partObj.text
                        : typeof partObj.content === 'string'
                          ? partObj.content
                          : '';
              if (r) out.push({ type: 'reasoning', delta: r });
            } else if (typeof partObj.text === 'string' && partObj.text.length > 0) {
              for (const part of this.thinkSplitter.push(partObj.text)) {
                out.push(part);
              }
            } else if (typeof partObj.content === 'string' && partObj.content.length > 0) {
              for (const part of this.thinkSplitter.push(partObj.content)) {
                out.push(part);
              }
            }
          }
        }
        if (typeof delta.refusal === 'string' && delta.refusal.length > 0) {
          this.sawRefusal = true;
          for (const part of this.thinkSplitter.finish()) {
            out.push(part);
          }
          out.push({ type: 'text', delta: delta.refusal });
        }

        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          for (const item of delta.tool_calls) {
            if (!item || typeof item !== 'object') continue;
            const tc = item as Record<string, unknown>;
            const incomingId = typeof tc.id === 'string' && tc.id ? tc.id : '';
            const rawIdx = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : -1;
            let idx: number;
            if (rawIdx < 0) {
              // When index is omitted (e.g., Gemini OpenAI-compat), match by id, continue the
              // open active tool call if id is also omitted, or allocate a new slot.
              const matchedIdx = this.findPendingIndexById(incomingId);
              if (matchedIdx !== undefined) {
                idx = matchedIdx;
              } else if (
                !incomingId &&
                this.activeToolIndex !== undefined &&
                !this.emittedIndices.has(this.activeToolIndex)
              ) {
                idx = this.activeToolIndex;
              } else if (
                !incomingId &&
                this.activeToolIndex !== undefined &&
                !(
                  tc.function &&
                  typeof tc.function === 'object' &&
                  typeof (tc.function as Record<string, unknown>).name === 'string' &&
                  ((tc.function as Record<string, unknown>).name as string).length > 0
                ) &&
                (
                  !tc.function ||
                  typeof tc.function !== 'object' ||
                  typeof (tc.function as Record<string, unknown>).arguments !== 'string' ||
                  ((tc.function as Record<string, unknown>).arguments as string).trim() === ''
                )
              ) {
                // Ignore trailing empty/whitespace-only delta after active tool call flushed early.
                continue;
              } else {
                idx = this.maxPendingIndex + 1;
              }
            } else {
              idx = this.rawIndexRemap.get(rawIdx) ?? rawIdx;
              const existing = this.pendingCalls.get(idx);
              if (existing && incomingId && existing.id && existing.id !== incomingId) {
                const matchedIdx = this.findPendingIndexById(incomingId);
                idx = matchedIdx !== undefined ? matchedIdx : this.maxPendingIndex + 1;
                this.rawIndexRemap.set(rawIdx, idx);
              }
            }
            if (this.activeToolIndex !== undefined && this.activeToolIndex !== idx) {
              const prev = this.pendingCalls.get(this.activeToolIndex);
              if (prev && prev.name) {
                prev.nameComplete = true;
              }
            }
            this.activeToolIndex = idx;
            let acc = this.pendingCalls.get(idx);
            if (!acc) {
              acc = { index: idx, id: '', name: '', args: '' };
              this.pendingCalls.set(idx, acc);
              if (idx > this.maxPendingIndex) this.maxPendingIndex = idx;
            }
            if (incomingId) acc.id = incomingId;
            if (tc.extra_content && typeof tc.extra_content === 'object' && !Array.isArray(tc.extra_content)) {
              acc.extraContent = tc.extra_content as Record<string, unknown>;
            }
            const fn = tc.function as Record<string, unknown> | undefined;
            if (fn) {
              if (typeof fn.name === 'string' && fn.name) acc.name += fn.name;
              if (typeof fn.arguments === 'string') acc.args += fn.arguments;
            }
            if (acc.name && acc.args.length > 0) {
              acc.nameComplete = true;
            }
          }
          this.maybeEmitToolCallStart(out, false);
          if (this.finishReason === undefined || this.finishReason === null) {
            this.flushReadyContiguousToolCalls(out);
          }
        }
      }

      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        this.finishReason = choice.finish_reason;
        if (
          this.finishReason !== 'content_filter' &&
          this.finishReason !== 'refusal' &&
          this.finishReason !== 'pause_turn'
        ) {
          this.maybeEmitToolCallStart(out, true);
        }
        this.flushTerminalToolCalls(out);
      }
    }

    if (chunk.usage && typeof chunk.usage === 'object') {
      // Streaming usage chunks are cumulative within one request; defer emitting
      // until finish (or late error via sse-lines.ts) so Host never double-counts.
      this.mergePendingUsage(parseUsage(chunk.usage as Record<string, unknown>));
    }

    return out;
  }

  finish(): { events: StreamEvent[]; stopReason: DoneReason } {
    const events: StreamEvent[] = [...this.thinkSplitter.finish()];
    this.flushTerminalToolCalls(events);
    const hasToolCalls = this.emittedIndices.size > 0;
    if (this.pendingUsage) {
      events.push({ type: 'usage', usage: this.pendingUsage });
    }
    return {
      events,
      stopReason: mapFinishReason(this.finishReason, hasToolCalls, this.finished, this.sawRefusal),
    };
  }
}

function findHeaderIgnoreCase(headers: Record<string, string> | undefined, targetLower: string): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === targetLower && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

export function createOpenAiChatProvider(
  cfg: ProviderConfig,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
): LlmProvider {
  const url = joinUrl(cfg.baseUrl, '/chat/completions');
  const baseLower = cfg.baseUrl.toLowerCase();
  const isGitHubCopilot =
    cfg.oauthProviderId === 'github-copilot' || baseLower.includes('githubcopilot.com');
  const isCursor =
    cfg.oauthProviderId === 'cursor' || baseLower.includes('api2.cursor.sh');
  const isQwenPortal =
    cfg.oauthProviderId === 'qwen-portal' ||
    baseLower.includes('portal.qwen.ai') ||
    baseLower.includes('dashscope.aliyuncs.com');
  const isGeminiOpenAi =
    cfg.oauthProviderId === 'google-gemini' || baseLower.includes('generativelanguage.googleapis.com');
  const isLoopback = isLoopbackBaseUrl(cfg.baseUrl);
  const defaultAdaptation: ProviderAdaptationState = createProviderAdaptationState();

  return {
    id: cfg.id,
    apiFormat: 'openai',
    stream(req: StreamRequest): AsyncIterable<StreamEvent> {
      const adaptation = req.providerAdaptation ?? defaultAdaptation;
      const level = explicitEffort(req.effort);
      const isDeepSeek = /deepseek/i.test(req.model);
      const isClaudeModel = /claude/i.test(req.model);

      const staticSys = extractStaticSystemPrompt(req.messages);
      const firstUser = req.messages.find((m): m is Extract<ChatMessage, { role: 'user' }> => m.role === 'user');
      const firstUserKeyInput = !firstUser
        ? undefined
        : !firstUser.images || firstUser.images.length === 0
          ? firstUser.content
          : {
              content: firstUser.content,
              images: firstUser.images.map((img) => ({
                mimeType: img.mimeType,
                sha256: createHash('sha256').update(img.base64).digest('hex').slice(0, 16),
              })),
            };
      const tenantKey =
        typeof req.metadata?.tenantKey === 'string' && req.metadata.tenantKey.trim()
          ? req.metadata.tenantKey.trim()
          : typeof req.metadata?.userId === 'string' && req.metadata.userId.trim()
            ? req.metadata.userId.trim()
            : '';
      const rawAgentId = typeof req.metadata?.agentId === 'string' ? req.metadata.agentId.trim() : '';
      const rawBotId = typeof req.metadata?.botId === 'string' ? req.metadata.botId.trim() : '';
      const hasAgentId = rawAgentId.length > 0;
      const isGroupSpeaker = Boolean(rawBotId && rawAgentId && rawBotId !== rawAgentId);
      const reqScenario = typeof req.metadata?.scenario === 'string' ? req.metadata.scenario : '';
      const isCohortEligibleScenario = !reqScenario || reqScenario === 'chat' || reqScenario === 'voiceCall';
      const isIsolatedWorker =
        typeof req.metadata?.subagentId === 'string' &&
        req.metadata.subagentId.trim().length > 0 &&
        req.metadata?.forkShareParentCache !== true;
      const useCohortKey =
        Boolean(req.promptCache) &&
        process.env.ROKBOT_COHORT_CACHE_KEY !== '0' &&
        tenantKey.length > 0 &&
        req.metadata?.sidecar !== true &&
        !isIsolatedWorker &&
        !isGroupSpeaker &&
        isCohortEligibleScenario &&
        !isLoopback &&
        !isGeminiOpenAi &&
        !isCursor &&
        !isGitHubCopilot &&
        hasAgentId &&
        staticSys.length >= 512;
      const { mappedTools, toolsDigest } = resolveMappedToolsAndDigest(
        req.tools,
        req.toolOrder,
        req.baseToolCount,
        useCohortKey,
      );
      const sessionKey =
        req.promptCache === false
          ? undefined
          : useCohortKey
            ? getCachedCohortPromptCacheKey(req.model, staticSys, req.metadata, tenantKey, toolsDigest)
            : hasAgentId || Boolean(req.promptCache)
              ? computeSessionPromptCacheKey(
                  req.model,
                  staticSys || undefined,
                  firstUserKeyInput,
                  req.metadata,
                )
              : undefined;

      const buildHeaders = (_body: Record<string, unknown>): Record<string, string> => {
        const headers: Record<string, string> = {};
        if (cfg.apiKey) {
          headers.Authorization = `Bearer ${cfg.apiKey}`;
        }
        if (cfg.headers) {
          for (const [hk, hv] of Object.entries(cfg.headers)) {
            const low = hk.toLowerCase();
            if (low === 'accept') continue;
            if (low === 'authorization' && (!String(hv ?? '').trim() || headers.Authorization)) {
              continue;
            }
            headers[hk] = hv;
          }
        }
        if (isGitHubCopilot) {
          const lastRole = req.messages[req.messages.length - 1]?.role;
          const isAgentInitiated =
            lastRole === 'tool' ||
            lastRole === 'assistant' ||
            Boolean(
              req.metadata?.subagentId ||
                req.metadata?.subagentType ||
                req.metadata?.isAutomated ||
                req.metadata?.background,
            );
          if (!findHeaderIgnoreCase(headers, 'x-initiator')) {
            headers['X-Initiator'] = isAgentInitiated ? 'agent' : 'user';
          }
          const hasImages = req.messages.some(
            (m) => m.role === 'user' && Array.isArray(m.images) && m.images.length > 0,
          );
          if (hasImages && !findHeaderIgnoreCase(headers, 'copilot-vision-request')) {
            headers['Copilot-Vision-Request'] = 'true';
          }
          if (!findHeaderIgnoreCase(headers, 'x-request-id')) {
            headers['X-Request-Id'] = randomUUID();
          }
          if (sessionKey) {
            if (!findHeaderIgnoreCase(headers, 'x-interaction-id')) {
              headers['X-Interaction-Id'] = sessionKey;
            }
            if (!findHeaderIgnoreCase(headers, 'session-id')) {
              headers['session-id'] = sessionKey;
            }
          }
        } else if (isCursor) {
          if (sessionKey && !findHeaderIgnoreCase(headers, 'x-magpie-cursor-session')) {
            headers['x-magpie-cursor-session'] = sessionKey;
          }
        } else if (isQwenPortal) {
          if (req.promptCache && !findHeaderIgnoreCase(headers, 'x-dashscope-cachecontrol')) {
            headers['X-DashScope-CacheControl'] = 'enable';
          }
          if (sessionKey && !findHeaderIgnoreCase(headers, 'session-id')) {
            headers['session-id'] = sessionKey;
          }
        } else if (!isLoopback && !isGeminiOpenAi && sessionKey) {
          if (!findHeaderIgnoreCase(headers, 'session-id')) {
            headers['session-id'] = sessionKey;
          }
        }
        if (process.env.ROKBOT_BENCH_WIRE_META === '1' && isLoopback) {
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

      const buildPayload = (): Record<string, unknown> => {
        const mergeLeadingSystem =
          !req.promptCache || adaptation.dropped.has('multiple_system_messages');
        const mappedMessages = mapMessages(req.messages, {
          model: req.model,
          providerId: cfg.id,
          replayReasoning: !adaptation.stripReasoning,
          mergeLeadingSystem,
          emitVolatileTailInUser: Boolean(req.promptCache),
        });
        if (
          req.promptCache &&
          isOpenRouterBaseUrl(cfg.baseUrl) &&
          /(?:claude|anthropic|gemini)/i.test(req.model) &&
          !adaptation.dropped.has('cache_control')
        ) {
          // Attach up to 3 explicit ephemeral cache breakpoints (system + firstUser + lastStable)
          // so Step 0's user0 wire format stays consistent on Step 1+.
          const sysMsg = mappedMessages.find((m) => m.role === 'system' && typeof m.content === 'string' && m.content.length > 0);
          if (sysMsg) {
            const sysText = sysMsg.content as string;
            const sourceSysMsg = req.messages.find(
              (m): m is Extract<ChatMessage, { role: 'system' }> =>
                m.role === 'system' &&
                m.content.length > 0 &&
                m.volatileTail !== true &&
                !isCompactionSummarySystemContent(m.content),
            );
            const prefixLen =
              sourceSysMsg &&
              typeof sourceSysMsg.cachePrefixLength === 'number' &&
              sourceSysMsg.cachePrefixLength > 0 &&
              sourceSysMsg.cachePrefixLength < sourceSysMsg.content.length &&
              sysText.startsWith(sourceSysMsg.content)
                ? sourceSysMsg.cachePrefixLength
                : undefined;
            sysMsg.content =
              prefixLen !== undefined
                ? [
                    { type: 'text', text: sysText.slice(0, prefixLen), cache_control: { type: 'ephemeral' } },
                    { type: 'text', text: sysText.slice(prefixLen) },
                  ]
                : [
                    { type: 'text', text: sysText, cache_control: { type: 'ephemeral' } },
                  ];
          }
          const isSystemReminderOnly = (text: string): boolean =>
            /^\s*<(?:system-reminder|system-message)>[\s\S]*<\/(?:system-reminder|system-message)>\s*$/i.test(text);
          const markMessageCacheControl = (m: Record<string, unknown>): boolean => {
            if (typeof m.content === 'string') {
              if (!m.content.trim() || isSystemReminderOnly(m.content)) return false;
              m.content = [
                { type: 'text', text: m.content, cache_control: { type: 'ephemeral' } },
              ];
              return true;
            }
            if (Array.isArray(m.content) && m.content.length > 0) {
              const parts = m.content as Array<Record<string, unknown>>;
              let targetPart: Record<string, unknown> | undefined;
              for (let pi = parts.length - 1; pi >= 0; pi--) {
                const part = parts[pi];
                if (
                  part &&
                  part.type === 'text' &&
                  typeof part.text === 'string' &&
                  part.text.trim() &&
                  !isSystemReminderOnly(part.text)
                ) {
                  targetPart = part;
                  break;
                }
              }
              if (!targetPart) {
                for (let pi = parts.length - 1; pi >= 0; pi--) {
                  const part = parts[pi];
                  if (part && part.type !== 'text') {
                    targetPart = part;
                    break;
                  }
                }
              }
              if (!targetPart) return false;
              targetPart.cache_control = { type: 'ephemeral' };
              return true;
            }
            return false;
          };
          let firstUserMsg: Record<string, unknown> | undefined;
          for (let i = 0; i < mappedMessages.length; i++) {
            const m = mappedMessages[i]!;
            if (m.role !== 'user') continue;
            if (markMessageCacheControl(m)) {
              firstUserMsg = m;
              break;
            }
          }
          for (let i = mappedMessages.length - 1; i >= 0; i--) {
            const m = mappedMessages[i]!;
            if (m.role !== 'user' && m.role !== 'tool') continue;
            if (m === firstUserMsg) break;
            if (markMessageCacheControl(m)) break;
          }
        }
        const payload: Record<string, unknown> = {
          model: req.model,
          messages: mappedMessages,
          stream: true,
          stream_options: { include_usage: true },
        };

        const useCopilotClaudeCache =
          isGitHubCopilot &&
          Boolean(req.promptCache) &&
          isClaudeModel &&
          !adaptation.dropped.has('copilot_cache_control');

        if (mappedTools) {
          payload.tools =
            useCopilotClaudeCache && mappedTools.length > 0
              ? mappedTools.map((tool, idx) =>
                  idx === mappedTools.length - 1 ? { ...tool, copilot_cache_control: { type: 'ephemeral' } } : tool,
                )
              : mappedTools;
        }

        if (useCopilotClaudeCache) {
          let firstSysIdx = -1;
          let lastNonSysIdx = -1;
          for (let i = 0; i < mappedMessages.length; i++) {
            if (mappedMessages[i]?.role === 'system') {
              if (firstSysIdx < 0) firstSysIdx = i;
            } else {
              lastNonSysIdx = i;
            }
          }
          if (firstSysIdx >= 0) {
            mappedMessages[firstSysIdx]!.copilot_cache_control = { type: 'ephemeral' };
          }
          if (lastNonSysIdx >= 0) {
            mappedMessages[lastNonSysIdx]!.copilot_cache_control = { type: 'ephemeral' };
          }
        }

        if (
          req.promptCache &&
          !adaptation.dropped.has('prompt_cache_key') &&
          !isLoopback &&
          !isGeminiOpenAi &&
          !(isGitHubCopilot && isClaudeModel) &&
          sessionKey
        ) {
          payload.prompt_cache_key = sessionKey;
        }

        if (level) {
          payload.reasoning_effort = level;
          if (isDeepSeek) {
            payload.thinking = { type: level === 'none' ? 'disabled' : 'enabled' };
          }
        }
        if (req.maxOutputTokens !== undefined) {
          const limitParam =
            !adaptation.useMaxCompletionTokens && !adaptation.dropped.has('max_tokens')
              ? 'max_tokens'
              : !adaptation.dropped.has('max_completion_tokens')
                ? 'max_completion_tokens'
                : undefined;
          if (limitParam) payload[limitParam] = req.maxOutputTokens;
        }
        if (req.temperature !== undefined) {
          payload.temperature = req.temperature;
        }
        return payload;
      };

      const fallbacks = [
        {
          name: 'merge consecutive leading system messages',
          applies: (err: ProviderError, body: Record<string, unknown>) => {
            if (err.status !== 400 || adaptation.dropped.has('multiple_system_messages')) return false;
            const msgs = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
            let leadingSystemCount = 0;
            for (const m of msgs) {
              if (m.role === 'system') leadingSystemCount += 1;
              else break;
            }
            if (leadingSystemCount < 2) return false;
            return /only.*one.*system|multiple.*system|consecutive.*system|system.*must.*be.*first/i.test(
              `${err.param ?? ''} ${err.message}`,
            );
          },
          apply: () => {
            adaptation.dropped.add('multiple_system_messages');
          },
        },
        {
          name: 'drop copilot_cache_control',
          applies: (err: ProviderError, body: Record<string, unknown>) => {
            if (err.status !== 400 || adaptation.dropped.has('copilot_cache_control')) return false;
            const msgs = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
            const tools = Array.isArray(body.tools) ? (body.tools as Record<string, unknown>[]) : [];
            const hasFlag =
              msgs.some((m) => m.copilot_cache_control !== undefined) ||
              tools.some((t) => t.copilot_cache_control !== undefined);
            if (!hasFlag) return false;
            return (
              /copilot_cache_control/i.test(err.param ?? '') ||
              /copilot_cache_control/i.test(err.message)
            );
          },
          apply: () => {
            adaptation.dropped.add('copilot_cache_control');
          },
        },
        {
          name: 'switch max_tokens to max_completion_tokens',
          applies: (err: ProviderError, body: Record<string, unknown>) =>
            err.status === 400 &&
            body.max_tokens !== undefined &&
            !adaptation.useMaxCompletionTokens &&
            (err.param === 'max_tokens' ||
              /\bmax_tokens\b.*\bmax_completion_tokens\b|\bmax_completion_tokens\b/i.test(err.message)),
          apply: () => {
            adaptation.useMaxCompletionTokens = true;
          },
        },
        {
          name: 'retry without replayed reasoning',
          applies: (err: ProviderError, body: Record<string, unknown>) => {
            if (err.status !== 400) return false;
            const msgs = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
            if (!msgs.some((m) => m.reasoning_content !== undefined)) return false;
            return (
              /(?:^|\.)reasoning_content$/.test(err.param ?? '') ||
              rejectedOptionalParam(
                { status: err.status, message: err.message, param: err.param },
                ['reasoning_content'],
              ) !== undefined
            );
          },
          apply: () => {
            adaptation.stripReasoning = true;
          },
        },
        {
          name: 'retry without OpenRouter cache_control markers',
          applies: (err: ProviderError, body: Record<string, unknown>) => {
            if (err.status !== 400 || adaptation.dropped.has('cache_control')) return false;
            const msgs = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
            const hasCc = msgs.some(
              (m) =>
                Array.isArray(m.content) &&
                (m.content as Record<string, unknown>[]).some((b) => b && typeof b === 'object' && 'cache_control' in b),
            );
            return hasCc && /cache_control/i.test(`${err.param ?? ''} ${err.message}`);
          },
          apply: () => {
            adaptation.dropped.add('cache_control');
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
          optionalParams: OPTIONAL_PARAMS,
          adaptation,
          fallbacks,
          signal: req.signal,
          idleTimeoutMs: req.idleTimeoutMs,
          onToolCallStart: req.onToolCallStart,
        },
        new OpenAiChatDecoder(cfg.id, cfg.apiKey),
      );
    },
  };
}
