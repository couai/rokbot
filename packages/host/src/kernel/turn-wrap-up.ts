import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { sleepAbortable } from '../util/fetch-retry.js';
import { uuid } from '../util/ids.js';
import {
  shouldBufferSilentPrefix, hasVisibleText, isExplicitSilentReply, isSilentSentinelText, stripLeadingBlankOrInvisible,
} from '../util/silent-reply.js';
import type { RequestFingerprint } from './context-observations.js';
import { turnReminder, type ContextPlan, type SentPrefixState } from './context-planner.js';
import {
  createMaxStepsWrapUpPrompt, isTransientProviderDecodeError, isTransientStreamDisconnectError,
  MAX_MID_STREAM_RETRIES_PER_STEP, messageDigest, STREAM_INTERRUPTION_CONTINUATION_PROMPT,
  type ContextCacheTracker,
} from './engine/index.js';
import { resolvePromptCacheRetentionMs } from './prompt-retention.js';
import { sortToolsDeterministically } from './providers/canonical-json.js';
import { ThinkTagSplitter } from './providers/think-tag-filter.js';
import { ProviderError, type ChatMessage, type ToolSpec, type Usage } from './providers/types.js';
import { getCandidateAdaptationDigest } from './router/stream.js';
import type { ModelRouter } from './router.js';
import { createContinuationOverlapFilter } from './turn-stream.js';

interface WrapUpDeps {
  db: HostDatabase;
  bus: EventBus;
  router: ModelRouter;
  contextCacheTracker: ContextCacheTracker;
  isAgentAlive: (id: string) => boolean;
  getSentPrefixState: (key: string) => SentPrefixState | null;
  setSentPrefixState: (key: string, state: SentPrefixState) => void;
  setLastRequestFingerprint?: (key: string, fingerprint: RequestFingerprint) => void;
  planRequestContext: (agentId: string, messages: ChatMessage[], previous: SentPrefixState | null,
    maxContextTokens: number, signal: AbortSignal, scope: string, retentionMs: number, compactionSeq: number) => Promise<ContextPlan>;
}

/** One final tool-free stream using the same context planner and prefix cache as the turn. */
export async function runMaxStepsWrapUp(deps: WrapUpDeps, params: {
  prefixCacheKey: string;
  localSentState?: SentPrefixState | null;
  ephemeralTailHash?: string;
  skipPrefixCommit?: boolean;
  preservedTools?: ToolSpec[];
  preservedBaseToolCount?: number;
  speaker: AgentRecord;
  conversation: AgentRecord;
  userId: string;
  requestId: string;
  messages: ChatMessage[];
  signal: AbortSignal;
  streamingRepliesEnabled: boolean;
  scenario: Parameters<ModelRouter['streamWithFallback']>[2];
  routeSnapshot: ReturnType<ModelRouter['snapshotRoute']>;
  author?: { id: string; name: string; kind: 'agent' };
  regeneratedFromEntryId?: string;
  maxSteps: number;
  defaultReplyTo?: string;
  isSilenceAllowedTurn?: boolean;
  isHiddenTurn?: boolean;
  isDuplicateHiddenReply?: (text: string) => boolean;
}): Promise<{ usage: Usage; text: string; suppressedSilent?: boolean }> {
  const { speaker, conversation, userId, requestId, messages, signal, streamingRepliesEnabled, author } = params;
  const convId = conversation.id;
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  const activeCandidate = deps.router.resolveCandidates(speaker.id, params.scenario, params.routeSnapshot)[0];
  const windowLimit = activeCandidate?.contextWindowTokens ?? 128_000;
  messages.push(turnReminder({ role: 'user', content: createMaxStepsWrapUpPrompt(params.maxSteps) }));
  const planWrapUp = () => deps.planRequestContext(
    convId, messages, params.localSentState ?? deps.getSentPrefixState(params.prefixCacheKey), windowLimit, signal,
    `${activeCandidate?.providerId}\n${activeCandidate?.model}`,
    resolvePromptCacheRetentionMs(activeCandidate?.provider?.apiFormat ?? '', activeCandidate?.model ?? ''),
    deps.db.getLatestActiveCompaction(convId)?.seq ?? 0,
  );
  let plan = await planWrapUp();
  let finalCandidate = activeCandidate;
  let thinkSplitter = new ThinkTagSplitter();
  const startedMs = Date.now();
  let firstTokenMs: number | null = null;
  let textAccum = '';
  let textEntryId: string | null = null;
  let textSeq: number | null = null;
  let textTs: number | null = null;
  let markedComposing = false;
  let finalized = false;

  const markComposing = () => {
    if (markedComposing) return;
    markedComposing = true;
    deps.db.updateAgentFields(convId, { isComposingMessage: true });
    const rec = deps.db.getAgentRecord(convId);
    if (rec) {
      deps.bus.publish(
        'agent-upserted',
        { agent: deps.db.toAgentSummary(rec) },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
    }
  };

  const STREAM_SSE_THROTTLE_MS = 50;
  const STREAM_DB_PERSIST_INTERVAL_MS = 500;
  let lastStreamSseAtMs = 0;
  let lastStreamDbAtMs = 0;
  let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let streamSseDirty = false;
  const cancelStreamingTimer = () => {
    if (streamFlushTimer) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
    streamSseDirty = false;
  };
  const wrapUpReplyTo = params.defaultReplyTo || undefined;
  const emitWrapUpStreamingUpdate = () => {
    if (!textEntryId || textAccum.length === 0) return;
    const nowMs = Date.now();
    const entry = {
      kind: 'send-message' as const,
      id: textEntryId,
      seq: textSeq ?? undefined,
      streaming: true,
      requestId,
      ...(params.regeneratedFromEntryId ? { regeneratedFromEntryId: params.regeneratedFromEntryId } : {}),
      ...(author ? { author } : {}),
      ...(wrapUpReplyTo && wrapUpReplyTo !== textEntryId ? { replyTo: wrapUpReplyTo } : {}),
      message: { type: 'text' as const, content: textAccum },
      timestampMs: textTs ?? nowMs,
    };
    const shouldPersistDb = nowMs - lastStreamDbAtMs >= STREAM_DB_PERSIST_INTERVAL_MS;
    const outEntry = shouldPersistDb
      ? deps.db.updateTranscriptEntry(convId, entry, {
          skipSearchIndex: true,
          knownSeq: textSeq ?? undefined,
          knownTimestampMs: textTs ?? nowMs,
        })
      : entry;
    if (shouldPersistDb) lastStreamDbAtMs = nowMs;
    lastStreamSseAtMs = nowMs;
    streamSseDirty = false;
    deps.bus.publish(
      'transcript',
      { type: 'updated', agentId: convId, entry: outEntry },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
  };
  const scheduleWrapUpStreamingUpdate = () => {
    if (!textEntryId) return;
    const nowMs = Date.now();
    const elapsed = nowMs - lastStreamSseAtMs;
    if (elapsed >= STREAM_SSE_THROTTLE_MS) {
      if (streamFlushTimer) {
        clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      emitWrapUpStreamingUpdate();
      return;
    }
    streamSseDirty = true;
    if (!streamFlushTimer) {
      streamFlushTimer = setTimeout(() => {
        streamFlushTimer = null;
        if (streamSseDirty && textEntryId && !signal.aborted) {
          emitWrapUpStreamingUpdate();
        }
      }, Math.max(10, STREAM_SSE_THROTTLE_MS - elapsed));
      streamFlushTimer.unref?.();
    }
  };

  const appendDelta = (delta: string) => {
    if (!delta) return;
    textAccum += delta;
    if (!hasVisibleText(textAccum)) return;
    if (shouldBufferSilentPrefix(textAccum, { silenceAllowed: params.isSilenceAllowedTurn })) return;
    if (firstTokenMs === null) firstTokenMs = Date.now();
    markComposing();
    if (textTs === null) textTs = Date.now();
    if (!streamingRepliesEnabled) return;
    if (!textEntryId) {
      textAccum = stripLeadingBlankOrInvisible(textAccum);
      textEntryId = `reply-${uuid().slice(0, 12)}`;
      const created = deps.db.appendTranscriptEntry(convId, {
        kind: 'send-message',
        id: textEntryId,
        streaming: true,
        requestId,
        ...(params.regeneratedFromEntryId ? { regeneratedFromEntryId: params.regeneratedFromEntryId } : {}),
        ...(author ? { author } : {}),
        ...(wrapUpReplyTo && wrapUpReplyTo !== textEntryId ? { replyTo: wrapUpReplyTo } : {}),
        message: { type: 'text', content: textAccum },
        timestampMs: textTs,
      });
      textSeq = created.seq ?? null;
      lastStreamSseAtMs = Date.now();
      lastStreamDbAtMs = lastStreamSseAtMs;
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId: convId, entry: created },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
    } else {
      scheduleWrapUpStreamingUpdate();
    }
  };

  let wrapUpRetries = 0;
  const MAX_WRAPUP_RETRIES = MAX_MID_STREAM_RETRIES_PER_STEP;
  let activeWrapUpPair: [ChatMessage, ChatMessage] | null = null;
  const clearWrapUpPair = () => {
    if (!activeWrapUpPair) return;
    const [aMsg, uMsg] = activeWrapUpPair;
    activeWrapUpPair = null;
    const idx = messages.indexOf(aMsg);
    if (idx >= 0 && messages[idx + 1] === uMsg) messages.splice(idx, 2);
  };
  try {
    while (true) {
      thinkSplitter = new ThinkTagSplitter();
      const continuationFilter = createContinuationOverlapFilter(textAccum, appendDelta);
      try {
        for await (const { event, candidate } of deps.router.streamWithFallback(
          speaker.id,
          {
            messages: plan.messages,
            tools: [],
            signal,
            metadata: {
              agentId: convId,
              botId: speaker.id,
              botName: speaker.name,
              isGroup: conversation.isGroup,
              ...(params.userId ? { tenantKey: params.userId } : {}),
            },
          },
          params.scenario,
          params.routeSnapshot,
          plan.selectMessagesForProvider,
        )) {
          signal.throwIfAborted();
          finalCandidate = candidate;
          if (event.type === 'done') {
            for (const part of thinkSplitter.finish()) {
              if (part.type === 'discard-prefix-as-reasoning') {
                continuationFilter.reset();
                textAccum = '';
                if (textEntryId) {
                  const removedId = textEntryId;
                  textEntryId = null;
                  textSeq = null;
                  textTs = null;
                  deps.db.deleteTranscriptEntries(convId, [removedId]);
                  deps.bus.publish(
                    'transcript',
                    { type: 'removed', agentId: convId, entryIds: [removedId] },
                    { ownerUserId: conversation.ownerUserId, agentId: convId },
                  );
                }
              } else if (part.type === 'text') {
                continuationFilter.push(part.delta);
              }
            }
            continue;
          }
          if (event.type === 'discard-prefix-as-reasoning') {
            continuationFilter.reset();
            textAccum = '';
            if (textEntryId) {
              const removedId = textEntryId;
              textEntryId = null;
              textSeq = null;
              textTs = null;
              deps.db.deleteTranscriptEntries(convId, [removedId]);
              deps.bus.publish(
                'transcript',
                { type: 'removed', agentId: convId, entryIds: [removedId] },
                { ownerUserId: conversation.ownerUserId, agentId: convId },
              );
            }
            continue;
          }
          if (event.type === 'reasoning' || event.type === 'reasoning-signature' || event.type === 'tool-call') {
            if (event.type === 'reasoning' && firstTokenMs === null) firstTokenMs = Date.now();
            continue;
          }
          if (event.type === 'text') {
            for (const part of thinkSplitter.push(event.delta)) {
              if (part.type === 'discard-prefix-as-reasoning') {
                continuationFilter.reset();
                textAccum = '';
                if (textEntryId) {
                  const removedId = textEntryId;
                  textEntryId = null;
                  textSeq = null;
                  textTs = null;
                  deps.db.deleteTranscriptEntries(convId, [removedId]);
                  deps.bus.publish(
                    'transcript',
                    { type: 'removed', agentId: convId, entryIds: [removedId] },
                    { ownerUserId: conversation.ownerUserId, agentId: convId },
                  );
                }
              } else if (part.type === 'text') {
                continuationFilter.push(part.delta);
              }
            }
            continue;
          }
          if (event.type === 'usage') {
            usage.input += event.usage.input;
            usage.output += event.usage.output;
            usage.cacheRead = (usage.cacheRead ?? 0) + (event.usage.cacheRead ?? 0);
            usage.cacheWrite = (usage.cacheWrite ?? 0) + (event.usage.cacheWrite ?? 0);
            usage.reasoning = (usage.reasoning ?? 0) + (event.usage.reasoning ?? 0);
            deps.db.recordUsage({
              userId,
              agentId: convId,
              providerId: candidate.providerId,
              profileId: candidate.profileId,
              model: candidate.model,
              input: event.usage.input,
              output: event.usage.output,
              cacheRead: event.usage.cacheRead,
              cacheWrite: event.usage.cacheWrite,
              reasoning: event.usage.reasoning,
              latencyMs: Math.max(1, Date.now() - startedMs),
              ttftMs: firstTokenMs !== null ? Math.max(0, firstTokenMs - startedMs) : undefined,
              generationMs: firstTokenMs !== null ? Math.max(1, Date.now() - firstTokenMs) : undefined,
            });
          }
        }
        signal.throwIfAborted();
        for (const part of thinkSplitter.finish()) {
          if (part.type === 'text') continuationFilter.push(part.delta);
        }
        continuationFilter.flush();
        break;
      } catch (wrapErr) {
        continuationFilter.flush();
        const canRetryTransient =
          !signal.aborted &&
          wrapUpRetries < MAX_WRAPUP_RETRIES &&
          (isTransientStreamDisconnectError(wrapErr) ||
            (wrapErr instanceof ProviderError && wrapErr.retryable && wrapErr.status === null) ||
            (!hasVisibleText(textAccum) && isTransientProviderDecodeError(wrapErr)));
        if (!canRetryTransient) {
          clearWrapUpPair();
          throw wrapErr;
        }
        wrapUpRetries += 1;
        clearWrapUpPair();
        if (hasVisibleText(textAccum)) {
          const assistantMsg: ChatMessage = { role: 'assistant', content: textAccum };
          const reminderMsg = turnReminder({ role: 'user', content: STREAM_INTERRUPTION_CONTINUATION_PROMPT });
          messages.push(assistantMsg, reminderMsg);
          activeWrapUpPair = [assistantMsg, reminderMsg];
        } else {
          textAccum = '';
          if (textEntryId && deps.isAgentAlive(convId)) {
            const removedId = textEntryId;
            textEntryId = null;
            textSeq = null;
            textTs = null;
            deps.db.deleteTranscriptEntries(convId, [removedId]);
            deps.bus.publish(
              'transcript',
              { type: 'removed', agentId: convId, entryIds: [removedId] },
              { ownerUserId: conversation.ownerUserId, agentId: convId },
            );
          }
        }
        await sleepAbortable(350 * wrapUpRetries, signal);
        signal.throwIfAborted();
        plan = await planWrapUp();
      }
    }
    clearWrapUpPair();
    const prevSent = deps.getSentPrefixState(params.prefixCacheKey);
    const resolvedBaseToolCount = params.preservedBaseToolCount ?? prevSent?.baseToolCount;
    const nextSentState: SentPrefixState = {
      ...plan.nextSentState,
      tools: params.preservedTools ?? prevSent?.tools ?? [],
      ...(typeof resolvedBaseToolCount === 'number' ? { baseToolCount: resolvedBaseToolCount } : {}),
      providerId: finalCandidate?.providerId,
      model: finalCandidate?.model,
    };
    const cut = params.ephemeralTailHash ? nextSentState.sourceHashes.lastIndexOf(params.ephemeralTailHash) : -1;
    if (params.skipPrefixCommit) {
      // Turn-local overflow compaction rewrote messages for this hidden automation turn;
      // do not overwrite the shared parent sentPrefixState or lastRequestFingerprint.
    } else {
      const committedSentState = cut >= 1
        ? {
            ...nextSentState,
            messages: nextSentState.messages.slice(0, cut),
            sourceHashes: nextSentState.sourceHashes.slice(0, cut),
          }
        : nextSentState;
      deps.setSentPrefixState(params.prefixCacheKey, committedSentState);
      const fpCandidate = finalCandidate ?? activeCandidate;
      if (fpCandidate && deps.setLastRequestFingerprint) {
        const adaptationVersion = getCandidateAdaptationDigest(fpCandidate);
        deps.setLastRequestFingerprint(params.prefixCacheKey, {
          providerId: fpCandidate.providerId,
          model: fpCandidate.model,
          effort: fpCandidate.effort ?? 'default',
          ...(adaptationVersion ? { adaptationVersion } : {}),
          // Wrap-up sends tools: [] on the wire; record that accurately so the next
          // tool-bearing turn sees 'tools-changed' instead of a false cold eviction.
          toolsDigest: messageDigest(sortToolsDeterministically([], 'session')),
          messageDigests: committedSentState.messages.map(messageDigest),
          compactionSeq: committedSentState.compactionSeq ?? 0,
          committedAtMs: Date.now(),
          inputTokens: usage.input,
          cacheActive: (usage.cacheRead ?? 0) > 0 || (usage.cacheWrite ?? 0) > 0,
        });
      }
    }
    deps.contextCacheTracker.record({
      scope: `${finalCandidate?.providerId}\n${finalCandidate?.model}`, prefixMessages: plan.messages,
    }, usage.cacheRead);

    const silentOpts = { silenceAllowed: params.isSilenceAllowedTurn };
    const duplicateHiddenWrapUp =
      Boolean(params.isHiddenTurn) &&
      hasVisibleText(textAccum) &&
      Boolean(params.isDuplicateHiddenReply?.(textAccum));
    const shouldSuppressWrapUp =
      !hasVisibleText(textAccum) ||
      duplicateHiddenWrapUp ||
      isSilentSentinelText(textAccum, silentOpts);
    const explicitSilentWrapUp = duplicateHiddenWrapUp || isExplicitSilentReply(textAccum, silentOpts);
    const content = shouldSuppressWrapUp ? '' : stripLeadingBlankOrInvisible(textAccum).trim();
    if (shouldSuppressWrapUp && textEntryId && deps.isAgentAlive(convId)) {
      deps.db.deleteTranscriptEntries(convId, [textEntryId]);
      deps.bus.publish(
        'transcript',
        { type: 'removed', agentId: convId, entryIds: [textEntryId] },
        { ownerUserId: conversation.ownerUserId, agentId: convId },
      );
      textEntryId = null;
      finalized = true;
    } else if (content.length > 0 && deps.isAgentAlive(convId)) {
      if (textEntryId) {
        const doneMsg = deps.db.updateTranscriptEntry(convId, {
          kind: 'send-message',
          id: textEntryId,
          seq: textSeq ?? undefined,
          streaming: false,
          requestId,
          ...(params.regeneratedFromEntryId ? { regeneratedFromEntryId: params.regeneratedFromEntryId } : {}),
          ...(author ? { author } : {}),
          ...(wrapUpReplyTo && wrapUpReplyTo !== textEntryId ? { replyTo: wrapUpReplyTo } : {}),
          message: { type: 'text', content },
          timestampMs: textTs ?? Date.now(),
        });
        deps.bus.publish(
          'transcript',
          { type: 'updated', agentId: convId, entry: doneMsg },
          { ownerUserId: conversation.ownerUserId, agentId: convId },
        );
      } else {
        const doneMsg = deps.db.appendTranscriptEntry(convId, {
          kind: 'send-message',
          id: `reply-${uuid().slice(0, 12)}`,
          streaming: false,
          requestId,
          ...(params.regeneratedFromEntryId ? { regeneratedFromEntryId: params.regeneratedFromEntryId } : {}),
          ...(author ? { author } : {}),
          ...(params.defaultReplyTo ? { replyTo: params.defaultReplyTo } : {}),
          message: { type: 'text', content },
          timestampMs: textTs ?? Date.now(),
        });
        deps.bus.publish(
          'transcript',
          { type: 'appended', agentId: convId, entry: doneMsg },
          { ownerUserId: conversation.ownerUserId, agentId: convId },
        );
      }
      finalized = true;
    }
    return { usage, text: content, ...(explicitSilentWrapUp ? { suppressedSilent: true } : {}) };
  } finally {
    clearWrapUpPair();
    cancelStreamingTimer();
    if (!finalized && textEntryId && signal.aborted && deps.isAgentAlive(convId)) {
      deps.db.deleteTranscriptEntries(convId, [textEntryId]);
      deps.bus.publish('transcript', { type: 'removed', agentId: convId, entryIds: [textEntryId] },
        { ownerUserId: conversation.ownerUserId, agentId: convId });
    } else if (!finalized && textEntryId && deps.isAgentAlive(convId)) {
      try {
        if (!hasVisibleText(textAccum) || isSilentSentinelText(textAccum, { silenceAllowed: params.isSilenceAllowedTurn })) {
          deps.db.deleteTranscriptEntries(convId, [textEntryId]);
          deps.bus.publish(
            'transcript',
            { type: 'removed', agentId: convId, entryIds: [textEntryId] },
            { ownerUserId: conversation.ownerUserId, agentId: convId },
          );
        } else {
          const doneMsg = deps.db.updateTranscriptEntry(convId, {
            kind: 'send-message',
            id: textEntryId,
            seq: textSeq ?? undefined,
            streaming: false,
            requestId,
            ...(author ? { author } : {}),
            ...(wrapUpReplyTo && wrapUpReplyTo !== textEntryId ? { replyTo: wrapUpReplyTo } : {}),
            message: { type: 'text', content: stripLeadingBlankOrInvisible(textAccum).trim() },
            timestampMs: textTs ?? Date.now(),
          });
          deps.bus.publish(
            'transcript',
            { type: 'updated', agentId: convId, entry: doneMsg },
            { ownerUserId: conversation.ownerUserId, agentId: convId },
          );
        }
      } catch {
        // Agent was deleted mid-wrap-up; nothing to finalize.
      }
    }
    if (markedComposing && deps.isAgentAlive(convId)) {
      deps.db.updateAgentFields(convId, { isComposingMessage: false });
      const rec = deps.db.getAgentRecord(convId);
      if (rec) {
        deps.bus.publish(
          'agent-upserted',
          { agent: deps.db.toAgentSummary(rec) },
          { ownerUserId: conversation.ownerUserId, agentId: convId },
        );
      }
    }
  }
}
