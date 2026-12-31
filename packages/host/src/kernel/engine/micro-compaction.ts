import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { loadModelVisibleActiveTranscript } from '../transcript-filter.js';
import { estimateTextTokens } from './context-cache-tracker.js';
import { analyzeLegacyToolBloat } from './context-slimming.js';
import type { ToolSpillStore } from './tool-spill.js';

export interface MicroCompactionResult {
  compacted: boolean;
  compactedEntries: number;
  savedChars: number;
  estimatedSavedTokens: number;
}

function serializeToolOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  try {
    return JSON.stringify(output ?? '');
  } catch {
    return String(output ?? '');
  }
}

function isAlreadyMicroCompacted(output: unknown): boolean {
  return Boolean(
    output &&
      typeof output === 'object' &&
      !Array.isArray(output) &&
      (output as Record<string, unknown>).microCompacted === true,
  );
}

/**
 * Check whether an active transcript contains older oversized `tool-result` entries
 * worth archiving via zero-LLM deterministic micro-compaction during a cold cache window.
 */
export function hasMicroCompactableBloat(
  db: HostDatabase,
  agentId: string,
  opts?: { keepRecentTurns?: number; minResultChars?: number; minToolSharePercent?: number },
): boolean {
  if (!db.db.open) return false;
  const keepRecentTurns = Math.max(1, Math.floor(opts?.keepRecentTurns ?? 4));
  const minResultChars = Math.max(200, Math.floor(opts?.minResultChars ?? 1_500));
  const minToolSharePercent = opts?.minToolSharePercent ?? 35;

  const latestCmp = db.getLatestActiveCompaction(agentId);
  const afterSeq = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;
  const entries = loadModelVisibleActiveTranscript(db, agentId, afterSeq, 800, {
    excludeTurnMarkers: true,
  });
  if (entries.length === 0) return false;

  const bloat = analyzeLegacyToolBloat(entries);
  if (bloat.toolSharePercent < minToolSharePercent && bloat.toolTokens < 6_000) {
    return false;
  }

  const userTurnIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if ((e as { branched?: boolean }).branched) continue;
    if (e.kind === 'message' && (e as { role?: string }).role === 'user') {
      userTurnIndices.push(i);
    }
  }
  const cutoffIdx =
    userTurnIndices.length > keepRecentTurns
      ? userTurnIndices[userTurnIndices.length - keepRecentTurns]!
      : 0;
  if (cutoffIdx <= 0) return false;

  for (let i = 0; i < cutoffIdx; i++) {
    const e = entries[i]!;
    if ((e as { branched?: boolean }).branched || e.kind !== 'tool-result') continue;
    const output = (e as { output?: unknown }).output;
    if (isAlreadyMicroCompacted(output)) continue;
    if (serializeToolOutput(output).length >= minResultChars) {
      return true;
    }
  }
  return false;
}

/**
 * Zero-LLM deterministic micro-compaction:
 * - Protects the most recent `keepRecentTurns` user turns verbatim.
 * - Archives older oversized `tool-result` payloads into the content-addressed `ToolSpillStore`
 *   and replaces them inline with a compact `ReadSpilledOutput(spillId=...)` pointer.
 * - Never breaks `tool-call` / `tool-result` pairing and never invokes an LLM.
 *
 * IMPORTANT: Call ONLY during a cold prompt-cache window (idle >= provider TTL) or
 * immediately before a full compaction so warm KV caches are never invalidated.
 */
export function microCompactTranscript(params: {
  db: HostDatabase;
  spillStore: ToolSpillStore;
  agentId: string;
  keepRecentTurns?: number;
  minResultChars?: number;
  minToolSharePercent?: number;
  force?: boolean;
}): MicroCompactionResult {
  const { db, spillStore, agentId } = params;
  if (!db.db.open) {
    return { compacted: false, compactedEntries: 0, savedChars: 0, estimatedSavedTokens: 0 };
  }
  const keepRecentTurns = Math.max(1, Math.floor(params.keepRecentTurns ?? 4));
  const minResultChars = Math.max(200, Math.floor(params.minResultChars ?? 1_500));
  const minToolSharePercent = params.minToolSharePercent ?? 35;

  const latestCmp = db.getLatestActiveCompaction(agentId);
  const afterSeq = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;
  const entries = loadModelVisibleActiveTranscript(db, agentId, afterSeq, 800, {
    excludeTurnMarkers: true,
  });
  if (entries.length === 0) {
    return { compacted: false, compactedEntries: 0, savedChars: 0, estimatedSavedTokens: 0 };
  }

  if (!params.force) {
    const bloat = analyzeLegacyToolBloat(entries);
    if (bloat.toolSharePercent < minToolSharePercent && bloat.toolTokens < 6_000) {
      return { compacted: false, compactedEntries: 0, savedChars: 0, estimatedSavedTokens: 0 };
    }
  }

  const userTurnIndices: number[] = [];
  const toolNameByCallId = new Map<string, string>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if ((e as { branched?: boolean }).branched) continue;
    if (e.kind === 'message' && (e as { role?: string }).role === 'user') {
      userTurnIndices.push(i);
    } else if (e.kind === 'tool-call') {
      const tcId = String((e as { toolCallId?: string; callId?: string }).toolCallId ?? (e as { callId?: string }).callId ?? '');
      const tcName = String((e as { name?: string }).name ?? 'tool');
      if (tcId) toolNameByCallId.set(tcId, tcName);
    }
  }

  const cutoffIdx =
    userTurnIndices.length > keepRecentTurns
      ? userTurnIndices[userTurnIndices.length - keepRecentTurns]!
      : 0;
  if (cutoffIdx <= 0) {
    return { compacted: false, compactedEntries: 0, savedChars: 0, estimatedSavedTokens: 0 };
  }

  let compactedEntries = 0;
  let savedChars = 0;
  let estimatedSavedTokens = 0;

  for (let i = 0; i < cutoffIdx; i++) {
    const e = entries[i]!;
    if ((e as { branched?: boolean }).branched || e.kind !== 'tool-result') continue;
    const output = (e as { output?: unknown }).output;
    if (isAlreadyMicroCompacted(output)) continue;
    const rawStr = serializeToolOutput(output);
    if (rawStr.length < minResultChars) continue;

    const tcId = String((e as { toolCallId?: string; callId?: string }).toolCallId ?? (e as { callId?: string }).callId ?? '');
    const toolName = (tcId && toolNameByCallId.get(tcId)) || 'tool';
    const rec = spillStore.save(agentId, toolName, rawStr);
    const pointerObj = {
      microCompacted: true,
      spillId: rec.spillId,
      originalChars: rawStr.length,
      summary: `[micro-compacted: ${toolName} output (${rawStr.length} chars) archived; call ReadSpilledOutput(spillId="${rec.spillId}") to inspect]`,
    };
    const nextStr = JSON.stringify(pointerObj);
    if (nextStr.length >= rawStr.length) continue;

    try {
      db.updateTranscriptEntry(agentId, {
        ...(e as Record<string, unknown>),
        output: pointerObj,
      } as TolerantTranscriptEntry);
      compactedEntries += 1;
      savedChars += rawStr.length - nextStr.length;
      estimatedSavedTokens += Math.max(1, estimateTextTokens(rawStr) - estimateTextTokens(nextStr));
    } catch {
      // ignore individual update error cleanly
    }
  }

  return {
    compacted: compactedEntries > 0,
    compactedEntries,
    savedChars,
    estimatedSavedTokens,
  };
}
