import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  hasVisibleText, isSilentSentinelText, shouldBufferSilentPrefix, stripLeadingBlankOrInvisible,
} from '../util/silent-reply.js';
import type { TurnDelivery } from './turn-delivery.js';
import type { ToolInteraction } from './turn-tool-pause.js';

const STREAM_SSE_THROTTLE_MS = 50;
const STREAM_DB_PERSIST_INTERVAL_MS = 500;

/** Only the draft crosses a length continuation. Timers and token timings belong to one sample. */
export interface ReplyDraft {
  text: string;
  entryId: string | null;
  seq: number | null;
  timestampMs: number | null;
  finalizedText?: string;
}

export interface ReplyBufferDeps {
  db: HostDatabase;
  bus: EventBus;
}

export interface ReplyOptions extends ToolInteraction {
  streamingRepliesEnabled: boolean;
  isOnboarding?: boolean;
  isHiddenTurn?: boolean;
  isSilenceAllowedTurn: boolean;
  delivery: TurnDelivery;
  verifyingReply: boolean;
  hasRecentVisibleReply?: () => boolean;
  isDuplicateHiddenReply?: (text: string) => boolean;
}

export function createReplyBuffer(
  { db, bus }: ReplyBufferDeps,
  options: ReplyOptions,
  stepSignal: AbortSignal,
  markVisible: () => void,
  draft: ReplyDraft = { text: '', entryId: null, seq: null, timestampMs: null },
) {
  const { conversation, requestId, regeneratedFromEntryId, author, delivery } = options;
  const agentId = conversation.id;
  const audience = { ownerUserId: conversation.ownerUserId, agentId };
  // Verification can replay a previously delivered completion verbatim. Never flash it over SSE.
  const suppressLive =
    options.verifyingReply ||
    (Boolean(options.isHiddenTurn) && Boolean(options.hasRecentVisibleReply?.())) ||
    (delivery.explicitDeliveries > 0 && !delivery.workAfterDelivery);
  let firstTokenMs: number | null = null;
  let markedComposing = false;
  let lastSseAtMs = 0;
  let lastDbAtMs = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  function noteToken() {
    firstTokenMs ??= Date.now();
  }

  function cancelTimer() {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
  }

  function entry(id: string, operation: 'append' | 'update', streaming: boolean, timestampMs: number) {
    return {
      kind: 'send-message' as const,
      id,
      ...(operation === 'update' ? { seq: draft.seq ?? undefined } : {}),
      streaming,
      requestId,
      ...(regeneratedFromEntryId ? { regeneratedFromEntryId } : {}),
      ...(author ? { author } : {}),
      message: { type: 'text' as const, content: draft.text },
      timestampMs,
    };
  }

  function emitUpdate() {
    flushTimer = undefined;
    if (stepSignal.aborted || !draft.entryId || !draft.text.length) return;
    const now = Date.now();
    const update = entry(draft.entryId, 'update', true, draft.timestampMs ?? now);
    const persist = now - lastDbAtMs >= STREAM_DB_PERSIST_INTERVAL_MS;
    const out = persist
      ? db.updateTranscriptEntry(agentId, update, {
          skipSearchIndex: true, knownSeq: draft.seq ?? undefined, knownTimestampMs: draft.timestampMs ?? now,
        })
      : update;
    if (persist) lastDbAtMs = now;
    lastSseAtMs = now;
    bus.publish('transcript', { type: 'updated', agentId, entry: out }, audience);
  }

  function scheduleUpdate() {
    const elapsed = Date.now() - lastSseAtMs;
    if (elapsed >= STREAM_SSE_THROTTLE_MS) {
      cancelTimer();
      emitUpdate();
    } else if (!flushTimer) {
      flushTimer = setTimeout(emitUpdate, Math.max(10, STREAM_SSE_THROTTLE_MS - elapsed));
      flushTimer.unref?.();
    }
  }

  function setComposing(composing: boolean) {
    markedComposing = composing;
    db.updateAgentFields(agentId, { isComposingMessage: composing });
    const rec = db.getAgentRecord(agentId);
    if (rec) bus.publish('agent-upserted', { agent: db.toAgentSummary(rec) }, audience);
  }

  function append(delta: string) {
    const afterSend = delivery.toolDeliveries > 0;
    const quietOnboarding = options.isOnboarding && afterSend;
    const live = options.streamingRepliesEnabled && !quietOnboarding && !suppressLive;
    if (live && draft.entryId) {
      noteToken();
      draft.text += delta;
      scheduleUpdate();
      return;
    }

    draft.text += delta;
    // Keep invisible chunks and possible silent sentinels out of both chat and composing state.
    if (suppressLive || !hasVisibleText(draft.text) ||
        shouldBufferSilentPrefix(draft.text, { afterSend, silenceAllowed: options.isSilenceAllowedTurn })) return;
    markVisible();
    noteToken();
    draft.timestampMs ??= Date.now();
    if (!live) {
      if (!markedComposing && !quietOnboarding) setComposing(true);
      return;
    }
    draft.text = stripLeadingBlankOrInvisible(draft.text);
    draft.entryId = `reply-${uuid().slice(0, 12)}`;
    const created = db.appendTranscriptEntry(agentId, entry(draft.entryId, 'append', true, draft.timestampMs));
    draft.seq = created.seq ?? null;
    lastSseAtMs = lastDbAtMs = Date.now();
    db.updateAgentFields(agentId, { isComposingMessage: true });
    delivery.notifyStreamingVisible();
    bus.publish('transcript', { type: 'appended', agentId, entry: created }, audience);
  }

  function remove() {
    cancelTimer();
    const removedId = draft.entryId;
    draft.text = '';
    draft.finalizedText = undefined;
    if (!removedId) return;
    draft.entryId = null;
    draft.seq = null;
    draft.timestampMs = null;
    delivery.clearStreamingVisible();
    db.deleteTranscriptEntries(agentId, [removedId]);
    bus.publish('transcript', { type: 'removed', agentId, entryIds: [removedId] }, audience);
  }

  function finalize() {
    if (!draft.entryId && !hasVisibleText(draft.text)) return;
    draft.text = stripLeadingBlankOrInvisible(draft.text);
    if (draft.entryId && draft.finalizedText === draft.text) return;
    const isInitialVisible = draft.finalizedText === undefined;
    if (draft.entryId) {
      const done = db.updateTranscriptEntry(agentId, entry(draft.entryId, 'update', false, draft.timestampMs ?? Date.now()));
      bus.publish('transcript', { type: 'updated', agentId, entry: done }, audience);
      if (isInitialVisible && hasVisibleText(draft.text)) delivery.recordVisibleReply();
    } else {
      draft.entryId = `reply-${uuid().slice(0, 12)}`;
      const done = db.appendTranscriptEntry(agentId, entry(draft.entryId, 'append', false, draft.timestampMs ?? Date.now()));
      bus.publish('transcript', { type: 'appended', agentId, entry: done }, audience);
      delivery.recordVisibleReply();
    }
    draft.finalizedText = draft.text;
  }

  function flushPreTool() {
    const afterSend = delivery.toolDeliveries > 0;
    const quietOnboarding = options.isOnboarding && afterSend;
    if (options.streamingRepliesEnabled && draft.entryId && !quietOnboarding && !suppressLive) {
      cancelTimer();
      finalize();
      if (markedComposing) setComposing(false);
      return;
    }
    if (options.streamingRepliesEnabled || quietOnboarding || suppressLive || draft.entryId) return;
    if (
      !hasVisibleText(draft.text) ||
      isSilentSentinelText(draft.text, { afterSend, silenceAllowed: options.isSilenceAllowedTurn }) ||
      delivery.alreadyDelivered(draft.text) ||
      (options.isHiddenTurn && Boolean(options.isDuplicateHiddenReply?.(draft.text)))
    ) {
      return;
    }
    markVisible();
    noteToken();
    draft.timestampMs ??= Date.now();
    finalize();
    if (markedComposing) setComposing(false);
  }

  return {
    draft, noteToken, append, remove, finalize, flushPreTool, cancelTimer,
    get firstTokenMs() { return firstTokenMs; },
    clearComposing() {
      if (markedComposing || draft.entryId) setComposing(false);
    },
  };
}
