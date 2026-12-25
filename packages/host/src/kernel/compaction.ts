import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import type { SummarizableEntry, SummarizationOrchestrator } from './engine/summarization-orchestrator.js';
import type { ChatMessage } from './providers/types.js';

/**
 * Auto-Compaction Controller for `@rokbot/host-native`.
 *
 * Monitors estimated context window utilization per agent and appends
 * a structured compaction checkpoint when usage crosses the summary threshold,
 * preserving the most recent turns verbatim.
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

export class AutoCompactionController {
  private readonly lastCompactAtMs = new Map<string, number>();

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    private readonly summarizer?: SummarizationOrchestrator,
  ) {}

  shouldCompact(agentId: string, estimatedTokens: number, summaryThresholdTokens: number): boolean {
    if (estimatedTokens < summaryThresholdTokens) return false;
    const last = this.lastCompactAtMs.get(agentId) ?? 0;
    return Date.now() - last > 30_000;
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
    const tail = this.db.getTranscriptTail(params.agentId, undefined, 2000).entries.filter(
      (e) => !(e as { branched?: boolean }).branched,
    );
    const keepRecent = Math.max(8, params.keepRecentEntries ?? 16);
    if (tail.length <= keepRecent) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }

    const splitIdx = alignArchiveSplit(tail, tail.length - keepRecent);
    if (splitIdx <= 0) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }
    const toArchive = tail.slice(0, splitIdx);
    const compactedThroughSeq = toArchive.reduce(
      (maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq),
      0,
    );
    const cachedSummary = this.summarizer
      ? this.summarizer.takeValidBackgroundSummary(
          params.agentId,
          this.summarizer.computePrefixHash(toArchive as unknown as SummarizableEntry[]),
        )
      : null;

    let summaryText: string;
    if (cachedSummary) {
      summaryText = cachedSummary.summary;
    } else {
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

      summaryText =
        lines.length > 0
          ? `[Auto-compacted ${toArchive.length} earlier entries (~${params.estimatedTokens} tokens)]\n${lines.join('\n')}`
          : `[Auto-compacted ${toArchive.length} earlier entries]`;
    }

    const summaryId = `cmp-${uuid().slice(0, 10)}`;
    const now = Date.now();
    const tx = this.db.db.transaction(() => {
      const upd = this.db.db.prepare(
        'UPDATE transcript_entries SET branched = 1, payload_json = ? WHERE agent_id = ? AND id = ?',
      );
      const sel = this.db.db.prepare('SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND id = ?');
      for (const old of toArchive) {
        if (old.id) {
          const row = sel.get(params.agentId, old.id) as { payload_json?: string } | undefined;
          if (row?.payload_json) {
            try {
              const obj = JSON.parse(row.payload_json) as Record<string, unknown>;
              obj.branched = true;
              upd.run(JSON.stringify(obj), params.agentId, old.id);
              continue;
            } catch {
              // fall through to flag-only update
            }
          }
          this.db.db
            .prepare('UPDATE transcript_entries SET branched = 1 WHERE agent_id = ? AND id = ?')
            .run(params.agentId, old.id);
        }
      }
      const entry = this.db.appendTranscriptEntry(params.agentId, {
        id: summaryId,
        kind: 'context-compaction',
        summary: summaryText,
        isSummary: true,
        compactedCount: toArchive.length,
        ...(compactedThroughSeq > 0 ? { compactedThroughSeq } : {}),
        timestampMs: now,
      } as unknown as TolerantTranscriptEntry);
      return entry;
    });

    const entry = tx();
    for (const old of toArchive) {
      if (old.id) {
        try {
          this.db.search.removeTranscriptEntry(params.agentId, old.id);
        } catch {
          // non-fatal
        }
      }
    }
    this.lastCompactAtMs.set(params.agentId, now);
    this.bus.publish(
      'transcript',
      { type: 'compacted', agentId: params.agentId, entry },
      { ownerUserId: params.ownerUserId, agentId: params.agentId },
    );

    return {
      compacted: true,
      entryCountBefore: tail.length,
      entryCountRetained: tail.length - toArchive.length,
      summaryEntryId: summaryId,
    };
  }

  async compactIfNeededAsync(params: {
    agentId: string;
    ownerUserId: string;
    estimatedTokens: number;
    summaryThresholdTokens: number;
    keepRecentEntries?: number;
    useLlm?: boolean;
    streamSummaryFn?: (p: {
      agentId: string;
      systemPrompt: string;
      transcriptText: string;
      signal: AbortSignal;
    }) => Promise<string>;
  }): Promise<CompactionCheckResult> {
    if (!this.shouldCompact(params.agentId, params.estimatedTokens, params.summaryThresholdTokens)) {
      return { compacted: false, entryCountBefore: 0, entryCountRetained: 0 };
    }
    const tail = this.db.getTranscriptTail(params.agentId, undefined, 2000).entries.filter(
      (e) => !(e as { branched?: boolean }).branched,
    );
    const keepRecent = Math.max(8, params.keepRecentEntries ?? 16);
    if (tail.length <= keepRecent) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }

    const splitIdx = alignArchiveSplit(tail, tail.length - keepRecent);
    if (splitIdx <= 0) {
      return { compacted: false, entryCountBefore: tail.length, entryCountRetained: tail.length };
    }
    const toArchive = tail.slice(0, splitIdx);
    const compactedThroughSeq = toArchive.reduce(
      (maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq),
      0,
    );
    let summaryText: string;
    if (this.summarizer) {
      const res = await this.summarizer.summarizeNow({
        agentId: params.agentId,
        entries: toArchive as unknown as SummarizableEntry[],
        tokensBefore: params.estimatedTokens,
        useLlm: Boolean(params.useLlm),
        streamSummaryFn: params.streamSummaryFn,
      });
      summaryText = res.summary;
    } else {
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
      summaryText =
        lines.length > 0
          ? `[Auto-compacted ${toArchive.length} earlier entries (~${params.estimatedTokens} tokens)]\n${lines.join('\n')}`
          : `[Auto-compacted ${toArchive.length} earlier entries]`;
    }

    const summaryId = `cmp-${uuid().slice(0, 10)}`;
    const now = Date.now();
    const tx = this.db.db.transaction(() => {
      const upd = this.db.db.prepare(
        'UPDATE transcript_entries SET branched = 1, payload_json = ? WHERE agent_id = ? AND id = ?',
      );
      const sel = this.db.db.prepare('SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND id = ?');
      for (const old of toArchive) {
        if (old.id) {
          const row = sel.get(params.agentId, old.id) as { payload_json?: string } | undefined;
          if (row?.payload_json) {
            try {
              const obj = JSON.parse(row.payload_json) as Record<string, unknown>;
              obj.branched = true;
              upd.run(JSON.stringify(obj), params.agentId, old.id);
              continue;
            } catch {
              // fall through to flag-only update
            }
          }
          this.db.db
            .prepare('UPDATE transcript_entries SET branched = 1 WHERE agent_id = ? AND id = ?')
            .run(params.agentId, old.id);
        }
      }
      return this.db.appendTranscriptEntry(params.agentId, {
        id: summaryId,
        kind: 'context-compaction',
        summary: summaryText,
        isSummary: true,
        compactedCount: toArchive.length,
        ...(compactedThroughSeq > 0 ? { compactedThroughSeq } : {}),
        timestampMs: now,
      } as unknown as TolerantTranscriptEntry);
    });

    const entry = tx();
    for (const old of toArchive) {
      if (old.id) {
        try {
          this.db.search.removeTranscriptEntry(params.agentId, old.id);
        } catch {
          // non-fatal
        }
      }
    }
    this.lastCompactAtMs.set(params.agentId, now);
    this.bus.publish(
      'transcript',
      { type: 'compacted', agentId: params.agentId, entry },
      { ownerUserId: params.ownerUserId, agentId: params.agentId },
    );

    return {
      compacted: true,
      entryCountBefore: tail.length,
      entryCountRetained: tail.length - toArchive.length,
      summaryEntryId: summaryId,
    };
  }
}

const OVERFLOW_HARD_CAP_CHARS = 12_000;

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
  streamSummaryFn?: (p: {
    agentId: string;
    systemPrompt: string;
    transcriptText: string;
    signal: AbortSignal;
  }) => Promise<string>;
}): Promise<{ messages: ChatMessage[]; summary: string; compactedCount: number } | null> {
  const { messages, attempt } = params;
  if (messages.length === 0) return null;

  let sysEnd = 0;
  while (sysEnd < messages.length && messages[sysEnd]?.role === 'system') {
    sysEnd++;
  }
  const systemMsgs = messages.slice(0, sysEnd);
  const nonSystem = messages.slice(sysEnd);

  if (nonSystem.length <= 1) {
    if (nonSystem.length === 1 && nonSystem[0]!.content.length > OVERFLOW_HARD_CAP_CHARS) {
      return {
        messages: [...systemMsgs, hardCapMessageContent(nonSystem[0]!)],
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

  const entries: SummarizableEntry[] = toCompact.map((m, i) => ({
    id: `ovf-${i}`,
    kind: 'message',
    role: m.role,
    content:
      m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0
        ? `${m.content}\n[toolCalls: ${m.toolCalls.map((tc) => tc.name).join(', ')}]`.trim()
        : m.content,
  }));

  const approxTokens = toCompact.reduce((sum, m) => sum + Math.ceil((m.content?.length ?? 0) / 3.5) + 8, 0);
  const fallbackSummary = [
    `[Auto-compacted ${toCompact.length} earlier messages (~${approxTokens} tokens) after context overflow]`,
    ...entries
      .slice(-8)
      .map((e) => {
        const text = String(e.content ?? '').replace(/\s+/g, ' ').trim();
        return text ? `- ${e.role ?? 'msg'}: ${text.slice(0, 160)}` : '';
      })
      .filter(Boolean),
  ].join('\n');

  let summary = fallbackSummary;
  if (params.useLlm && params.streamSummaryFn) {
    try {
      const res = await params.summarizer.summarizeNow({
        agentId: params.agentId,
        entries,
        tokensBefore: approxTokens,
        useLlm: true,
        streamSummaryFn: params.streamSummaryFn,
        fallbackSummary,
      });
      if (res.summary && res.summary.trim().length > 0) {
        summary = res.summary.trim();
      }
    } catch {
      summary = fallbackSummary;
    }
  }

  const summaryMsg: ChatMessage = {
    role: 'user',
    content: `[Conversation summary of earlier turns]\n${summary}`,
  };

  return {
    messages: [...systemMsgs, summaryMsg, ...retainedTail],
    summary,
    compactedCount: toCompact.length,
  };
}
