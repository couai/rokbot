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
import type { AnchoredCompactionSummary } from '@rokbot/protocol';
import type { ChatMessage, ToolSpec } from '../providers/types.js';
import { truncateUtf16Safe } from '../../util/text-safe.js';
import {
  buildAnchoredFallbackResult,
  formatAnchoredPriorForPrompt,
  mergeCompactionOutput,
} from './anchored-summary.js';

export const STRUCTURED_SUMMARY_SYSTEM_PROMPT = [
  'Summarize the conversation below into a lossless, structured 7-section handoff note using Anchored Iterative Summarization so work can continue seamlessly without losing any exact details.',
  'The 7 sections are:',
  '1. ## Standing User Rules & Preferences (`standing`)',
  '2. ## Agreed Decisions & Rejected Options (`decisions`)',
  '3. ## Exact Facts, Accounts, Paths & IDs (`facts`)',
  '4. ## Recent Dated State & Open Tasks',
  '5. ## Key User Requests',
  '6. ## Work Done & Deliverables',
  '7. ## Current Work & Next Step',
  'Sections 1–3 (Standing Rules, Agreed Decisions, Exact Facts) are cumulative: when a previous anchored handoff note is provided, the host preserves all existing items automatically—do NOT rewrite unchanged items from scratch. Output ONLY incremental operations (`add`, `supersede`, `drop`) for items newly introduced, explicitly superseded, or retracted; if nothing in Sections 1–3 changed, emit `"ops": []`.',
  'Output valid JSON only (no surrounding prose) with this exact schema:',
  '{"ops":[{"op":"add","section":"standing"|"decisions"|"facts","text":"..."},{"op":"supersede","section":"standing"|"decisions"|"facts","target":"S1|D1|F1 or exact prior text","text":"..."},{"op":"drop","section":"standing"|"decisions"|"facts","target":"S1|D1|F1 or exact prior text"}],"recent":"## 4. Recent Dated State & Open Tasks\\n...\\n## 5. Key User Requests\\n...\\n## 6. Work Done & Deliverables\\n...\\n## 7. Current Work & Next Step\\n..."}',
  'For initial compaction (no prior anchored items) or legacy plain-text prior notes, emit `add` ops for all valid Sections 1–3 items and write fresh Sections 4–7 in `recent` (write "None" under a recent heading only when genuinely empty).',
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
  seq?: number;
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
  compactedThroughSeq?: number;
  summary: string;
  anchoredSummary?: AnchoredCompactionSummary;
  createdAtMs: number;
}

export interface WarmCompactionPrefix {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  baseToolCount?: number;
}

export interface AlignedPrefixMatchOptions {
  /** Full ordered live entries from which `toArchive` was sliced, used to match an earlier valid split boundary. */
  liveEntries?: SummarizableEntry[];
  /** Maximum valid archive split index (inclusive) in `liveEntries`. */
  maxSplitIndex?: number;
  /** Validates whether `liveEntries.slice(0, candidateCount)` is a clean tool-boundary split. */
  isValidSplit?: (candidateCount: number) => boolean;
  /** Prior plain-text summary included when computing the prefix hash. */
  priorSummary?: string;
  /** Prior anchored summary included when computing the prefix hash. */
  priorAnchored?: AnchoredCompactionSummary;
}

export type StreamSummaryFn = (params: {
  agentId: string;
  ownerUserId?: string;
  systemPrompt: string;
  transcriptText: string;
  signal: AbortSignal;
  warmPrefix?: WarmCompactionPrefix;
}) => Promise<string>;

export function computeEntriesPrefixHash(
  entries: SummarizableEntry[],
  priorSummary?: string,
  priorAnchored?: AnchoredCompactionSummary,
): string {
  const hash = createHash('sha256');
  const prior = priorSummary?.trim() ?? '';
  const anchoredJson = priorAnchored ? JSON.stringify(priorAnchored) : '';
  if (anchoredJson) {
    hash.update(`v3:${entries.length}:${anchoredJson.length}:${anchoredJson}:${prior.length}:${prior}|`);
  } else if (prior) {
    hash.update(`v2:${entries.length}:${prior.length}:${prior}|`);
  } else {
    hash.update(`v1:${entries.length}:`);
  }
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
  priorSummary?: string,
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
  const base = highlights.length > 0 ? `${header}\n${highlights.join('\n')}` : header;
  const prior = priorSummary?.trim();
  return prior ? `${prior}\n\n${base}` : base;
}

function buildExtractiveFallbackBody(entries: SummarizableEntry[], tokensBefore?: number): string {
  return buildExtractiveFallbackSummary(entries, tokensBefore);
}

function maxEntrySeq(entries: readonly SummarizableEntry[]): number {
  let maxSeq = 0;
  for (const item of entries) {
    if (typeof item.seq === 'number' && item.seq > maxSeq) {
      maxSeq = item.seq;
    }
  }
  return maxSeq;
}

function matchesBackgroundCandidate(
  candidate: { prefixHash: string; entryCount: number; compactedThroughSeq?: number },
  currentPrefixHash: string,
  opts?: AlignedPrefixMatchOptions,
): boolean {
  if (candidate.prefixHash === currentPrefixHash) return true;
  if (
    !opts?.liveEntries ||
    candidate.entryCount <= 0 ||
    candidate.entryCount > (opts.maxSplitIndex ?? opts.liveEntries.length)
  ) {
    return false;
  }
  const slice = opts.liveEntries.slice(0, candidate.entryCount);
  if (computeEntriesPrefixHash(slice, opts.priorSummary, opts.priorAnchored) !== candidate.prefixHash) return false;
  if (candidate.compactedThroughSeq !== undefined && maxEntrySeq(slice) !== candidate.compactedThroughSeq) {
    return false;
  }
  return opts.isValidSplit ? opts.isValidSplit(candidate.entryCount) : true;
}

function isStaleBackgroundCandidate(
  candidate: { prefixHash: string; entryCount: number; compactedThroughSeq?: number },
  opts?: AlignedPrefixMatchOptions,
): boolean {
  if (!opts?.liveEntries) return false;
  if (candidate.entryCount <= 0 || candidate.entryCount > opts.liveEntries.length) {
    return true;
  }
  const slice = opts.liveEntries.slice(0, candidate.entryCount);
  if (computeEntriesPrefixHash(slice, opts.priorSummary, opts.priorAnchored) !== candidate.prefixHash) {
    return true;
  }
  if (candidate.compactedThroughSeq !== undefined && maxEntrySeq(slice) !== candidate.compactedThroughSeq) {
    return true;
  }
  const maxSplit = opts.maxSplitIndex ?? opts.liveEntries.length;
  if (candidate.entryCount <= maxSplit && opts.isValidSplit && !opts.isValidSplit(candidate.entryCount)) {
    return true;
  }
  return false;
}

export class SummarizationOrchestrator {
  private readonly cachedByAgent = new Map<string, BackgroundSummaryCandidate>();
  private readonly inFlightByAgent = new Map<
    string,
    {
      prefixHash: string;
      entryCount: number;
      compactedThroughSeq?: number;
      controller: AbortController;
      promise: Promise<void>;
    }
  >();

  constructor(private readonly isGroup?: (agentId: string) => boolean) {}

  private formatTranscript(
    agentId: string,
    entries: SummarizableEntry[],
    priorSummary?: string,
    priorAnchored?: AnchoredCompactionSummary,
    allowPriorOnly = false,
  ): string {
    // A room checkpoint goes to every member, including members without
    // access to the original speaker's tools. Legacy rows have no owner.
    const prior = formatAnchoredPriorForPrompt(priorSummary, priorAnchored);
    const entriesText = formatEntriesForSummary(
      this.isGroup?.(agentId)
        ? entries.filter(e => e.kind !== 'tool-call' && e.kind !== 'tool-result')
        : entries,
    );
    if (!entriesText) {
      return allowPriorOnly && prior
        ? `[Previous handoff note]\n${prior}\n\n[New conversation since then]\n(No additional messages.)`
        : '';
    }
    return prior
      ? `[Previous handoff note]\n${prior}\n\n[New conversation since then]\n${entriesText}`
      : entriesText;
  }

  computePrefixHash(
    entries: SummarizableEntry[],
    priorSummary?: string,
    priorAnchored?: AnchoredCompactionSummary,
  ): string {
    return computeEntriesPrefixHash(entries, priorSummary, priorAnchored);
  }

  hasInFlightBackgroundSummarization(agentId: string): boolean {
    return this.inFlightByAgent.has(agentId);
  }

  hasCachedBackgroundSummary(agentId: string): boolean {
    return this.cachedByAgent.has(agentId);
  }

  /**
   * Starts a non-blocking speculative summarization when context usage crosses 85%
   * of `summaryThresholdTokens` and no matching background job/cache already exists.
   */
  maybeStartBackgroundSummarization(params: {
    agentId: string;
    entries: SummarizableEntry[] | (() => SummarizableEntry[]);
    priorSummary?: string;
    priorAnchored?: AnchoredCompactionSummary;
    estimatedTokens: number;
    summaryThresholdTokens: number;
    streamSummaryFn: StreamSummaryFn;
    timeoutMs?: number;
    signal?: AbortSignal;
    warmPrefix?: WarmCompactionPrefix | (() => WarmCompactionPrefix | undefined);
  }): boolean {
    if (params.signal?.aborted) return false;
    if (params.summaryThresholdTokens <= 0) return false;
    const triggerAt = Math.floor(params.summaryThresholdTokens * BACKGROUND_SUMMARY_THRESHOLD_RATIO);
    if (params.estimatedTokens < triggerAt) return false;

    const entries = typeof params.entries === 'function' ? params.entries() : params.entries;
    if (entries.length === 0) return false;

    const prefixHash = computeEntriesPrefixHash(entries, params.priorSummary, params.priorAnchored);
    const cached = this.cachedByAgent.get(params.agentId);
    if (cached && cached.prefixHash === prefixHash) return false;

    const existing = this.inFlightByAgent.get(params.agentId);
    if (existing) {
      if (existing.prefixHash === prefixHash) return false;
      // Mid-turn tool steps only append rows to the tail; keep the in-flight job
      // running unless the transcript shrank or diverged before its cutoff.
      const isTailAppendExtension =
        entries.length > existing.entryCount &&
        computeEntriesPrefixHash(
          entries.slice(0, existing.entryCount),
          params.priorSummary,
          params.priorAnchored,
        ) === existing.prefixHash;
      if (isTailAppendExtension) return false;
      existing.controller.abort(new BackgroundSummarizationDiscardedError('Prefix changed'));
      this.inFlightByAgent.delete(params.agentId);
    }

    const transcriptText = this.formatTranscript(
      params.agentId,
      entries,
      params.priorSummary,
      params.priorAnchored,
    );
    if (!transcriptText) return false;

    const warmPrefix =
      typeof params.warmPrefix === 'function' ? params.warmPrefix() : params.warmPrefix;

    const entryCount = entries.length;
    const compactedThroughSeq = maxEntrySeq(entries);
    const controller = new AbortController();
    const inFlightEntry = {
      prefixHash,
      entryCount,
      ...(compactedThroughSeq > 0 ? { compactedThroughSeq } : {}),
      controller,
      promise: Promise.resolve(),
    };
    this.inFlightByAgent.set(params.agentId, inFlightEntry);

    const timeoutMs = params.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS;
    const timer = setTimeout(() => {
      controller.abort(new DOMException('Background summarization timed out', 'TimeoutError'));
    }, timeoutMs);
    timer.unref?.();
    const onOuterAbort = () => {
      controller.abort(params.signal?.reason ?? new BackgroundSummarizationDiscardedError('Turn aborted'));
      if (this.inFlightByAgent.get(params.agentId)?.controller === controller) {
        this.inFlightByAgent.delete(params.agentId);
      }
    };
    params.signal?.addEventListener('abort', onOuterAbort, { once: true });

    const jobPromise = params
      .streamSummaryFn({
        agentId: params.agentId,
        systemPrompt: STRUCTURED_SUMMARY_SYSTEM_PROMPT,
        transcriptText,
        signal: controller.signal,
        ...(warmPrefix ? { warmPrefix } : {}),
      })
      .then((raw) => {
        const current = this.inFlightByAgent.get(params.agentId);
        if (!current || current.controller !== controller || controller.signal.aborted) {
          return;
        }
        const trimmed = raw.trim();
        if (!trimmed) return;
        const merged = mergeCompactionOutput({
          rawOutput: trimmed,
          priorSummary: params.priorSummary,
          priorAnchored: params.priorAnchored,
        });
        if (!merged.summary) return;
        this.cachedByAgent.set(params.agentId, {
          prefixHash,
          entryCount,
          ...(compactedThroughSeq > 0 ? { compactedThroughSeq } : {}),
          summary: merged.summary,
          ...(merged.anchoredSummary ? { anchoredSummary: merged.anchoredSummary } : {}),
          createdAtMs: Date.now(),
        });
      })
      .catch(() => {
        // Speculative background summarization is strictly best-effort.
      })
      .finally(() => {
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onOuterAbort);
        if (this.inFlightByAgent.get(params.agentId)?.controller === controller) {
          this.inFlightByAgent.delete(params.agentId);
        }
      });
    inFlightEntry.promise = jobPromise;

    return true;
  }

  /**
   * Returns and consumes a cached background summary if its prefix matches exactly,
   * or (when `opts.liveEntries` is supplied) if its prefix & `compactedThroughSeq`
   * match an unmodified valid split prefix of `opts.liveEntries`.
   */
  takeValidBackgroundSummary(
    agentId: string,
    currentPrefixHash: string,
    opts?: AlignedPrefixMatchOptions,
  ): BackgroundSummaryCandidate | null {
    const cached = this.cachedByAgent.get(agentId);
    if (!cached) return null;
    if (matchesBackgroundCandidate(cached, currentPrefixHash, opts)) {
      this.cachedByAgent.delete(agentId);
      return cached;
    }
    if (isStaleBackgroundCandidate(cached, opts)) {
      this.cachedByAgent.delete(agentId);
    }
    return null;
  }

  /**
   * Produces a summary for `entries`: reuses a matching background summary (or awaits a
   * matching in-flight speculative job) when available, otherwise invokes `streamSummaryFn`
   * (if enabled), falling back cleanly to a deterministic extractive summary on error or
   * offline/demo mode.
   */
  async summarizeNow(params: {
    agentId: string;
    ownerUserId?: string;
    entries: SummarizableEntry[];
    liveEntries?: SummarizableEntry[];
    maxSplitIndex?: number;
    isValidSplit?: (candidateCount: number) => boolean;
    priorSummary?: string;
    priorAnchored?: AnchoredCompactionSummary;
    tokensBefore?: number;
    useLlm: boolean;
    signal?: AbortSignal;
    streamSummaryFn?: StreamSummaryFn;
    timeoutMs?: number;
    fallbackSummary?: string;
    fallbackAnchored?: AnchoredCompactionSummary;
    warmPrefix?: WarmCompactionPrefix | (() => WarmCompactionPrefix | undefined);
    skipBackgroundCache?: boolean;
    onPersisted?: (summary: string, source: 'background_cache' | 'llm' | 'fallback') => void;
  }): Promise<{
    summary: string;
    anchoredSummary?: AnchoredCompactionSummary;
    source: 'background_cache' | 'llm' | 'fallback';
    isSummary: true;
    archivedCount?: number;
  }> {
    if (params.signal?.aborted) {
      return { summary: '', source: 'fallback', isSummary: true };
    }
    const prefixHash = computeEntriesPrefixHash(params.entries, params.priorSummary, params.priorAnchored);
    const alignOpts: AlignedPrefixMatchOptions | undefined = params.liveEntries
      ? {
          liveEntries: params.liveEntries,
          ...(params.maxSplitIndex !== undefined ? { maxSplitIndex: params.maxSplitIndex } : {}),
          ...(params.isValidSplit ? { isValidSplit: params.isValidSplit } : {}),
          ...(params.priorSummary ? { priorSummary: params.priorSummary } : {}),
          ...(params.priorAnchored ? { priorAnchored: params.priorAnchored } : {}),
        }
      : undefined;
    const cached = params.skipBackgroundCache
      ? null
      : this.takeValidBackgroundSummary(params.agentId, prefixHash, alignOpts);
    if (cached) {
      params.onPersisted?.(cached.summary, 'background_cache');
      return {
        summary: cached.summary,
        ...(cached.anchoredSummary ? { anchoredSummary: cached.anchoredSummary } : {}),
        source: 'background_cache',
        isSummary: true,
        ...(cached.entryCount < params.entries.length ? { archivedCount: cached.entryCount } : {}),
      };
    }

    const raceSignalAbort = async <T>(work: Promise<T>): Promise<{ aborted: true } | { aborted: false; value: T }> => {
      const extSignal = params.signal;
      if (!extSignal) return { aborted: false, value: await work };
      if (extSignal.aborted) return { aborted: true };
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          work.then((value) => ({ aborted: false as const, value })),
          new Promise<{ aborted: true }>((resolve) => {
            onAbort = () => resolve({ aborted: true });
            extSignal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) extSignal.removeEventListener('abort', onAbort);
      }
    };

    if (params.useLlm && !params.skipBackgroundCache) {
      const inFlight = this.inFlightByAgent.get(params.agentId);
      if (inFlight) {
        if (matchesBackgroundCandidate(inFlight, prefixHash, alignOpts)) {
          const waitMs = params.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS;
          let waitTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await raceSignalAbort(
              Promise.race([
                inFlight.promise,
                new Promise<void>((resolve) => {
                  waitTimer = setTimeout(resolve, waitMs);
                  waitTimer.unref?.();
                }),
              ]),
            );
          } finally {
            if (waitTimer) clearTimeout(waitTimer);
          }
          if (params.signal?.aborted) {
            return { summary: '', source: 'fallback', isSummary: true };
          }
          const resolved = this.takeValidBackgroundSummary(params.agentId, prefixHash, alignOpts);
          if (resolved) {
            params.onPersisted?.(resolved.summary, 'background_cache');
            return {
              summary: resolved.summary,
              ...(resolved.anchoredSummary ? { anchoredSummary: resolved.anchoredSummary } : {}),
              source: 'background_cache',
              isSummary: true,
              ...(resolved.entryCount < params.entries.length ? { archivedCount: resolved.entryCount } : {}),
            };
          }
          if (this.inFlightByAgent.get(params.agentId)?.controller === inFlight.controller) {
            inFlight.controller.abort(new BackgroundSummarizationDiscardedError('Timed out awaiting speculative summary'));
            this.inFlightByAgent.delete(params.agentId);
          }
        } else {
          inFlight.controller.abort(new BackgroundSummarizationDiscardedError('Prefix changed'));
          if (this.inFlightByAgent.get(params.agentId)?.controller === inFlight.controller) {
            this.inFlightByAgent.delete(params.agentId);
          }
        }
      }
    }

    const hasPrior = Boolean(params.priorAnchored || params.priorSummary?.trim());
    if (params.useLlm && params.streamSummaryFn && (params.entries.length > 0 || hasPrior)) {
      const transcriptText = this.formatTranscript(
        params.agentId,
        params.entries,
        params.priorSummary,
        params.priorAnchored,
        params.entries.length === 0,
      );
      if (transcriptText) {
        try {
          const timeoutSignal = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS);
          const signal = params.signal ? AbortSignal.any([timeoutSignal, params.signal]) : timeoutSignal;
          const resolvedWarmPrefix =
            typeof params.warmPrefix === 'function' ? params.warmPrefix() : params.warmPrefix;
          const raced = await raceSignalAbort(
            params.streamSummaryFn({
              agentId: params.agentId,
              ...(params.ownerUserId ? { ownerUserId: params.ownerUserId } : {}),
              systemPrompt: STRUCTURED_SUMMARY_SYSTEM_PROMPT,
              transcriptText,
              signal,
              ...(resolvedWarmPrefix ? { warmPrefix: resolvedWarmPrefix } : {}),
            }),
          );
          if (raced.aborted || params.signal?.aborted) {
            return { summary: '', source: 'fallback', isSummary: true };
          }
          const trimmed = raced.value.trim();
          if (trimmed) {
            const merged = mergeCompactionOutput({
              rawOutput: trimmed,
              priorSummary: params.priorSummary,
              priorAnchored: params.priorAnchored,
            });
            if (merged.summary) {
              params.onPersisted?.(merged.summary, 'llm');
              return {
                summary: merged.summary,
                ...(merged.anchoredSummary ? { anchoredSummary: merged.anchoredSummary } : {}),
                source: 'llm',
                isSummary: true,
              };
            }
          }
        } catch {
          if (params.signal?.aborted) {
            return { summary: '', source: 'fallback', isSummary: true };
          }
          // Fall back gracefully when offline or compaction LLM fails.
        }
      }
    }

    if (params.signal?.aborted) {
      return { summary: '', source: 'fallback', isSummary: true };
    }

    if (params.fallbackSummary !== undefined) {
      params.onPersisted?.(params.fallbackSummary, 'fallback');
      return {
        summary: params.fallbackSummary,
        ...(params.fallbackAnchored ? { anchoredSummary: params.fallbackAnchored } : {}),
        source: 'fallback',
        isSummary: true,
      };
    }

    const fallback = buildAnchoredFallbackResult({
      extractiveBody: buildExtractiveFallbackBody(params.entries, params.tokensBefore),
      priorSummary: params.priorSummary,
      priorAnchored: params.priorAnchored,
    });
    params.onPersisted?.(fallback.summary, 'fallback');
    return {
      summary: fallback.summary,
      ...(fallback.anchoredSummary ? { anchoredSummary: fallback.anchoredSummary } : {}),
      source: 'fallback',
      isSummary: true,
    };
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
