import type { AgentRecord } from '../storage/db.js';
import type { ChatHistory } from './chat-history.js';
import { contextReminder, isContextReminder, stablePrefixMessageDigest } from './context-planner.js';
import { formatSemanticToolStep } from './engine/index.js';
import type { ChatMessage, Usage } from './providers/types.js';
import { formatReplyToContext } from './reply-context.js';
import type { TurnAttachments } from './turn-attachments.js';
import { finishBotTurn } from './turn-completion.js';
import type { TurnGeneration } from './turn-lifecycle.js';
import type { TurnOptions } from './turn-options.js';
import { runTurnSteps } from './turn-steps.js';

type BotLoopDeps = Parameters<typeof runTurnSteps>[0] & Parameters<typeof finishBotTurn>[0] & {
  syncTurnAttachmentsToBox: TurnAttachments['syncTurnAttachmentsToBox'];
  buildChatHistory: ChatHistory['buildChatHistory'];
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
  const userFenceSeq =
    typeof turnOpts?.targetUserSeq === 'number' && turnOpts.targetUserSeq > 0
      ? turnOpts.targetUserSeq
      : turnOpts?.turnStartSeq;
  const rawTailAll = deps.db.getCurrentTopicTail(convId, 20);
  const rawTail =
    typeof userFenceSeq === 'number' && userFenceSeq > 0
      ? rawTailAll.filter((e) => typeof e.seq !== 'number' || e.seq <= userFenceSeq)
      : rawTailAll;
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
    automationRun: turnOpts?.automationRun,
    scenario,
    syncedAttachments,
    injectedUserPrompt: turnOpts?.hiddenPrompt,
    deferImageReads: true,
    includeUserTimestamps: true,
    pinSystemBaseline: true,
    isOnboarding: turnOpts?.isOnboarding,
    proactiveTurn,
    externalMemorySection,
    ...(typeof userFenceSeq === 'number' && userFenceSeq > 0 ? { maxUserSeq: userFenceSeq } : {}),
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
  const requireVisibleReply = Boolean(turnOpts?.requireVisibleReply);
  const isSilenceAllowedTurn =
    !requireVisibleReply &&
    (isHiddenTurn || isGroup || Boolean(turnOpts?.isOnboarding) || turnOpts?.role === 'automation');
  if (!isGroup && !isHiddenTurn && !turnOpts?.isOnboarding && turnOpts?.role !== 'automation') {
    const liveWorkers = deps.db.getLiveWorkersForAgent?.(convId) ?? [];
    const liveJobs = (deps.db.getLiveBackgroundJobsForAgent?.(convId) ?? []).filter((j) => j.status === 'running');
    if (liveWorkers.length > 0 || liveJobs.length > 0) {
      const now = Date.now();
      const lines: string[] = [
        '<system-reminder>',
        'Active background work is currently running for this conversation:',
      ];
      for (const w of liveWorkers.slice(0, 8)) {
        const sec = Math.max(1, Math.round(w.elapsedMs / 1000));
        const stepInfo = w.toolCallCount > 0 ? `, step ${w.toolCallCount}` : '';
        const actInfo = w.lastActivity ? `, activity: ${w.lastActivity}` : '';
        lines.push(`- Worker \`${w.workId}\`: "${w.title}" (${sec}s elapsed${stepInfo}${actInfo})`);
      }
      for (const j of liveJobs.slice(0, 8)) {
        const sec = Math.max(1, Math.round((now - j.startedAtMs) / 1000));
        const label = formatSemanticToolStep('box_exec', j.command, 'en');
        lines.push(`- Background shell job \`${j.jobId}\`: ${label} (${sec}s elapsed)`);
      }
      lines.push(
        '',
        'Guidelines:',
        '- Do NOT duplicate or redo work already running in the background unless explicitly asked.',
        '- If the user asks about progress or why an earlier request has not replied yet, answer naturally in first person from the live status above (never expose internal IDs, raw tool names, or worker jargon like "子任务"/"worker").',
        '- To modify or add instructions to a running task, call `MessageWorker` (or `CancelWorker` / `StopBackgroundJob` to stop it).',
        '- If the user asks an unrelated question or new task, handle it directly right now; background work continues independently and wakes you automatically when done.',
        '</system-reminder>',
      );
      const bgReminder: ChatMessage = contextReminder({ role: 'user', content: lines.join('\n') });
      let lastUserIdx = -1;
      for (let mi = messages.length - 1; mi >= 0; mi--) {
        const m = messages[mi]!;
        if (m.role === 'user' && !isContextReminder(m)) {
          lastUserIdx = mi;
          break;
        }
      }
      if (lastUserIdx >= 0) {
        messages.splice(lastUserIdx, 0, bgReminder);
      } else {
        messages.push(bgReminder);
      }
    }
  }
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
  if (requireVisibleReply && turnOpts?.targetUserEntryId) {
    const targetRef = turnOpts.targetUserEntryId.trim();
    const replyReminder = contextReminder({
      role: 'user',
      content: `<system_reminder>This turn MUST deliver a clear visible answer to the user's earlier message (entryId: ${targetRef}). If newer messages arrived in between, use SendToUser(replyTo: "${targetRef}") or quote the message with \`> excerpt\` so it is clear which message you are replying to. NEVER output NO_REPLY or end silently.</system_reminder>`,
    });
    messages.push(replyReminder);
  }
  const routeSnapshot = deps.router.snapshotRoute(speaker.id, scenario);

  const { loopBrokeEarly, sentState, agg, allToolsReadOnly, sendToUserReason } = await runTurnSteps(deps, {
    conversation, speaker, userId, requestId, isGroup, author, regeneratedFromEntryId, turn, turnOpts,
    messages, scenario, prefixCacheScenario: shareParentPrefixForAutomation ? undefined : scenario,
    shareParentPrefixForAutomation,
    ephemeralTailHash,
    routeSnapshot, lastUserPromptText, isHiddenTurn, isSilenceAllowedTurn,
  });
  if (turnOpts?.turnOutcome) {
    turnOpts.turnOutcome.allToolsReadOnly = allToolsReadOnly;
    if (sendToUserReason) turnOpts.turnOutcome.sendToUserReason = sendToUserReason;
  }

  finishBotTurn(deps, {
    conversation, userId, signal, loopBrokeEarly, isHiddenTurn, isCron: turnOpts?.role === 'automation',
    lastUserPromptText, messages: sentState?.messages ?? messages, agg,
  });

  return agg;
}
