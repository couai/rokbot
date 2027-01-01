import type {
  AnchoredCompactionSummary,
  CompactionDefaults,
  ContextMode,
  TolerantTranscriptEntry,
} from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { isInternalPeerEntry } from '../storage/db-helpers.js';
import { uuid } from '../util/ids.js';
import { isContextReminder, isSyntheticTimeAnchor } from './context-planner.js';
import {
  buildAnchoredFallbackResult,
  parseAnchoredSummaryFromMarkdown,
  renderAnchoredSummary,
} from './engine/anchored-summary.js';
import type { SummarizableEntry, SummarizationOrchestrator, WarmCompactionPrefix } from './engine/summarization-orchestrator.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { ChatMessage } from './providers/types.js';
import type { ResolvedCandidate } from './router.js';
import { filterModelVisibleTranscriptEntries, loadModelVisibleActiveTranscript } from './transcript-filter.js';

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

export interface CompactionCheckParams {
  agentId: string;
  ownerUserId: string;
  estimatedTokens: number;
  summaryThresholdTokens: number;
  keepRecentEntries?: number;
  useLlm?: boolean;
  signal?: AbortSignal;
  warmPrefix?: WarmCompactionPrefix | (() => WarmCompactionPrefix | undefined);
  streamSummaryFn?: (p: {
    agentId: string;
    ownerUserId?: string;
    systemPrompt: string;
    transcriptText: string;
    signal: AbortSignal;
    warmPrefix?: WarmCompactionPrefix;
  }) => Promise<string>;
}

export function alignArchiveSplit(tail: TolerantTranscriptEntry[], rawSplit: number): number {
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

const NON_COMPACTABLE_MARKER_KINDS = new Set([
  'reasoning',
  'thinking',
  'runtime-context',
  'context-compaction',
  'topic-divider',
]);

/**
 * Load active model-visible entries after the latest compaction boundary, shared between
 * speculative background summarization and post-turn compaction.
 */
export function loadCompactionLiveEntries(
  db: HostDatabase,
  agentId: string,
  opts?: { preferTailFastPath?: boolean; excludeTurnMarkers?: boolean },
): TolerantTranscriptEntry[] {
  const latest = db.getLatestActiveCompaction(agentId);
  const boundary = latest ? (latest.compactedThroughSeq ?? latest.seq) : 0;
  const currentEpoch =
    typeof db.getCurrentTopicEpoch === 'function' ? db.getCurrentTopicEpoch(agentId) : 0;
  if (opts?.preferTailFastPath && currentEpoch === 0) {
    const tail = db.getTranscriptTail(agentId, undefined, 2000);
    if (tail.nextBeforeSeq === undefined) {
      const bounded = tail.entries.filter(
        (e) =>
          !(e as { branched?: boolean }).branched &&
          !NON_COMPACTABLE_MARKER_KINDS.has(e.kind) &&
          !isInternalPeerEntry(e) &&
          (typeof e.seq === 'number' ? e.seq > boundary : boundary === 0),
      );
      const visible = filterModelVisibleTranscriptEntries(bounded);
      return opts.excludeTurnMarkers
        ? visible.filter((e) => e.kind !== 'turn-started' && e.kind !== 'turn-ended')
        : visible;
    }
  }
  return loadModelVisibleActiveTranscript(db, agentId, boundary, 2000, {
    ...(opts?.excludeTurnMarkers ? { excludeTurnMarkers: true } : {}),
  }).filter((e) => !NON_COMPACTABLE_MARKER_KINDS.has(e.kind));
}

/**
 * Derive the exact candidate archive prefix slice using the same boundary, marker filter,
 * and `alignArchiveSplit` logic as `AutoCompactionController`.
 */
export function selectCompactionArchiveEntries(
  db: HostDatabase,
  agentId: string,
  keepRecentEntries = 16,
  opts?: { preferTailFastPath?: boolean; excludeTurnMarkers?: boolean },
): TolerantTranscriptEntry[] {
  const tail = loadCompactionLiveEntries(db, agentId, opts);
  const keepRecent = Math.max(8, keepRecentEntries);
  if (tail.length <= keepRecent) return [];
  const splitIdx = alignArchiveSplit(tail, tail.length - keepRecent);
  if (splitIdx <= 0) return [];
  return tail.slice(0, splitIdx);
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
  opts?: { preferTailFastPath?: boolean },
): AutoCompactionPlan {
  const latest = db.getLatestActiveCompaction(agentId);
  const tail = loadCompactionLiveEntries(db, agentId, {
    ...(opts?.preferTailFastPath ? { preferTailFastPath: true } : {}),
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
  private readonly inFlightByAgent = new Map<
    string,
    { task: Promise<CompactionCheckResult>; useLlm: boolean; signal: AbortSignal | undefined }
  >();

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

  /**
   * Live context of one agent, oldest first: the entries after the latest active compaction's
   * boundary. Archived and superseded entries are excluded, so a new checkpoint only ever
   * summarizes what the model currently sees besides the previous summary.
   */
  private liveContextEntries(agentId: string): TolerantTranscriptEntry[] {
    return loadCompactionLiveEntries(this.db, agentId, { excludeTurnMarkers: true });
  }

  private persistCompactionCheckpoint(params: {
    agentId: string;
    ownerUserId: string;
    tailLength: number;
    archivedCount: number;
    compactedThroughSeq: number;
    summaryText: string;
    anchoredSummary?: AnchoredCompactionSummary;
    signal?: AbortSignal;
  }): CompactionCheckResult {
    if (params.signal?.aborted) {
      return {
        compacted: false,
        entryCountBefore: params.tailLength,
        entryCountRetained: params.tailLength,
      };
    }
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
    const latest = this.db.getLatestActiveCompaction(params.agentId);
    const priorSummary = latest?.summary?.trim() || undefined;
    const priorAnchored = latest?.anchoredSummary;
    const tail = this.liveContextEntries(params.agentId);
    const keepRecent = Math.max(8, params.keepRecentEntries ?? 16);
    if (tail.length <= keepRecent) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }

    const splitIdx = alignArchiveSplit(tail, tail.length - keepRecent);
    if (splitIdx <= 0) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }
    let toArchive = tail.slice(0, splitIdx);
    const cachedSummary = this.summarizer
      ? this.summarizer.takeValidBackgroundSummary(
          params.agentId,
          this.summarizer.computePrefixHash(
            toArchive as unknown as SummarizableEntry[],
            priorSummary,
            priorAnchored,
          ),
          {
            liveEntries: tail as unknown as SummarizableEntry[],
            maxSplitIndex: splitIdx,
            isValidSplit: (n) => alignArchiveSplit(tail, n) === n,
            ...(priorSummary ? { priorSummary } : {}),
            ...(priorAnchored ? { priorAnchored } : {}),
          },
        )
      : null;
    if (cachedSummary && cachedSummary.entryCount > 0 && cachedSummary.entryCount < toArchive.length) {
      toArchive = tail.slice(0, cachedSummary.entryCount);
    }
    const compactedThroughSeq = toArchive.reduce(
      (maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq),
      0,
    );

    const result = cachedSummary
      ? { summary: cachedSummary.summary, anchoredSummary: cachedSummary.anchoredSummary }
      : formatExtractiveCompactionResult(
          toArchive,
          params.estimatedTokens,
          priorSummary,
          priorAnchored,
        );

    return this.persistCompactionCheckpoint({
      agentId: params.agentId,
      ownerUserId: params.ownerUserId,
      tailLength: tail.length,
      archivedCount: toArchive.length,
      compactedThroughSeq,
      summaryText: result.summary,
      anchoredSummary: result.anchoredSummary,
    });
  }

  compactIfNeededAsync(params: CompactionCheckParams): Promise<CompactionCheckResult> {
    if (params.signal?.aborted) {
      return Promise.resolve({ compacted: false, entryCountBefore: 0, entryCountRetained: 0 });
    }
    const wantUseLlm = Boolean(params.useLlm);
    const existing = this.inFlightByAgent.get(params.agentId);
    if (existing && existing.useLlm === wantUseLlm && existing.signal === params.signal) {
      return existing.task;
    }

    const runAfter = async (): Promise<CompactionCheckResult> => {
      if (existing) {
        if (params.signal) {
          let onAbort: (() => void) | undefined;
          try {
            await Promise.race([
              existing.task.catch(() => undefined),
              new Promise<void>((resolve) => {
                if (params.signal!.aborted) return resolve();
                onAbort = () => resolve();
                params.signal!.addEventListener('abort', onAbort, { once: true });
              }),
            ]);
          } finally {
            if (onAbort) params.signal.removeEventListener('abort', onAbort);
          }
        } else {
          await existing.task.catch(() => undefined);
        }
      }
      if (params.signal?.aborted) {
        return { compacted: false, entryCountBefore: 0, entryCountRetained: 0 };
      }
      return this.runCompactIfNeededAsync(params);
    };

    const task = runAfter().finally(() => {
      if (this.inFlightByAgent.get(params.agentId)?.task === task) {
        this.inFlightByAgent.delete(params.agentId);
      }
    });
    this.inFlightByAgent.set(params.agentId, { task, useLlm: wantUseLlm, signal: params.signal });
    return task;
  }

  private async runCompactIfNeededAsync(params: CompactionCheckParams): Promise<CompactionCheckResult> {
    if (params.signal?.aborted) {
      return { compacted: false, entryCountBefore: 0, entryCountRetained: 0 };
    }
    if (!this.shouldCompact(params.agentId, params.estimatedTokens, params.summaryThresholdTokens)) {
      return { compacted: false, entryCountBefore: 0, entryCountRetained: 0 };
    }
    const latest = this.db.getLatestActiveCompaction(params.agentId);
    const priorSummary = latest?.summary?.trim() || undefined;
    const priorAnchored = latest?.anchoredSummary;
    const tail = this.liveContextEntries(params.agentId);
    const keepRecent = Math.max(8, params.keepRecentEntries ?? 16);
    if (tail.length <= keepRecent) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }

    const splitIdx = alignArchiveSplit(tail, tail.length - keepRecent);
    if (splitIdx <= 0) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }
    if (params.signal?.aborted) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }
    let toArchive = tail.slice(0, splitIdx);
    let summaryText: string;
    let anchoredSummary: AnchoredCompactionSummary | undefined;
    if (this.summarizer) {
      const summarizePromise = this.summarizer.summarizeNow({
        agentId: params.agentId,
        ownerUserId: params.ownerUserId,
        entries: toArchive as unknown as SummarizableEntry[],
        liveEntries: tail as unknown as SummarizableEntry[],
        maxSplitIndex: splitIdx,
        isValidSplit: (n) => alignArchiveSplit(tail, n) === n,
        ...(priorSummary ? { priorSummary } : {}),
        ...(priorAnchored ? { priorAnchored } : {}),
        tokensBefore: params.estimatedTokens,
        useLlm: Boolean(params.useLlm),
        ...(params.signal ? { signal: params.signal } : {}),
        streamSummaryFn: params.streamSummaryFn,
        ...(params.warmPrefix ? { warmPrefix: params.warmPrefix } : {}),
      });
      let res: Awaited<typeof summarizePromise> | null = null;
      if (params.signal) {
        let onAbort: (() => void) | undefined;
        try {
          res = await Promise.race([
            summarizePromise,
            new Promise<null>((resolve) => {
              onAbort = () => resolve(null);
              params.signal!.addEventListener('abort', onAbort, { once: true });
            }),
          ]);
        } finally {
          if (onAbort) params.signal.removeEventListener('abort', onAbort);
        }
      } else {
        res = await summarizePromise;
      }
      if (!res || params.signal?.aborted) {
        return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
      }
      summaryText = res.summary;
      anchoredSummary = res.anchoredSummary;
      if (typeof res.archivedCount === 'number' && res.archivedCount > 0 && res.archivedCount < toArchive.length) {
        toArchive = tail.slice(0, res.archivedCount);
      }
    } else {
      const fallback = formatExtractiveCompactionResult(
        toArchive,
        params.estimatedTokens,
        priorSummary,
        priorAnchored,
      );
      summaryText = fallback.summary;
      anchoredSummary = fallback.anchoredSummary;
    }
    if (params.signal?.aborted) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }
    const compactedThroughSeq = toArchive.reduce(
      (maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq),
      0,
    );

    return this.persistCompactionCheckpoint({
      agentId: params.agentId,
      ownerUserId: params.ownerUserId,
      tailLength: tail.length,
      archivedCount: toArchive.length,
      compactedThroughSeq,
      summaryText,
      anchoredSummary,
      ...(params.signal ? { signal: params.signal } : {}),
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
  signal?: AbortSignal;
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
  /** Present only when a handoff was inserted, representing the compacted non-system prefix messages. */
  summarizedMessages?: ChatMessage[];
} | null> {
  if (params.signal?.aborted) return null;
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
        // Entire non-system suffix is a single tool batch.
        // On attempt 1, first cap oversized messages/tool results before discarding the batch.
        if (attempt === 1) {
          const capped = nonSystem.map(hardCapMessageContent);
          const truncatedCount = capped.reduce((n, m, i) => (m !== nonSystem[i] ? n + 1 : n), 0);
          if (truncatedCount > 0) {
            return {
              messages: [...rawSystemMsgs, ...capped],
              summary: 'Truncated oversized tool batch content to recover from context overflow.',
              compactedCount: truncatedCount,
            };
          }
        }
        // Force compacting it down to truncated summary when still over budget on subsequent attempts.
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
        skipBackgroundCache: true,
        ...(params.signal ? { signal: params.signal } : {}),
        ...(params.warmPrefix && params.warmPrefix.messages.length > 0 ? { warmPrefix: params.warmPrefix } : {}),
        streamSummaryFn: params.streamSummaryFn,
        fallbackSummary: fallbackResult.summary,
        ...(fallbackResult.anchoredSummary ? { fallbackAnchored: fallbackResult.anchoredSummary } : {}),
      });
      if (params.signal?.aborted) return null;
      if (res.summary && res.summary.trim().length > 0) {
        summary = res.summary.trim();
        anchoredSummary = res.anchoredSummary;
      }
    } catch {
      if (params.signal?.aborted) return null;
      summary = fallbackResult.summary;
      anchoredSummary = fallbackResult.anchoredSummary;
    }
  }
  if (params.signal?.aborted) return null;
  if (attempt >= 2 && entries.length === 0 && summary.length > OVERFLOW_HARD_CAP_CHARS) {
    summary = hardCapMessageContent({ role: 'user', content: summary }).content;
  }

  return {
    messages: [...systemMsgs, overflowSummaryMessage(summary), ...retainedTail],
    retainedTail,
    summarizedMessages: toCompact,
    summary,
    ...(anchoredSummary ? { anchoredSummary } : {}),
    compactedCount: toCompact.length,
  };
}

function isSyntheticNonTranscriptMessage(m: ChatMessage): boolean {
  if (m.role === 'system') return true;
  if (m.role === 'user') {
    if (m.turnContinuation || isSyntheticTimeAnchor(m) || isContextReminder(m)) return true;
    if (m.content.startsWith(OVERFLOW_SUMMARY_PREFIX)) return true;
  }
  return false;
}

function textMatchesMessage(entryText: string, messageContent: string): boolean {
  const raw = entryText.trim();
  if (!raw || !messageContent) return false;
  if (messageContent.includes(raw)) return true;
  if (raw.length > 200) {
    if (messageContent.includes(raw.slice(0, 160)) || messageContent.includes(raw.slice(-160))) {
      return true;
    }
  }
  const normEntry = raw.replace(/\s+/g, ' ');
  const normMsg = messageContent.replace(/\s+/g, ' ');
  if (normMsg.includes(normEntry)) return true;
  if (normEntry.length > 200) {
    return normMsg.includes(normEntry.slice(0, 160)) || normMsg.includes(normEntry.slice(-160));
  }
  return false;
}

function extractEntryDisplayText(e: TolerantTranscriptEntry): string {
  if (e.kind === 'message') {
    const m = e as { role?: string; content?: unknown };
    const raw = typeof m.content === 'string' ? m.content : '';
    return m.role === 'assistant' ? stripThinkTagBlocks(raw).trim() : raw.trim();
  }
  if (e.kind === 'send-message') {
    const sm = e as { message?: { content?: unknown; text?: unknown } };
    return stripThinkTagBlocks(String(sm.message?.content ?? sm.message?.text ?? '')).trim();
  }
  if (e.kind === 'voice-call') {
    const vc = e as { summary?: string };
    return typeof vc.summary === 'string' && vc.summary.trim()
      ? vc.summary.trim()
      : '[Voice call receipt:';
  }
  return '';
}

function attachmentEntryMatchesMessage(e: TolerantTranscriptEntry, content: string): boolean {
  if (e.kind !== 'user-attachment') return false;
  const att = e as {
    fileName?: unknown;
    file_name?: unknown;
    name?: unknown;
    content?: unknown;
    caption?: unknown;
    path?: unknown;
    filePath?: unknown;
  };
  const candidates = [att.fileName, att.file_name, att.name, att.content, att.caption, att.path, att.filePath]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (candidates.length === 0) return content.includes('[Attached');
  return candidates.some((c) => textMatchesMessage(c, content));
}

function matchMessageToEntrySpan(
  m: ChatMessage,
  entries: readonly TolerantTranscriptEntry[],
  fromIdx: number,
): { startIdx: number; endIdx: number } | null {
  if (fromIdx >= entries.length) return null;

  if (m.role === 'tool') {
    for (let idx = fromIdx; idx < entries.length; idx++) {
      const e = entries[idx]!;
      if (e.kind === 'tool-result' && (e as { toolCallId?: unknown }).toolCallId === m.toolCallId) {
        return { startIdx: idx, endIdx: idx };
      }
    }
    return null;
  }

  if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
    const callIds = new Set(m.toolCalls.map((tc) => tc.id));
    let firstCallIdx = -1;
    let lastCallIdx = -1;
    for (let idx = fromIdx; idx < entries.length; idx++) {
      const e = entries[idx]!;
      if (e.kind === 'tool-call' && callIds.has(String((e as { toolCallId?: unknown }).toolCallId ?? ''))) {
        if (firstCallIdx === -1) firstCallIdx = idx;
        lastCallIdx = idx;
      } else if (firstCallIdx !== -1 && e.kind !== 'tool-call' && e.kind !== 'tool-result' && e.kind !== 'runtime-context') {
        break;
      }
    }
    if (firstCallIdx === -1) return null;
    let startIdx = firstCallIdx;
    if (m.content.trim()) {
      for (let j = firstCallIdx - 1; j >= fromIdx; j--) {
        const prev = entries[j]!;
        if (prev.kind === 'runtime-context') continue;
        if (
          prev.kind === 'send-message' ||
          (prev.kind === 'message' && (prev as { role?: string }).role === 'assistant')
        ) {
          const txt = extractEntryDisplayText(prev);
          if (txt && textMatchesMessage(txt, m.content)) {
            startIdx = j;
            continue;
          }
        }
        break;
      }
    }
    return { startIdx, endIdx: lastCallIdx };
  }

  if (m.role === 'user') {
    for (let idx = fromIdx; idx < entries.length; idx++) {
      const e = entries[idx]!;
      if (e.kind === 'message') {
        const msg = e as { role?: string; fromAgent?: unknown; batchId?: string; clientNonce?: string };
        if (msg.role !== 'user' && !msg.fromAgent) continue;
        const raw = extractEntryDisplayText(e);
        const matchesText = raw ? textMatchesMessage(raw, m.content) : false;
        let startIdx = idx;
        let hasMatchedAtt = false;
        while (startIdx > fromIdx && entries[startIdx - 1]?.kind === 'user-attachment') {
          const att = entries[startIdx - 1] as { batchId?: string; clientNonce?: string };
          const sameBatch =
            (!att.batchId || !msg.batchId || att.batchId === msg.batchId) &&
            (!att.clientNonce || !msg.clientNonce || att.clientNonce === msg.clientNonce);
          if (!sameBatch) break;
          if (!raw && attachmentEntryMatchesMessage(entries[startIdx - 1]!, m.content)) {
            hasMatchedAtt = true;
          }
          startIdx--;
        }
        if (matchesText || hasMatchedAtt) {
          return { startIdx, endIdx: idx };
        }
      } else if (e.kind === 'user-attachment') {
        if (!attachmentEntryMatchesMessage(e, m.content)) continue;
        const firstAtt = e as { batchId?: string; clientNonce?: string };
        let endIdx = idx;
        while (endIdx + 1 < entries.length) {
          const next = entries[endIdx + 1]!;
          if (next.kind === 'user-attachment') {
            const nextAtt = next as { batchId?: string; clientNonce?: string };
            const sameBatch =
              (!firstAtt.batchId || !nextAtt.batchId || firstAtt.batchId === nextAtt.batchId) &&
              (!firstAtt.clientNonce || !nextAtt.clientNonce || firstAtt.clientNonce === nextAtt.clientNonce);
            if (!sameBatch) break;
            endIdx++;
            continue;
          }
          if (
            next.kind === 'message' &&
            ((next as { role?: string }).role === 'user' || Boolean((next as { fromAgent?: unknown }).fromAgent))
          ) {
            const nextMsg = next as { batchId?: string; clientNonce?: string };
            const sameBatch =
              (!firstAtt.batchId || !nextMsg.batchId || firstAtt.batchId === nextMsg.batchId) &&
              (!firstAtt.clientNonce || !nextMsg.clientNonce || firstAtt.clientNonce === nextMsg.clientNonce);
            if (sameBatch) {
              const raw = extractEntryDisplayText(next);
              if (!raw || textMatchesMessage(raw, m.content)) {
                endIdx++;
              }
            }
          }
          break;
        }
        return { startIdx: idx, endIdx };
      }
    }
    return null;
  }

  if (m.role === 'assistant') {
    for (let idx = fromIdx; idx < entries.length; idx++) {
      const e = entries[idx]!;
      if (
        e.kind === 'send-message' ||
        e.kind === 'voice-call' ||
        (e.kind === 'message' && (e as { role?: string }).role === 'assistant')
      ) {
        const raw = extractEntryDisplayText(e);
        if (!raw || !textMatchesMessage(raw, m.content)) continue;
        let endIdx = idx;
        while (endIdx + 1 < entries.length) {
          const next = entries[endIdx + 1]!;
          if (
            next.kind !== 'send-message' &&
            next.kind !== 'voice-call' &&
            !(next.kind === 'message' && (next as { role?: string }).role === 'assistant')
          ) {
            break;
          }
          const nextRaw = extractEntryDisplayText(next);
          if (!nextRaw || !textMatchesMessage(nextRaw, m.content)) break;
          endIdx++;
        }
        return { startIdx: idx, endIdx };
      }
    }
  }
  return null;
}

/**
 * Derive exact transcript `seq` compaction boundary from the actual retained vs summarized
 * transcript entries instead of subtracting `ChatMessage` count from entry count.
 */
export function resolveOverflowCompactionBoundary(
  activeEntries: readonly TolerantTranscriptEntry[],
  params: {
    previousBoundary: number;
    summarizedMessages?: readonly ChatMessage[];
    retainedTail?: readonly ChatMessage[];
  },
): { archiveEndIdx: number; compactedThroughSeq: number } {
  const { previousBoundary, summarizedMessages, retainedTail } = params;
  if (!retainedTail || activeEntries.length === 0) {
    return { archiveEndIdx: 0, compactedThroughSeq: previousBoundary };
  }
  let cursor = 0;
  let lastSummarizedEndIdx = -1;
  for (const m of summarizedMessages ?? []) {
    if (isSyntheticNonTranscriptMessage(m)) continue;
    const span = matchMessageToEntrySpan(m, activeEntries, cursor);
    if (span) {
      lastSummarizedEndIdx = Math.max(lastSummarizedEndIdx, span.endIdx);
      cursor = span.endIdx + 1;
    }
  }

  let firstRetainedIdx = -1;
  let retainedCursor = cursor;
  for (const m of retainedTail) {
    if (isSyntheticNonTranscriptMessage(m)) continue;
    const span = matchMessageToEntrySpan(m, activeEntries, retainedCursor);
    if (span) {
      if (firstRetainedIdx === -1 || span.startIdx < firstRetainedIdx) {
        firstRetainedIdx = span.startIdx;
      }
      retainedCursor = span.endIdx + 1;
    }
  }

  const retainedCallIds = new Set<string>();
  for (const m of retainedTail) {
    if (m.role === 'tool') retainedCallIds.add(m.toolCallId);
    else if (m.role === 'assistant' && m.toolCalls?.length) {
      for (const tc of m.toolCalls) retainedCallIds.add(tc.id);
    }
  }
  if (retainedCallIds.size > 0) {
    for (let i = 0; i < activeEntries.length; i++) {
      const e = activeEntries[i]!;
      if (
        (e.kind === 'tool-call' || e.kind === 'tool-result') &&
        retainedCallIds.has(String((e as { toolCallId?: unknown }).toolCallId ?? ''))
      ) {
        if (firstRetainedIdx === -1 || i < firstRetainedIdx) {
          firstRetainedIdx = i;
        }
        break;
      }
    }
  }

  const archiveEndIdx =
    firstRetainedIdx >= 0
      ? firstRetainedIdx
      : lastSummarizedEndIdx >= 0
        ? lastSummarizedEndIdx + 1
        : 0;
  const compactedThroughSeq = activeEntries
    .slice(0, archiveEndIdx)
    .reduce(
      (maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq),
      previousBoundary,
    );
  return { archiveEndIdx, compactedThroughSeq };
}

/**
 * Locate the message index in `warmMessages` where non-archived entries (`liveEntries.slice(archivedEntryCount)`)
 * begin so `buildWarmCompactionPrefix` aligns with the compaction archive boundary.
 */
export function resolveWarmPrefixArchiveCutIndex(
  warmMessages: readonly ChatMessage[],
  liveEntries: readonly TolerantTranscriptEntry[],
  archivedEntryCount: number,
): number | undefined {
  if (archivedEntryCount <= 0 || archivedEntryCount >= liveEntries.length) return undefined;
  let historyStart = 0;
  while (historyStart < warmMessages.length) {
    const m = warmMessages[historyStart]!;
    if (m.role === 'system' || (m.role === 'user' && m.content.startsWith(OVERFLOW_SUMMARY_PREFIX))) {
      historyStart++;
    } else {
      break;
    }
  }
  if (historyStart >= warmMessages.length) return undefined;

  let firstRetainedMsgIdx = -1;
  const retainedFirst = liveEntries[archivedEntryCount];
  if (retainedFirst && (retainedFirst.kind === 'tool-call' || retainedFirst.kind === 'tool-result')) {
    const targetId = String((retainedFirst as { toolCallId?: unknown }).toolCallId ?? '');
    if (targetId) {
      for (let mi = historyStart; mi < warmMessages.length; mi++) {
        const m = warmMessages[mi]!;
        if (m.role === 'assistant' && m.toolCalls?.some((tc) => tc.id === targetId)) {
          firstRetainedMsgIdx = mi;
          break;
        }
        if (m.role === 'tool' && m.toolCallId === targetId) {
          firstRetainedMsgIdx = mi;
          break;
        }
      }
    }
  }

  if (firstRetainedMsgIdx === -1) {
    let entryCursor = 0;
    for (let mi = historyStart; mi < warmMessages.length; mi++) {
      const m = warmMessages[mi]!;
      if (isSyntheticNonTranscriptMessage(m)) continue;
      const span = matchMessageToEntrySpan(m, liveEntries, entryCursor);
      if (span) {
        if (span.startIdx >= archivedEntryCount) {
          firstRetainedMsgIdx = mi;
          break;
        }
        entryCursor = span.endIdx + 1;
      }
    }
  }

  if (firstRetainedMsgIdx <= historyStart) return undefined;
  let cutIdx = firstRetainedMsgIdx;
  while (cutIdx > historyStart) {
    const prev = warmMessages[cutIdx - 1]!;
    if (prev.role === 'user' && (isSyntheticTimeAnchor(prev) || isContextReminder(prev) || prev.turnContinuation)) {
      cutIdx--;
    } else {
      break;
    }
  }
  return cutIdx >= 2 && cutIdx > historyStart ? cutIdx : undefined;
}
