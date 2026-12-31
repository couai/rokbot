import type {
  AnchoredCompactionSummary,
  CompactionDefaults,
  ContextMode,
  TolerantTranscriptEntry,
} from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  buildAnchoredFallbackResult,
  parseAnchoredSummaryFromMarkdown,
  renderAnchoredSummary,
} from './engine/anchored-summary.js';
import type { SummarizableEntry, SummarizationOrchestrator, WarmCompactionPrefix } from './engine/summarization-orchestrator.js';
import type { ChatMessage } from './providers/types.js';
import type { ResolvedCandidate } from './router.js';
import { loadModelVisibleActiveTranscript } from './transcript-filter.js';

/** `inherit` (and the legacy undefined) follows the global compaction default; no default means auto. */
export function effectiveContextMode(
  candidate?: { contextMode?: ContextMode },
  defaults?: CompactionDefaults,
): 'auto' | 'manual' {
  if (candidate?.contextMode === 'manual' || candidate?.contextMode === 'auto') return candidate.contextMode;
  return defaults?.mode === 'manual' ? 'manual' : 'auto';
}

/**
 * Default automatic compaction threshold scaled by context window:
 * `min(window * 0.75, window - 100K, 400K)` for >=400K windows and 75% below 400K
 * (128K -> 96K, 200K -> 150K, 400K -> 300K, 1M -> 400K).
 */
export function defaultAutoCompactionThreshold(contextWindowTokens?: number): number {
  const window =
    typeof contextWindowTokens === 'number' && Number.isFinite(contextWindowTokens) && contextWindowTokens > 0
      ? contextWindowTokens
      : 128_000;
  const ratio = Math.floor(window * 0.75);
  const cap = window >= 400_000 ? Math.min(window - 100_000, 400_000) : ratio;
  return Math.min(ratio, cap);
}

/**
 * Explicit profile modes keep their own policy: `manual` never summarizes automatically and `auto`
 * keeps the profile's own threshold even when a global default is configured. `inherit` (and the
 * legacy undefined) follows the global `compaction.defaults`.
 */
export function autoCompactionThreshold(
  candidate?: Partial<Pick<ResolvedCandidate, 'summaryThresholdTokens' | 'contextMode' | 'contextWindowTokens'>>,
  defaults?: CompactionDefaults,
): number {
  if (candidate?.contextMode === 'manual') return 0;
  const fallback = defaultAutoCompactionThreshold(candidate?.contextWindowTokens);
  if (candidate?.contextMode === 'auto') return candidate.summaryThresholdTokens ?? fallback;
  if (defaults?.mode === 'manual') return 0;
  return defaults?.thresholdTokens !== undefined && defaults.thresholdTokens > 0
    ? defaults.thresholdTokens
    : candidate?.summaryThresholdTokens ?? fallback;
}

/**
 * Auto-Compaction Controller for `@rokbot/host-native`.
 *
 * Monitors estimated context window utilization per agent and appends
 * a structured compaction checkpoint when usage crosses the summary threshold,
 * preserving the most recent turns verbatim.
 *
 * The entries before the checkpoint's `compactedThroughSeq` boundary stay in the
 * transcript: chat history and search keep showing them. Only the boundary removes
 * them from the model's context (see `getLatestActiveCompaction`). `branched` is
 * reserved for entries that an edit, regeneration or rollback superseded.
 */

export interface CompactionCheckResult {
  compacted: boolean;
  entryCountBefore: number;
  entryCountRetained: number;
  summaryEntryId?: string;
}

function alignArchiveSplit(tail: TolerantTranscriptEntry[], rawSplit: number): number {
  let split = Math.max(0, Math.min(tail.length, rawSplit));
  while (split > 0 && split < tail.length) {
    const cur = tail[split]!;
    if (cur.kind === 'tool-result') {
      split -= 1;
      continue;
    }
    const prev = tail[split - 1]!;
    if (prev.kind === 'tool-call') {
      split -= 1;
      continue;
    }
    break;
  }
  return split;
}

export interface AutoCompactionPlan {
  tail: TolerantTranscriptEntry[];
  toArchive: TolerantTranscriptEntry[];
  compactedThroughSeq: number;
  priorSummary?: string;
  priorAnchored?: AnchoredCompactionSummary;
}

/**
 * Shared boundary & archive-split planner for both speculative 85% background
 * summarization and actual auto-compaction checkpoints so their prefix hashes match.
 */
export function prepareAutoCompactionPlan(
  db: HostDatabase,
  agentId: string,
  keepRecentEntries = 16,
): AutoCompactionPlan {
  const latest = db.getLatestActiveCompaction(agentId);
  const boundary = latest ? (latest.compactedThroughSeq ?? latest.seq) : 0;
  const tail = loadModelVisibleActiveTranscript(db, agentId, boundary, 2000, {
    excludeTurnMarkers: true,
  });
  const priorSummary = latest?.summary?.trim() || undefined;
  const priorAnchored = latest?.anchoredSummary;
  const keepRecent = Math.max(8, keepRecentEntries);
  if (tail.length <= keepRecent) {
    return {
      tail,
      toArchive: [],
      compactedThroughSeq: 0,
      ...(priorSummary ? { priorSummary } : {}),
      ...(priorAnchored ? { priorAnchored } : {}),
    };
  }
  const splitIdx = alignArchiveSplit(tail, tail.length - keepRecent);
  if (splitIdx <= 0) {
    return {
      tail,
      toArchive: [],
      compactedThroughSeq: 0,
      ...(priorSummary ? { priorSummary } : {}),
      ...(priorAnchored ? { priorAnchored } : {}),
    };
  }
  const toArchive = tail.slice(0, splitIdx);
  const compactedThroughSeq = toArchive.reduce(
    (maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq),
    0,
  );
  return {
    tail,
    toArchive,
    compactedThroughSeq,
    ...(priorSummary ? { priorSummary } : {}),
    ...(priorAnchored ? { priorAnchored } : {}),
  };
}

function formatExtractiveCompactionResult(
  toArchive: readonly TolerantTranscriptEntry[],
  estimatedTokens: number,
  priorSummary?: string,
  priorAnchored?: AnchoredCompactionSummary,
): { summary: string; anchoredSummary?: AnchoredCompactionSummary } {
  const lines: string[] = [];
  for (const e of toArchive) {
    if (e.kind === 'message') {
      const msg = e as { role?: string; content?: string };
      const text = String(msg.content ?? '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(`- ${msg.role ?? 'msg'}: ${text.slice(0, 140)}`);
    } else if (e.kind === 'send-message') {
      const sm = e as { message?: { content?: string } };
      const text = String(sm.message?.content ?? '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(`- assistant: ${text.slice(0, 140)}`);
    }
    if (lines.length >= 24) break;
  }
  const extractive =
    lines.length > 0
      ? `[Auto-compacted ${toArchive.length} earlier entries (~${estimatedTokens} tokens)]\n${lines.join('\n')}`
      : `[Auto-compacted ${toArchive.length} earlier entries]`;
  return buildAnchoredFallbackResult({
    extractiveBody: extractive,
    priorSummary,
    priorAnchored,
  });
}

export class AutoCompactionController {
  private readonly lastCompactAtMs = new Map<string, number>();

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    private readonly summarizer?: SummarizationOrchestrator,
  ) {}

  shouldCompact(agentId: string, estimatedTokens: number, summaryThresholdTokens: number): boolean {
    // Zero is the router's disabled sentinel, not a threshold every turn crosses.
    if (summaryThresholdTokens <= 0 || estimatedTokens < summaryThresholdTokens) return false;
    const last = this.lastCompactAtMs.get(agentId) ?? 0;
    return Date.now() - last > 30_000;
  }

  private persistCompactionCheckpoint(params: {
    agentId: string;
    ownerUserId: string;
    tailLength: number;
    archivedCount: number;
    compactedThroughSeq: number;
    summaryText: string;
    anchoredSummary?: AnchoredCompactionSummary;
  }): CompactionCheckResult {
    const summaryId = `cmp-${uuid().slice(0, 10)}`;
    const now = Date.now();
    // Only the checkpoint is written (plus clearing internal `runtime-context` rows below the
    // boundary). Archived chat entries are left untouched so they remain visible and searchable.
    const entry = this.db.db.transaction(() => {
      if (params.compactedThroughSeq > 0) {
        this.db.db
          .prepare(
            "UPDATE transcript_entries SET branched = 1 WHERE agent_id = ? AND branched = 0 AND kind = 'runtime-context' AND seq <= ?",
          )
          .run(params.agentId, params.compactedThroughSeq);
      }
      return this.db.appendTranscriptEntry(params.agentId, {
        id: summaryId,
        kind: 'context-compaction',
        summary: params.summaryText,
        ...(params.anchoredSummary ? { anchoredSummary: params.anchoredSummary } : {}),
        isSummary: true,
        compactedCount: params.archivedCount,
        ...(params.compactedThroughSeq > 0 ? { compactedThroughSeq: params.compactedThroughSeq } : {}),
        timestampMs: now,
      } as unknown as TolerantTranscriptEntry);
    })();
    this.lastCompactAtMs.set(params.agentId, now);
    this.bus.publish(
      'transcript',
      { type: 'compacted', agentId: params.agentId, entry },
      { ownerUserId: params.ownerUserId, agentId: params.agentId },
    );

    return {
      compacted: true,
      entryCountBefore: params.tailLength,
      entryCountRetained: params.tailLength - params.archivedCount,
      summaryEntryId: summaryId,
    };
  }

  compactIfNeeded(params: {
    agentId: string;
    ownerUserId: string;
    estimatedTokens: number;
    summaryThresholdTokens: number;
    keepRecentEntries?: number;
  }): CompactionCheckResult {
    if (!this.shouldCompact(params.agentId, params.estimatedTokens, params.summaryThresholdTokens)) {
      return { compacted: false, entryCountBefore: 0, entryCountRetained: 0 };
    }
    const plan = prepareAutoCompactionPlan(this.db, params.agentId, params.keepRecentEntries);
    if (plan.toArchive.length === 0) {
      return { compacted: false, entryCountBefore: plan.tail.length, entryCountRetained: plan.tail.length };
    }
    const cachedSummary = this.summarizer
      ? this.summarizer.takeValidBackgroundSummary(
          params.agentId,
          this.summarizer.computePrefixHash(
            plan.toArchive as unknown as SummarizableEntry[],
            plan.priorSummary,
            plan.priorAnchored,
          ),
        )
      : null;

    const result = cachedSummary
      ? { summary: cachedSummary.summary, anchoredSummary: cachedSummary.anchoredSummary }
      : formatExtractiveCompactionResult(
          plan.toArchive,
          params.estimatedTokens,
          plan.priorSummary,
          plan.priorAnchored,
        );

    return this.persistCompactionCheckpoint({
      agentId: params.agentId,
      ownerUserId: params.ownerUserId,
      tailLength: plan.tail.length,
      archivedCount: plan.toArchive.length,
      compactedThroughSeq: plan.compactedThroughSeq,
      summaryText: result.summary,
      anchoredSummary: result.anchoredSummary,
    });
  }

  async compactIfNeededAsync(params: {
    agentId: string;
    ownerUserId: string;
    estimatedTokens: number;
    summaryThresholdTokens: number;
    keepRecentEntries?: number;
    useLlm?: boolean;
    warmPrefix?: WarmCompactionPrefix;
    streamSummaryFn?: (p: {
      agentId: string;
      systemPrompt: string;
      transcriptText: string;
      signal: AbortSignal;
      warmPrefix?: WarmCompactionPrefix;
    }) => Promise<string>;
  }): Promise<CompactionCheckResult> {
    if (!this.shouldCompact(params.agentId, params.estimatedTokens, params.summaryThresholdTokens)) {
      return { compacted: false, entryCountBefore: 0, entryCountRetained: 0 };
    }
    const plan = prepareAutoCompactionPlan(this.db, params.agentId, params.keepRecentEntries);
    if (plan.toArchive.length === 0) {
      return { compacted: false, entryCountBefore: plan.tail.length, entryCountRetained: plan.tail.length };
    }
    let summaryText: string;
    let anchoredSummary: AnchoredCompactionSummary | undefined;
    if (this.summarizer) {
      const res = await this.summarizer.summarizeNow({
        agentId: params.agentId,
        entries: plan.toArchive as unknown as SummarizableEntry[],
        ...(plan.priorSummary ? { priorSummary: plan.priorSummary } : {}),
        ...(plan.priorAnchored ? { priorAnchored: plan.priorAnchored } : {}),
        tokensBefore: params.estimatedTokens,
        useLlm: Boolean(params.useLlm),
        streamSummaryFn: params.streamSummaryFn,
        ...(params.warmPrefix ? { warmPrefix: params.warmPrefix } : {}),
      });
      summaryText = res.summary;
      anchoredSummary = res.anchoredSummary;
    } else {
      const fallback = formatExtractiveCompactionResult(
        plan.toArchive,
        params.estimatedTokens,
        plan.priorSummary,
        plan.priorAnchored,
      );
      summaryText = fallback.summary;
      anchoredSummary = fallback.anchoredSummary;
    }

    return this.persistCompactionCheckpoint({
      agentId: params.agentId,
      ownerUserId: params.ownerUserId,
      tailLength: plan.tail.length,
      archivedCount: plan.toArchive.length,
      compactedThroughSeq: plan.compactedThroughSeq,
      summaryText,
      anchoredSummary,
    });
  }
}

const OVERFLOW_HARD_CAP_CHARS = 12_000;
const OVERFLOW_SUMMARY_PREFIX = '[Conversation summary of earlier turns]\n';
const PRIOR_SYSTEM_SUMMARY_RE =
  /^Prior conversation summary(?:\s*\(as of [^\n]+\))?:\n(?:Earlier turns before this summary are searchable via `search_transcripts`\.\n)?/;

/** The retry and every later chat turn must use the same unprivileged handoff. */
export function overflowSummaryMessage(summary: string): ChatMessage {
  return { role: 'user', content: `${OVERFLOW_SUMMARY_PREFIX}${summary}` };
}

function hardCapMessageContent(msg: ChatMessage): ChatMessage {
  if (msg.content.length <= OVERFLOW_HARD_CAP_CHARS) return msg;
  const head = msg.content.slice(0, 8_000);
  const tail = msg.content.slice(-3_000);
  return {
    ...msg,
    content: `${head}\n...[truncated mid-turn (${msg.content.length} chars) to fit context window]...\n${tail}`,
  };
}

/**
 * In-place mid-turn context overflow compaction (`runWithSummarizationRetry`).
 * Preserves all leading system messages AND strict `tool_use` -> `tool_result`
 * adjacency (never starting the retained tail on an orphaned `role: 'tool'` message).
 */
export async function compactMessagesInPlaceForOverflow(params: {
  agentId: string;
  messages: ChatMessage[];
  attempt: number;
  summarizer: SummarizationOrchestrator;
  useLlm: boolean;
  priorSummary?: string;
  priorAnchored?: AnchoredCompactionSummary;
  warmPrefix?: WarmCompactionPrefix;
  streamSummaryFn?: (p: {
    agentId: string;
    systemPrompt: string;
    transcriptText: string;
    signal: AbortSignal;
  }) => Promise<string>;
}): Promise<{
  messages: ChatMessage[];
  summary: string;
  anchoredSummary?: AnchoredCompactionSummary;
  compactedCount: number;
  /** Present only when a handoff was inserted, not for single-message truncation. */
  retainedTail?: ChatMessage[];
} | null> {
  const { messages, attempt } = params;
  if (messages.length === 0) return null;

  let sysEnd = 0;
  while (sysEnd < messages.length && messages[sysEnd]?.role === 'system') {
    sysEnd++;
  }
  const rawSystemMsgs = messages.slice(0, sysEnd);
  const nonSystem = messages.slice(sysEnd);

  if (nonSystem.length <= 1) {
    if (nonSystem.length === 1 && nonSystem[0]!.content.length > OVERFLOW_HARD_CAP_CHARS) {
      return {
        messages: [...rawSystemMsgs, hardCapMessageContent(nonSystem[0]!)],
        summary: 'Truncated oversized message content to recover from context overflow.',
        compactedCount: 1,
      };
    }
    return null;
  }

  const targetTail = attempt === 1 ? Math.min(4, Math.max(1, nonSystem.length - 1)) : 1;
  let splitIdx = Math.max(1, nonSystem.length - targetTail);

  // Never split between an assistant `toolCalls` turn and its `role: 'tool'` results.
  if (nonSystem[splitIdx]?.role === 'tool') {
    let forward = splitIdx;
    while (forward < nonSystem.length && nonSystem[forward]?.role === 'tool') {
      forward++;
    }
    if (forward < nonSystem.length) {
      splitIdx = forward;
    } else {
      let backward = splitIdx - 1;
      while (backward > 0 && nonSystem[backward]?.role === 'tool') {
        backward--;
      }
      if (backward > 0) {
        splitIdx = backward;
      } else {
        // Entire non-system suffix is a single tool batch; force compacting it down to truncated summary.
        splitIdx = nonSystem.length;
      }
    }
  }

  const toCompact = nonSystem.slice(0, splitIdx);
  if (toCompact.length === 0) return null;

  let retainedTail = nonSystem.slice(splitIdx);
  if (attempt >= 2) {
    retainedTail = retainedTail.map(hardCapMessageContent);
  }

  // Extract any prior handoff summary injected either as a leading `system` summary or as
  // an `inlineSummary` user message (`overflowSummaryMessage`), so it is passed via
  // `priorSummary` instead of being dropped by `slice(-120)` / truncated to 600 chars.
  const extractedSystemSummaries: string[] = [];
  const systemMsgs: ChatMessage[] = [];
  for (const m of rawSystemMsgs) {
    if (PRIOR_SYSTEM_SUMMARY_RE.test(m.content)) {
      const body = m.content.replace(PRIOR_SYSTEM_SUMMARY_RE, '').trim();
      if (body) extractedSystemSummaries.push(body);
      continue;
    }
    systemMsgs.push(m);
  }

  const extractedInlineSummaries: string[] = [];
  const compactableMsgs: ChatMessage[] = [];
  for (const m of toCompact) {
    if (m.role === 'user' && m.content.startsWith(OVERFLOW_SUMMARY_PREFIX)) {
      const body = m.content.slice(OVERFLOW_SUMMARY_PREFIX.length).trim();
      if (body) extractedInlineSummaries.push(body);
      continue;
    }
    compactableMsgs.push(m);
  }

  const effectivePriorSummary =
    extractedInlineSummaries.at(-1) ||
    extractedSystemSummaries.at(-1) ||
    params.priorSummary?.trim() ||
    undefined;
  const effectivePriorAnchored = (() => {
    if (!effectivePriorSummary) return params.priorAnchored;
    if (
      params.priorAnchored &&
      (extractedInlineSummaries.length === 0 && extractedSystemSummaries.length === 0 ||
        effectivePriorSummary === renderAnchoredSummary(params.priorAnchored) ||
        effectivePriorSummary === params.priorSummary?.trim())
    ) {
      return params.priorAnchored;
    }
    return parseAnchoredSummaryFromMarkdown(effectivePriorSummary) ?? undefined;
  })();

  const entries: SummarizableEntry[] = compactableMsgs.map((m, i) => ({
    id: `ovf-${i}`,
    kind: 'message',
    role: m.role,
    content:
      m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0
        ? `${m.content}\n[toolCalls: ${m.toolCalls.map((tc) => tc.name).join(', ')}]`.trim()
        : m.content,
  }));

  const approxTokens = toCompact.reduce((sum, m) => sum + Math.ceil((m.content?.length ?? 0) / 3.5) + 8, 0);
  const fallbackBody =
    entries.length > 0
      ? [
          `[Auto-compacted ${entries.length} earlier messages (~${approxTokens} tokens) after context overflow]`,
          ...entries
            .slice(-8)
            .map((e) => {
              const text = String(e.content ?? '').replace(/\s+/g, ' ').trim();
              return text ? `- ${e.role ?? 'msg'}: ${text.slice(0, 160)}` : '';
            })
            .filter(Boolean),
        ].join('\n')
      : '';
  const fallbackResult = buildAnchoredFallbackResult({
    extractiveBody: fallbackBody,
    priorSummary: effectivePriorSummary,
    priorAnchored: effectivePriorAnchored,
  });

  let summary = fallbackResult.summary;
  let anchoredSummary = fallbackResult.anchoredSummary;
  if (params.useLlm && params.streamSummaryFn && (entries.length > 0 || Boolean(effectivePriorSummary || effectivePriorAnchored))) {
    try {
      const res = await params.summarizer.summarizeNow({
        agentId: params.agentId,
        entries,
        ...(effectivePriorSummary ? { priorSummary: effectivePriorSummary } : {}),
        ...(effectivePriorAnchored ? { priorAnchored: effectivePriorAnchored } : {}),
        tokensBefore: approxTokens,
        useLlm: true,
        ...(params.warmPrefix && params.warmPrefix.messages.length > 0 ? { warmPrefix: params.warmPrefix } : {}),
        streamSummaryFn: params.streamSummaryFn,
        fallbackSummary: fallbackResult.summary,
        ...(fallbackResult.anchoredSummary ? { fallbackAnchored: fallbackResult.anchoredSummary } : {}),
      });
      if (res.summary && res.summary.trim().length > 0) {
        summary = res.summary.trim();
        anchoredSummary = res.anchoredSummary;
      }
    } catch {
      summary = fallbackResult.summary;
      anchoredSummary = fallbackResult.anchoredSummary;
    }
  }
  if (attempt >= 2 && entries.length === 0 && summary.length > OVERFLOW_HARD_CAP_CHARS) {
    summary = hardCapMessageContent({ role: 'user', content: summary }).content;
  }

  return {
    messages: [...systemMsgs, overflowSummaryMessage(summary), ...retainedTail],
    retainedTail,
    summary,
    ...(anchoredSummary ? { anchoredSummary } : {}),
    compactedCount: toCompact.length,
  };
}
