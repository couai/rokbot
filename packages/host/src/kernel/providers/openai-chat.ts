/**
 * OpenAI Chat Completions streaming adapter (`apiFormat: 'openai'`).
 * POSTs to `{baseUrl}/chat/completions` and decodes SSE `chat.completion.chunk` deltas.
 *
 * Hardened with reasoning_content provenance replay (active turn + same origin only),
 * DeepSeek `thinking` switch, malformed function-name guard, `delta.refusal`,
 * `max_tokens` <-> `max_completion_tokens` 400 fallback, and optional-param auto-strip.
 */

import {
  canonicalJsonStringify,
  computeSessionPromptCacheKey,
  isLoopbackBaseUrl,
  sortToolsDeterministically,
} from './canonical-json.js';
import { isValidFunctionName, rejectedOptionalParam } from './model-errors.js';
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
  type Usage,
} from './types.js';

const OPTIONAL_PARAMS = [
  'stream_options',
  'reasoning_effort',
  'thinking',
  'max_completion_tokens',
  'prompt_cache_key',
] as const;

interface PendingToolCall {
  index: number;
  id: string;
  name: string;
  args: string;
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
  opts: { model: string; providerId: string; replayReasoning: boolean },
): Record<string, unknown>[] {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }

  const skippedToolCalls = new Set<string>();
  const emittedToolCalls = new Set<string>();
  const out: Record<string, unknown>[] = [];

  for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
    const m = messages[msgIndex]!;
    switch (m.role) {
      case 'system':
        out.push({ role: 'system', content: m.content });
        break;
      case 'user': {
        if (!m.images || m.images.length === 0) {
          out.push({ role: 'user', content: m.content });
          break;
        }
        const parts: Record<string, unknown>[] = [];
        if (m.content !== '') {
          parts.push({ type: 'text', text: m.content });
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
              arguments: canonicalJsonStringify(tc.arguments),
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
      case 'tool':
        if (skippedToolCalls.has(m.toolCallId) || !emittedToolCalls.has(m.toolCallId)) break;
        out.push({
          role: 'tool',
          tool_call_id: m.toolCallId,
          content: m.content,
        });
        break;
    }
  }
  return out;
}

function mapFinishReason(raw: unknown, hasToolCalls: boolean): DoneReason {
  switch (raw) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'stop':
    case 'content_filter':
      return 'stop';
    default:
      return hasToolCalls ? 'tool_calls' : 'stop';
  }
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
  private readonly pendingCalls = new Map<number, PendingToolCall>();
  private readonly thinkSplitter = new ThinkTagSplitter();
  private finishReason: unknown;

  constructor(private readonly providerId: string) {}

  push(ev: SseEvent): StreamEvent[] {
    const trimmed = ev.data.trim();
    if (!trimmed) return [];
    if (trimmed === '[DONE]') {
      this.finished = true;
      return [];
    }

    const parsed = safeJson(trimmed);
    if (!parsed || typeof parsed !== 'object') return [];
    const chunk = parsed as Record<string, unknown>;

    if (chunk.error) {
      const msg = pickErrorMessage(chunk) ?? 'Upstream stream error';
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
          for (const part of this.thinkSplitter.finish()) {
            out.push(part);
          }
          out.push({ type: 'text', delta: delta.refusal });
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const item of delta.tool_calls) {
            if (!item || typeof item !== 'object') continue;
            const tc = item as Record<string, unknown>;
            const incomingId = typeof tc.id === 'string' && tc.id ? tc.id : '';
            let idx = typeof tc.index === 'number' ? tc.index : -1;
            if (idx < 0) {
              // When index is omitted (e.g., Gemini OpenAI-compat), match by id or allocate a new slot.
              const byId = incomingId ? [...this.pendingCalls.values()].find((p) => p.id === incomingId) : undefined;
              idx = byId ? byId.index : this.pendingCalls.size;
            } else {
              const existing = this.pendingCalls.get(idx);
              if (existing && incomingId && existing.id && existing.id !== incomingId) {
                idx = this.pendingCalls.size;
              }
            }
            let acc = this.pendingCalls.get(idx);
            if (!acc) {
              acc = { index: idx, id: '', name: '', args: '' };
              this.pendingCalls.set(idx, acc);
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
          }
        }
      }

      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        this.finishReason = choice.finish_reason;
      }
    }

    if (chunk.usage && typeof chunk.usage === 'object') {
      out.push({ type: 'usage', usage: parseUsage(chunk.usage as Record<string, unknown>) });
    }

    return out;
  }

  finish(): { events: StreamEvent[]; stopReason: DoneReason } {
    const sorted = [...this.pendingCalls.values()].sort((a, b) => a.index - b.index);
    const events: StreamEvent[] = [...this.thinkSplitter.finish()];
    for (const tc of sorted) {
      if (!isValidFunctionName(tc.name)) {
        throw new ProviderError('Model response included an invalid function name', 502, false, this.providerId);
      }
      events.push({
        type: 'tool-call',
        call: {
          id: tc.id || makeCallId(),
          name: tc.name,
          arguments: parseToolArgs(tc.args),
          ...(tc.extraContent ? { extraContent: tc.extraContent } : {}),
        },
      });
    }
    return {
      events,
      stopReason: mapFinishReason(this.finishReason, events.length > 0),
    };
  }
}

export function createOpenAiChatProvider(
  cfg: ProviderConfig,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
): LlmProvider {
  const url = joinUrl(cfg.baseUrl, '/chat/completions');
  const defaultAdaptation: ProviderAdaptationState = createProviderAdaptationState();

  return {
    id: cfg.id,
    apiFormat: 'openai',
    stream(req: StreamRequest): AsyncIterable<StreamEvent> {
      const adaptation = req.providerAdaptation ?? defaultAdaptation;
      const level = explicitEffort(req.effort);
      const isDeepSeek = /deepseek/i.test(req.model);

      const headers: Record<string, string> = {};
      if (cfg.apiKey) {
        headers.Authorization = `Bearer ${cfg.apiKey}`;
      }
      if (cfg.headers) {
        for (const [hk, hv] of Object.entries(cfg.headers)) {
          if (hk.toLowerCase() === 'authorization' && (!String(hv ?? '').trim() || headers.Authorization)) {
            continue;
          }
          headers[hk] = hv;
        }
      }

      const buildPayload = (): Record<string, unknown> => {
        const payload: Record<string, unknown> = {
          model: req.model,
          messages: mapMessages(req.messages, {
            model: req.model,
            providerId: cfg.id,
            replayReasoning: !adaptation.stripReasoning,
          }),
          stream: true,
          stream_options: { include_usage: true },
        };

        if (req.tools && req.tools.length > 0) {
          payload.tools = sortToolsDeterministically(req.tools).map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }));
        }

        if (
          req.promptCache &&
          !adaptation.dropped.has('prompt_cache_key') &&
          !isLoopbackBaseUrl(cfg.baseUrl) &&
          typeof req.metadata?.agentId === 'string' &&
          req.metadata.agentId.trim().length > 0
        ) {
          const sysJoined = req.messages
            .filter((m): m is Extract<ChatMessage, { role: 'system' }> => m.role === 'system' && Boolean(m.content))
            .map((m) => m.content)
            .join('\n\n');
          payload.prompt_cache_key = computeSessionPromptCacheKey(
            req.model,
            sysJoined || undefined,
            undefined,
            req.metadata,
          );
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
      ];

      return driveSseStream(
        {
          providerId: cfg.id,
          fetchImpl,
          url,
          headers,
          buildPayload,
          apiKey: cfg.apiKey,
          optionalParams: OPTIONAL_PARAMS,
          adaptation,
          fallbacks,
          signal: req.signal,
          idleTimeoutMs: req.idleTimeoutMs,
        },
        new OpenAiChatDecoder(cfg.id),
      );
    },
  };
}
