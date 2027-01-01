import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  canExtractForMemoryContext, estimateChatMessagesSize, evaluateCircuitBreaker, memoryCapabilityFor,
  parseGoalStatusMarker, resolveTurnMemoryContextKind,
  type IdleCompactionScheduler, type MemoryExtractionController, type MemoryRuntimeManager,
  type SubagentRecord, type WorkingStateProjector,
} from './engine/index.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import { parseWorkerStatusMarker } from './worker-wakeup-policy.js';
import type { PromptRole } from './prompt/types.js';
import type { ChatMessage, Usage } from './providers/types.js';
import type { AutomationRunContext } from './scheduler/types.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { VoiceBridge } from './voice-bridge.js';
import type { VoiceActivity } from './worker-activity.js';

interface CompletionDeps {
  db: HostDatabase;
  bus: EventBus;
  pendingWorkLedger: PendingWorkLedger;
  idleCompaction: IdleCompactionScheduler;
  memoryExtractor: MemoryExtractionController;
  memoryManager: MemoryRuntimeManager;
  workingState: WorkingStateProjector;
  voice: VoiceBridge;
  voiceActivity: VoiceActivity;
  getSubagent?: (subagentId: string) => SubagentRecord | undefined;
  isAgentAlive: (agentId: string) => boolean;
  scheduleGoalRound: (agentId: string, userId: string, version: number) => void;
  cancelScheduledGoalRound: (agentId: string) => void;
}

/** Account for the completed generation after its steering inbox has been sealed. */
export function finishBotTurn(deps: CompletionDeps, turn: {
  conversation: AgentRecord;
  speaker?: AgentRecord;
  isGroup?: boolean;
  role?: PromptRole;
  automationRun?: AutomationRunContext;
  userId: string;
  signal: AbortSignal;
  loopBrokeEarly: boolean;
  handedOffOrRequeued?: boolean;
  isHiddenTurn: boolean;
  isCron: boolean;
  hasVisibleReply?: boolean;
  visibleReplyText?: string;
  steeredByUser?: boolean;
  originSubagentIds?: readonly string[];
  lastUserPromptText: string;
  messages: ChatMessage[];
  agg: Usage;
}): void {
  const { conversation, speaker, userId, signal, loopBrokeEarly, isHiddenTurn, isCron, lastUserPromptText, messages, agg } = turn;
  const convId = conversation.id;
  const ownerAgentId = speaker?.id ?? convId;
  if (!signal.aborted && !deps.pendingWorkLedger.shuttingDown && deps.db.db.open && deps.isAgentAlive(convId)) {
    const currentRecForPost = deps.db.getAgentRecord(convId);
    // Track idle compaction activity & run memory consolidation asynchronously after reply delivery
    const estAfterTurn = estimateChatMessagesSize(messages).tokens;
    deps.idleCompaction.markActivity(convId, estAfterTurn);
    const effectiveIsGroup = Boolean(turn.isGroup ?? currentRecForPost?.isGroup);
    const effectiveIsCron = isCron || turn.role === 'automation' || Boolean(turn.automationRun);
    const contextKind = resolveTurnMemoryContextKind({
      isGroup: effectiveIsGroup,
      isHiddenTurn,
      role: turn.role ?? (effectiveIsCron ? 'automation' : undefined),
      automationRun: turn.automationRun,
    });
    const memCap = memoryCapabilityFor(contextKind);
    const turnHasVisibleReply = turn.hasVisibleReply === true;
    const hasRealUserPrompt = !isHiddenTurn || Boolean(turn.steeredByUser);
    const userPromptForMemory = hasRealUserPrompt ? lastUserPromptText.trim() : '';
    const shouldInspectExtraction =
      memCap.extract !== false &&
      memCap.extract !== 'settled_summary' &&
      (memCap.extract === 'on_visible_reply'
        ? turnHasVisibleReply
        : Boolean(userPromptForMemory) || (effectiveIsCron && turnHasVisibleReply));

    const originSubagentIds = turn.originSubagentIds?.filter(Boolean) ?? [];
    const shouldExtractSilentOriginWorkers =
      contextKind === 'hidden' &&
      !turnHasVisibleReply &&
      !turn.handedOffOrRequeued &&
      originSubagentIds.length > 0;

    if (shouldInspectExtraction || shouldExtractSilentOriginWorkers) {
      const assistantPreview =
        (turn.visibleReplyText ?? '').trim() ||
        (turnHasVisibleReply ? deps.voice.getLatestVisibleNonVoiceReplyPreview(convId, 2000) ?? '' : '');
      setImmediate(() => {
        if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown || !deps.isAgentAlive(convId)) return;
        if (shouldExtractSilentOriginWorkers) {
          let activityItems: ReturnType<HostDatabase['listActivityInbox']> | undefined;
          const findActivityPayload = (sid: string): Record<string, unknown> | undefined => {
            if (!activityItems) {
              try {
                activityItems = deps.db.listActivityInbox(userId, { agentId: convId, limit: 50 });
              } catch {
                activityItems = [];
              }
            }
            return activityItems.find((a) => a.payload?.subagentId === sid)?.payload;
          };
          for (const subagentId of originSubagentIds) {
            const live = deps.getSubagent?.(subagentId);
            const session = deps.db.getSubagentSession(subagentId);
            const actPayload = findActivityPayload(subagentId);
            const status = live?.status ?? session?.status ?? (typeof actPayload?.status === 'string' ? actPayload.status : undefined);
            if (status !== 'done') continue;
            const rawResult =
              live?.result ??
              session?.result ??
              (typeof actPayload?.summary === 'string' ? actPayload.summary : '');
            const cleanedSummary = stripThinkTagBlocks(
              parseWorkerStatusMarker(rawResult).cleanedText || rawResult,
            ).trim();
            if (!cleanedSummary) continue;
            const actPeer = actPayload?.peerDelegation as { callerAgentId?: string; targetAgentName?: string } | undefined;
            const targetAgentId =
              live?.peerDelegation?.callerAgentId ||
              actPeer?.callerAgentId ||
              live?.parentAgentId ||
              session?.parentAgentId ||
              (typeof actPayload?.parentAgentId === 'string' ? actPayload.parentAgentId : undefined) ||
              ownerAgentId;
            const subagentType = live?.peerDelegation
              ? `peer-internal (${live.peerDelegation.targetAgentName})`
              : actPeer?.targetAgentName
                ? `peer-internal (${actPeer.targetAgentName})`
                : live?.subagentType ??
                  session?.subagentType ??
                  (typeof actPayload?.subagentType === 'string' ? actPayload.subagentType : 'generalPurpose');
            const taskPrompt = live?.prompt ?? session?.prompt ?? '';
            const changedFiles = Array.isArray(actPayload?.changedFiles)
              ? actPayload.changedFiles.filter((f): f is string => typeof f === 'string').slice(0, 12)
              : undefined;
            void deps.memoryExtractor
              .noteWorkerSettled({
                agentId: targetAgentId,
                userId,
                subagentId,
                subagentType,
                taskPrompt,
                summary: cleanedSummary,
                ...(changedFiles && changedFiles.length > 0 ? { changedFiles } : {}),
                isGroup: effectiveIsGroup,
              })
              .catch(() => {});
          }
          return;
        }
        try {
          deps.memoryExtractor.noteTurnCompleted({
            agentId: ownerAgentId,
            ...(ownerAgentId !== convId ? { transcriptAgentId: convId } : {}),
            userId,
            isCronTurn: effectiveIsCron,
            isGroupChat: effectiveIsGroup,
            contextKind,
            hasVisibleReply: turnHasVisibleReply,
            ...(userPromptForMemory ? { userText: userPromptForMemory } : {}),
          });
        } catch {
          // non-fatal
        }
        const cfg = deps.db.getMemoryConfigRaw();
        const allowExternalTurnSync =
          memCap.extract !== 'config_cron' &&
          Boolean(userPromptForMemory) &&
          canExtractForMemoryContext(contextKind, {
            extractFromGroupChat: cfg.extractFromGroupChat,
            extractFromCron: cfg.extractFromCron,
            isGroupChat: effectiveIsGroup,
            isCronTurn: effectiveIsCron,
            hasVisibleReply: turnHasVisibleReply,
          });
        if (allowExternalTurnSync) {
          void deps.memoryManager
            .syncTurnExternal({
              agentId: ownerAgentId,
              userId,
              userText: userPromptForMemory,
              assistantText: assistantPreview,
              isGroup: effectiveIsGroup,
            })
            .catch(() => {});
        }
      });
    }
    // Same-session Goal Loop autonomous round driver with circuit breakers
    const activeGoal = deps.db.getAgentGoal(convId);
    if (
      activeGoal &&
      activeGoal.status === 'active' &&
      activeGoal.mode === 'same_session' &&
      !currentRecForPost?.awaitingUserResponse
    ) {
      const replyPreview = deps.voice.getLatestVisibleNonVoiceReplyPreview(convId, 4000) ?? '';
      const marker = parseGoalStatusMarker(replyPreview);
      const progressFp = deps.workingState.computeProgressFingerprint(convId);
      const roundTokens =
        agg.input + agg.output + (agg.cacheRead ?? 0) + (agg.cacheWrite ?? 0) + (agg.reasoning ?? 0);
      const decision = evaluateCircuitBreaker(activeGoal, {
        completed: marker.completed,
        blocked: marker.blocked,
        blockReason: marker.blockReason,
        tokensDelta: roundTokens,
        progressFingerprint: progressFp,
        handoff: replyPreview.slice(0, 1200),
      });
      const nextGoal = deps.db.upsertAgentGoal({
        ...activeGoal,
        status:
          decision.action === 'complete'
            ? 'completed'
            : decision.action === 'block'
              ? 'blocked'
              : 'active',
        roundsCompleted: decision.nextRoundsCompleted,
        tokensUsed: decision.nextTokensUsed,
        consecutiveNoProgress: decision.nextConsecutiveNoProgress,
        consecutiveErrors: decision.nextConsecutiveErrors,
        lastProgressFingerprint: progressFp,
        lastHandoff: replyPreview.slice(0, 1200),
        blockCode: decision.blockCode ?? null,
        blockReason: decision.blockReason ?? null,
        version: activeGoal.version + 1,
        updatedAtMs: Date.now(),
        expectedVersion: activeGoal.version,
      });
      if (!nextGoal) {
        deps.cancelScheduledGoalRound(convId);
      } else if (decision.action === 'continue') {
        deps.scheduleGoalRound(convId, userId, nextGoal.version);
      } else if (decision.action === 'block') {
        deps.cancelScheduledGoalRound(convId);
        const blockEntry = deps.db.appendTranscriptEntry(convId, {
          kind: 'send-message',
          id: `goal-blk-${uuid().slice(0, 10)}`,
          streaming: false,
          message: {
            type: 'text',
            content: `Goal paused (${decision.blockCode ?? 'BLOCKED'}): ${decision.blockReason ?? 'Stopped by circuit breaker.'}`,
          },
          timestampMs: Date.now(),
        });
        deps.bus.publish(
          'transcript',
          { type: 'appended', agentId: convId, entry: blockEntry },
          { ownerUserId: conversation.ownerUserId, agentId: convId },
        );
      } else {
        deps.cancelScheduledGoalRound(convId);
      }
    }
  }

  if (!signal.aborted && !loopBrokeEarly && deps.isAgentAlive(convId)) {
    const dispatchEntry = deps.voiceActivity.voiceDispatchedAgents.get(convId);
    if (dispatchEntry) {
      const currentRec = deps.db.getAgentRecord(convId);
      if (!currentRec?.awaitingUserResponse) {
        deps.voiceActivity.voiceDispatchedAgents.delete(convId);
        if (Date.now() - dispatchEntry.atMs <= 15 * 60_000) {
          const summary = deps.voice.getLatestVisibleNonVoiceReplyPreview(convId) || dispatchEntry.task.slice(0, 160);
          try {
            deps.voiceActivity.onVoiceMainThreadNotice?.({
              agentId: convId,
              userId,
              kind: 'task-completed',
              summary,
            });
          } catch {
            // non-fatal voice notice
          }
        }
      }
    }
  }
}
