import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import type { ApprovalCoordinator } from './approval-coordinator.js';
import type { AutoReviewAppliedRule } from './auto-review.js';
import { buildPendingToolBatch, type PendingToolBatchStore, type ToolBatchResult } from './engine/index.js';
import type { ToolCall } from './providers/types.js';
import type { PromptRole } from './prompt/types.js';
import type { AutomationRunContext } from './scheduler/types.js';

function normalizeCardOptions(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object' && !Array.isArray(o)))
    .map((o) => ({
      ...o,
      ...(o.id !== undefined ? { id: String(o.id) } : {}),
      label: String(o.label ?? o.value ?? ''),
      ...(o.value !== undefined ? { value: o.value } : {}),
      ...(o.description !== undefined ? { description: String(o.description) } : {}),
    }));
}

function normalizeCardSteps(raw: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out = raw
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && !Array.isArray(s)))
    .map((s) => ({
      ...s,
      ...(s.id !== undefined ? { id: String(s.id) } : {}),
      prompt: String(s.prompt ?? ''),
      ...(typeof s.helpText === 'string' && s.helpText ? { helpText: s.helpText } : {}),
      ...(typeof s.multiSelect === 'boolean' ? { multiSelect: s.multiSelect } : {}),
      ...(typeof s.allowCustom === 'boolean' ? { allowCustom: s.allowCustom } : {}),
      options: normalizeCardOptions(s.options),
    }));
  return out.length > 0 ? out : undefined;
}

export interface ReviewMetadata {
  blockedEffect?: string;
  actionDescription?: string;
  proposedAllowRule?: string;
  proposedAllowRuleReplaces?: string;
  appliedRules?: AutoReviewAppliedRule[];
}

export interface PendingApproval extends ReviewMetadata {
  cardId: string;
  tc: ToolCall;
  approvalType: string;
  actionSignature: string;
  reason: string;
  expiresAtMs: number;
  now: number;
}

export interface ToolInteraction {
  conversation: AgentRecord;
  speaker: AgentRecord;
  requestId: string;
  userId: string;
  isGroup: boolean;
  author?: { id: string; name: string; kind: 'agent' };
  regeneratedFromEntryId?: string;
  role?: PromptRole;
  automationRun?: AutomationRunContext;
  approvalExpiredFallback?: boolean;
}

export interface ToolPauseDeps {
  db: HostDatabase;
  bus: EventBus;
  approvals: ApprovalCoordinator;
  pendingBatches: PendingToolBatchStore;
}

export interface InteractiveCardPauseParams {
  db: HostDatabase;
  bus: EventBus;
  pendingBatches: PendingToolBatchStore;
  conversation: AgentRecord;
  speaker: AgentRecord;
  requestId: string;
  userId: string;
  isGroup: boolean;
  tc: ToolCall;
  remainingToolCalls: ToolCall[];
  pausedIndex: number;
  author?: { id: string; name: string; kind: 'agent' };
  regeneratedFromEntryId?: string;
}

/** Emit a widget/user-form card, park trailing siblings under its entry ID, and mark awaitingUserResponse. */
export function emitInteractiveCardAndPark(params: InteractiveCardPauseParams): {
  cardEntry: ReturnType<HostDatabase['appendTranscriptEntry']>;
  cardTargetId: string;
  kind: 'widget' | 'user-form';
} {
  const {
    db, bus, pendingBatches, conversation, speaker, requestId, userId, isGroup,
    tc, remainingToolCalls, pausedIndex, author, regeneratedFromEntryId,
  } = params;
  const convId = conversation.id;
  const isWidget = tc.name === 'emit_widget';
  const kind: 'widget' | 'user-form' = isWidget ? 'widget' : 'user-form';
  const options = normalizeCardOptions(tc.arguments.options);
  const steps = normalizeCardSteps(tc.arguments.steps);
  const routeCardToMemberDm = isGroup && speaker.id !== convId && tc.arguments.privateToMember === true;
  const cardTargetId = routeCardToMemberDm ? speaker.id : convId;
  const groupMeta = isGroup ? { groupRoomId: convId, groupRoomName: conversation.name } : {};
  const cardEntry = db.appendTranscriptEntry(cardTargetId, {
    kind: 'send-message',
    id: `card-${uuid().slice(0, 12)}`,
    streaming: false,
    requestId,
    ...(regeneratedFromEntryId && !routeCardToMemberDm ? { regeneratedFromEntryId } : {}),
    ...(author && !routeCardToMemberDm ? { author } : {}),
    message: isWidget
      ? {
          type: 'widget',
          widget: {
            requestId: tc.id,
            prompt: String(tc.arguments.prompt ?? 'Select an option'),
            ...(typeof tc.arguments.helpText === 'string' && tc.arguments.helpText ? { helpText: tc.arguments.helpText } : {}),
            ...(typeof tc.arguments.description === 'string' && tc.arguments.description ? { description: tc.arguments.description } : {}),
            ...(typeof tc.arguments.multiSelect === 'boolean' ? { multiSelect: tc.arguments.multiSelect } : {}),
            ...(typeof tc.arguments.allowCustom === 'boolean' ? { allowCustom: tc.arguments.allowCustom } : {}),
            options,
            ...(steps ? { steps } : {}),
            ...groupMeta,
          },
        }
      : {
          type: 'user-form',
          title: String(tc.arguments.title ?? 'Form'),
          form: {
            requestId: tc.id,
            title: String(tc.arguments.title ?? 'Form'),
            description: String(tc.arguments.description ?? ''),
            prompt: String(tc.arguments.prompt ?? 'Complete this form'),
            ...(typeof tc.arguments.helpText === 'string' && tc.arguments.helpText ? { helpText: tc.arguments.helpText } : {}),
            ...(typeof tc.arguments.multiSelect === 'boolean' ? { multiSelect: tc.arguments.multiSelect } : {}),
            ...(typeof tc.arguments.allowCustom === 'boolean' ? { allowCustom: tc.arguments.allowCustom } : {}),
            fields: Array.isArray(tc.arguments.fields) ? tc.arguments.fields : [],
            ...(options.length > 0 ? { options } : {}),
            ...(steps ? { steps } : {}),
            ...groupMeta,
          },
        },
    formResolution: null,
    respondedValue: null,
    widgetDismissed: false,
    timestampMs: Date.now(),
  });
  if (remainingToolCalls.length > 0 && cardEntry.id) {
    const parked = buildPendingToolBatch({
      requestId,
      speakerId: speaker.id,
      userId,
      pausedToolCallId: tc.id,
      remainingToolCalls,
      startIndex: pausedIndex + 1,
    });
    pendingBatches.park(cardTargetId, cardEntry.id, parked);
  }
  // When DM-routed from a group chat, wait on the member DM without locking the shared group room.
  db.updateAgentFields(cardTargetId, {
    awaitingUserResponse: { kind, entryId: cardEntry.id },
  });
  bus.publish(
    'transcript',
    { type: 'appended', agentId: cardTargetId, entry: cardEntry },
    { ownerUserId: conversation.ownerUserId, agentId: cardTargetId },
  );
  return { cardEntry, cardTargetId, kind };
}

/** Park the unstarted siblings against the card that will resume this batch. */
export function pauseToolBatch(
  deps: ToolPauseDeps,
  interaction: ToolInteraction,
  batchResult: Extract<ToolBatchResult<unknown>, { paused: true }>,
  journalTurnId: string,
  pendingApprovalMetaById: ReadonlyMap<string, PendingApproval>,
): void {
  const { conversation, speaker, requestId, userId, isGroup, author, regeneratedFromEntryId, automationRun } = interaction;
  const tc = batchResult.pausedToolCall;
  if (batchResult.kind === 'widget' || batchResult.kind === 'user-form') {
    emitInteractiveCardAndPark({
      db: deps.db,
      bus: deps.bus,
      pendingBatches: deps.pendingBatches,
      conversation,
      speaker,
      requestId,
      userId,
      isGroup,
      tc,
      remainingToolCalls: batchResult.remainingToolCalls,
      pausedIndex: batchResult.pausedIndex,
      author,
      regeneratedFromEntryId,
    });
  } else if (batchResult.kind === 'approval' && pendingApprovalMetaById.has(batchResult.pausedToolCall.id)) {
    const meta = pendingApprovalMetaById.get(batchResult.pausedToolCall.id)!;
    const parkedBatch =
      batchResult.remainingToolCalls.length > 0
        ? buildPendingToolBatch({
            requestId,
            speakerId: speaker.id,
            userId,
            pausedToolCallId: meta.tc.id,
            remainingToolCalls: batchResult.remainingToolCalls,
            startIndex: batchResult.pausedIndex + 1,
          })
        : null;
    deps.approvals.emitApprovalRequest({
      conv: conversation,
      speaker,
      userId,
      requestId,
      journalTurnId,
      tc: meta.tc,
      review: {
        approvalType: meta.approvalType,
        actionSignature: meta.actionSignature,
        reason: meta.reason,
        ...(meta.blockedEffect ? { blockedEffect: meta.blockedEffect } : {}),
        ...(meta.actionDescription ? { actionDescription: meta.actionDescription } : {}),
        ...(meta.proposedAllowRule ? { proposedAllowRule: meta.proposedAllowRule } : {}),
        ...(meta.proposedAllowRuleReplaces
          ? { proposedAllowRuleReplaces: meta.proposedAllowRuleReplaces }
          : {}),
        ...(meta.appliedRules && meta.appliedRules.length > 0
          ? { appliedRules: meta.appliedRules }
          : {}),
      },
      cardId: meta.cardId,
      now: meta.now,
      expiresAtMs: meta.expiresAtMs,
      ...(author ? { author } : {}),
      ...(regeneratedFromEntryId ? { regeneratedFromEntryId } : {}),
      ...(automationRun ? { automationRun } : {}),
      parkedBatch,
    });
  }
}
