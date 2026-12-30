/**
 * OpenAI Responses API streaming adapter (`apiFormat: 'openai-responses'`).
 * POSTs to `{baseUrl}/responses` and decodes semantic SSE events.
 *
 * Hardened with stateless encrypted reasoning replay (strict origin isolation),
 * malformed function-name filtering, deterministic `prompt_cache_key`,
 * `cache_write_tokens` usage capture, and optional-param 400 fallback.
 */

import { createHash, randomUUID } from 'node:crypto';
import { buildCodexOAuthHeaders, extractChatGptAccountIdFromToken } from '../model-catalog.js';
import {
  canonicalJsonStringify,
  computeCodexSessionId,
  computeCohortPromptCacheKey,
  computeSessionPromptCacheKey,
  extractStaticSystemPrompt,
  isCompactionSummarySystemContent,
  isLoopbackBaseUrl,
  sortToolsDeterministically,
} from './canonical-json.js';
import { isReplayRejectedError, isValidFunctionName } from './model-errors.js';
import { explicitEffort } from './model-policy.js';
import {
  driveSseStream,
  joinUrl,
  makeCallId,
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
  type Usage,
} from './types.js';

const OPTIONAL_PARAMS = [
  'reasoning.summary',
  'include',
  'prompt_cache_key',
  'prompt_cache_retention',
  'parallel_tool_calls',
  'store',
  'reasoning.effort',
  'max_output_tokens',
] as const;

interface PendingResponseCall {
  itemId: string;
  outputIndex: number;
  callId: string;
  name: string;
  args: string;
  emitted: boolean;
}

interface PendingReasoningItem {
  itemId: string;
  summary: string[];
  reasoning: string;
  encrypted?: string;
  emitted: boolean;
}

function modelReasons(efforts?: readonly string[]): boolean {
  return !(Array.isArray(efforts) && efforts.length > 0 && efforts.every((level) => level === 'none'));
}

function replayableReasoningItem(
  tb: ThinkingBlock,
  model: string,
  providerId: string,
): Record<string, unknown> | null {
  const origin = tb.origin;
  if (!origin || origin.apiFormat !== 'openai-responses') return null;
  if (
    origin.model &&
    origin.model !== model &&
    !origin.model.startsWith(`${model}-`) &&
    !model.startsWith(`${origin.model}-`)
  ) {
    return null;
  }
  if (origin.providerId && origin.providerId !== providerId) return null;
  const encrypted = tb.signature ?? tb.redactedData;
  if (!encrypted) return null;
  const summary =
    tb.thinking && !tb.redactedData
      ? [{ type: 'summary_text', text: tb.thinking }]
      : [];
  return {
    type: 'reasoning',
    ...(origin.itemId ? { id: origin.itemId } : {}),
    summary,
    encrypted_content: encrypted,
  };
}

function buildInputAndInstructions(
  messages: ChatMessage[],
  opts: { model: string; providerId: string; replayReasoning: boolean; emitVolatileTailInUser?: boolean },
): {
  instructions?: string;
  input: Record<string, unknown>[];
  replayedReasoning: number;
} {
  const systemParts: string[] = [];
  const pendingVolatile: string[] = [];
  const input: Record<string, unknown>[] = [];
  const skippedToolCalls = new Set<string>();
  let replayedReasoning = 0;
  const takeVolatileWrapper = (): string | null => {
    if (pendingVolatile.length === 0) return null;
    const wrapped = `<system-reminder>\n${pendingVolatile.join('\n\n')}\n</system-reminder>`;
    pendingVolatile.length = 0;
    return wrapped;
  };

  for (const m of messages) {
    switch (m.role) {
      case 'system':
        if (
          opts.emitVolatileTailInUser &&
          (m.volatileTail === true || isCompactionSummarySystemContent(m.content))
        ) {
          if (m.content) pendingVolatile.push(m.content);
          break;
        }
        if (m.content) systemParts.push(m.content);
        break;
      case 'user': {
        const wrapped = takeVolatileWrapper();
        if (!m.images || m.images.length === 0) {
          input.push({
            type: 'message',
            role: 'user',
            content: wrapped ? (m.content ? `${wrapped}\n\n${m.content}` : wrapped) : m.content,
          });
        } else {
          const textParts: string[] = [];
          if (wrapped) textParts.push(wrapped);
          if (m.content !== '') textParts.push(m.content);
          const parts: Record<string, unknown>[] = [];
          if (textParts.length > 0) {
            parts.push({ type: 'input_text', text: textParts.join('\n\n') });
          }
          for (const img of m.images) {
            parts.push({
              type: 'input_image',
              image_url: `data:${img.mimeType};base64,${img.base64}`,
            });
          }
          input.push({ type: 'message', role: 'user', content: parts });
        }
        break;
      }
      case 'assistant': {
        const wrapped = takeVolatileWrapper();
        if (wrapped) {
          input.push({ type: 'message', role: 'user', content: wrapped });
        }
        const items: Record<string, unknown>[] = [];
        if (opts.replayReasoning && m.thinkingBlocks && m.thinkingBlocks.length > 0) {
          for (const tb of m.thinkingBlocks) {
            const ri = replayableReasoningItem(tb, opts.model, opts.providerId);
            if (ri) {
              items.push(ri);
              replayedReasoning++;
            }
          }
        }
        const validCalls = (m.toolCalls ?? []).filter((tc) => {
          if (isValidFunctionName(tc.name)) return true;
          if (tc.id) skippedToolCalls.add(tc.id);
          return false;
        });
        if (m.content !== '' || validCalls.length === 0) {
          items.push({ type: 'message', role: 'assistant', content: m.content });
        }
        for (const tc of validCalls) {
          items.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.name,
            arguments: canonicalJsonStringify(tc.arguments),
          });
        }
        // A reasoning item must be followed by the output it led to.
        while (items.length > 0 && items[items.length - 1]?.type === 'reasoning') {
          items.pop();
          replayedReasoning--;
        }
        input.push(...items);
        break;
      }
      case 'tool': {
        const wrapped = takeVolatileWrapper();
        if (wrapped) {
          input.push({ type: 'message', role: 'user', content: wrapped });
        }
        if (skippedToolCalls.has(m.toolCallId)) break;
        input.push({
          type: 'function_call_output',
          call_id: m.toolCallId,
          output: m.content,
        });
        break;
      }
    }
  }
  const trailingWrapped = takeVolatileWrapper();
  if (trailingWrapped) {
    input.push({ type: 'message', role: 'user', content: trailingWrapped });
  }

  const instructions = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;
  return { instructions, input, replayedReasoning };
}

function parseResponsesUsage(raw: Record<string, unknown>): Usage {
  const input = typeof raw.input_tokens === 'number' ? raw.input_tokens : 0;
  const output = typeof raw.output_tokens === 'number' ? raw.output_tokens : 0;
  const inputDetails = raw.input_tokens_details as Record<string, unknown> | undefined;
  const outputDetails = raw.output_tokens_details as Record<string, unknown> | undefined;
  const usage: Usage = { input, output };
  if (typeof inputDetails?.cached_tokens === 'number') {
    usage.cacheRead = inputDetails.cached_tokens;
  }
  if (typeof inputDetails?.cache_write_tokens === 'number') {
    usage.cacheWrite = inputDetails.cache_write_tokens;
  }
  if (typeof outputDetails?.reasoning_tokens === 'number') {
    usage.reasoning = outputDetails.reasoning_tokens;
  }
  return usage;
}

class OpenAiResponsesDecoder implements StreamDecoder {
  finished = false;
  private readonly callsByItemId = new Map<string, PendingResponseCall>();
  private readonly callsByIndex = new Map<number, PendingResponseCall>();
  private readonly reasoningByIndex = new Map<number, PendingReasoningItem>();
  private readonly itemMetaById = new Map<string, { type: string; phase?: string }>();
  private readonly itemMetaByIndex = new Map<number, { type: string; phase?: string }>();
  private readonly reasoningPartKeys = new Set<string>();
  private readonly thinkSplitter = new ThinkTagSplitter();
  private emittedToolCalls = 0;
  private stopReason: DoneReason | undefined;
  private responseModel: string;
  private toolCallStartEmitted = false;
  private pendingToolCallStartName?: string;

  constructor(
    private readonly providerId: string,
    initialModel: string,
  ) {
    this.responseModel = initialModel;
  }

  consumeStartedToolCallName(): string | undefined {
    const name = this.pendingToolCallStartName;
    this.pendingToolCallStartName = undefined;
    return name;
  }

  private getOrCreateReasoning(outputIndex: number, itemId?: string): PendingReasoningItem {
    let entry = this.reasoningByIndex.get(outputIndex);
    if (!entry) {
      entry = { itemId: itemId ?? '', summary: [], reasoning: '', emitted: false };
      this.reasoningByIndex.set(outputIndex, entry);
    } else if (!entry.itemId && itemId) {
      entry.itemId = itemId;
    }
    return entry;
  }

  private findCall(data: Record<string, unknown>): PendingResponseCall | undefined {
    const itemId = typeof data.item_id === 'string' ? data.item_id : undefined;
    if (itemId && this.callsByItemId.has(itemId)) {
      return this.callsByItemId.get(itemId);
    }
    const idx = typeof data.output_index === 'number' ? data.output_index : undefined;
    if (idx !== undefined && this.callsByIndex.has(idx)) {
      return this.callsByIndex.get(idx);
    }
    return undefined;
  }

  private emitReasoningSignature(entry: PendingReasoningItem, encrypted: string, summarized: boolean): StreamEvent {
    entry.encrypted = encrypted;
    const summaryText = entry.summary.filter(Boolean).join('\n\n');
    const text = summaryText || entry.reasoning;
    return {
      type: 'reasoning-signature',
      signature: encrypted,
      ...(text ? { thinking: text } : { redactedData: encrypted }),
      origin: {
        apiFormat: 'openai-responses',
        providerId: this.providerId,
        model: this.responseModel,
        ...(entry.itemId ? { itemId: entry.itemId } : {}),
        summarized,
      },
    };
  }

  push(ev: SseEvent): StreamEvent[] {
    const trimmed = ev.data.trim();
    if (!trimmed || trimmed === '[DONE]') {
      if (trimmed === '[DONE]') this.finished = true;
      return [];
    }

    const parsed = safeJson(trimmed);
    if (!parsed || typeof parsed !== 'object') return [];
    const data = parsed as Record<string, unknown>;
    const eventType =
      typeof data.type === 'string' && data.type
        ? data.type
        : ev.event ?? '';

    switch (eventType) {
      case 'response.created':
      case 'response.in_progress':
      case 'response.queued': {
        const resp = data.response as Record<string, unknown> | undefined;
        if (typeof resp?.model === 'string' && resp.model) {
          this.responseModel = resp.model;
        }
        return [];
      }

      case 'response.content_part.added': {
        const part = data.part as Record<string, unknown> | undefined;
        const partType = typeof part?.type === 'string' ? part.type.toLowerCase() : '';
        if (
          partType === 'reasoning_text' ||
          partType === 'summary_text' ||
          partType === 'thinking' ||
          partType === 'thought'
        ) {
          const contentIndex = typeof data.content_index === 'number' ? data.content_index : 0;
          if (typeof data.item_id === 'string' && data.item_id) {
            this.reasoningPartKeys.add(`${data.item_id}:${contentIndex}`);
          }
          if (typeof data.output_index === 'number') {
            this.reasoningPartKeys.add(`idx:${data.output_index}:${contentIndex}`);
          }
        }
        return [];
      }

      case 'response.output_text.delta': {
        if (typeof data.delta !== 'string' || data.delta.length === 0) return [];
        const itemId = typeof data.item_id === 'string' && data.item_id ? data.item_id : undefined;
        const outputIndex = typeof data.output_index === 'number' ? data.output_index : undefined;
        const contentIndex = typeof data.content_index === 'number' ? data.content_index : 0;
        const meta =
          (itemId ? this.itemMetaById.get(itemId) : undefined) ??
          (outputIndex !== undefined ? this.itemMetaByIndex.get(outputIndex) : undefined);
        const isReasoningPart =
          (itemId !== undefined && this.reasoningPartKeys.has(`${itemId}:${contentIndex}`)) ||
          (outputIndex !== undefined && this.reasoningPartKeys.has(`idx:${outputIndex}:${contentIndex}`));
        if (meta?.type === 'reasoning' || meta?.phase === 'commentary' || isReasoningPart) {
          return [{ type: 'reasoning', delta: data.delta }];
        }
        return this.thinkSplitter.push(data.delta);
      }

      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
      case 'response.reasoning.delta': {
        if (typeof data.delta !== 'string' || data.delta.length === 0) return [];
        const outputIndex = typeof data.output_index === 'number' ? data.output_index : 0;
        const itemId = typeof data.item_id === 'string' ? data.item_id : undefined;
        const entry = this.getOrCreateReasoning(outputIndex, itemId);
        if (eventType === 'response.reasoning_summary_text.delta') {
          const sIdx = typeof data.summary_index === 'number' ? data.summary_index : 0;
          entry.summary[sIdx] = (entry.summary[sIdx] ?? '') + data.delta;
        } else {
          entry.reasoning += data.delta;
        }
        entry.emitted = true;
        return [{ type: 'reasoning', delta: data.delta }];
      }

      case 'response.output_item.added': {
        const item = data.item as Record<string, unknown> | undefined;
        const outputIndex = typeof data.output_index === 'number' ? data.output_index : this.callsByIndex.size;
        const rawItemId = typeof item?.id === 'string' && item.id ? item.id : undefined;
        if (item) {
          const meta = {
            type: String(item.type ?? ''),
            ...(typeof item.phase === 'string' ? { phase: item.phase } : {}),
          };
          if (rawItemId) this.itemMetaById.set(rawItemId, meta);
          this.itemMetaByIndex.set(outputIndex, meta);
        }
        if (item?.type === 'reasoning') {
          this.getOrCreateReasoning(outputIndex, rawItemId);
          return [];
        }
        if (item?.type !== 'function_call') return [];
        const itemId = rawItemId ?? `idx_${outputIndex}`;
        const callId = typeof item.call_id === 'string' && item.call_id ? item.call_id : itemId;
        const name = typeof item.name === 'string' ? item.name : '';
        const args = typeof item.arguments === 'string' ? item.arguments : '';
        const entry: PendingResponseCall = {
          itemId,
          outputIndex,
          callId,
          name,
          args,
          emitted: false,
        };
        this.callsByItemId.set(itemId, entry);
        this.callsByIndex.set(outputIndex, entry);
        if (!this.toolCallStartEmitted) {
          this.toolCallStartEmitted = true;
          this.pendingToolCallStartName = name;
          return this.thinkSplitter.finish();
        }
        return [];
      }

      case 'response.function_call_arguments.delta': {
        const entry = this.findCall(data);
        if (entry && typeof data.delta === 'string') {
          entry.args += data.delta;
        }
        return [];
      }

      case 'response.function_call_arguments.done': {
        const entry = this.findCall(data);
        if (entry && typeof data.arguments === 'string' && entry.args === '') {
          entry.args = data.arguments;
        }
        return [];
      }

      case 'response.output_item.done': {
        const item = data.item as Record<string, unknown> | undefined;
        if (!item) return [];
        const doneItemId = typeof item.id === 'string' && item.id ? item.id : undefined;
        const doneOutputIndex = typeof data.output_index === 'number' ? data.output_index : undefined;
        {
          const meta = {
            type: String(item.type ?? ''),
            ...(typeof item.phase === 'string' ? { phase: item.phase } : {}),
          };
          if (doneItemId) this.itemMetaById.set(doneItemId, meta);
          if (doneOutputIndex !== undefined) this.itemMetaByIndex.set(doneOutputIndex, meta);
        }
        if (item.type === 'reasoning') {
          const outputIndex = doneOutputIndex ?? 0;
          const entry = this.getOrCreateReasoning(outputIndex, doneItemId);
          const out: StreamEvent[] = [];
          if (Array.isArray(item.summary) && item.summary.length > 0 && entry.summary.length === 0) {
            entry.summary = (item.summary as Array<{ text?: unknown }>).map((p) =>
              typeof p?.text === 'string' ? p.text : '',
            );
          }
          if (Array.isArray(item.content) && item.content.length > 0 && !entry.reasoning) {
            entry.reasoning = (item.content as Array<{ text?: unknown }>)
              .map((p) => (typeof p?.text === 'string' ? p.text : ''))
              .join('');
          }
          if (typeof item.encrypted_content === 'string' && item.encrypted_content && item.encrypted_content !== entry.encrypted) {
            out.push(this.emitReasoningSignature(entry, item.encrypted_content, entry.summary.length > 0 || !entry.reasoning));
          }
          return out;
        }
        if (item.type === 'message') {
          return this.thinkSplitter.finish();
        }
        if (item.type !== 'function_call') return [];
        const itemId = typeof item.id === 'string' ? item.id : undefined;
        const outputIndex = typeof data.output_index === 'number' ? data.output_index : undefined;
        const entry =
          (itemId ? this.callsByItemId.get(itemId) : undefined) ??
          (outputIndex !== undefined ? this.callsByIndex.get(outputIndex) : undefined);

        if (entry?.emitted) return [];

        const callId =
          (typeof item.call_id === 'string' && item.call_id) ||
          entry?.callId ||
          (typeof item.id === 'string' && item.id) ||
          makeCallId();
        const name =
          (typeof item.name === 'string' && item.name) ||
          entry?.name ||
          '';
        const rawArgs =
          (typeof item.arguments === 'string' && item.arguments.length > 0
            ? item.arguments
            : undefined) ??
          entry?.args ??
          '';

        if (!isValidFunctionName(name)) {
          throw new ProviderError('Model response included an invalid function name', 502, false, this.providerId);
        }

        if (entry) entry.emitted = true;
        this.emittedToolCalls++;
        return [
          {
            type: 'tool-call',
            call: {
              id: callId,
              name,
              arguments: parseToolArgs(rawArgs),
            },
          },
        ];
      }

      case 'response.completed':
      case 'response.incomplete': {
        const out: StreamEvent[] = [];
        const resp = data.response as Record<string, unknown> | undefined;
        if (typeof resp?.model === 'string' && resp.model) {
          this.responseModel = resp.model;
        }
        if (Array.isArray(resp?.output)) {
          for (let i = 0; i < resp.output.length; i++) {
            const outputItem = resp.output[i] as Record<string, unknown> | undefined;
            if (outputItem?.type === 'reasoning' && typeof outputItem.encrypted_content === 'string' && outputItem.encrypted_content) {
              const entry = this.getOrCreateReasoning(i, typeof outputItem.id === 'string' ? outputItem.id : undefined);
              if (outputItem.encrypted_content !== entry.encrypted) {
                if (Array.isArray(outputItem.summary) && entry.summary.length === 0) {
                  entry.summary = (outputItem.summary as Array<{ text?: unknown }>).map((p) =>
                    typeof p?.text === 'string' ? p.text : '',
                  );
                }
                out.push(
                  this.emitReasoningSignature(
                    entry,
                    outputItem.encrypted_content,
                    entry.summary.length > 0 || !entry.reasoning,
                  ),
                );
              }
            }
          }
        }
        if (resp?.usage && typeof resp.usage === 'object') {
          out.push({ type: 'usage', usage: parseResponsesUsage(resp.usage as Record<string, unknown>) });
        }
        const incompleteDetails = resp?.incomplete_details as Record<string, unknown> | undefined;
        if (
          eventType === 'response.incomplete' ||
          (resp?.status === 'incomplete' && incompleteDetails?.reason === 'max_output_tokens')
        ) {
          this.stopReason = 'length';
        }
        this.finished = true;
        return out;
      }

      case 'response.failed':
      case 'error': {
        const resp = data.response as Record<string, unknown> | undefined;
        const errPayload = resp?.error ?? data.error ?? data;
        const msg = pickErrorMessage(errPayload) ?? 'Responses stream error';
        throw new ProviderError(msg, null, true, this.providerId);
      }

      default:
        return [];
    }
  }

  finish(): { events: StreamEvent[]; stopReason: DoneReason } {
    const events: StreamEvent[] = [...this.thinkSplitter.finish()];
    const remaining = [...this.callsByIndex.values()]
      .filter((c) => !c.emitted)
      .sort((a, b) => a.outputIndex - b.outputIndex);
    for (const c of remaining) {
      if (!isValidFunctionName(c.name)) {
        throw new ProviderError('Model response included an invalid function name', 502, false, this.providerId);
      }
      c.emitted = true;
      this.emittedToolCalls++;
      events.push({
        type: 'tool-call',
        call: {
          id: c.callId || makeCallId(),
          name: c.name,
          arguments: parseToolArgs(c.args),
        },
      });
    }
    const stopReason: DoneReason =
      this.stopReason ?? (this.emittedToolCalls > 0 ? 'tool_calls' : 'stop');
    return { events, stopReason };
  }
}

const CODEX_TURN_STATE_MAX_ENTRIES = 512;
const CODEX_TURN_STATE_TTL_MS = 30 * 60 * 1000;
const codexTurnStateCache = new Map<string, { token: string; updatedAt: number }>();

function getCachedCodexTurnState(cacheKey: string, now = Date.now()): string | undefined {
  const entry = codexTurnStateCache.get(cacheKey);
  if (!entry) return undefined;
  if (now - entry.updatedAt >= CODEX_TURN_STATE_TTL_MS) {
    codexTurnStateCache.delete(cacheKey);
    return undefined;
  }
  // Refresh LRU recency.
  codexTurnStateCache.delete(cacheKey);
  codexTurnStateCache.set(cacheKey, entry);
  return entry.token;
}

function setCachedCodexTurnState(cacheKey: string, token: string, now = Date.now()): void {
  if (codexTurnStateCache.has(cacheKey)) {
    codexTurnStateCache.delete(cacheKey);
  } else if (codexTurnStateCache.size >= CODEX_TURN_STATE_MAX_ENTRIES) {
    for (const [k, v] of codexTurnStateCache) {
      if (now - v.updatedAt >= CODEX_TURN_STATE_TTL_MS) codexTurnStateCache.delete(k);
    }
    while (codexTurnStateCache.size >= CODEX_TURN_STATE_MAX_ENTRIES) {
      const oldest = codexTurnStateCache.keys().next().value;
      if (oldest === undefined) break;
      codexTurnStateCache.delete(oldest);
    }
  }
  codexTurnStateCache.set(cacheKey, { token, updatedAt: now });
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

export function createOpenAiResponsesProvider(
  cfg: ProviderConfig,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
): LlmProvider {
  const url = joinUrl(cfg.baseUrl, '/responses');
  const isCodexBackend = cfg.baseUrl.toLowerCase().includes('/backend-api/codex');
  const isCodexOAuth = cfg.authMode === 'oauth' && isCodexBackend;
  const cfgAccountId =
    findHeaderIgnoreCase(cfg.headers, 'chatgpt-account-id') ??
    (cfg.apiKey ? extractChatGptAccountIdFromToken(cfg.apiKey) : null);
  const authFingerprint = createHash('sha256')
    .update(`${cfg.apiKey ?? ''}|${cfgAccountId ?? ''}`)
    .digest('hex')
    .slice(0, 16);
  const defaultAdaptation: ProviderAdaptationState = createProviderAdaptationState();

  return {
    id: cfg.id,
    apiFormat: 'openai-responses',
    stream(req: StreamRequest): AsyncIterable<StreamEvent> {
      const adaptation = req.providerAdaptation ?? defaultAdaptation;
      const level = explicitEffort(req.effort);
      const reasons = modelReasons(req.efforts);

      let lastReplayedCount = 0;
      let lastSessionId: string | undefined;
      const buildPayload = (): Record<string, unknown> => {
        const { instructions, input, replayedReasoning } = buildInputAndInstructions(req.messages, {
          model: req.model,
          providerId: cfg.id,
          replayReasoning: !adaptation.stripReasoning,
          emitVolatileTailInUser: Boolean(req.promptCache),
        });
        lastReplayedCount = replayedReasoning;

        const payload: Record<string, unknown> = {
          model: req.model,
          input,
          stream: true,
        };
        if (isCodexOAuth) {
          payload.store = false;
          // Codex OAuth backends (e.g. gpt-6.3-astra, gpt-6.2-sol) do not cache top-level
          // `instructions` across turns; sending `instructions: ""` with the system prompt as
          // the leading `developer` message achieves full prompt-cache hits (#498).
          payload.instructions = '';
          const effectiveInstructions =
            instructions && instructions.trim() ? instructions : 'You are a helpful AI assistant.';
          input.unshift({ type: 'message', role: 'developer', content: effectiveInstructions });
        } else if (instructions !== undefined) {
          payload.instructions = instructions;
        }
        const sortedPayloadTools =
          req.tools && req.tools.length > 0
            ? sortToolsDeterministically(req.tools, req.toolOrder).map((t) => ({
                type: 'function',
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              }))
            : undefined;
        if (sortedPayloadTools) {
          payload.tools = sortedPayloadTools;
        }

        if (req.statelessReasoning) {
          payload.store = false;
          payload.parallel_tool_calls = true;
          const thinkingEnabled = reasons && level !== 'none';
          if (reasons) {
            const reasoningObj: Record<string, unknown> = {
              ...(level ? { effort: level } : {}),
              ...(thinkingEnabled ? { summary: 'auto' } : {}),
            };
            if (Object.keys(reasoningObj).length > 0) {
              payload.reasoning = reasoningObj;
            }
          }
          if (thinkingEnabled) {
            payload.include = ['reasoning.encrypted_content'];
          }
        } else if (level) {
          payload.reasoning = { effort: level };
        }

        const hasStrippableSystem = req.messages.some(
          (m) => m.role === 'system' && (m.volatileTail === true || isCompactionSummarySystemContent(m.content)),
        );
        const staticSys = extractStaticSystemPrompt(req.messages);
        const keyInstructions = hasStrippableSystem ? (staticSys || instructions) : instructions;
        const firstUser = input.find((item) => item.type === 'message' && item.role === 'user');
        const tenantKey =
          typeof req.metadata?.tenantKey === 'string' && req.metadata.tenantKey.trim()
            ? req.metadata.tenantKey.trim()
            : typeof req.metadata?.userId === 'string' && req.metadata.userId.trim()
              ? req.metadata.userId.trim()
              : '';
        const hasAgentId =
          typeof req.metadata?.agentId === 'string' && req.metadata.agentId.trim().length > 0;
        const reqScenario = typeof req.metadata?.scenario === 'string' ? req.metadata.scenario : '';
        const isCohortEligibleScenario = !reqScenario || reqScenario === 'chat' || reqScenario === 'voiceCall';
        const isIsolatedWorker =
          typeof req.metadata?.subagentId === 'string' &&
          req.metadata.subagentId.trim().length > 0 &&
          req.metadata?.forkShareParentCache !== true;
        const toolsDigest = sortedPayloadTools
          ? createHash('sha256').update(JSON.stringify(sortedPayloadTools)).digest('hex').slice(0, 24)
          : undefined;
        if (req.promptCache) {
          const cacheKey = isCodexBackend
            ? computeCodexSessionId(req.model, keyInstructions, firstUser?.content ?? null, req.metadata)
            : process.env.ROKBOT_COHORT_CACHE_KEY !== '0' &&
                tenantKey.length > 0 &&
                req.metadata?.sidecar !== true &&
                !isIsolatedWorker &&
                isCohortEligibleScenario &&
                hasAgentId &&
                staticSys.length >= 512
              ? computeCohortPromptCacheKey(req.model, staticSys, req.metadata, toolsDigest)
              : computeSessionPromptCacheKey(
                  req.model,
                  keyInstructions,
                  firstUser?.content ?? null,
                  req.metadata,
                );
          payload.prompt_cache_key = cacheKey;
          lastSessionId = cacheKey;
          if (!isCodexOAuth && !adaptation.dropped.has('prompt_cache_retention')) {
            const rawRet = String(
              req.cacheRetention ?? process.env.ROKBOT_OPENAI_CACHE_RETENTION ?? '24h',
            )
              .trim()
              .toLowerCase();
            if (rawRet === '24h' || rawRet === 'in_memory') {
              payload.prompt_cache_retention = rawRet;
            }
          }
        } else {
          lastSessionId = isCodexBackend
            ? computeCodexSessionId(req.model, keyInstructions, firstUser?.content ?? null, req.metadata)
            : undefined;
        }

        if (!isCodexOAuth && req.maxOutputTokens !== undefined) {
          payload.max_output_tokens = req.maxOutputTokens;
        }
        if (!isCodexOAuth && req.temperature !== undefined) {
          payload.temperature = req.temperature;
        }
        return payload;
      };

      const buildHeaders = (body: Record<string, unknown>): Record<string, string> => {
        const headers: Record<string, string> = {};
        if (cfg.headers) {
          for (const [hk, hv] of Object.entries(cfg.headers)) {
            const low = hk.toLowerCase();
            // Never let non-streaming OAuth Accept headers clobber SSE Accept: text/event-stream.
            if (low === 'accept') continue;
            if (low === 'authorization' && (!String(hv ?? '').trim() || cfg.apiKey)) continue;
            headers[hk] = hv;
          }
        }
        if (cfg.apiKey) {
          headers.Authorization = `Bearer ${cfg.apiKey}`;
        }
        const sessionId =
          typeof body.prompt_cache_key === 'string' && body.prompt_cache_key
            ? body.prompt_cache_key
            : lastSessionId;
        const turnStateKey = sessionId ? `${authFingerprint}:${sessionId}` : undefined;
        const cachedTurnState =
          isCodexBackend && turnStateKey ? getCachedCodexTurnState(turnStateKey) : undefined;
        const subagent =
          req.metadata?.forkShareParentCache === true
            ? undefined
            : typeof req.metadata?.subagentType === 'string' && req.metadata.subagentType.trim()
              ? req.metadata.subagentType.trim()
              : undefined;

        if (isCodexOAuth && cfg.apiKey) {
          const codexHeaders = buildCodexOAuthHeaders(cfg.apiKey, cfgAccountId, {
            stream: true,
            ...(sessionId ? { sessionId } : {}),
            ...(cachedTurnState ? { turnState: cachedTurnState } : {}),
            clientRequestId: randomUUID(),
            ...(subagent ? { subagent } : {}),
          });
          Object.assign(headers, codexHeaders);
          // Re-apply non-conflicting custom headers from cfg.headers (excluding accept & authorization).
          if (cfg.headers) {
            for (const [hk, hv] of Object.entries(cfg.headers)) {
              const low = hk.toLowerCase();
              if (low === 'accept' || low === 'authorization' || low === 'session-id' || low === 'session_id' || low === 'x-codex-turn-state' || low === 'x-client-request-id') {
                continue;
              }
              headers[hk] = hv;
            }
          }
        } else if (isCodexBackend) {
          if (sessionId) {
            if (!findHeaderIgnoreCase(headers, 'session-id')) headers['session-id'] = sessionId;
            if (!findHeaderIgnoreCase(headers, 'session_id')) headers['session_id'] = sessionId;
          }
          if (!findHeaderIgnoreCase(headers, 'x-client-request-id')) {
            headers['x-client-request-id'] = randomUUID();
          }
          if (cachedTurnState && !findHeaderIgnoreCase(headers, 'x-codex-turn-state')) {
            headers['x-codex-turn-state'] = cachedTurnState;
          }
          if (subagent && !findHeaderIgnoreCase(headers, 'x-openai-subagent')) {
            headers['x-openai-subagent'] = subagent;
          }
        } else if (!isLoopbackBaseUrl(cfg.baseUrl) && sessionId) {
          if (!findHeaderIgnoreCase(headers, 'session-id')) {
            headers['session-id'] = sessionId;
          }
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
        headers.Accept = 'text/event-stream';
        return headers;
      };

      const fallbacks = [
        {
          name: 'retry without replayed reasoning',
          applies: (err: ProviderError) =>
            lastReplayedCount > 0 &&
            isReplayRejectedError({ status: err.status, code: err.code, message: err.message }),
          apply: () => {
            adaptation.stripReasoning = true;
          },
        },
      ];

      const optionalParams = isCodexOAuth
        ? OPTIONAL_PARAMS.filter((p) => p !== 'store')
        : OPTIONAL_PARAMS;
      return driveSseStream(
        {
          providerId: cfg.id,
          fetchImpl,
          url,
          headers: buildHeaders,
          buildPayload,
          apiKey: cfg.apiKey,
          optionalParams,
          adaptation,
          fallbacks,
          signal: req.signal,
          idleTimeoutMs: req.idleTimeoutMs,
          onToolCallStart: req.onToolCallStart,
          onResponseHeaders: (resHeaders, status) => {
            if (!isCodexBackend || !lastSessionId) return;
            const turnStateKey = `${authFingerprint}:${lastSessionId}`;
            if (status >= 200 && status < 300) {
              const nextState = resHeaders.get('x-codex-turn-state')?.trim();
              if (nextState) {
                setCachedCodexTurnState(turnStateKey, nextState);
              }
            } else {
              codexTurnStateCache.delete(turnStateKey);
            }
          },
        },
        new OpenAiResponsesDecoder(cfg.id, req.model),
      );
    },
  };
}
