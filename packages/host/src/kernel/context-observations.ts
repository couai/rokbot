import type { ContextRebuildReason } from './context-planner.js';
import type { BlockFingerprints } from './diagnostics/prefix-attribution.js';
import type { ForkPrefixParityResult } from './engine/fork-prefix.js';

export type PrefixCacheStatus =
  | 'cold-start'
  | 'warm-append'
  | 'model-changed'
  | 'effort-changed'
  | 'tools-changed'
  | 'system-changed'
  | 'compacted'
  | 'window-stepped'
  | 'history-rewritten';

export interface WorkerContextSnapshot {
  subagentId: string;
  subagentType: string;
  status: string;
  isSticky: boolean;
  model: string;
  usedTokens: number;
  contextWindowTokens: number;
  remainingTokens: number;
  usagePercent: number;
  health: 'ok' | 'warn' | 'critical';
  source: 'live' | 'estimated';
  inFlight: boolean;
  stepsCompleted: number;
  messageCount: number;
  promptPreview: string;
  promptCache: {
    cacheReadTokens: number;
    cacheWriteTokens: number;
    hitRatio: number;
  };
  breakdown?: {
    system: number;
    tools: number;
    conversation: number;
    toolResults: number;
  };
  usageTotals?: {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    costUsd: number;
    requests: number;
  };
  worktreeBranch?: string;
  startedAtMs: number;
  endedAtMs?: number;
  updatedAtMs: number;
}

export type PrefixBreakReason =
  | Exclude<PrefixCacheStatus, 'warm-append'>
  | 'provider-evicted-or-cold'
  | null;

export interface RequestFingerprint {
  providerId: string;
  model: string;
  effort: string;
  adaptationVersion?: string;
  toolsDigest: string;
  /** Full provider-selected messages, distinct from the planner's normalized source keys. */
  messageDigests: readonly string[];
  compactionSeq: number;
  blockFingerprints?: BlockFingerprints;
  committedAtMs?: number;
  inputTokens?: number;
  cacheActive?: boolean;
}

export function classifyPrefixCacheStatus(
  prev: RequestFingerprint | undefined,
  cur: RequestFingerprint,
): PrefixCacheStatus {
  if (!prev) return 'cold-start';
  if (cur.compactionSeq !== prev.compactionSeq) return 'compacted';
  if (cur.providerId !== prev.providerId || cur.model !== prev.model) return 'model-changed';
  if (cur.effort !== prev.effort) return 'effort-changed';
  if (cur.toolsDigest !== prev.toolsDigest) return 'tools-changed';
  if ((cur.adaptationVersion ?? '') !== (prev.adaptationVersion ?? '')) return 'history-rewritten';
  const before = prev.messageDigests;
  const after = cur.messageDigests;
  if (after[0] !== before[0]) return 'system-changed';
  if (before[1] && after[1] && before[1] !== after[1]) return 'window-stepped';
  if (before.some((digest, i) => digest !== after[i])) return 'history-rewritten';
  return 'warm-append';
}

const MAX_OBSERVATIONS = 256;

/** Keep recently updated diagnostics. A live request always owns its usage
 * record until the matching finish/abort updates it with inFlight=false. */
class ObservationMap<T extends object> extends Map<string, T> {
  override set(id: string, value: T): this {
    this.delete(id);
    super.set(id, value);
    if (this.size > MAX_OBSERVATIONS) {
      for (const [key, entry] of this) {
        if ('inFlight' in entry && entry.inFlight) continue;
        this.delete(key);
        if (this.size <= MAX_OBSERVATIONS) break;
      }
    }
    return this;
  }
}

/** Measurements are diagnostic. Only the context planner owns the sent messages. */
export class ContextObservations {
  readonly lastObservedContext = new ObservationMap<
    {
      inputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      contextWindowTokens: number;
      summaryThresholdTokens?: number;
      model: string;
      providerId: string;
      providerName: string;
      apiFormat: string;
      observedAtMs: number;
      inFlight: boolean;
      cacheStatus?: PrefixCacheStatus;
      cacheBreakReason?: PrefixBreakReason;
      rebuildReason?: ContextRebuildReason;
    }
  >();
  readonly lastObservedWorkerContext = new ObservationMap<
    {
      inputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      contextWindowTokens: number;
      model: string;
      providerId: string;
      observedAtMs: number;
      inFlight: boolean;
    }
  >();
  readonly lastMicroCompactionByAgent = new ObservationMap<
    { atMs: number; compactedEntries: number; savedChars: number; estimatedSavedTokens: number }
  >();
  readonly lastForkParityByAgent = new ObservationMap<
    ForkPrefixParityResult & { atMs: number; subagentId: string }
  >();
}
