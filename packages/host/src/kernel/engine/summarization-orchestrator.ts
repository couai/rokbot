/**
 * Trimmed port of `@anysphere/agent` `summarization-orchestrator.js`,
 * `self-summary/self-summary-handler.js`, and `self-summary/request-prompts.js`
 * (from `7891cb0`) with `f998b54` deltas (`isSummary`, `onPersisted`).
 *
 * Strips cloud transcript fetch tools, OpenTelemetry histograms, and proto blob
 * writers while preserving:
 * - Non-blocking speculative background summarization triggered at 85% threshold.
 * - Prefix-hash validation so stale background summaries are cleanly discarded.
 * - Structured handoff summarization prompt preserving user language & verified facts.
 * - Deterministic extractive fallback when offline, in demo mode, or on LLM error.
 */

import { createHash } from 'node:crypto';
import type { ChatMessage, ToolSpec } from '../providers/types.js';
import { truncateUtf16Safe } from '../../util/text-safe.js';

export const STRUCTURED_SUMMARY_SYSTEM_PROMPT = [
  'Summarize the conversation below into a lossless, structured 7-section handoff note so work can continue seamlessly without losing any exact details.',
  'Include all 7 headings in order (write "None" under a section only when genuinely empty):',
  '1. ## Standing User Rules & Preferences',
  '2. ## Agreed Decisions & Rejected Options',
  '3. ## Exact Facts, Accounts, Paths & IDs',
  '4. ## Recent Dated State & Open Tasks',
  '5. ## Key User Requests',
  '6. ## Work Done & Deliverables',
  '7. ## Current Work & Next Step',
  'Preserve the user language, exact file paths, IDs, commands, URLs, numbers, and error messages. Never invent details.',
].join('\n');

export const BACKGROUND_SUMMARY_THRESHOLD_RATIO = 0.85;
const DEFAULT_SUMMARY_TIMEOUT_MS = 15_000;

export class BackgroundSummarizationDiscardedError extends Error {
  readonly intentional = true;
  readonly reason = 'background_summarization_discarded';

  constructor(message: string = 'Background summarization was discarded') {
    super(message);
    this.name = 'BackgroundSummarizationDiscardedError';
  }
}

export interface SummarizableEntry {
  id?: string;
  kind: string;
  timestampMs?: number;
  role?: string;
  content?: string;
  name?: string;
  output?: unknown;
  isError?: boolean;
  cardType?: string;
  title?: string;
  message?: { content?: string; text?: string };
}

export interface BackgroundSummaryCandidate {
  prefixHash: string;
  entryCount: number;
  summary: string;
  createdAtMs: number;
}

export interface WarmCompactionPrefix {
  messages: ChatMessage[];
  tools?: ToolSpec[];
}

export type StreamSummaryFn = (params: {
  agentId: string;
  systemPrompt: string;
  transcriptText: string;
  signal: AbortSignal;
  warmPrefix?: WarmCompactionPrefix;
}) => Promise<string>;

export function computeEntriesPrefixHash(entries: SummarizableEntry[]): string {
  const hash = createHash('sha256');
  hash.update(`v1:${entries.length}:`);
  for (const e of entries) {
    hash.update(`${e.id ?? ''}:${e.kind}:${e.timestampMs ?? 0}|`);
  }
  return hash.digest('hex').slice(0, 24);
}

export function formatEntriesForSummary(
  entries: SummarizableEntry[],
  maxChars: number = 32_000,
): string {
  const lines: string[] = [];
  for (const e of entries.slice(-120)) {
    if (e.kind === 'message' && typeof e.content === 'string' && e.content.trim()) {
      lines.push(`${e.role ?? 'user'}: ${truncateUtf16Safe(e.content, 600)}`);
    } else if (e.kind === 'send-message') {
      const txt = e.message?.content ?? e.message?.text;
      if (typeof txt === 'string' && txt.trim()) {
        lines.push(`assistant: ${truncateUtf16Safe(txt, 600)}`);
      }
    } else if (e.kind === 'render-card') {
      const label = e.cardType || e.title || 'card';
      lines.push(`render-card: ${label}${e.title && e.cardType ? ` (${e.title})` : ''}`);
    } else if (e.kind === 'tool-call' && typeof e.name === 'string' && e.name) {
      lines.push(`tool-call: ${e.name}`);
    } else if (e.kind === 'tool-result' && e.output !== undefined) {
      const raw = typeof e.output === 'string' ? e.output : JSON.stringify(e.output);
      const compact = truncateUtf16Safe(raw.replace(/\s+/g, ' ').trim(), 360);
      if (compact) {
        lines.push(`tool-result${e.isError ? ' [ERROR]' : ''}: ${compact}`);
      }
    }
  }
  return truncateUtf16Safe(lines.join('\n'), maxChars);
}

export function buildExtractiveFallbackSummary(
  entries: SummarizableEntry[],
  tokensBefore?: number,
): string {
  const header =
    tokensBefore !== undefined
      ? `Compacted ${entries.length} entries (${tokensBefore} tokens).`
      : `Compacted ${entries.length} entries.`;
  const highlights: string[] = [];
  for (const e of entries) {
    if (e.kind === 'message' && typeof e.content === 'string') {
      const txt = e.content.replace(/\s+/g, ' ').trim();
      if (txt) highlights.push(`- ${e.role ?? 'msg'}: ${truncateUtf16Safe(txt, 140)}`);
    } else if (e.kind === 'send-message') {
      const txt = String(e.message?.content ?? e.message?.text ?? '').replace(/\s+/g, ' ').trim();
      if (txt) highlights.push(`- assistant: ${truncateUtf16Safe(txt, 140)}`);
    }
    if (highlights.length >= 24) break;
  }
  return highlights.length > 0 ? `${header}\n${highlights.join('\n')}` : header;
}

export class SummarizationOrchestrator {
  private readonly cachedByAgent = new Map<string, BackgroundSummaryCandidate>();
  private readonly inFlightByAgent = new Map<string, { prefixHash: string; controller: AbortController }>();

  constructor(private readonly isGroup?: (agentId: string) => boolean) {}

  private formatTranscript(agentId: string, entries: SummarizableEntry[]): string {
    // A room checkpoint goes to every member, including members without
    // access to the original speaker's tools. Legacy rows have no owner.
    return formatEntriesForSummary(this.isGroup?.(agentId)
      ? entries.filter(e => e.kind !== 'tool-call' && e.kind !== 'tool-result')
      : entries);
  }

  computePrefixHash(entries: SummarizableEntry[]): string {
    return computeEntriesPrefixHash(entries);
  }

  /**
   * Starts a non-blocking speculative summarization when context usage crosses 85%
   * of `summaryThresholdTokens` and no matching background job/cache already exists.
   */
  maybeStartBackgroundSummarization(params: {
    agentId: string;
    entries: SummarizableEntry[];
    estimatedTokens: number;
    summaryThresholdTokens: number;
    streamSummaryFn: StreamSummaryFn;
    timeoutMs?: number;
    warmPrefix?: WarmCompactionPrefix;
  }): boolean {
    if (params.summaryThresholdTokens <= 0) return false;
    const triggerAt = Math.floor(params.summaryThresholdTokens * BACKGROUND_SUMMARY_THRESHOLD_RATIO);
    if (params.estimatedTokens < triggerAt) return false;
    if (params.entries.length === 0) return false;

    const prefixHash = computeEntriesPrefixHash(params.entries);
    const cached = this.cachedByAgent.get(params.agentId);
    if (cached && cached.prefixHash === prefixHash) return false;

    const existing = this.inFlightByAgent.get(params.agentId);
    if (existing && existing.prefixHash === prefixHash) return false;
    if (existing) {
      existing.controller.abort(new BackgroundSummarizationDiscardedError('Prefix changed'));
      this.inFlightByAgent.delete(params.agentId);
    }

    const transcriptText = this.formatTranscript(params.agentId, params.entries);
    if (!transcriptText) return false;

    const controller = new AbortController();
    this.inFlightByAgent.set(params.agentId, { prefixHash, controller });

    const timeoutMs = params.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS;
    const timer = setTimeout(() => {
      controller.abort(new DOMException('Background summarization timed out', 'TimeoutError'));
    }, timeoutMs);
    timer.unref?.();

    const entryCount = params.entries.length;
    void params
      .streamSummaryFn({
        agentId: params.agentId,
        systemPrompt: STRUCTURED_SUMMARY_SYSTEM_PROMPT,
        transcriptText,
        signal: controller.signal,
        ...(params.warmPrefix ? { warmPrefix: params.warmPrefix } : {}),
      })
      .then((raw) => {
        const current = this.inFlightByAgent.get(params.agentId);
        if (!current || current.controller !== controller || controller.signal.aborted) {
          return;
        }
        const trimmed = raw.trim();
        if (!trimmed) return;
        this.cachedByAgent.set(params.agentId, {
          prefixHash,
          entryCount,
          summary: trimmed,
          createdAtMs: Date.now(),
        });
      })
      .catch(() => {
        // Speculative background summarization is strictly best-effort.
      })
      .finally(() => {
        clearTimeout(timer);
        if (this.inFlightByAgent.get(params.agentId)?.controller === controller) {
          this.inFlightByAgent.delete(params.agentId);
        }
      });

    return true;
  }

  /** Returns and consumes a cached background summary ONLY if its prefix matches exactly. */
  takeValidBackgroundSummary(
    agentId: string,
    currentPrefixHash: string,
  ): BackgroundSummaryCandidate | null {
    const cached = this.cachedByAgent.get(agentId);
    if (!cached) return null;
    if (cached.prefixHash !== currentPrefixHash) {
      this.cachedByAgent.delete(agentId);
      return null;
    }
    this.cachedByAgent.delete(agentId);
    return cached;
  }

  /**
   * Produces a summary for `entries`: reuses a matching background summary when available,
   * otherwise invokes `streamSummaryFn` (if enabled), falling back cleanly to a deterministic
   * extractive summary on error or offline/demo mode.
   */
  async summarizeNow(params: {
    agentId: string;
    entries: SummarizableEntry[];
    tokensBefore?: number;
    useLlm: boolean;
    streamSummaryFn?: StreamSummaryFn;
    timeoutMs?: number;
    fallbackSummary?: string;
    warmPrefix?: WarmCompactionPrefix;
    onPersisted?: (summary: string, source: 'background_cache' | 'llm' | 'fallback') => void;
  }): Promise<{ summary: string; source: 'background_cache' | 'llm' | 'fallback'; isSummary: true }> {
    const prefixHash = computeEntriesPrefixHash(params.entries);
    const cached = this.takeValidBackgroundSummary(params.agentId, prefixHash);
    if (cached) {
      params.onPersisted?.(cached.summary, 'background_cache');
      return { summary: cached.summary, source: 'background_cache', isSummary: true };
    }

    if (params.useLlm && params.streamSummaryFn && params.entries.length > 0) {
      const transcriptText = this.formatTranscript(params.agentId, params.entries);
      if (transcriptText) {
        try {
          const timeoutSignal = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS);
          const raw = await params.streamSummaryFn({
            agentId: params.agentId,
            systemPrompt: STRUCTURED_SUMMARY_SYSTEM_PROMPT,
            transcriptText,
            signal: timeoutSignal,
            ...(params.warmPrefix ? { warmPrefix: params.warmPrefix } : {}),
          });
          const trimmed = raw.trim();
          if (trimmed) {
            params.onPersisted?.(trimmed, 'llm');
            return { summary: trimmed, source: 'llm', isSummary: true };
          }
        } catch {
          // Fall back gracefully when offline or compaction LLM fails.
        }
      }
    }

    const fallback =
      params.fallbackSummary ?? buildExtractiveFallbackSummary(params.entries, params.tokensBefore);
    params.onPersisted?.(fallback, 'fallback');
    return { summary: fallback, source: 'fallback', isSummary: true };
  }

  abortForAgent(agentId: string): void {
    const inFlight = this.inFlightByAgent.get(agentId);
    if (inFlight) {
      inFlight.controller.abort(new BackgroundSummarizationDiscardedError('Agent interrupted or cleared'));
      this.inFlightByAgent.delete(agentId);
    }
    this.cachedByAgent.delete(agentId);
  }
}
