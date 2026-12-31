import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { isVisibleBotChatEntry, safeJsonParse } from '../storage/db-helpers.js';
import { uuid } from '../util/ids.js';
import { settlePendingDeferredToolCommit, type ChatHistory } from './chat-history.js';
import { autoCompactionThreshold, type AutoCompactionController } from './compaction.js';
import type { ContextObservations } from './context-observations.js';
import {
  formatUserFacingTurnError,
  type IdleCompactionScheduler,
  type MemoryExtractionController,
} from './engine/index.js';
import type { GroupTurns } from './group-turns.js';
import type { Usage } from './providers/types.js';
import type { ModelRouter } from './router.js';
import type { SummaryStreams } from './summary-streams.js';
import type { ToolResultPublisher } from './tool-results.js';
import { isKickoffEntry } from './transcript-filter.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { TurnGeneration, TurnLifecycle } from './turn-lifecycle.js';
import type { TurnOptions } from './turn-options.js';
import type { WebhookDispatcher } from './webhooks.js';

interface TurnExecutionDeps {
  db: HostDatabase;
  bus: EventBus;
  router: ModelRouter;
  push?: PushDispatcher;
  turns: TurnLifecycle;
  pendingWorkLedger: PendingWorkLedger;
  onboardingInFlight: Set<string>;
  groupTurns: GroupTurns;
  results: ToolResultPublisher;
  lastObservedContext: ContextObservations['lastObservedContext'];
  compactor: AutoCompactionController;
  memoryExtractor: MemoryExtractionController;
  idleCompaction?: IdleCompactionScheduler;
  summaries: SummaryStreams;
  runBotLoop: (conversation: AgentRecord, speaker: AgentRecord, userId: string, requestId: string,
    turn: TurnGeneration, isGroup: boolean, regeneratedFromEntryId?: string, turnOpts?: TurnOptions) => Promise<Usage>;
  isAgentAlive: (agentId: string) => boolean;
  isAgentGoneForeignKeyError: (err: unknown) => boolean;
  syncActiveProgress: (agentId: string) => AgentRecord | null;
  emitWebhookEvent: WebhookDispatcher['emitWebhookEvent'];
  inspectContext: (agentId: string) => { usedTokens: number };
  isDemoLlmMode: () => boolean;
  buildWarmCompactionPrefix: ChatHistory['buildWarmCompactionPrefix'];
  invalidateSentPrefixState: (agentId: string) => void;
}

/** Own the durable turn markers, settlement, unread state and notifications for one generation. */
export async function runTurn(
  deps: TurnExecutionDeps,
  turn: TurnGeneration,
  agentId: string,
  userId: string,
  promptText: string,
  regeneratedFromEntryId?: string,
  turnOpts?: TurnOptions,
): Promise<void> {
  if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown) {
    if (turnOpts?.isOnboarding) deps.onboardingInFlight.delete(agentId);
    if (turnOpts?.pendingWorkKey) {
      deps.pendingWorkLedger.endTurn(turnOpts.pendingWorkKey, {
        interrupted: true,
        reason: 'host-stop-queued',
      });
    }
    return;
  }
  if (turnOpts?.isOnboarding) {
    if (!deps.onboardingInFlight.has(agentId)) return;
    if (deps.db.hasVisibleConversationEntries(agentId)) {
      deps.onboardingInFlight.delete(agentId);
      return;
    }
  }
  const agent = deps.db.getAgentRecord(agentId);
  if (!agent) {
    if (turnOpts?.isOnboarding) deps.onboardingInFlight.delete(agentId);
    if (turnOpts?.pendingWorkKey) {
      deps.pendingWorkLedger.endTurn(turnOpts.pendingWorkKey, { interrupted: false });
    }
    return;
  }

  const turnId = turn.id;
  deps.idleCompaction?.abortAgent(agentId);
  const requestId = (turnOpts?.pendingWorkKey && deps.pendingWorkLedger.requestIdFor(turnOpts.pendingWorkKey))
    || `req-${uuid().slice(0, 12)}`;
  const turnStart = Date.now();
  const pendingWorkKey = turnOpts?.isOnboarding
    ? undefined
    : turnOpts?.pendingWorkKey ??
      deps.pendingWorkLedger.beginTurn(agentId, turnId, promptText, turnStart, {
        requestId, userId,
        role: turnOpts?.role === 'automation' ? 'automation' : 'parent',
        resumeAttempts: turnOpts?.resumeAttempts ?? 0,
      });
  const effectiveTurnOpts = pendingWorkKey ? { ...turnOpts, pendingWorkKey } : turnOpts;

  const viewedAtTurnStart = agent.lastViewedAtMs ?? 0;
  const startedEntry = deps.db.appendTranscriptEntry(agentId, {
    kind: 'turn-started',
    id: `ts-${turnId}`,
    turnId,
    requestId,
    steeredEntryIds: [],
    ...(turnOpts?.targetUserSeq ? { targetUserSeq: turnOpts.targetUserSeq } : {}),
    ...(turnOpts?.role === 'automation' || turnOpts?.proactiveTurn ? { proactive: true } : {}),
    timestampMs: turnStart,
  });
  const turnStartSeq = typeof startedEntry.seq === 'number' ? startedEntry.seq : 0;
  const turnOutcome: NonNullable<TurnOptions['turnOutcome']> = { allToolsReadOnly: false };
  const turnRunOpts: TurnOptions = {
    ...effectiveTurnOpts,
    ...(turnStartSeq > 0 ? { turnStartSeq } : {}),
    turnOutcome,
  };
  deps.bus.publish(
    'transcript',
    { type: 'appended', agentId, entry: startedEntry },
    { ownerUserId: agent.ownerUserId, agentId },
  );

  const runningRec = deps.db.updateAgentFields(agentId, {
    isRunning: true,
    ...(turnOpts?.hiddenPrompt ? { updatedAtMs: agent.updatedAtMs } : {}),
  });
  const syncedRunning = deps.syncActiveProgress(agentId) ?? runningRec;
  if (syncedRunning) {
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: agentId, agent: deps.db.toAgentSummary(syncedRunning, false) },
      { ownerUserId: agent.ownerUserId, agentId },
    );
  }

  let status: 'completed' | 'interrupted' | 'error' = 'completed';
  let errorMsg: string | undefined;
  let totalUsage: Usage = { input: 0, output: 0 };

  try {
    if (agent.isGroup) {
      totalUsage = await deps.groupTurns.runGroupSpeakers(agent, userId, promptText, requestId, turn, regeneratedFromEntryId, turnRunOpts);
    } else {
      totalUsage = await deps.runBotLoop(agent, agent, userId, requestId, turn, false, regeneratedFromEntryId, turnRunOpts);
    }
    if (turn.signal.aborted) status = 'interrupted';
  } catch (err) {
    if (turn.signal.aborted) {
      status = 'interrupted';
    } else {
      status = 'error';
      const rawErr = err instanceof Error ? err.message : String(err);
      errorMsg = formatUserFacingTurnError(err, promptText);
      if (errorMsg !== rawErr.replace(/^Error:\s*/i, '').trim()) {
        console.warn(`[rokbot-host] turn failed for ${agentId} (turn=${turnId}): ${rawErr}`);
      }
      if (turnOpts?.isOnboarding) {
        console.warn(`[rokbot-host] onboarding kickstart failed for ${agentId}: ${errorMsg}`);
      } else {
        // Turn error is rendered from the turn-ended(status: 'error') entry across all clients;
        // avoid appending a duplicate err-* send-message bubble.
        if (deps.isAgentAlive(agentId)) {
          try {
            const errAct = deps.db.createActivityItem({
              userId: agent.ownerUserId,
              agentId,
              kind: 'run-error',
              title: `${agent.name} encountered an error`,
              body: errorMsg.slice(0, 500),
              payload: { turnId, requestId },
            });
            deps.bus.publish(
              'activity-inbox',
              { action: 'created', itemId: errAct.id, agentId },
              { ownerUserId: agent.ownerUserId, agentId },
            );
          } catch (activityErr) {
            if (!deps.isAgentGoneForeignKeyError(activityErr) || deps.isAgentAlive(agentId)) {
              console.error(
                `[rokbot-host] failed to record activity item for ${agentId}:`,
                activityErr instanceof Error ? activityErr.message : activityErr,
              );
            }
          }
        }
      }
    }
  } finally {
    if (turnOpts?.isOnboarding) {
      deps.onboardingInFlight.delete(agentId);
    }
    if (pendingWorkKey) {
      deps.pendingWorkLedger.endTurn(pendingWorkKey, {
        interrupted: deps.pendingWorkLedger.shuttingDown,
      });
    }
    turn.beginSettling();
  }

  try {

  if (!deps.isAgentAlive(agentId)) return;
  // A fresh conversation or rollback can have removed the entire interrupted turn.
  if (turn.signal.aborted && !deps.results.hasActiveEntry(agentId, `ts-${turnId}`)) return;

  const latestVisibleBotTs = deps.db.getLatestVisibleBotEntryTimestampMsAfterSeq(agentId, turnStartSeq);
  const latestTurnReply = deps.db.getLatestVisibleBotReplyAfterSeq(agentId, turnStartSeq);
  const isSilentAutomation =
    turnOpts?.role === 'automation' &&
    Boolean(turnOpts?.hiddenPrompt) &&
    !turnOpts?.requireVisibleReply &&
    !agent.isGroup;
  let shouldExcludeSilentAutomation = false;
  if (
    isSilentAutomation &&
    status === 'completed' &&
    turnOutcome.allToolsReadOnly === true &&
    deps.db.db?.open
  ) {
    const turnRows = deps.db.db
      .prepare(
        `SELECT id, kind, request_id, payload_json FROM transcript_entries
         WHERE agent_id = ? AND seq > ? AND branched = 0`,
      )
      .all(agentId, turnStartSeq) as Array<{
        id: string;
        kind: string;
        request_id: string | null;
        payload_json: string;
      }>;
    const automationRunId = turnOpts?.automationRun?.runId;
    const turnEntryIds = new Set<string>();
    let hasDisqualifyingEntry = false;
    for (const row of turnRows) {
      const belongsToTurn =
        row.request_id === requestId ||
        (Boolean(automationRunId) && row.payload_json.includes(automationRunId!));
      if (belongsToTurn) turnEntryIds.add(row.id);
      if (
        row.kind === 'render-card' ||
        row.kind === 'voice-call' ||
        row.kind === 'voice-call-receipt' ||
        row.kind === 'approval' ||
        row.kind === 'form' ||
        row.kind === 'agent-message'
      ) {
        if (belongsToTurn || !row.request_id) {
          hasDisqualifyingEntry = true;
          break;
        }
      } else if (row.kind === 'send-message' && !row.id.startsWith('kickoff-')) {
        if (belongsToTurn || !row.request_id) {
          hasDisqualifyingEntry = true;
          break;
        }
      } else if (belongsToTurn && (row.kind === 'message' || row.kind === 'user-attachment')) {
        hasDisqualifyingEntry = true;
        break;
      } else {
        const parsed = safeJsonParse<TolerantTranscriptEntry | null>(row.payload_json, null);
        if (parsed && isVisibleBotChatEntry(parsed) && !isKickoffEntry(parsed)) {
          hasDisqualifyingEntry = true;
          break;
        }
      }
    }
    if (!hasDisqualifyingEntry && turnEntryIds.size > 0) {
      const pendingApprovals = deps.db.db
        .prepare(`SELECT entry_id FROM approvals WHERE agent_id = ? AND status = 'pending'`)
        .all(agentId) as Array<{ entry_id: string }>;
      if (pendingApprovals.some((p) => turnEntryIds.has(p.entry_id))) {
        hasDisqualifyingEntry = true;
      }
    }
    if (!hasDisqualifyingEntry && automationRunId) {
      const runApproval = deps.db.db
        .prepare(`SELECT id FROM approvals WHERE agent_id = ? AND status = 'pending' AND entry_id = ? LIMIT 1`)
        .get(agentId, automationRunId);
      if (runApproval) hasDisqualifyingEntry = true;
    }
    shouldExcludeSilentAutomation = !hasDisqualifyingEntry;
  }
  settlePendingDeferredToolCommit(
    turnOutcome,
    shouldExcludeSilentAutomation || (isSilentAutomation && status !== 'completed'),
  );

  const endMs = Date.now();
  let endedEntry: TolerantTranscriptEntry;
  try {
    endedEntry = deps.db.appendTranscriptEntry(agentId, {
      kind: 'turn-ended',
      id: `te-${turnId}`,
      turnId,
      requestId,
      status,
      ...(shouldExcludeSilentAutomation ? { contextExcluded: true } : {}),
      steeredEntryIds: [...turn.steeredEntryIds],
      ...(turnOpts?.targetUserSeq ? { targetUserSeq: turnOpts.targetUserSeq } : {}),
      ...(turnOutcome.sendToUserReason ? { reportReason: turnOutcome.sendToUserReason } : {}),
      ...(errorMsg ? { error: errorMsg } : {}),
      durationMs: endMs - turnStart,
      usage: {
        input: totalUsage.input,
        output: totalUsage.output,
        ...(totalUsage.cacheRead ? { cached: totalUsage.cacheRead } : {}),
        ...(totalUsage.reasoning ? { reasoning: totalUsage.reasoning } : {}),
        total: totalUsage.input + totalUsage.output,
      },
      timestampMs: endMs,
    } as TolerantTranscriptEntry);
  } catch (endErr) {
    if (deps.isAgentGoneForeignKeyError(endErr) && !deps.db.getAgentRecord(agentId)) {
      return;
    }
    throw endErr;
  }
  deps.bus.publish(
    'transcript',
    { type: 'appended', agentId, entry: endedEntry },
    { ownerUserId: agent.ownerUserId, agentId },
  );

  if (turnOpts?.hiddenPrompt && turnOutcome.sendToUserReason && turnOpts.sourceActivityIds?.length && deps.db.db.open) {
    const reason = turnOutcome.sendToUserReason;
    for (const itemId of turnOpts.sourceActivityIds) {
      if (!itemId) continue;
      if (deps.db.updateActivityPayload(agent.ownerUserId, itemId, { reason })) {
        deps.bus.publish(
          'activity-inbox',
          {
            action: 'updated',
            itemId,
            agentId,
            reason,
            ...(reason === 'failed' || reason === 'need_decision' ? { needsAttention: true } : {}),
          },
          { ownerUserId: agent.ownerUserId, agentId },
        );
      }
    }
  }

  const latest = deps.db.getAgentRecord(agentId);
  const activeForegroundView = Boolean(
    latest && latest.isActive && deps.bus.hasForegroundClient(latest.ownerUserId),
  );
  const hasVisibleError = status === 'error' && !turnOpts?.isOnboarding;
  const effectiveOutputTs = hasVisibleError
    ? Math.max(latestVisibleBotTs ?? 0, endMs)
    : (latestVisibleBotTs ?? 0);
  const userViewedAfterOutput = latest
    ? latest.lastViewedAtMs > effectiveOutputTs ||
      (latest.lastViewedAtMs === effectiveOutputTs && latest.lastViewedAtMs > viewedAtTurnStart)
    : true;
  const shouldUnread = Boolean(
    latest && effectiveOutputTs > 0 && !userViewedAfterOutput && !activeForegroundView,
  );
  const shouldAdvanceViewedForSilentRead = Boolean(
    latest && !shouldUnread && !latest.hasUnread && latest.unreadCount === 0,
  );
  const finalRec = deps.db.updateAgentFields(agentId, {
    isRunning: deps.turns.queued(agentId) > 0,
    isComposingMessage: false,
    ...(effectiveOutputTs > 0
      ? { lastActivityAtMs: endMs }
      : latest
        ? { updatedAtMs: latest.updatedAtMs }
        : {}),
    ...(shouldUnread ? { hasUnread: true, unreadCount: (latest?.unreadCount ?? 0) + 1 } : {}),
    ...(shouldAdvanceViewedForSilentRead ? { lastViewedAtMs: Math.max(latest!.lastViewedAtMs ?? 0, endMs) } : {}),
  }, status === 'error' ? 'failed' : status === 'completed' ? 'completed' : 'interrupted');
  const syncedFinal = deps.syncActiveProgress(agentId) ?? finalRec;

  if (syncedFinal) {
    const summary = deps.db.toAgentSummary(syncedFinal, false);
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: agentId, agent: summary },
      { ownerUserId: syncedFinal.ownerUserId, agentId },
    );

    if (status === 'completed' && (latestVisibleBotTs !== null || !turnOpts?.hiddenPrompt)) {
      deps.emitWebhookEvent(agentId, 'reply.completed', {
        agentId,
        turnId,
        requestId,
        status,
        preview: latestTurnReply?.preview ?? '',
        durationMs: endMs - turnStart,
        usage: totalUsage,
        timestampMs: endMs,
      });
    }

    const hostNotifSettings = deps.db.getHostSettings(syncedFinal.ownerUserId) as {
      notifications?: { isEnabled?: boolean; frequency?: string };
    };
    const globalNotifsEnabled = hostNotifSettings?.notifications?.isEnabled !== false;
    const userNotifPrefs = deps.db.getJsonScope<{ frequency?: string }>(
      `notif_settings:${syncedFinal.ownerUserId}`,
      {},
    );
    const replyFreq = userNotifPrefs.frequency ?? hostNotifSettings?.notifications?.frequency ?? 'every-reply';
    const replyPreview = latestTurnReply?.preview ?? '';
    const isAutomationTurn = turnOpts?.role === 'automation';
    const hasBackgroundSubscriber = deps.bus.hasBackgroundNotificationClient(syncedFinal.ownerUserId);
    const deliverToBackgroundOnly =
      !isAutomationTurn && activeForegroundView && !userViewedAfterOutput && hasBackgroundSubscriber;
    const allowReplyNotif =
      globalNotifsEnabled &&
      syncedFinal.notifyOnUpdatesEnabled &&
      replyFreq !== 'action-needed' &&
      (isAutomationTurn || (!userViewedAfterOutput && (!activeForegroundView || hasBackgroundSubscriber))) &&
      status === 'completed' &&
      latestTurnReply !== null &&
      replyPreview.length > 0;

    if (allowReplyNotif) {
      const notifId = uuid();
      const createdAt = new Date(endMs).toISOString();
      const deepLink = `rokbot-local://agent/${agentId}`;
      deps.db.db
        .prepare(
          `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
           VALUES (?, ?, ?, 'reply', ?, ?, ?, ?, ?)`,
        )
        .run(notifId, syncedFinal.ownerUserId, agentId, syncedFinal.name, replyPreview, deepLink, createdAt, endMs);

      const notifPayload = {
        id: notifId,
        type: 'reply',
        kind: 'agent-done',
        messageId: `done:${agentId}:${summary.lastActivityAt ?? endMs}`,
        agentId,
        title: syncedFinal.name,
        body: replyPreview,
        createdAt,
        deepLink,
      };
      if (deliverToBackgroundOnly) {
        deps.bus.publishNotification(syncedFinal.ownerUserId, notifPayload, { backgroundOnly: true });
      } else {
        deps.bus.publishNotification(syncedFinal.ownerUserId, notifPayload);
      }

      const pushPayload = {
        title: syncedFinal.name,
        body: replyPreview,
        agentId,
        deepLink,
        notificationId: notifId,
        type: 'reply',
        priority: 'normal' as const,
      };
      void (deliverToBackgroundOnly
        ? deps.push?.dispatchToUserDevices(syncedFinal.ownerUserId, pushPayload, { skipForegroundDevices: true })
        : deps.push?.dispatchToUserDevices(syncedFinal.ownerUserId, pushPayload)
      )?.catch(() => {});
    }
  }

  if (status === 'completed' && totalUsage.input > 0 && !turn.signal.aborted) {
    if (!deps.isAgentAlive(agentId) || deps.pendingWorkLedger.shuttingDown) return;
    const summaryThreshold = autoCompactionThreshold(
      deps.router.resolveCandidates(agentId)[0],
      deps.router.getCompactionDefaults?.(),
    );
    const observed = deps.lastObservedContext.get(agentId);
    // A scenario route or actual fallback can have stricter policy than the default chat route.
    if (summaryThreshold <= 0 || observed?.summaryThresholdTokens === 0) return;
    const latestInputTokens = observed?.inputTokens || deps.inspectContext(agentId).usedTokens;
    if (!deps.compactor.shouldCompact(agentId, latestInputTokens, summaryThreshold)) return;
    deps.idleCompaction?.abortAgent(agentId);
    const demoMode = deps.isDemoLlmMode();
    const [, cmpSettled] = await Promise.allSettled([
      deps.memoryExtractor.flushBeforeCompaction(agentId, { signal: turn.signal }),
      deps.compactor.compactIfNeededAsync({
        agentId,
        ownerUserId: agent.ownerUserId,
        estimatedTokens: latestInputTokens,
        summaryThresholdTokens: summaryThreshold,
        useLlm: !demoMode,
        signal: turn.signal,
        warmPrefix: demoMode ? undefined : () => deps.buildWarmCompactionPrefix(agentId),
        streamSummaryFn: (p) => deps.summaries.streamSummaryText({ ...p, ownerUserId: agent.ownerUserId }),
      }),
    ]);
    if (cmpSettled.status === 'fulfilled' && cmpSettled.value.compacted) {
      deps.lastObservedContext.delete(agentId);
      deps.invalidateSentPrefixState(agentId);
    }
  }
  } finally {
    turn.finish();
  }
}
