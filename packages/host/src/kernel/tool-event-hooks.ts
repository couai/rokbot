import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  containsOnlyInvisibleNonWhitespace, hasVisibleText, isSilentSentinelText, stripLeadingBlankOrInvisible,
} from '../util/silent-reply.js';
import type { AgentMessages } from './agent-messages.js';
import { groupRelayNotice, type GroupOrchestrator } from './group-orchestrator.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { ToolRunnerHooks } from './tools.js';
import { shouldKeepExplicitReplyTo } from './turn-kickoff.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { RunHiddenTurn } from './turn-queue.js';
import { parseSendToUserReason } from './worker-wakeup-policy.js';

/** Publish tool-driven changes to the transcript, inbox and progress surfaces. */
export function createToolEventHooks(deps: {
  db: HostDatabase;
  bus: EventBus;
  turns: TurnLifecycle;
  agentMessages: AgentMessages;
  groupOrchestrator: GroupOrchestrator;
  cancelScheduledGoalRound: (agentId: string) => void;
  syncActiveProgress: (agentId: string, opts: { publish: boolean }) => void;
  runHiddenTurn: RunHiddenTurn;
  isDuplicateHiddenReply?: (agentId: string, text: string) => boolean;
}): Pick<ToolRunnerHooks,
  'sendToUserFn' | 'isDuplicateHiddenReply' | 'onTasksChanged' | 'onMemoryUpdated' | 'onGoalUpdated' | 'onProgressStateChanged' |
  'onSkillReview' | 'onCanvasUpdated' | 'postToGroupFn' | 'onSkillsChanged' | 'onTranscriptAppended' | 'onTranscriptUpdated'
> {
  return {
    isDuplicateHiddenReply: deps.isDuplicateHiddenReply,
    sendToUserFn: ({ agentId, userId, content, requestId, author, replyTo, defaultReplyTo, isHiddenTurn, requireVisibleReply, reason }) => {
      const rawCleaned = stripThinkTagBlocks(content);
      if (!hasVisibleText(rawCleaned)) {
        if (containsOnlyInvisibleNonWhitespace(rawCleaned) && !requireVisibleReply) {
          return { ok: true, suppressedSilent: true, endTurn: true };
        }
        return { ok: false, error: 'content is empty after removing thinking blocks' };
      }
      if (isSilentSentinelText(rawCleaned)) {
        if (requireVisibleReply) {
          return {
            ok: false,
            error: 'The user is waiting for your answer — deliver a clear first-person reply instead of NO_REPLY.',
          };
        }
        return { ok: true, suppressedSilent: true, endTurn: true };
      }
      const cleaned = stripLeadingBlankOrInvisible(rawCleaned).trim();
      if (isHiddenTurn && !requireVisibleReply && deps.isDuplicateHiddenReply?.(agentId, cleaned)) {
        return { ok: true, suppressedSilent: true, endTurn: true };
      }
      const validatedReason = parseSendToUserReason(reason);
      const ag = deps.db.getAgentRecord(agentId);
      const isGroup = Boolean(ag?.isGroup);
      let resolvedReplyTo: string | undefined;
      if (replyTo) {
        if (shouldKeepExplicitReplyTo(deps.db, agentId, replyTo, { requestId, isGroup })) {
          resolvedReplyTo = replyTo;
        }
      } else if (defaultReplyTo && !isGroup) {
        if (shouldKeepExplicitReplyTo(deps.db, agentId, defaultReplyTo, { requestId, isGroup: false })) {
          resolvedReplyTo = defaultReplyTo;
        }
      }
      const ownerId = ag?.ownerUserId ?? userId;
      const entry = deps.db.appendTranscriptEntry(agentId, {
        kind: 'send-message',
        id: `send-${uuid().slice(0, 12)}`,
        streaming: false,
        ...(requestId ? { requestId } : {}),
        ...(author ? { author } : {}),
        ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
        ...(validatedReason ? { reason: validatedReason } : {}),
        message: { type: 'text', content: cleaned },
        timestampMs: Date.now(),
      });
      deps.bus.publish('transcript', { type: 'appended', agentId, entry }, { ownerUserId: ownerId, agentId });
      return { ok: true, entryId: entry.id, ...(validatedReason ? { reason: validatedReason } : {}) };
    },
    onTasksChanged: (agentId) => {
      deps.db.recomputeActiveProgress(agentId);
      const ag = deps.db.getAgentRecord(agentId);
      if (ag) {
        deps.bus.publish(
          'agent-upserted',
          { activeAgentId: agentId, agent: deps.db.toAgentSummary(ag, false) },
          { ownerUserId: ag.ownerUserId, agentId },
        );
      }
    },
    onMemoryUpdated: (evt) => {
      deps.bus.publish(
        'memory-updated',
        { agentId: evt.agentId, userId: evt.userId, scope: evt.scope, action: evt.action },
        { ownerUserId: evt.userId, agentId: evt.agentId },
      );
    },
    onGoalUpdated: (agentId) => {
      const goal = deps.db.getAgentGoal(agentId);
      if (!goal || goal.status !== 'active') {
        deps.cancelScheduledGoalRound(agentId);
      }
      deps.syncActiveProgress(agentId, { publish: true });
    },
    onProgressStateChanged: (agentId) => {
      deps.syncActiveProgress(agentId, { publish: true });
    },
    onSkillReview: (agentId, reviewId) => {
      const ag = deps.db.getAgentRecord(agentId);
      const sr = deps.db.db
        .prepare('SELECT skill_name, reason, description, skill_id FROM skill_reviews WHERE id = ?')
        .get(reviewId) as
        | { skill_name?: string; reason?: string; description?: string; skill_id?: string | null }
        | undefined;
      let isGlobal = false;
      if (sr?.skill_id) {
        const skRow = deps.db.db
          .prepare('SELECT agent_id FROM skills WHERE id = ?')
          .get(String(sr.skill_id)) as { agent_id?: string | null } | undefined;
        isGlobal = Boolean(skRow && skRow.agent_id == null);
      }
      const scope = isGlobal ? 'global' : 'agent';
      deps.bus.publish(
        'skills-review',
        { agentId, reviewId, status: 'pending', isGlobal, scope },
        { ownerUserId: ag?.ownerUserId, agentId },
      );
      if (ag?.ownerUserId) {
        const skillName = sr?.skill_name ? String(sr.skill_name) : 'Skill';
        const actItem = deps.db.createActivityItem({
          userId: ag.ownerUserId,
          agentId,
          kind: 'skills-review',
          title: isGlobal ? `[Global] Skill review pending: ${skillName}` : `Skill review pending: ${skillName}`,
          body: String(sr?.reason || sr?.description || 'Skill proposal awaiting review'),
          payload: { reviewId, skillId: sr?.skill_id ?? null, isGlobal, scope },
        });
        deps.bus.publish(
          'activity-inbox',
          { action: 'created', itemId: actItem.id, agentId },
          { ownerUserId: ag.ownerUserId, agentId },
        );
      }
    },
    onCanvasUpdated: ({ agentId, userId, canvasId, title, version, visibility, updatedAtMs }) => {
      const ag = deps.db.getAgentRecord(agentId);
      const ownerUserId = ag?.ownerUserId ?? userId;
      deps.bus.publish(
        'task-progress',
        {
          agentId,
          snapshot: deps.db.getAgentProgressSnapshot(agentId),
          canvasUpdated: { id: canvasId, title, version, visibility, updatedAtMs },
        },
        { ownerUserId, agentId },
      );
    },
    postToGroupFn: ({ fromAgentId, userId, groupId, message, triggerReplies, replyTo, conversationAgentId }) => {
      const groupRec = deps.db.canUserAccessAgent(userId, 'member', groupId);
      if (!groupRec || !groupRec.isGroup) {
        return { ok: false, error: `Group not found or inaccessible: ${groupId}` };
      }
      const sender = deps.db.getAgentRecord(fromAgentId);
      const entry = deps.agentMessages.appendGroupPost(groupRec, { id: fromAgentId, name: sender?.name ?? fromAgentId }, message, replyTo);
      // During its own turn in this group, the members a post mentions are woken by that turn.
      const inOwnTurn = conversationAgentId === groupId && !!deps.turns.current(groupId);
      if (triggerReplies && !inOwnTurn) {
        void deps.runHiddenTurn(groupId, userId, groupRelayNotice([sender?.name ?? fromAgentId]), {
          contextNotice: true,
          groupSpeakerIds: deps.groupOrchestrator.selectRepliers(groupRec, fromAgentId, message).map((m) => m.id),
        });
      }
      return { ok: true, entryId: entry.id };
    },
    onSkillsChanged: (agentId, ownerUserId) => {
      const ag = deps.db.getAgentRecord(agentId);
      if (ag) {
        deps.bus.publish(
          'agent-upserted',
          { activeAgentId: agentId, agent: deps.db.toAgentSummary(ag, false) },
          { ownerUserId, agentId },
        );
      }
    },
    onTranscriptAppended: (agentId, ownerUserId, entry) => {
      deps.bus.publish(
        'transcript',
        { type: 'appended', agentId, activeAgentId: agentId, entry },
        { ownerUserId, agentId },
      );
    },
    onTranscriptUpdated: (agentId, ownerUserId, entry) => {
      deps.bus.publish(
        'transcript',
        { type: 'updated', agentId, activeAgentId: agentId, entry },
        { ownerUserId, agentId },
      );
    },
  };
}
