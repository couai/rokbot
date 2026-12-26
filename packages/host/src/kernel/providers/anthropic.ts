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
import { isReplayRejectedError } from './model-errors.js';
import { claudeTraits, explicitEffort, supportedClaudeEffort } from './model-policy.js';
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

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;
const INTERLEAVED_BETA = 'interleaved-thinking-2025-05-14';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const MAX_CACHE_BREAKPOINTS = 4;
const EARLY_USER_BLOCK_ANCHOR = 4;
const MILESTONE_BLOCK_STRIDE = 16;

const THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32000,
};

const OPTIONAL_PARAMS = ['fallbacks', 'thinking.display', 'output_config'] as const;

interface PendingToolBlock {
  index: number;
  id: string;
  name: string;
  argsJson: string;
}

interface PendingThinkingBlock {
  thinking: string;
  signature: string;
  redacted?: boolean;
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!value || typeof value !== 'object') return value;
  const src = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(src).sort()) {
    if (src[key] !== undefined) sorted[key] = canonicalizeJson(src[key]);
  }
  return sorted;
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

function isAnthropicThinkingBlock(tb: ThinkingBlock, providerId: string): boolean {
  const origin = tb.origin;
  if (origin?.providerId && origin.providerId !== providerId) return false;
  if (origin?.apiFormat) return origin.apiFormat === 'anthropic';
  return Boolean(tb.signature || tb.redactedData);
}

function isEligibleCacheBlock(block: Record<string, unknown>): boolean {
  if (block.type === 'text') {
    return typeof block.text === 'string' && block.text.length > 0;
  }
  if (block.type === 'tool_result') {
    return typeof block.content === 'string' ? block.content.length > 0 : Boolean(block.content);
  }
  return false;
}

function isInjectedSystemBlock(block: Record<string, unknown>): boolean {
  return block.type === 'text' && typeof block.text === 'string' && /^\s*<system-message>/i.test(block.text);
}

function placeMessageBreakpoints(
  output: Array<{ role: string; content: unknown }>,
  cacheControl: { type: 'ephemeral'; ttl?: '1h' },
  budget: number,
): number {
  if (budget <= 0 || output.length === 0) return 0;
  const flat: Array<{
    role: string;
    block: Record<string, unknown>;
    eligible: boolean;
    injectedSystem: boolean;
  }> = [];

  for (const message of output) {
    if (!Array.isArray(message.content)) continue;
    for (const rawBlock of message.content) {
      if (!rawBlock || typeof rawBlock !== 'object') continue;
      const block = rawBlock as Record<string, unknown>;
      flat.push({
        role: message.role,
        block,
        eligible: isEligibleCacheBlock(block),
        injectedSystem: isInjectedSystemBlock(block),
      });
    }
  }

  let tailIdx = -1;
  for (let i = flat.length - 1; i >= 0; i--) {
    if (flat[i]!.eligible && !flat[i]!.injectedSystem) {
      tailIdx = i;
      break;
    }
  }
  if (tailIdx === -1) {
    for (let i = flat.length - 1; i >= 0; i--) {
      if (flat[i]!.eligible) {
        tailIdx = i;
        break;
      }
    }
  }
  if (tailIdx === -1) return 0;

  const chosen = new Set<number>([tailIdx]);
  if (budget >= 2) {
    let userBlocks = 0;
    let fourthUserIdx = -1;
    for (let i = 0; i < flat.length; i++) {
      if (flat[i]!.role === 'user' && !flat[i]!.injectedSystem && ++userBlocks === EARLY_USER_BLOCK_ANCHOR) {
        fourthUserIdx = i;
        break;
      }
    }
    let anchorIdx = -1;
    if (fourthUserIdx !== -1) {
      for (let i = fourthUserIdx; i <= tailIdx; i++) {
        if (flat[i]!.eligible && !flat[i]!.injectedSystem) {
          anchorIdx = i;
          break;
        }
      }
    }
    if (anchorIdx !== -1) {
      chosen.add(anchorIdx);
      let cursor = anchorIdx + MILESTONE_BLOCK_STRIDE;
      while (chosen.size < budget && cursor < tailIdx) {
        let milestoneIdx = -1;
        for (let i = cursor; i < tailIdx; i++) {
          if (flat[i]!.eligible && !flat[i]!.injectedSystem) {
            milestoneIdx = i;
            break;
          }
        }
        if (milestoneIdx === -1 || chosen.has(milestoneIdx)) break;
        chosen.add(milestoneIdx);
        cursor = milestoneIdx + MILESTONE_BLOCK_STRIDE;
      }
    }
  }

  for (const idx of chosen) {
    flat[idx]!.block.cache_control = { ...cacheControl };
  }
  return chosen.size;
}

function buildMessagesAndSystem(
  messages: ChatMessage[],
  opts: {
    providerId: string;
    stripThinking: boolean;
    hasTools: boolean;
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
      if (isAnthropicThinkingBlock(tb, opts.providerId)) {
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

  const systemParts: string[] = [];
  const mapped: Array<{ role: string; content: unknown }> = [];
  const toBlocks = (c: unknown): Record<string, unknown>[] => {
    if (Array.isArray(c)) return c as Record<string, unknown>[];
    if (typeof c === 'string' && c.length > 0) return [{ type: 'text', text: c }];
    return [];
  };
  const pushMerged = (role: 'user' | 'assistant', content: string | Record<string, unknown>[]) => {
    const blocks = Array.isArray(content) ? content : content.length > 0 ? [{ type: 'text', text: content }] : [];
    if (blocks.length === 0) return;
    const prev = mapped[mapped.length - 1];
    if (prev && prev.role === role) {
      const merged = [...toBlocks(prev.content), ...blocks];
      // Anthropic requires thinking/redacted_thinking blocks to stay first in an assistant message
      if (role === 'assistant') {
        const thinking = merged.filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking');
        const rest = merged.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
        prev.content = [...thinking, ...rest];
      } else {
        prev.content = merged;
      }
      return;
    }
    if (!Array.isArray(content) && !opts.cacheControl) {
      mapped.push({ role, content });
    } else {
      mapped.push({ role, content: blocks });
    }
  };

  for (const m of messages) {
    switch (m.role) {
      case 'system':
        if (m.content) systemParts.push(m.content);
        break;
      case 'user': {
        if (!m.images || m.images.length === 0) {
          pushMerged('user', m.content || '');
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
          pushMerged('user', blocks);
        }
        break;
      }
      case 'assistant': {
        const hasReplayableThinking =
          replayThinking &&
          Boolean(m.thinkingBlocks?.some((tb) => isAnthropicThinkingBlock(tb, opts.providerId)));
        const hasToolCalls = Boolean(m.toolCalls && m.toolCalls.length > 0);
        if (!hasToolCalls && !hasReplayableThinking) {
          if (m.content.length > 0) {
            pushMerged('assistant', m.content);
          }
        } else {
          const blocks: Record<string, unknown>[] = [];
          if (hasReplayableThinking && m.thinkingBlocks) {
            for (const tb of m.thinkingBlocks) {
              if (!isAnthropicThinkingBlock(tb, opts.providerId)) continue;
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
          if (m.content !== '') {
            blocks.push({ type: 'text', text: m.content });
          }
          for (const tc of m.toolCalls ?? []) {
            blocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: opts.cacheControl ? canonicalizeJson(tc.arguments) : tc.arguments,
            });
          }
          pushMerged('assistant', blocks);
        }
        break;
      }
      case 'tool': {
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
      system = [{ type: 'text', text: joined, cache_control: { ...opts.cacheControl } }];
    } else {
      system = joined;
    }
  }

  if (opts.cacheControl) {
    const remainingBudget = MAX_CACHE_BREAKPOINTS - (opts.hasTools ? 1 : 0) - (system ? 1 : 0);
    placeMessageBreakpoints(mapped, opts.cacheControl, remainingBudget);
  }

  return {
    system,
    mapped,
    replayedThinking: replayThinking,
  };
}

function mapStopReason(raw: unknown, sawToolUse: boolean): DoneReason {
  switch (raw) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'end_turn':
    case 'stop_sequence':
    case 'pause_turn':
    case 'refusal':
      return 'stop';
    default:
      return sawToolUse ? 'tool_calls' : 'stop';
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
  private usage: Usage | undefined;
  private rawUncachedInput = 0;
  private usageEmitted = false;
  private responseModel: string;

  constructor(
    private readonly providerId: string,
    initialModel: string,
  ) {
    this.responseModel = initialModel;
  }

  private mergeUsage(raw: Record<string, unknown>): void {
    const prev = this.usage ?? { input: 0, output: 0 };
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
    this.usage = next;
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
        : ev.event ?? '';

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
            this.pendingBlocks.set(index, {
              index,
              id: typeof block.id === 'string' && block.id ? block.id : makeCallId('toolu'),
              name: typeof block.name === 'string' ? block.name : '',
              argsJson: '',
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
                  origin: {
                    apiFormat: 'anthropic',
                    providerId: this.providerId,
                    model: this.responseModel,
                  },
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
                  origin: {
                    apiFormat: 'anthropic',
                    providerId: this.providerId,
                    model: this.responseModel,
                  },
                },
              ];
            }
            return [
              {
                type: 'reasoning-signature',
                signature: think.signature,
                redactedData: think.signature,
                origin: {
                  apiFormat: 'anthropic',
                  providerId: this.providerId,
                  model: this.responseModel,
                  emptyThinking: true,
                },
              },
            ];
          }
          return [];
        }
        const pending = this.pendingBlocks.get(index);
        if (!pending) return this.thinkSplitter.finish();
        this.pendingBlocks.delete(index);
        return [
          {
            type: 'tool-call',
            call: {
              id: pending.id,
              name: pending.name,
              arguments: parseToolArgs(pending.argsJson),
            },
          },
        ];
      }

      case 'message_delta': {
        const out: StreamEvent[] = [];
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
          if (this.usage) {
            this.usageEmitted = true;
            out.push({ type: 'usage', usage: this.usage });
          }
        }
        return out;
      }

      case 'message_stop':
        this.finished = true;
        return [];

      case 'error': {
        const msg = pickErrorMessage(data) ?? 'Anthropic stream error';
        throw new ProviderError(msg, null, isRetryableStreamError(data), this.providerId);
      }

      default:
        return [];
    }
  }

  finish(): { events: StreamEvent[]; stopReason: DoneReason } {
    const events: StreamEvent[] = [...this.thinkSplitter.finish()];
    const remaining = [...this.pendingBlocks.values()].sort((a, b) => a.index - b.index);
    for (const pending of remaining) {
      events.push({
        type: 'tool-call',
        call: {
          id: pending.id,
          name: pending.name,
          arguments: parseToolArgs(pending.argsJson),
        },
      });
    }
    this.pendingBlocks.clear();
    if (this.usage && !this.usageEmitted) {
      this.usageEmitted = true;
      events.push({ type: 'usage', usage: this.usage });
    }
    return {
      events,
      stopReason: mapStopReason(this.stopReason, this.sawToolUse),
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

      const convertedTools =
        req.tools && req.tools.length > 0
          ? req.tools
              .map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: cacheControl ? canonicalizeJson(t.parameters) : t.parameters,
              }))
              .sort((a, b) => (cacheControl ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : 0))
          : [];
      if (convertedTools.length > 0 && cacheControl) {
        (convertedTools[convertedTools.length - 1] as Record<string, unknown>).cache_control = { ...cacheControl };
      }

      let lastReplayedThinking = false;
      const buildPayload = (): Record<string, unknown> => {
        const { system, mapped, replayedThinking } = buildMessagesAndSystem(req.messages, {
          providerId: cfg.id,
          stripThinking: adaptation.stripReasoning,
          hasTools: convertedTools.length > 0,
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

        if (hasStrippedToolUse) {
          maxTokens = req.maxOutputTokens ?? Math.min(16_384, traits.maxOutput);
        } else if (level === 'none' && traits.disable !== 'never') {
          maxTokens = req.maxOutputTokens ?? Math.min(16_384, traits.maxOutput);
          if (traits.disable === 'disabled' || traits.disable === 'between_tools') {
            thinkingOpts.thinking = { type: traits.disable };
          }
        } else if (traits.adaptive) {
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
        if (req.promptCache && thinking?.type === 'enabled') {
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
          optionalParams: OPTIONAL_PARAMS,
          adaptation,
          fallbacks,
          signal: req.signal,
          idleTimeoutMs: req.idleTimeoutMs,
        },
        new AnthropicDecoder(cfg.id, req.model),
      );
    },
  };
}
