import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  estimateChatMessagesSize, evaluateCircuitBreaker, parseGoalStatusMarker,
  type IdleCompactionScheduler, type MemoryExtractionController, type MemoryRuntimeManager, type WorkingStateProjector,
} from './engine/index.js';
import type { ChatMessage, Usage } from './providers/types.js';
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
  isAgentAlive: (agentId: string) => boolean;
  scheduleGoalRound: (agentId: string, userId: string, version: number) => void;
  cancelScheduledGoalRound: (agentId: string) => void;
}

/** Account for the completed generation after its steering inbox has been sealed. */
export function finishBotTurn(deps: CompletionDeps, turn: {
  conversation: AgentRecord;
  userId: string;
  signal: AbortSignal;
  loopBrokeEarly: boolean;
  isHiddenTurn: boolean;
  isCron: boolean;
  lastUserPromptText: string;
  messages: ChatMessage[];
  agg: Usage;
}): void {
  const { conversation, userId, signal, loopBrokeEarly, isHiddenTurn, isCron, lastUserPromptText, messages, agg } = turn;
  const convId = conversation.id;
  if (!signal.aborted && !deps.pendingWorkLedger.shuttingDown && deps.db.db.open && deps.isAgentAlive(convId)) {
    const currentRecForPost = deps.db.getAgentRecord(convId);
    // Track idle compaction activity & run memory consolidation asynchronously after reply delivery
    const estAfterTurn = estimateChatMessagesSize(messages).tokens;
    deps.idleCompaction.markActivity(convId, estAfterTurn);
    if (!isHiddenTurn && lastUserPromptText.trim()) {
      const snapshotPrompt = lastUserPromptText;
      const convRec = deps.db.getAgentRecord(convId);
      const assistantPreview = deps.voice.getLatestVisibleNonVoiceReplyPreview(convId, 2000) ?? '';
      setImmediate(() => {
        if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown || !deps.isAgentAlive(convId)) return;
        try {
          deps.memoryExtractor.noteTurnCompleted({
            agentId: convId,
            userId,
            isCronTurn: isCron,
            isGroupChat: Boolean(convRec?.isGroup),
            userText: snapshotPrompt,
          });
        } catch {
          // non-fatal
        }
        if (!isCron) {
          void deps.memoryManager
            .syncTurnExternal({
              agentId: convId,
              userId,
              userText: snapshotPrompt,
              assistantText: assistantPreview,
              isGroup: Boolean(convRec?.isGroup),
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
