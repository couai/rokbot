/**
 * Pure helpers for:
 * 1. Analyzing legacy main-thread tool-call / tool-result bloat (`analyzeLegacyToolBloat`).
 * 2. Choosing a safe non-destructive compaction boundary that never splits inside
 *    a `tool-call` / `tool-result` pair (`findSafeSlimSplitSeq`).
 * 3. Building a compact structured summary of archived tool bursts (`buildSlimmedHistorySummary`).
 * 4. Slimming large background-worker wakeup reports with automatic spill-to-disk
 *    (`formatCompactWorkerWakeupDetail`).
 */

import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { sliceEndUtf16Safe, truncateUtf16Safe } from '../../util/text-safe.js';
import { estimateTextTokens } from './context-cache-tracker.js';
import type { ToolSpillStore } from './tool-spill.js';

export interface LegacyToolBloatStats {
  toolEntries: number;
  totalEntries: number;
  toolTokens: number;
  conversationTokens: number;
  toolSharePercent: number;
  recommendSlim: boolean;
}

function isSkippedEntry(e: TolerantTranscriptEntry): boolean {
  if ((e as { branched?: boolean }).branched) return true;
  return (
    e.kind === 'turn-started' ||
    e.kind === 'turn-ended' ||
    e.kind === 'runtime-context' ||
    e.kind === 'context-compaction'
  );
}

function isConversationEntry(e: TolerantTranscriptEntry): boolean {
  if (e.kind === 'send-message' || e.kind === 'agent-message') return true;
  if (e.kind === 'message') {
    const role = (e as { role?: string }).role;
    return role === 'user' || role === 'assistant';
  }
  return false;
}

function extractEntryTextPreview(e: TolerantTranscriptEntry, maxLen = 140): string {
  const rec = e as {
    content?: unknown;
    message?: { type?: string; content?: unknown; text?: unknown };
  };
  let raw = '';
  if (typeof rec.content === 'string') {
    raw = rec.content;
  } else if (typeof rec.message?.content === 'string') {
    raw = rec.message.content;
  } else if (typeof rec.message?.text === 'string') {
    raw = rec.message.text;
  }
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${truncateUtf16Safe(cleaned, maxLen - 1)}…` : cleaned;
}

/**
 * Measure how much of an active transcript slice is consumed by historical
 * `tool-call` / `tool-result` entries vs user/assistant conversational messages.
 */
export function analyzeLegacyToolBloat(
  entries: readonly TolerantTranscriptEntry[],
): LegacyToolBloatStats {
  let toolEntries = 0;
  let totalEntries = 0;
  let toolTokens = 0;
  let conversationTokens = 0;

  for (const e of entries) {
    if (isSkippedEntry(e)) continue;
    totalEntries += 1;
    const tok = Math.max(1, estimateTextTokens(JSON.stringify(e)));
    if (e.kind === 'tool-call' || e.kind === 'tool-result') {
      toolEntries += 1;
      toolTokens += tok;
    } else if (isConversationEntry(e)) {
      conversationTokens += tok;
    }
  }

  const denom = toolTokens + conversationTokens;
  const toolSharePercent = denom > 0 ? Math.round((toolTokens / denom) * 100) : 0;
  const recommendSlim = (toolEntries >= 12 && toolSharePercent >= 35) || toolTokens >= 8_000;

  return {
    toolEntries,
    totalEntries,
    toolTokens,
    conversationTokens,
    toolSharePercent,
    recommendSlim,
  };
}

/**
 * Return the latest safe `seq` to archive while keeping at least `keepRecentMessages`
 * conversational entries verbatim. Never splits inside a `tool-call` / `tool-result`
 * pair and returns `0` when there are no tool entries before the split.
 */
export function findSafeSlimSplitSeq(
  entries: readonly TolerantTranscriptEntry[],
  keepRecentMessages = 12,
): number {
  const keep = Math.max(2, Math.floor(keepRecentMessages));
  const convIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (isSkippedEntry(e)) continue;
    if (isConversationEntry(e)) convIndices.push(i);
  }
  if (convIndices.length <= keep) return 0;

  let splitIdx = convIndices[convIndices.length - keep]!;
  // Walk backward if splitIdx lands inside a tool-call/tool-result run
  while (splitIdx > 0) {
    const cur = entries[splitIdx]!;
    const prev = entries[splitIdx - 1]!;
    if (cur.kind === 'tool-result' || prev.kind === 'tool-call') {
      splitIdx -= 1;
      continue;
    }
    break;
  }

  // Also ensure no unmatched open tool-call strictly before splitIdx whose result is >= splitIdx
  const openCalls = new Set<string>();
  for (let i = 0; i < splitIdx; i++) {
    const e = entries[i]!;
    if (e.kind === 'tool-call') {
      const id = (e as { toolCallId?: string; callId?: string }).toolCallId ?? (e as { callId?: string }).callId ?? e.id;
      if (id) openCalls.add(id);
    } else if (e.kind === 'tool-result') {
      const id = (e as { toolCallId?: string; callId?: string }).toolCallId ?? (e as { callId?: string }).callId;
      if (id) openCalls.delete(id);
    }
  }
  if (openCalls.size > 0) {
    // Back up until the earliest unmatched tool-call
    let earliestOpenIdx = splitIdx;
    for (let i = 0; i < splitIdx; i++) {
      const e = entries[i]!;
      if (e.kind === 'tool-call') {
        const id = (e as { toolCallId?: string; callId?: string }).toolCallId ?? (e as { callId?: string }).callId ?? e.id;
        if (id && openCalls.has(id)) {
          earliestOpenIdx = i;
          break;
        }
      }
    }
    splitIdx = earliestOpenIdx;
  }

  if (splitIdx <= 0) return 0;

  // Require at least 1 tool entry in the archived prefix so slimming actually removes tool bloat
  let archivedToolCount = 0;
  let maxSeq = 0;
  for (let i = 0; i < splitIdx; i++) {
    const e = entries[i]!;
    if (isSkippedEntry(e)) continue;
    if (e.kind === 'tool-call' || e.kind === 'tool-result') archivedToolCount += 1;
    const seq = typeof e.seq === 'number' && Number.isFinite(e.seq) ? e.seq : 0;
    if (seq > maxSeq) maxSeq = seq;
  }

  return archivedToolCount > 0 ? maxSeq : 0;
}

/**
 * Group archived transcript entries by user turn into a compact structured summary,
 * preserving any prior compaction summary prefix and capping output at 6,000 chars.
 */
export function buildSlimmedHistorySummary(
  archivedEntries: readonly TolerantTranscriptEntry[],
  opts?: { priorSummary?: string },
): { summary: string; archivedToolEntries: number; archivedTaskCount: number } {
  let archivedToolEntries = 0;
  interface TaskGroup {
    userText: string;
    toolNames: Set<string>;
    toolCount: number;
    outcomeText: string;
  }
  const groups: TaskGroup[] = [];
  let current: TaskGroup | null = null;

  const flush = () => {
    if (current && (current.userText || current.toolCount > 0 || current.outcomeText)) {
      groups.push(current);
    }
    current = null;
  };

  for (const e of archivedEntries) {
    if (isSkippedEntry(e)) continue;
    if (e.kind === 'message' && (e as { role?: string }).role === 'user') {
      flush();
      current = {
        userText: extractEntryTextPreview(e, 100),
        toolNames: new Set(),
        toolCount: 0,
        outcomeText: '',
      };
      continue;
    }
    if (!current) {
      current = { userText: '', toolNames: new Set(), toolCount: 0, outcomeText: '' };
    }
    if (e.kind === 'tool-call') {
      archivedToolEntries += 1;
      current.toolCount += 1;
      const name = String((e as { name?: string }).name ?? '').trim();
      if (name) current.toolNames.add(name);
    } else if (e.kind === 'tool-result') {
      archivedToolEntries += 1;
    } else if (isConversationEntry(e)) {
      const text = extractEntryTextPreview(e, 120);
      if (text) current.outcomeText = text;
    }
  }
  flush();

  const headerParts: string[] = [];
  const prior = opts?.priorSummary?.trim();
  if (prior) {
    headerParts.push(truncateUtf16Safe(prior, 1_800));
  }
  const bullets: string[] = [];
  for (const g of groups.slice(-24)) {
    const segs: string[] = [];
    if (g.userText) segs.push(`User: ${g.userText}`);
    if (g.toolCount > 0) {
      const names = [...g.toolNames].slice(0, 6).join(', ');
      segs.push(`Tools(${g.toolCount}${names ? `: ${names}` : ''})`);
    }
    if (g.outcomeText) segs.push(`Outcome: ${g.outcomeText}`);
    if (segs.length > 0) bullets.push(`- ${segs.join(' | ')}`);
  }

  const archivedSection = [
    `[Slimmed main-thread history: ${groups.length} task group(s), ${archivedToolEntries} archived tool entries. Full visual chat history remains preserved.]`,
    ...bullets,
  ].join('\n');

  const combined = [...headerParts, archivedSection].filter(Boolean).join('\n\n');
  const capped =
    combined.length > 6_000
      ? `${truncateUtf16Safe(combined, 5_600)}\n...[summary truncated]`
      : combined;

  return {
    summary: capped,
    archivedToolEntries,
    archivedTaskCount: groups.length,
  };
}

/**
 * Cap background-worker completion reports injected back into the parent main thread.
 * Reports exceeding `maxInlineChars` (default 1,500) are saved to `spillStore` when
 * available so the main thread can inspect full details on demand via `ReadSpilledOutput`.
 */
export function formatCompactWorkerWakeupDetail(params: {
  rawText: string;
  spillStore?: ToolSpillStore;
  convId: string;
  subagentId: string;
  maxInlineChars?: number;
}): { detail: string; spilled: boolean; spillId?: string } {
  const maxInline = Math.max(400, params.maxInlineChars ?? 1_500);
  const text = String(params.rawText ?? '');
  if (text.length <= maxInline) {
    return { detail: text, spilled: false };
  }

  let spillId: string | undefined;
  if (params.spillStore) {
    try {
      const rec = params.spillStore.save(params.convId, `worker:${params.subagentId}`, text);
      spillId = rec.spillId;
    } catch {
      // fall through cleanly to inline head+tail truncation
    }
  }

  const headChars = Math.max(250, Math.floor(maxInline * 0.67));
  const tailChars = Math.max(100, Math.floor(maxInline * 0.2));
  const notice = spillId
    ? `\n\n... [full worker report saved (${text.length} chars); call ReadSpilledOutput with spillId="${spillId}" to inspect details] ...\n\n`
    : `\n\n... [worker report truncated from ${text.length} chars] ...\n\n`;

  return {
    detail: `${truncateUtf16Safe(text, headChars)}${notice}${sliceEndUtf16Safe(text, tailChars)}`,
    spilled: true,
    ...(spillId ? { spillId } : {}),
  };
}
