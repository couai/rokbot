import { createHash } from 'node:crypto';
import type { PrefixBreakReason, PrefixCacheStatus, RequestFingerprint } from '../context-observations.js';
import type { ContextRebuildReason } from '../context-planner.js';
import type { ChatMessage } from '../providers/types.js';

export type DiagnosticBlockKey =
  | 'system'
  | 'tools'
  | 'memory_context'
  | 'history_prefix'
  | 'volatile_tail'
  | 'model'
  | 'effort'
  | 'compaction'
  | 'adaptation';

export interface BlockFingerprints {
  systemDigest: string | null;
  toolsDigest: string | null;
  memoryContextDigest: string | null;
  historyPrefixDigest: string | null;
  volatileTailDigest: string | null;
  fullPrefixDigest: string;
  messageCount: number;
  toolCount: number;
}

export interface PrefixAttributionFacts {
  prefixStatus: PrefixCacheStatus;
  rebuildReason: ContextRebuildReason;
  cacheBreakReason: PrefixBreakReason;
  changedBlocks: DiagnosticBlockKey[];
  firstMismatchIndex: number | null;
  sharedPrefixMessageCount: number | null;
  messageCount: number;
  toolCount: number;
  cacheReported: boolean;
  cacheReadReported: boolean;
  cacheWriteReported: boolean;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheHitRate: number | null;
  elapsedSincePrevMs: number | null;
}

export interface PrefixAttributionHypothesis {
  kind: 'hypothesis';
  code:
    | 'warm_prefix_cache_hit'
    | 'provider_cache_metrics_unreported'
    | 'provider_ttl_expired'
    | 'below_provider_min_cache_tokens'
    | 'tool_surface_mutation_broke_kv_prefix'
    | 'system_prompt_mutation_broke_kv_prefix'
    | 'memory_context_mutation_broke_kv_prefix'
    | 'history_prefix_rewritten_or_compacted'
    | 'provider_cache_evicted_or_routing_miss'
    | 'cold_start_initial_fill';
  confidence: 'high' | 'medium' | 'low';
  summary: string;
  evidence: string[];
}

export interface PrefixAttributionResult {
  fingerprints: BlockFingerprints;
  changedBlocks: DiagnosticBlockKey[];
  facts: PrefixAttributionFacts;
  hypotheses: PrefixAttributionHypothesis[];
}

function shortHash(parts: readonly string[]): string {
  const h = createHash('sha256');
  for (const p of parts) {
    h.update(p);
    h.update('\x00');
  }
  return h.digest('hex').slice(0, 16);
}

function isMemoryOrContextReminderMessage(m: ChatMessage): boolean {
  if (m.role !== 'user' || typeof m.content !== 'string') return false;
  const trimmed = m.content.trimStart();
  return (
    trimmed.startsWith('<system-reminder>') ||
    trimmed.startsWith('<system_reminder>') ||
    trimmed.includes('runtime context has been updated')
  );
}

export function computeBlockFingerprints(params: {
  messages: readonly ChatMessage[];
  messageDigests: readonly string[];
  toolsDigest: string;
  toolCount: number;
}): BlockFingerprints {
  const { messages, messageDigests, toolsDigest, toolCount } = params;
  const systemDigest =
    messages.length > 0 && messages[0]?.role === 'system' && messageDigests[0]
      ? messageDigests[0].slice(0, 16)
      : null;

  const startHistoryIdx = systemDigest !== null ? 1 : 0;
  const memoryDigests: string[] = [];
  const historyDigests: string[] = [];
  let volatileTailDigest: string | null = null;

  const lastIdx = messages.length - 1;
  for (let i = startHistoryIdx; i < messages.length; i++) {
    const msg = messages[i]!;
    const dig = messageDigests[i] ?? '';
    if (i === lastIdx && i >= startHistoryIdx) {
      volatileTailDigest = dig ? dig.slice(0, 16) : null;
      continue;
    }
    if (isMemoryOrContextReminderMessage(msg)) {
      memoryDigests.push(dig);
    } else {
      historyDigests.push(dig);
    }
  }

  const memoryContextDigest = memoryDigests.length > 0 ? shortHash(memoryDigests) : null;
  const historyPrefixDigest = historyDigests.length > 0 ? shortHash(historyDigests) : null;
  const fullPrefixDigest = shortHash([
    systemDigest ?? '',
    toolsDigest.slice(0, 16),
    memoryContextDigest ?? '',
    historyPrefixDigest ?? '',
  ]);

  return {
    systemDigest,
    toolsDigest: toolsDigest ? toolsDigest.slice(0, 16) : null,
    memoryContextDigest,
    historyPrefixDigest,
    volatileTailDigest,
    fullPrefixDigest,
    messageCount: messages.length,
    toolCount,
  };
}

export function attributePrefixChanges(params: {
  prevFingerprint?: RequestFingerprint;
  prevBlocks?: BlockFingerprints;
  curFingerprint: RequestFingerprint;
  curBlocks: BlockFingerprints;
  prefixStatus: PrefixCacheStatus;
  rebuildReason: ContextRebuildReason;
  cacheBreakReason: PrefixBreakReason;
  cacheReported: boolean;
  cacheReadReported?: boolean;
  cacheWriteReported?: boolean;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheHitRate: number | null;
  nowMs: number;
  retentionMs: number;
}): PrefixAttributionResult {
  const {
    prevFingerprint,
    prevBlocks,
    curFingerprint,
    curBlocks,
    prefixStatus,
    rebuildReason,
    cacheBreakReason,
    cacheReported,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRate,
    nowMs,
    retentionMs,
  } = params;

  const changedBlocks: DiagnosticBlockKey[] = [];
  let firstMismatchIndex: number | null = null;
  let sharedPrefixMessageCount: number | null = null;

  if (prevFingerprint) {
    if (
      prevFingerprint.providerId !== curFingerprint.providerId ||
      prevFingerprint.model !== curFingerprint.model
    ) {
      changedBlocks.push('model');
    }
    if (prevFingerprint.effort !== curFingerprint.effort) {
      changedBlocks.push('effort');
    }
    if (prevFingerprint.compactionSeq !== curFingerprint.compactionSeq) {
      changedBlocks.push('compaction');
    }
    if ((prevFingerprint.adaptationVersion ?? '') !== (curFingerprint.adaptationVersion ?? '')) {
      changedBlocks.push('adaptation');
    }
    if (prevFingerprint.toolsDigest !== curFingerprint.toolsDigest) {
      changedBlocks.push('tools');
    }

    const before = prevFingerprint.messageDigests;
    const after = curFingerprint.messageDigests;
    const minLen = Math.min(before.length, after.length);
    let shared = 0;
    while (shared < minLen && before[shared] === after[shared]) {
      shared++;
    }
    sharedPrefixMessageCount = shared;
    if (shared < before.length) {
      firstMismatchIndex = shared;
    }

    if (prevBlocks) {
      if (prevBlocks.systemDigest !== curBlocks.systemDigest) {
        changedBlocks.push('system');
      }
      if (prevBlocks.memoryContextDigest !== curBlocks.memoryContextDigest) {
        changedBlocks.push('memory_context');
      }
      if (
        firstMismatchIndex !== null &&
        firstMismatchIndex > 0 &&
        prevBlocks.historyPrefixDigest !== curBlocks.historyPrefixDigest
      ) {
        changedBlocks.push('history_prefix');
      }
    } else if (firstMismatchIndex !== null) {
      if (firstMismatchIndex === 0) changedBlocks.push('system');
      else changedBlocks.push('history_prefix');
    }
  }

  const elapsedSincePrevMs =
    prevFingerprint?.committedAtMs !== undefined
      ? Math.max(0, nowMs - prevFingerprint.committedAtMs)
      : null;

  const cacheReadReported = params.cacheReadReported ?? cacheReported;
  const cacheWriteReported = params.cacheWriteReported ?? (cacheWriteTokens !== null);

  const facts: PrefixAttributionFacts = {
    prefixStatus,
    rebuildReason,
    cacheBreakReason,
    changedBlocks,
    firstMismatchIndex,
    sharedPrefixMessageCount,
    messageCount: curBlocks.messageCount,
    toolCount: curBlocks.toolCount,
    cacheReported: cacheReadReported,
    cacheReadReported,
    cacheWriteReported,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRate,
    elapsedSincePrevMs,
  };

  const hypotheses: PrefixAttributionHypothesis[] = [];

  if (prefixStatus === 'cold-start') {
    hypotheses.push({
      kind: 'hypothesis',
      code: 'cold_start_initial_fill',
      confidence: 'high',
      summary: 'Initial turn/step with no prior prefix fingerprint; provider KV cache is warming.',
      evidence: ['prefixStatus=cold-start'],
    });
  } else if (!cacheReadReported) {
    hypotheses.push({
      kind: 'hypothesis',
      code: 'provider_cache_metrics_unreported',
      confidence: 'high',
      summary: cacheWriteReported
        ? 'Provider reported cache write tokens only without cache read counters; cache hit rate is unknown (null, not zero).'
        : 'Provider response omitted cache read counters; cache hit rate is unknown (null, not zero).',
      evidence: [
        'cacheReadReported=false',
        ...(cacheWriteReported ? ['cacheWriteReported=true'] : []),
      ],
    });
  } else if (prefixStatus === 'warm-append') {
    if (cacheHitRate !== null && cacheHitRate >= 0.5) {
      hypotheses.push({
        kind: 'hypothesis',
        code: 'warm_prefix_cache_hit',
        confidence: 'high',
        summary: 'Stable prefix matched prior step and provider reported warm cache read hit.',
        evidence: [`prefixStatus=warm-append`, `cacheHitRate=${cacheHitRate.toFixed(3)}`],
      });
    } else if (retentionMs > 0 && elapsedSincePrevMs !== null && elapsedSincePrevMs > retentionMs) {
      hypotheses.push({
        kind: 'hypothesis',
        code: 'provider_ttl_expired',
        confidence: 'high',
        summary: 'Prefix fingerprints remained identical, but elapsed gap exceeded estimated provider cache TTL.',
        evidence: [`elapsedMs=${elapsedSincePrevMs}`, `retentionMs=${retentionMs}`],
      });
    } else if (inputTokens !== null && inputTokens < 4_096 && (cacheReadTokens ?? 0) === 0) {
      hypotheses.push({
        kind: 'hypothesis',
        code: 'below_provider_min_cache_tokens',
        confidence: 'high',
        summary: 'Prompt size is below common provider minimum cacheable prefix threshold (~4096 tokens).',
        evidence: [`inputTokens=${inputTokens}`],
      });
    } else if (cacheBreakReason === 'provider-evicted-or-cold') {
      hypotheses.push({
        kind: 'hypothesis',
        code: 'provider_cache_evicted_or_routing_miss',
        confidence: 'medium',
        summary: 'Prefix fingerprints matched within TTL, suggesting upstream KV eviction or backend replica miss.',
        evidence: [`prefixStatus=warm-append`, `cacheHitRate=${cacheHitRate ?? 'null'}`],
      });
    }
  } else {
    if (changedBlocks.includes('tools')) {
      hypotheses.push({
        kind: 'hypothesis',
        code: 'tool_surface_mutation_broke_kv_prefix',
        confidence: 'high',
        summary: 'Tool catalog digest changed before message prefix, likely invalidating KV prefix.',
        evidence: [`changedBlocks=${changedBlocks.join(',')}`],
      });
    }
    if (changedBlocks.includes('system')) {
      hypotheses.push({
        kind: 'hypothesis',
        code: 'system_prompt_mutation_broke_kv_prefix',
        confidence: 'high',
        summary: 'System prompt block digest changed, invalidating entire downstream KV cache prefix.',
        evidence: [`firstMismatchIndex=${firstMismatchIndex ?? 'null'}`],
      });
    }
    if (changedBlocks.includes('memory_context')) {
      hypotheses.push({
        kind: 'hypothesis',
        code: 'memory_context_mutation_broke_kv_prefix',
        confidence: 'medium',
        summary: 'Runtime memory/context reminder block digest changed relative to prior step.',
        evidence: ['changedBlock=memory_context'],
      });
    }
    if (
      changedBlocks.includes('history_prefix') ||
      changedBlocks.includes('compaction') ||
      prefixStatus === 'compacted' ||
      prefixStatus === 'window-stepped' ||
      prefixStatus === 'history-rewritten'
    ) {
      hypotheses.push({
        kind: 'hypothesis',
        code: 'history_prefix_rewritten_or_compacted',
        confidence: 'high',
        summary: 'Earlier conversation history prefix changed (compaction, pruning, or window step).',
        evidence: [`prefixStatus=${prefixStatus}`, `rebuildReason=${rebuildReason}`],
      });
    }
  }

  return {
    fingerprints: curBlocks,
    changedBlocks,
    facts,
    hypotheses,
  };
}
