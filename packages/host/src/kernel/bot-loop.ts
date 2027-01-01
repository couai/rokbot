import type { AgentRecord } from '../storage/db.js';
import { loadActiveTranscriptWindow, type ChatHistory } from './chat-history.js';
import { contextReminder, isContextReminder, stablePrefixMessageDigest } from './context-planner.js';
import {
  formatSemanticToolStep, memoryCapabilityFor, resolveTurnMemoryContextKind,
} from './engine/index.js';
import type { ChatMessage, Usage } from './providers/types.js';
import { formatReplyToContext } from './reply-context.js';
import type { TurnAttachments } from './turn-attachments.js';
import { finishBotTurn } from './turn-completion.js';
import { resolveCatchUpReplyTarget } from './turn-kickoff.js';
import type { TurnGeneration } from './turn-lifecycle.js';
import type { TurnOptions } from './turn-options.js';
import { runTurnSteps } from './turn-steps.js';

const DEFAULT_PREFETCH_MEMORY_GRACE_MS = 150;
const PREFETCH_MEMORY_GRACE_HEADROOM_MS = 100;

export function resolvePrefetchMemoryGraceMs(
  db: Pick<BotLoopDeps['db'], 'getMemoryConfigPublic' | 'getAgentMemoryPolicy'>,
  agentId: string,
): number {
  const ext = db.getMemoryConfigPublic?.()?.externalProvider;
  if (!ext || ext.provider === 'none' || !ext.prefetchEnabled) {
    return DEFAULT_PREFETCH_MEMORY_GRACE_MS;
  }
  const policy = db.getAgentMemoryPolicy?.(agentId);
  if (policy && !policy.externalProviderEnabled) {
    return DEFAULT_PREFETCH_MEMORY_GRACE_MS;
  }
  const configured =
    Number.isFinite(ext.prefetchTimeoutMs) && ext.prefetchTimeoutMs > 0
      ? ext.prefetchTimeoutMs
      : 1200;
  return Math.max(200, Math.min(5000, configured)) + PREFETCH_MEMORY_GRACE_HEADROOM_MS;
}

export const MIN_PREFETCH_MEMORY_QUERY_CHARS = 3;

export function resolveTurnPrefetchQuery(params: {
  tailEntries: ReadonlyArray<{ kind?: string; role?: unknown; content?: unknown; replyTo?: unknown; seq?: number }>;
  formatReplyTo?: (replyToId: string) => string;
  loadExtendedTail?: () => ReadonlyArray<{ kind?: string; role?: unknown; content?: unknown; seq?: number }>;
}): { query: string; skippedTooShort: boolean; usedFallback: boolean } {
  const findUserMessagesReversed = (
    entries: ReadonlyArray<{ kind?: string; role?: unknown; content?: unknown; replyTo?: unknown }>,
  ) => {
    const out: Array<{ content: string; replyTo: string }> = [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.kind !== 'message' || e.role !== 'user') continue;
      const content = typeof e.content === 'string' ? e.content.trim() : '';
      const replyTo = typeof e.replyTo === 'string' ? e.replyTo.trim() : '';
      out.push({ content, replyTo });
    }
    return out;
  };

  const userMsgs = findUserMessagesReversed(params.tailEntries);
  const latest = userMsgs[0];
  if (!latest) {
    return { query: '', skippedTooShort: true, usedFallback: false };
  }
  const baseQuery = latest.content;
  const replyNote = latest.replyTo && params.formatReplyTo ? params.formatReplyTo(latest.replyTo).trim() : '';
  const directQuery = [baseQuery, replyNote].filter(Boolean).join('\n');
  if (directQuery.length >= MIN_PREFETCH_MEMORY_QUERY_CHARS) {
    return { query: directQuery, skippedTooShort: false, usedFallback: false };
  }

  const fallbackInTail = userMsgs.slice(1).find((m) => m.content.length >= MIN_PREFETCH_MEMORY_QUERY_CHARS)?.content;
  if (fallbackInTail) {
    return { query: fallbackInTail, skippedTooShort: false, usedFallback: true };
  }
  if (params.loadExtendedTail) {
    const extendedUsers = findUserMessagesReversed(params.loadExtendedTail());
    const fallbackExtended = extendedUsers.find((m) => m.content.length >= MIN_PREFETCH_MEMORY_QUERY_CHARS)?.content;
    if (fallbackExtended) {
      return { query: fallbackExtended, skippedTooShort: false, usedFallback: true };
    }
  }
  return { query: '', skippedTooShort: true, usedFallback: false };
}

type BotLoopDeps = Parameters<typeof runTurnSteps>[0] & Parameters<typeof finishBotTurn>[0] & {
  syncTurnAttachmentsToBox: TurnAttachments['syncTurnAttachmentsToBox'];
  prewarmTranscriptAttachments?: TurnAttachments['prewarmTranscriptAttachments'];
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
  const scenario = turnOpts?.role === 'automation' ? ('automation' as const) : undefined;
  const shareParentPrefixForAutomation =
    turnOpts?.role === 'automation' &&
    deps.history.canAutomationShareParentPrefix(convId, speaker, {
      userId,
      isOnboarding: turnOpts?.isOnboarding,
    });
  const effectiveScenario = shareParentPrefixForAutomation ? undefined : scenario;
  const rawTailAll = deps.db.getCurrentTopicTail(convId, 20);
  const rawTail =
    typeof userFenceSeq === 'number' && userFenceSeq > 0
      ? rawTailAll.filter((e) => typeof e.seq !== 'number' || e.seq <= userFenceSeq)
      : rawTailAll;
  const syncAttachmentsPromise = deps.syncTurnAttachmentsToBox(convId, rawTail);
  const normalizedMaxUserSeq =
    typeof userFenceSeq === 'number' && userFenceSeq > 0 ? userFenceSeq : undefined;
  const prefixCacheKeyForPrewarm = `${convId}:${speaker.id}:${effectiveScenario ?? 'chat'}`;
  const warmSentState = deps.getSentPrefixState(prefixCacheKeyForPrewarm);
  let preloadedTranscriptWindow:
    | {
        contextWindowTokens: number | undefined;
        maxUserSeq: number | undefined;
        window: ReturnType<typeof loadActiveTranscriptWindow>;
      }
    | undefined;
  const prewarmTranscriptPromise = deps.prewarmTranscriptAttachments
    ? (() => {
        const activeVisionCandidate = deps.router.resolveCandidates(speaker.id, effectiveScenario)[0];
        const contextWindowTokens = activeVisionCandidate?.contextWindowTokens;
        const loadedWindow = loadActiveTranscriptWindow(
          deps.db,
          convId,
          contextWindowTokens,
          { maxUserSeq: normalizedMaxUserSeq },
        );
        preloadedTranscriptWindow = {
          contextWindowTokens,
          maxUserSeq: normalizedMaxUserSeq,
          window: loadedWindow,
        };
        const latestCmpSeq = loadedWindow.latestCmp?.seq ?? 0;
        const prefixAlreadyWarm =
          Boolean(warmSentState && warmSentState.messages.length > 0) &&
          (warmSentState?.compactionSeq ?? 0) === latestCmpSeq &&
          !loadedWindow.windowStepped;
        let entriesToPrewarm = loadedWindow.entries;
        if (prefixAlreadyWarm) {
          let lastPriorTurnEndIdx = -1;
          for (let i = loadedWindow.entries.length - 1; i >= 0; i--) {
            const entry = loadedWindow.entries[i]!;
            if (
              entry.kind === 'send-message' ||
              entry.kind === 'tool-call' ||
              entry.kind === 'tool-result' ||
              entry.kind === 'thinking' ||
              entry.kind === 'model-text' ||
              (entry.kind === 'message' && (entry as { role?: string }).role === 'assistant')
            ) {
              lastPriorTurnEndIdx = i;
              break;
            }
          }
          if (lastPriorTurnEndIdx >= 0) {
            entriesToPrewarm = loadedWindow.entries.slice(lastPriorTurnEndIdx + 1);
          } else {
            const minTailSeq = rawTail.reduce<number | undefined>(
              (min, e) => (typeof e.seq === 'number' && (min === undefined || e.seq < min) ? e.seq : min),
              undefined,
            );
            entriesToPrewarm =
              minTailSeq !== undefined
                ? loadedWindow.entries.filter((e) => typeof e.seq !== 'number' || e.seq >= minTailSeq)
                : rawTail;
          }
        }
        return deps.prewarmTranscriptAttachments!(convId, entriesToPrewarm);
      })()
    : Promise.resolve();
  const prefetchStartedAtMs = Date.now();
  const isHiddenTurnForPrefetch = Boolean(turnOpts?.hiddenPrompt);
  const prefetchMemoryCap = memoryCapabilityFor(
    resolveTurnMemoryContextKind({
      isGroup,
      isHiddenTurn: isHiddenTurnForPrefetch,
      role: turnOpts?.role,
      automationRun: turnOpts?.automationRun,
    }),
  );
  const { query: prefetchQuery, skippedTooShort: prefetchSkippedShortQuery } =
    !prefetchMemoryCap.prefetch
      ? { query: '', skippedTooShort: false }
      : resolveTurnPrefetchQuery({
          tailEntries: rawTail,
          formatReplyTo: (replyToId) => formatReplyToContext(deps.db, convId, replyToId),
          loadExtendedTail: () => {
            const extAll = preloadedTranscriptWindow?.window.entries ?? deps.db.getCurrentTopicTail(convId, 80);
            return typeof userFenceSeq === 'number' && userFenceSeq > 0
              ? extAll.filter((e) => typeof e.seq !== 'number' || e.seq <= userFenceSeq)
              : extAll;
          },
        });
  const prefetchMemoryPromise = (async (): Promise<string | null> => {
    if (!prefetchQuery) return null;
    const userRole = deps.db.getUserById(userId)?.role ?? 'member';
    try {
      const result = await deps.memoryManager?.prefetchForTurn?.({
        agentId: speaker.id,
        userId,
        query: prefetchQuery,
        caller: { userId, role: userRole },
      });
      return result ?? null;
    } catch {
      return null;
    }
  })();
  let prefetchSettled = false;
  let prefetchValue: string | null = null;
  const trackedPrefetch = prefetchMemoryPromise.then(
    (val) => {
      prefetchSettled = true;
      prefetchValue = val;
      return val;
    },
    () => {
      prefetchSettled = true;
      prefetchValue = null;
      return null;
    },
  );
  const [syncedAttachments] = await Promise.all([
    syncAttachmentsPromise,
    prewarmTranscriptPromise,
  ]);
  let externalMemorySection: string | null;
  if (prefetchSettled) {
    externalMemorySection = prefetchValue;
  } else {
    const graceMs = resolvePrefetchMemoryGraceMs(deps.db, speaker.id);
    const remainingGraceMs = Math.max(0, graceMs - (Date.now() - prefetchStartedAtMs));
    let graceTimedOut = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    if (signal.aborted) {
      externalMemorySection = null;
    } else if (remainingGraceMs <= 0) {
      graceTimedOut = true;
      externalMemorySection = null;
    } else {
      externalMemorySection = await Promise.race([
        trackedPrefetch,
        new Promise<null>((resolve) => {
          graceTimer = setTimeout(() => {
            graceTimedOut = true;
            resolve(null);
          }, remainingGraceMs);
          graceTimer.unref?.();
          onAbort = () => resolve(null);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]).finally(() => {
        if (graceTimer) clearTimeout(graceTimer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
      });
    }
    if (graceTimedOut && !signal.aborted) {
      console.warn(
        `[rokbot-memory] bot-loop prefetch grace timeout after ${graceMs}ms (agentId=${speaker.id})`,
      );
    }
  }
  turn.assertLive();
  const proactiveTurn = Boolean(
    turnOpts?.proactiveTurn || turnOpts?.role === 'automation' || turnOpts?.isOnboarding,
  );
  const shareParentPrefixForProactiveOrOnboarding =
    proactiveTurn &&
    (turnOpts?.role === undefined || turnOpts?.role === 'parent');
  const shareParentPrefix = shareParentPrefixForAutomation || shareParentPrefixForProactiveOrOnboarding;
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
    assertLive: () => turn.assertLive(),
    ...(shareParentPrefixForAutomation ||
    (shareParentPrefix && Boolean(turnOpts?.hiddenPrompt)) ||
    prefetchSkippedShortQuery
      ? { preserveBaselineExternalMemory: true }
      : {}),
    ...(normalizedMaxUserSeq !== undefined ? { maxUserSeq: normalizedMaxUserSeq } : {}),
    ...(preloadedTranscriptWindow ? { preloadedTranscriptWindow } : {}),
  });
  turn.assertLive();
  const lastMsg = messages[messages.length - 1];
  if (turnOpts?.contextNotice && turnOpts.hiddenPrompt?.trim() && lastMsg?.role === 'user') {
    contextReminder(lastMsg);
  }
  const ephemeralTailHash =
    shareParentPrefix &&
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
    const needsCatchUpQuote = Boolean(
      resolveCatchUpReplyTarget(deps.db, convId, targetRef, turnOpts.targetUserSeq, {
        currentRequestId: requestId,
        originRequestIds: turnOpts.originRequestIds,
        originSubagentIds: turnOpts.originSubagentIds,
      }),
    );
    const replyReminder = contextReminder({
      role: 'user',
      content: needsCatchUpQuote
        ? `<system_reminder>This turn MUST deliver a clear visible answer to the user's earlier message. The host will automatically attach a single native quote on your first reply — reply naturally like a real person without adding \`> quote\` blocks or repeating \`replyTo\` on follow-ups. NEVER output NO_REPLY or end silently.</system_reminder>`
        : `<system_reminder>This turn MUST deliver a clear visible answer to the user's message. Reply naturally without quoting since no other messages intervened. NEVER output NO_REPLY or end silently.</system_reminder>`,
    });
    messages.push(replyReminder);
  }
  const routeSnapshot = deps.router.snapshotRoute(speaker.id, scenario);

  const {
    loopBrokeEarly,
    handedOffOrRequeued,
    sentState,
    agg,
    allToolsReadOnly,
    sendToUserReason,
    hasVisibleReply,
    visibleReplyText,
    steeredByUser,
  } = await runTurnSteps(deps, {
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
    conversation,
    speaker,
    isGroup,
    role: turnOpts?.role,
    automationRun: turnOpts?.automationRun,
    userId,
    signal,
    loopBrokeEarly,
    handedOffOrRequeued,
    isHiddenTurn,
    isCron: turnOpts?.role === 'automation',
    hasVisibleReply,
    visibleReplyText,
    steeredByUser,
    originSubagentIds: turnOpts?.originSubagentIds,
    lastUserPromptText,
    messages: sentState?.messages ?? messages,
    agg,
  });

  return agg;
}
