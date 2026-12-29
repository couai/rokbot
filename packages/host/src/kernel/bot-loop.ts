import type { AgentRecord } from '../storage/db.js';
import type { ChatHistory } from './chat-history.js';
import { contextReminder, isContextReminder, stablePrefixMessageDigest } from './context-planner.js';
import { classifyTurnDispatchLane } from './engine/index.js';
import type { Usage } from './providers/types.js';
import { formatReplyToContext } from './reply-context.js';
import type { TurnAttachments } from './turn-attachments.js';
import { finishBotTurn } from './turn-completion.js';
import { applyDispatchHint } from './turn-dispatch-hint.js';
import type { TurnGeneration } from './turn-lifecycle.js';
import type { TurnOptions } from './turn-options.js';
import { runTurnSteps } from './turn-steps.js';
import type { WorkerDelegation } from './worker-delegation.js';

type BotLoopDeps = Parameters<typeof runTurnSteps>[0] & Parameters<typeof finishBotTurn>[0] & {
  syncTurnAttachmentsToBox: TurnAttachments['syncTurnAttachmentsToBox'];
  buildChatHistory: ChatHistory['buildChatHistory'];
  isDualBrainFrontdeskEnabled: (userId: string, agentId: string) => boolean;
  getRecentStickyWorker: WorkerDelegation['getRecentStickyWorker'];
};

/** Build one speaker's history and pin the route before entering the model/tool loop. */
export async function runBotLoop(
  deps: BotLoopDeps,
  conversation: AgentRecord,
  speaker: AgentRecord,
  userId: string,
  requestId: string,
  turn: TurnGeneration,
  isGroup: boolean,
  regeneratedFromEntryId?: string,
  turnOpts?: TurnOptions,
): Promise<Usage> {
  const { signal } = turn;
  turn.assertLive();
  const convId = conversation.id;
  const rawTail = deps.db.getTranscriptTail(convId, undefined, 20).entries;
  const syncedAttachments = await deps.syncTurnAttachmentsToBox(convId, rawTail);
  turn.assertLive();
  const scenario = turnOpts?.role === 'automation' ? ('automation' as const) : undefined;
  const shareParentPrefixForAutomation =
    turnOpts?.role === 'automation' &&
    deps.history.canAutomationShareParentPrefix(convId, speaker, {
      userId,
      isOnboarding: turnOpts?.isOnboarding,
    });
  const proactiveTurn = Boolean(
    turnOpts?.proactiveTurn || turnOpts?.role === 'automation' || turnOpts?.isOnboarding,
  );
  let externalMemorySection: string | null = null;
  if (!turnOpts?.hiddenPrompt && turnOpts?.role !== 'automation') {
    const latestUser = [...rawTail].reverse().find((e) => e.kind === 'message' && (e as { role?: string }).role === 'user') as
      | { content?: unknown; replyTo?: unknown }
      | undefined;
    const baseQuery = typeof latestUser?.content === 'string' ? latestUser.content.trim() : '';
    const replyNote =
      typeof latestUser?.replyTo === 'string' && latestUser.replyTo.trim()
        ? formatReplyToContext(deps.db, convId, latestUser.replyTo.trim())
        : '';
    const prefetchQuery = [baseQuery, replyNote].filter(Boolean).join('\n');
    if (prefetchQuery) {
      const userRole = deps.db.getUserById(userId)?.role ?? 'member';
      externalMemorySection = await deps.memoryManager
        .prefetchForTurn({
          agentId: speaker.id,
          userId,
          query: prefetchQuery,
          caller: { userId, role: userRole },
        })
        .catch(() => null);
    }
  }
  turn.assertLive();
  const messages = deps.buildChatHistory(convId, speaker, {
    userId,
    role: turnOpts?.role,
    scenario,
    syncedAttachments,
    injectedUserPrompt: turnOpts?.hiddenPrompt,
    deferImageReads: true,
    includeUserTimestamps: true,
    pinSystemBaseline: true,
    isOnboarding: turnOpts?.isOnboarding,
    proactiveTurn,
    externalMemorySection,
  });
  const lastMsg = messages[messages.length - 1];
  if (turnOpts?.contextNotice && turnOpts.hiddenPrompt?.trim() && lastMsg?.role === 'user') {
    contextReminder(lastMsg);
  }
  const ephemeralTailHash =
    shareParentPrefixForAutomation &&
    Boolean(turnOpts?.hiddenPrompt?.trim()) &&
    !turnOpts?.contextNotice &&
    lastMsg?.role === 'user'
      ? stablePrefixMessageDigest(lastMsg)
      : undefined;
  const hasNonSystem = messages.some((m) => m.role !== 'system');
  if (lastMsg && (lastMsg.role === 'assistant' || lastMsg.role === 'tool' || !hasNonSystem)) {
    messages.push(contextReminder({
      role: 'user',
      content: '[System: Continue the conversation based on the latest completed action and respond to the user if needed.]',
    }));
  }
  const isHiddenTurn = Boolean(turnOpts?.hiddenPrompt);
  const isSilenceAllowedTurn =
    isHiddenTurn || isGroup || Boolean(turnOpts?.isOnboarding) || turnOpts?.role === 'automation';
  const author = isGroup ? { id: speaker.id, name: speaker.name, kind: 'agent' as const } : undefined;
  // Pin the main conversation thread's effective route at turn start (KV cache + persona stability).
  // Adaptive difficulty routing runs strictly when launching delegated/background worker sub-threads.
  let lastUserPromptText = turnOpts?.hiddenPrompt ?? '';
  for (let mi = messages.length - 1; mi >= 0; mi--) {
    const msg = messages[mi];
    if (
      msg &&
      msg.role === 'user' &&
      typeof msg.content === 'string' &&
      msg.content.trim() &&
      !isContextReminder(msg)
    ) {
      lastUserPromptText = msg.content;
      break;
    }
  }
  const routeSnapshot = deps.router.snapshotRoute(speaker.id, scenario);
  const dualBrainEnabled =
    deps.isDualBrainFrontdeskEnabled(userId, convId) &&
    !isGroup &&
    !turnOpts?.isOnboarding &&
    turnOpts?.role !== 'automation';
  if (dualBrainEnabled && !isHiddenTurn) {
    const sticky = deps.getRecentStickyWorker(convId);
    const laneGate =
      !deps.isDemoLlmMode() && deps.db.getModelConfigRow().config.scenarioRoutes?.decisionGate?.profileId
        ? await deps.router.resolveDecisionProvider({ scenario: 'decisionGate' }).catch(() => null)
        : null;
    const laneCls = await classifyTurnDispatchLane({
      promptText: lastUserPromptText,
      hasRecentStickyWorker: Boolean(sticky),
      recentWorkerSummary: sticky?.summary,
      decisionProvider: laneGate?.provider ?? null,
      timeoutMs: 450,
      signal,
    });
    turn.assertLive();
    applyDispatchHint(deps.db, convId, messages, laneCls.lane, sticky);
  }

  const { loopBrokeEarly, sentState, agg } = await runTurnSteps(deps, {
    conversation, speaker, userId, requestId, isGroup, author, regeneratedFromEntryId, turn, turnOpts,
    messages, scenario, prefixCacheScenario: shareParentPrefixForAutomation ? undefined : scenario,
    shareParentPrefixForAutomation,
    ephemeralTailHash,
    routeSnapshot, dualBrainEnabled, lastUserPromptText, isHiddenTurn, isSilenceAllowedTurn,
  });

  finishBotTurn(deps, {
    conversation, userId, signal, loopBrokeEarly, isHiddenTurn, isCron: turnOpts?.role === 'automation',
    lastUserPromptText, messages: sentState?.messages ?? messages, agg,
  });

  return agg;
}
