/**
 * LLM provider abstraction used by the turn loop.
 * Every adapter (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, Demo)
 * turns a normalised request into a stream of normalised events.
 */

export type ApiFormat = 'openai' | 'openai-responses' | 'anthropic' | 'demo';

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed JSON arguments. */
  arguments: Record<string, unknown>;
  /** Provider-specific opaque metadata (e.g. Gemini `extra_content.google.thought_signature`). */
  extraContent?: Record<string, unknown>;
}

export interface ReasoningOrigin {
  apiFormat: ApiFormat;
  providerId?: string;
  model?: string;
  /** Requested route when an Anthropic gateway resolves the model alias. */
  requestModel?: string;
  itemId?: string;
  summarized?: boolean;
  emptyThinking?: boolean;
  phase?: string;
}

export interface ThinkingBlock {
  thinking: string;
  signature?: string;
  redactedData?: string;
  origin?: ReasoningOrigin;
}

export interface ProviderAdaptationState {
  dropped: Set<string>;
  stripReasoning: boolean;
  useMaxCompletionTokens: boolean;
  toolImagesAsMessage: boolean;
}

export function createProviderAdaptationState(): ProviderAdaptationState {
  return {
    dropped: new Set<string>(),
    stripReasoning: false,
    useMaxCompletionTokens: false,
    toolImagesAsMessage: false,
  };
}

export type ChatMessage =
  /** UTF-16 offset of the reusable system prefix. Only the Anthropic adapter splits it into blocks. */
  | { role: 'system'; content: string; cachePrefixLength?: number; volatileTail?: true }
  /** Only Host-inserted guidance during a running tool loop continues the current turn. */
  | { role: 'user'; content: string; images?: { mimeType: string; base64: string }[]; turnContinuation?: true }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: ToolCall[];
      reasoning?: string;
      reasoningOrigin?: ReasoningOrigin;
      thinkingBlocks?: ThinkingBlock[];
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean };

export type ParentToolRefGroup =
  | 'Notes'
  | 'Past chat'
  | 'Diagnostics'
  | 'Vault'
  | 'Teams'
  | 'Self'
  | 'Routines'
  | 'Tasks'
  | 'Workers'
  | 'Canvas';

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema object for the arguments. */
  parameters: Record<string, unknown>;
  /** Internal origin tag used for worker domain filtering (stripped before LLM wire serialization). */
  source?: 'builtin' | 'computer' | 'connector' | 'plugin';
  /** Internal single source of truth for whether this tool is pure read-only and safe for concurrent execution (stripped before LLM wire serialization). */
  readOnlyHint?: boolean;
  /** Internal grouping tag used to derive `PARENT_TOOL_REFERENCE` directly from tool specs (stripped before LLM wire serialization). */
  promptReferenceGroup?: ParentToolRefGroup;
}

export interface StreamRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** The Host has already ordered the canonical base and the session's discovery tail. */
  toolOrder?: 'session';
  /** Number of canonical base tools before any session-activated tail tools. */
  baseToolCount?: number;
  /** "default" or a provider-specific effort string such as "low" | "medium" | "high". */
  effort?: string;
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** Free-form metadata (agent id, group context) that the Demo provider can use. */
  metadata?: Record<string, unknown>;
  /** Enable provider-specific prompt caching breakpoints / keys when supported. */
  promptCache?: boolean;
  /** Optional cache TTL for Anthropic prompt caching (defaults to 5m ephemeral). */
  cacheTtl?: '5m' | '1h';
  /** Optional prompt cache retention policy for OpenAI Responses API. */
  cacheRetention?: 'in_memory' | '24h';
  /** Enable stateless encrypted reasoning replay options (e.g. OpenAI Responses store=false). */
  statelessReasoning?: boolean;
  /** Supported reasoning efforts for the target model (used to detect non-reasoning models). */
  efforts?: readonly string[];
  /** Per-route adaptation state persisted across turns by the router. */
  providerAdaptation?: ProviderAdaptationState;
  /** Per-chunk SSE idle timeout in milliseconds. */
  idleTimeoutMs?: number;
  /** Retry budget channel: interactive short chats fail over fast; background jobs honor longer backoff. */
  retryBudget?: 'interactive' | 'background';
  /** Optional callback invoked once as soon as the first tool call begins streaming. */
  onToolCallStart?: (name?: string) => void;
  /** Optional callback invoked before retrying/failing over after speculative pre-done tool calls. */
  onSpeculativeToolsReset?: () => void;
  /** Optional callback invoked before sleeping on a transient retry backoff. */
  onRetryDelay?: (info: { attempt: number; delayMs: number; status: number | null }) => void;
  /** Optional callback invoked when a transient retry backoff finishes, aborts, or settles. */
  onRetrySettled?: () => void;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  costUsd?: number;
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'discard-prefix-as-reasoning' }
  | {
      type: 'reasoning-signature';
      signature: string;
      thinking?: string;
      redactedData?: string;
      origin?: ReasoningOrigin;
    }
  /** Emitted once a tool call is complete (arguments fully parsed). */
  | { type: 'tool-call'; call: ToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; stopReason: 'stop' | 'tool_calls' | 'length' | 'error' | 'cancelled' };

export interface ProviderConfig {
  id: string;
  name: string;
  apiFormat: ApiFormat;
  baseUrl: string;
  apiKey?: string;
  authMode?: 'api-key' | 'oauth';
  oauthProviderId?: string;
  /** Extra headers (optional). */
  headers?: Record<string, string>;
}

export interface LlmProvider {
  readonly id: string;
  readonly apiFormat: ApiFormat;
  stream(req: StreamRequest): AsyncIterable<StreamEvent>;
}

export interface ProviderErrorDetails {
  code?: string;
  param?: string;
  retryAfterMs?: number;
}

/** Error thrown by adapters for non-2xx upstream responses. `retryable` drives fallback routing. */
export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryable: boolean,
    public readonly providerId?: string,
    public readonly details?: ProviderErrorDetails,
  ) {
    super(message);
    this.name = 'ProviderError';
  }

  get code(): string | undefined {
    return this.details?.code;
  }

  get param(): string | undefined {
    return this.details?.param;
  }

  get retryAfterMs(): number | undefined {
    return this.details?.retryAfterMs;
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
