import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { AgentRecord, ConversationTopicRow, SearchHitRow, CompactionArchiveRestoreReport } from '../db-types.js';
import * as transcript from '../repos/transcript.js';
import type { RepositoryContext } from './repository-context.js';

export const transcriptMethods = {
  getCurrentTopicEpoch(agentId: string): number {
    return transcript.getCurrentTopicEpoch(this, agentId);
  },

  getTranscriptEntryTopicEpoch(agentId: string, entryId: string): number | null {
    return transcript.getTranscriptEntryTopicEpoch(this, agentId, entryId);
  },

  listConversationTopics(agentId: string): ConversationTopicRow[] {
    return transcript.listConversationTopics(this, agentId);
  },

  hasArchivedTopics(agentId: string): boolean {
    return transcript.hasArchivedTopics(this, agentId);
  },

  getCurrentTopicTail(agentId: string, limit = 40): TolerantTranscriptEntry[] {
    return transcript.getCurrentTopicTail(this, agentId, limit);
  },

  nextSeq(agentId: string): number {
    return transcript.nextSeq(this, agentId);
  },

  getLatestVisibleBotEntryTimestampMsAfterSeq(agentId: string, afterSeq: number): number | null {
    return transcript.getLatestVisibleBotEntryTimestampMsAfterSeq(this, agentId, afterSeq);
  },

  getLatestVisibleBotReplyAfterSeq(agentId: string, afterSeq: number): { timestampMs: number; preview: string } | null {
    return transcript.getLatestVisibleBotReplyAfterSeq(this, agentId, afterSeq);
  },

  getRecentVisibleBotReplyTexts(agentId: string, sinceMs: number, limit = 80): Array<{ text: string; timestampMs: number }> {
    return transcript.getRecentVisibleBotReplyTexts(this, agentId, sinceMs, limit);
  },

  hasRecentSubstantiveBotReplyForWorker(
    agentId: string,
    opts: { targetUserSeq?: number; startedAtMs: number; minLength?: number; speakerAgentId?: string },
  ): boolean {
    return transcript.hasRecentSubstantiveBotReplyForWorker(this, agentId, opts);
  },

  listBotPostsAfterSeq(agentId: string, afterSeq: number): Array<{ authorId: string | null; text: string; hasAttachments?: boolean }> {
    return transcript.listBotPostsAfterSeq(this, agentId, afterSeq);
  },

  appendTranscriptEntry(agentId: string, entry: TolerantTranscriptEntry): TolerantTranscriptEntry {
    return transcript.appendTranscriptEntry(this, agentId, entry);
  },

  updateTranscriptEntry(agentId: string, entry: TolerantTranscriptEntry, opts?: { skipSearchIndex?: boolean; knownSeq?: number; knownTimestampMs?: number }): TolerantTranscriptEntry {
    return transcript.updateTranscriptEntry(this, agentId, entry, opts);
  },

  getTranscriptEntry(agentId: string, entryId: string): TolerantTranscriptEntry | null {
    return transcript.getTranscriptEntry(this, agentId, entryId);
  },

  getTranscriptTail(agentId: string, beforeSeq?: number, limit = 500): { entries: TolerantTranscriptEntry[]; nextBeforeSeq?: number } {
    return transcript.getTranscriptTail(this, agentId, beforeSeq, limit);
  },

  hasVisibleConversationEntries(agentId: string): boolean {
    return transcript.hasVisibleConversationEntries(this, agentId);
  },

  getActiveChatMessagesTail(agentId: string, limit = 20): TolerantTranscriptEntry[] {
    return transcript.getActiveChatMessagesTail(this, agentId, limit);
  },

  getPromptBaseline(cacheKey: string): {
    cacheKey: string;
    agentId: string;
    staticDigest: string;
    pinnedSystemPrompt: string;
    initialRuntimeDigest: string;
    initialRuntimeSectionsJson: string | null;
    lastRuntimeSectionsJson: string;
    lastRuntimeDigest: string;
    updatedAtMs: number;
  } | null {
    return transcript.getPromptBaseline(this, cacheKey);
  },

  upsertPromptBaseline(row: {
    cacheKey: string;
    agentId: string;
    staticDigest: string;
    pinnedSystemPrompt: string;
    initialRuntimeDigest: string;
    initialRuntimeSectionsJson?: string | null;
    lastRuntimeSectionsJson: string;
    lastRuntimeDigest: string;
    updatedAtMs?: number;
  }): void {
    transcript.upsertPromptBaseline(this, row);
  },

  clearPromptBaselines(agentId: string, opts?: { changedOnly?: boolean }): void {
    transcript.clearPromptBaselines(this, agentId, opts);
  },

  clearPromptBaselinesForUser(userId: string): void {
    transcript.clearPromptBaselinesForUser(this, userId);
  },

  getLatestActiveCompaction(agentId: string): ReturnType<typeof transcript.getLatestActiveCompaction> {
    return transcript.getLatestActiveCompaction(this, agentId);
  },

  getActiveTranscriptAfterSeq(agentId: string, afterSeq: number, limit = 200, opts?: transcript.ActiveTranscriptOptions): TolerantTranscriptEntry[] {
    return transcript.getActiveTranscriptAfterSeq(this, agentId, afterSeq, limit, opts);
  },

  getTranscriptWindowForDisplay(agentId: string, beforeSeq?: number, limit = 80): { entries: TolerantTranscriptEntry[]; nextBeforeSeq?: number } {
    return transcript.getTranscriptWindowForDisplay(this, agentId, beforeSeq, limit);
  },

  getAgentExchange(agentId: string, peerAgentId: string, limit = 100): TolerantTranscriptEntry[] {
    return transcript.getAgentExchange(this, agentId, peerAgentId, limit);
  },

  deleteTranscriptEntries(agentId: string, ids: string[]): string[] {
    return transcript.deleteTranscriptEntries(this, agentId, ids);
  },

  countTranscriptEntries(agentId: string): number {
    return transcript.countTranscriptEntries(this, agentId);
  },

  markBranchedAfter(agentId: string, toEntryId: string): boolean {
    return transcript.markBranchedAfter(this, agentId, toEntryId);
  },

  markBranchedAfterReturningIds(agentId: string, toEntryId: string): { ok: boolean; branchedIds: string[] } {
    return transcript.markBranchedAfterReturningIds(this, agentId, toEntryId);
  },

  markBranchedFromSeq(agentId: string, minSeq: number, compactionBoundarySeq?: number): string[] {
    return transcript.markBranchedFromSeq(this, agentId, minSeq, compactionBoundarySeq);
  },

  restoreCompactionArchivedEntries(): CompactionArchiveRestoreReport {
    return transcript.restoreCompactionArchivedEntries(this);
  },

  expirePendingApprovalsForEntries(agentId: string, entryIds: string[]): number {
    return transcript.expirePendingApprovalsForEntries(this, agentId, entryIds);
  },

  recomputeLastActivityAt(agentId: string): AgentRecord | null {
    return transcript.recomputeLastActivityAt(this, agentId);
  },

  searchTranscriptEntries(params: {
    agents: AgentRecord[];
    query: string;
    limit: number;
    cursorOffset: number;
    beforeSeq?: number;
    singleAgentId?: string;
    perBotCap?: number;
    includeArchived?: boolean;
  }): { matches: SearchHitRow[]; nextCursor?: string; scannedUntilMs?: number; isComplete: boolean; nextBeforeSeq?: number } {
    return transcript.searchTranscriptEntries(this, params);
  },

  searchMediaEntries(params: {
    allowedAgentIds: string[];
    query?: string;
    kinds?: Set<string> | null;
    limit: number;
    cursorOffset: number;
  }) {
    return transcript.searchMediaEntries(this, params);
  },

  listCanvasAnnotations(canvasId: string): Array<{
    id: string;
    canvasId: string;
    userId: string;
    xPct: number;
    yPct: number;
    selector: string;
    comment: string;
    status: 'open' | 'resolved';
    createdAtMs: number;
  }> {
    return transcript.listCanvasAnnotations(this, canvasId);
  },

  createCanvasAnnotation(input: {
    canvasId: string;
    userId: string;
    xPct: number;
    yPct: number;
    selector?: string;
    comment: string;
  }) {
    return transcript.createCanvasAnnotation(this, input);
  },

  updateCanvasAnnotationStatus(canvasId: string, annotationId: string, status: 'open' | 'resolved') {
    return transcript.updateCanvasAnnotationStatus(this, canvasId, annotationId, status);
  },

  deleteCanvasAnnotation(canvasId: string, annotationId: string): boolean {
    return transcript.deleteCanvasAnnotation(this, canvasId, annotationId);
  },

  getTurnMarkersInRange(agentId: string, minSeq: number, maxSeq: number): transcript.TurnMarkerRow[] {
    return transcript.getTurnMarkersInRange(this, agentId, minSeq, maxSeq);
  },

  archiveTranscriptTopic(
    agentId: string,
    opts?: { carrySummaryText?: string | null; title?: string },
  ): transcript.ArchiveTranscriptTopicResult {
    return transcript.archiveTranscriptTopic(this, agentId, opts);
  },

  clearTranscript(agentId: string): void {
    transcript.clearTranscript(this, agentId);
  },
} satisfies ThisType<RepositoryContext>;
