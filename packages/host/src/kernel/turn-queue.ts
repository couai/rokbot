import type { ScenarioKey } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { forbidden } from '../util/http.js';
import { uuid } from '../util/ids.js';
import type { ApprovalCoordinator } from './approval-coordinator.js';
import type { PromptRole } from './prompt-assembler.js';
import type { AutomationRunContext } from './scheduler/types.js';
import type { PendingWorkEntry, PendingWorkLedger } from './turn-continuity.js';
import type { TurnOptions } from './turn-options.js';

export type ExecuteTurn = (
  agentId: string, userId: string, promptText: string, regeneratedFromEntryId?: string, turnOpts?: TurnOptions,
) => Promise<void>;

interface TurnQueueDeps {
  db: HostDatabase;
  bus: EventBus;
  pendingWorkLedger: PendingWorkLedger;
  executeTurn: ExecuteTurn;
}

/** Follow-ups reuse an existing transcript entry and leave pending approval cards visible. */
export function queueFollowUpTurn(
  deps: TurnQueueDeps & { approvals: ApprovalCoordinator },
  agentId: string, userId: string, promptText: string,
  opts: {
    regeneratedFromEntryId?: string;
    preserveUnread?: boolean;
    groupSpeakerIds?: string[];
    role?: PromptRole;
    scenario?: ScenarioKey;
    automationRun?: AutomationRunContext;
    approvalExpiredFallback?: boolean;
  },
): void {
  const pendingApprovalEntryId = deps.approvals.latestPendingApprovalEntryId(agentId);
  const updated = deps.db.updateAgentFields(agentId, {
    isRunning: true,
    ...(opts.preserveUnread ? {} : { hasUnread: false, unreadCount: 0 }),
    awaitingUserResponse: pendingApprovalEntryId
      ? { kind: 'approval', entryId: pendingApprovalEntryId }
      : null,
  });
  if (updated) {
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: agentId, agent: deps.db.toAgentSummary(updated, false) },
      { ownerUserId: updated.ownerUserId, agentId },
    );
  }
  const queuedWorkKey = deps.pendingWorkLedger.beginTurn(
    agentId,
    `queued-${uuid().slice(0, 12)}`,
    promptText,
    Date.now(),
    { userId, role: opts.role === 'automation' ? 'automation' : 'parent', resumeAttempts: 0 },
  );
  void deps.executeTurn(agentId, userId, promptText, opts.regeneratedFromEntryId, {
    pendingWorkKey: queuedWorkKey,
    groupSpeakerIds: opts.groupSpeakerIds,
    priority: opts.role === 'automation' ? 'background' : 'user',
    ...(opts.role ? { role: opts.role } : {}),
    ...(opts.scenario ? { scenario: opts.scenario } : {}),
    ...(opts.automationRun ? { automationRun: opts.automationRun } : {}),
    ...(opts.approvalExpiredFallback ? { approvalExpiredFallback: true } : {}),
  });
}

/** A routine must appear in the transcript so later members of the relay can read it. */
export function queueGroupRoutine(
  deps: TurnQueueDeps,
  groupId: string,
  userId: string,
  promptText: string,
  name: string,
  automationRun?: AutomationRunContext,
): void {
  const group = deps.db.getAgentRecord(groupId);
  if (!group) return;
  const entry = deps.db.appendTranscriptEntry(groupId, {
    kind: 'message',
    id: `routine-${uuid().slice(0, 12)}`,
    role: 'user',
    content: `Routine · ${name}\n\n${promptText}`,
    isStreaming: false,
    timestampMs: Date.now(),
  });
  deps.bus.publish(
    'transcript',
    { type: 'appended', agentId: groupId, entry },
    { ownerUserId: group.ownerUserId, agentId: groupId },
  );
  const pendingWorkKey = deps.pendingWorkLedger.beginTurn(
    groupId,
    `queued-${uuid().slice(0, 12)}`,
    promptText,
    Date.now(),
    { userId, role: 'automation' },
  );
  void deps.executeTurn(groupId, userId, promptText, undefined, {
    role: 'automation',
    pendingWorkKey,
    ...(automationRun ? { automationRun } : {}),
  });
}

export type HiddenTurnOptions = Pick<TurnOptions,
  'role' | 'isOnboarding' | 'proactiveTurn' | 'resumeAttempts' | 'groupSpeakerIds' | 'contextNotice' | 'backgroundJobId' | 'automationRun' | 'approvalExpiredFallback' | 'targetUserSeq' | 'targetUserEntryId' | 'originRequestIds' | 'originSubagentIds' | 'requireVisibleReply' | 'sourceActivityIds'
> & { recoveredEntries?: PendingWorkEntry[] };

export type RunHiddenTurn = (
  agentId: string, userId: string, promptText: string, opts?: HiddenTurnOptions,
) => Promise<void>;

/** Hidden turns preserve the conversation timestamp and skip recovery tracking for onboarding. */
export function queueHiddenTurn(
  deps: TurnQueueDeps & { onboardingInFlight: Set<string> },
  agentId: string, userId: string, promptText: string, opts: HiddenTurnOptions,
): void {
  if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown) {
    if (opts.isOnboarding) deps.onboardingInFlight.delete(agentId);
    return;
  }
  const beforeRun = deps.db.getAgentRecord(agentId);
  if (opts.proactiveTurn) {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    const actor = cleanUserId ? deps.db.getUserById(cleanUserId) : null;
    const authorized = actor
      ? Boolean(deps.db.canUserAccessAgent(actor.id, actor.role, agentId))
      : Boolean(beforeRun && cleanUserId && beforeRun.ownerUserId === cleanUserId);
    if (!authorized) {
      if (opts.isOnboarding) deps.onboardingInFlight.delete(agentId);
      throw forbidden('access denied to target agent');
    }
  } else if (beforeRun && userId) {
    const actor = deps.db.getUserById(userId);
    if (actor && !deps.db.canUserAccessAgent(actor.id, actor.role, agentId)) {
      if (opts.isOnboarding) deps.onboardingInFlight.delete(agentId);
      throw forbidden('access denied to target agent');
    }
  }
  const updated = deps.db.updateAgentFields(agentId, {
    isRunning: true,
    ...(beforeRun ? { updatedAtMs: beforeRun.updatedAtMs } : {}),
  });
  if (updated) {
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: agentId, agent: deps.db.toAgentSummary(updated, false) },
      { ownerUserId: updated.ownerUserId, agentId },
    );
  }
  const queuedWorkKey = opts.isOnboarding
    ? undefined
    : deps.pendingWorkLedger.beginTurn(
        agentId,
        `queued-${uuid().slice(0, 12)}`,
        promptText,
        Date.now(),
        {
          userId,
          role: opts.role === 'automation' ? 'automation' : 'parent',
          resumeAttempts: opts.resumeAttempts ?? 0,
          speakerIds: opts.groupSpeakerIds,
          recoveredEntries: opts.recoveredEntries,
        },
      );
  void deps.executeTurn(agentId, userId, promptText, undefined, {
    hiddenPrompt: promptText,
    contextNotice: opts.contextNotice || Boolean(opts.recoveredEntries?.length),
    backgroundJobId: opts.backgroundJobId,
    role: opts.role,
    isOnboarding: opts.isOnboarding,
    proactiveTurn: opts.proactiveTurn,
    automationRun: opts.automationRun,
    approvalExpiredFallback: opts.approvalExpiredFallback,
    ...(opts.targetUserSeq ? { targetUserSeq: opts.targetUserSeq } : {}),
    ...(opts.targetUserEntryId ? { targetUserEntryId: opts.targetUserEntryId } : {}),
    ...(opts.originRequestIds?.length ? { originRequestIds: opts.originRequestIds } : {}),
    ...(opts.originSubagentIds?.length ? { originSubagentIds: opts.originSubagentIds } : {}),
    ...(opts.requireVisibleReply ? { requireVisibleReply: true } : {}),
    ...(opts.sourceActivityIds?.length ? { sourceActivityIds: opts.sourceActivityIds } : {}),
    priority: 'background',
    pendingWorkKey: queuedWorkKey,
    resumeAttempts: opts.resumeAttempts,
    groupSpeakerIds: opts.groupSpeakerIds,
  });
}
