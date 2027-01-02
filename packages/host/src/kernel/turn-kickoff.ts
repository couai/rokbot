import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { formatSemanticToolStep, summarizeTaskIntent, summarizeToolDetail } from './engine/index.js';
import type { ToolCall } from './providers/types.js';
import {
  isExactConstrainedReplyPrompt,
  isLongTaskToolName,
  TurnDelivery,
} from './turn-delivery.js';
import type { TurnOptions } from './turn-options.js';

const DEFAULT_PRE_TOOL_KICKOFF_GRACE_MS = 250;

const KICKOFF_SKIP_TOOLS = new Set([
  'SendToUser',
  'SendVoiceNote',
  'send_voice_note',
  'CallUser',
  'call_user',
  'EndVoiceCall',
  'end_voice_call',
  'ReactToMessage',
  'react_to_message',
  'add_reaction',
  'ListTrackedTasks',
  'CreateTrackedTasks',
  'UpdateTrackedTasks',
  'ReadTrackedTask',
  'ToolSearch',
]);

function isQuotableVisibleEntry(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const rec = e as {
    kind?: unknown;
    id?: unknown;
    role?: unknown;
    branched?: unknown;
    message?: { type?: unknown };
  };
  if (rec.branched) return false;
  const id = typeof rec.id === 'string' ? rec.id : '';
  if (rec.kind === 'message') {
    return rec.role === 'user' || rec.role === 'assistant';
  }
  if (rec.kind === 'user-attachment') return true;
  if (rec.kind === 'send-message') {
    if (id.startsWith('kickoff-') || id.startsWith('apr-')) return false;
    if (typeof rec.message?.type === 'string' && rec.message.type.startsWith('approval')) return false;
    return true;
  }
  return false;
}

function doesReplyToNeedQuote(
  db: HostDatabase,
  agentId: string,
  targetId: string,
  targetSeq: number,
  opts?: {
    currentRequestId?: string;
    originRequestIds?: readonly string[];
    originSubagentIds?: readonly string[];
  },
): boolean {
  const tail = db.getTranscriptTail(agentId, undefined, 80).entries;
  const turnMetaByReqId = new Map<string, { targetUserSeq?: number; proactive?: boolean }>();
  for (const e of tail) {
    if (e.kind !== 'turn-started') continue;
    const rec = e as { requestId?: unknown; targetUserSeq?: unknown; proactive?: unknown };
    const reqId = typeof rec.requestId === 'string' ? rec.requestId.trim() : '';
    if (!reqId) continue;
    turnMetaByReqId.set(reqId, {
      ...(typeof rec.targetUserSeq === 'number' && rec.targetUserSeq > 0
        ? { targetUserSeq: rec.targetUserSeq }
        : {}),
      ...(rec.proactive === true ? { proactive: true } : {}),
    });
  }

  const ownRequestIds = new Set<string>();
  if (opts?.originRequestIds) {
    for (const rid of opts.originRequestIds) {
      if (rid) ownRequestIds.add(rid);
    }
  }
  if (opts?.originSubagentIds) {
    for (const sid of opts.originSubagentIds) {
      if (sid) ownRequestIds.add(sid);
    }
  }
  const currentReq = opts?.currentRequestId || undefined;

  let needsQuote = false;
  let currentReqAnchoredOther = false;
  for (const e of tail) {
    if ((e as { branched?: boolean }).branched) continue;
    if (typeof e.seq !== 'number' || e.seq <= targetSeq) continue;
    if (e.id === targetId) continue;
    if (e.kind === 'message') {
      if ((e as { role?: string }).role === 'user') {
        needsQuote = true;
      }
      continue;
    }
    if (e.kind === 'user-attachment') {
      needsQuote = true;
      continue;
    }
    if (e.kind === 'send-message') {
      const entryId = typeof e.id === 'string' ? e.id : '';
      const entryReplyTo =
        typeof (e as { replyTo?: unknown }).replyTo === 'string'
          ? (e as { replyTo: string }).replyTo.trim()
          : '';
      const entryReqId =
        typeof (e as { requestId?: unknown }).requestId === 'string'
          ? (e as { requestId: string }).requestId.trim()
          : '';
      const msgType = (e as { message?: { type?: unknown } }).message?.type;

      if (entryId.startsWith('kickoff-')) {
        if (entryReplyTo === targetId) {
          needsQuote = false;
          if (currentReq && entryReqId === currentReq) currentReqAnchoredOther = false;
        } else if (entryReplyTo && entryReplyTo !== targetId) {
          needsQuote = true;
          if (currentReq && entryReqId === currentReq) currentReqAnchoredOther = true;
        }
        continue;
      }
      if (entryId.startsWith('apr-') || (typeof msgType === 'string' && msgType.startsWith('approval'))) {
        continue;
      }
      if (entryReplyTo === targetId) {
        needsQuote = false;
        if (currentReq && entryReqId === currentReq) currentReqAnchoredOther = false;
        continue;
      }
      if (entryReplyTo && entryReplyTo !== targetId) {
        needsQuote = true;
        if (currentReq && entryReqId === currentReq) currentReqAnchoredOther = true;
        continue;
      }
      if (currentReq && entryReqId === currentReq) {
        if (!currentReqAnchoredOther) {
          needsQuote = false;
        }
        continue;
      }
      if (entryReqId && ownRequestIds.has(entryReqId)) {
        continue;
      }
      const meta = entryReqId ? turnMetaByReqId.get(entryReqId) : undefined;
      if (meta?.proactive) {
        needsQuote = true;
        continue;
      }
      if (meta?.targetUserSeq !== undefined && meta.targetUserSeq !== targetSeq) {
        needsQuote = true;
        continue;
      }
      // Same targetUserSeq multi-hop handoff / voice note / send_file / approval resume — keep quiet.
    }
  }
  return needsQuote;
}

export function resolveCatchUpReplyTarget(
  db: HostDatabase,
  agentId: string,
  targetUserEntryId?: string,
  targetUserSeq?: number,
  opts?: {
    currentRequestId?: string;
    originRequestIds?: readonly string[];
    originSubagentIds?: readonly string[];
  },
): string | undefined {
  const id = typeof targetUserEntryId === 'string' ? targetUserEntryId.trim() : '';
  if (!id || typeof targetUserSeq !== 'number' || targetUserSeq <= 0 || !db.db?.open) {
    return undefined;
  }
  const targetEntry = db.getTranscriptEntry(agentId, id);
  if (!targetEntry || !isQuotableVisibleEntry(targetEntry)) {
    return undefined;
  }
  return doesReplyToNeedQuote(db, agentId, id, targetUserSeq, opts) ? id : undefined;
}

export function shouldKeepExplicitReplyTo(
  db: HostDatabase,
  agentId: string,
  replyToEntryId: string,
  opts?: {
    requestId?: string;
    isGroup?: boolean;
    originRequestIds?: readonly string[];
    originSubagentIds?: readonly string[];
  },
): boolean {
  const id = typeof replyToEntryId === 'string' ? replyToEntryId.trim() : '';
  if (!id || !db.db?.open) {
    return false;
  }
  const targetEntry = db.getTranscriptEntry(agentId, id);
  if (!targetEntry) {
    return !opts?.requestId;
  }
  if (!isQuotableVisibleEntry(targetEntry)) {
    return false;
  }
  if (opts?.isGroup) {
    return true;
  }
  if (typeof targetEntry.seq !== 'number' || targetEntry.seq <= 0) {
    return true;
  }
  return doesReplyToNeedQuote(db, agentId, id, targetEntry.seq, {
    currentRequestId: opts?.requestId,
    originRequestIds: opts?.originRequestIds,
    originSubagentIds: opts?.originSubagentIds,
  });
}

export function buildKickoffStatusText(params: {
  toolCalls: readonly ToolCall[];
  userPrompt: string;
}): string {
  const { toolCalls, userPrompt } = params;
  const isZh = /[\u4e00-\u9fff]/.test(userPrompt);
  const firstTool = toolCalls[0];
  if (firstTool) {
    const args = firstTool.arguments ?? {};
    const rawDetail = summarizeToolDetail(firstTool.name, args);
    const label = formatSemanticToolStep(firstTool.name, rawDetail, isZh ? 'zh' : 'en', args).trim();
    if (label) {
      return isZh ? `我先帮你${label.replace(/^[我先帮]+/, '')}，稍等。` : `${label} — one moment.`;
    }
  }
  const intent = summarizeTaskIntent(userPrompt, 28);
  if (intent) {
    return isZh ? `收到，我先处理「${intent}」，稍等。` : `On it — working on "${intent}" now.`;
  }
  return isZh ? '收到，我先查一下并处理，稍后回复你。' : 'On it — checking now and will update you shortly.';
}

export function createInFlightKickoffGuard(deps: {
  db: HostDatabase;
  bus: EventBus;
}, params: {
  convId: string;
  ownerUserId: string;
  requestId: string;
  author?: { id: string; name: string; kind: 'agent' };
  delivery: TurnDelivery;
  isGroup: boolean;
  isHiddenTurn: boolean;
  turnOpts?: TurnOptions;
  signal?: AbortSignal;
  getStepSignal?: () => AbortSignal | undefined;
  isAgentAlive?: () => boolean;
  isDemoLlmMode: () => boolean;
  getTargetUserPrompt: () => string;
  getCatchUpReplyTo?: () => string | undefined;
}) {
  const {
    convId, ownerUserId, requestId, author, delivery, isGroup, isHiddenTurn, turnOpts,
    signal, getStepSignal, isAgentAlive,
    isDemoLlmMode, getTargetUserPrompt, getCatchUpReplyTo,
  } = params;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let armedAtMs: number | null = null;
  let cumulativeToolWaitMs = 0;
  let silentBatchCount = 0;
  let observedTurnStartMs = delivery.startedAtMs;

  const syncTurnWindow = () => {
    if (delivery.startedAtMs !== observedTurnStartMs) {
      observedTurnStartMs = delivery.startedAtMs;
      cumulativeToolWaitMs = 0;
      silentBatchCount = 0;
      armedAtMs = null;
    }
  };

  const isEligible = (): boolean => {
    if (disposed || isGroup || isHiddenTurn || turnOpts?.isOnboarding || turnOpts?.role === 'automation') {
      return false;
    }
    if (signal?.aborted || getStepSignal?.()?.aborted) {
      return false;
    }
    if (isAgentAlive && !isAgentAlive()) {
      return false;
    }
    if (isDemoLlmMode() || delivery.hasAnyVisibleOrKickoff) return false;
    const userPrompt = getTargetUserPrompt();
    if (isExactConstrainedReplyPrompt(userPrompt)) return false;
    return true;
  };

  const clearTimer = () => {
    if (armedAtMs !== null) {
      cumulativeToolWaitMs += Math.max(0, Date.now() - armedAtMs);
      armedAtMs = null;
    }
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const emitNow = (toolCalls: readonly ToolCall[], userPrompt?: string): boolean => {
    clearTimer();
    if (!isEligible()) return false;
    const prompt = userPrompt ?? getTargetUserPrompt();
    const content = buildKickoffStatusText({ toolCalls, userPrompt: prompt });
    if (!content) return false;
    if (!deps.db.db?.open) return false;
    try {
      const replyTo = getCatchUpReplyTo?.();
      const entry = deps.db.appendTranscriptEntry(convId, {
        kind: 'send-message',
        id: `kickoff-${uuid().slice(0, 12)}`,
        streaming: false,
        syntheticFallback: true,
        requestId,
        ...(author ? { author } : {}),
        ...(replyTo ? { replyTo } : {}),
        message: { type: 'text', content },
        timestampMs: Date.now(),
      });
      delivery.recordInFlightKickoff();
      deps.bus.publish('transcript', { type: 'appended', agentId: convId, entry }, { ownerUserId, agentId: convId });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isExpectedRace =
        !deps.db.db?.open ||
        (isAgentAlive && !isAgentAlive()) ||
        msg.includes('SQLITE_CONSTRAINT_FOREIGNKEY') ||
        msg.toLowerCase().includes('database connection is not open');
      if (!isExpectedRace) {
        console.warn(`[rokbot-host] kickoff emit failed for ${convId}:`, msg);
      }
      return false;
    }
  };

  return {
    armForToolBatch(toolCalls: readonly ToolCall[], stepIndex: number) {
      clearTimer();
      syncTurnWindow();
      if (!isEligible()) return;
      const substantive = toolCalls.filter((tc) => !KICKOFF_SKIP_TOOLS.has(tc.name));
      if (substantive.length === 0) return;

      const rawGrace = Number(process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS);
      const configuredGrace =
        Number.isFinite(rawGrace) && rawGrace >= 0 ? rawGrace : DEFAULT_PRE_TOOL_KICKOFF_GRACE_MS;
      const priorSilentBatches = silentBatchCount;
      silentBatchCount += 1;
      const elapsedTurnSilentMs = Math.max(0, Date.now() - observedTurnStartMs);
      // Accumulate silent wait across consecutive fast tool batches so repeated <250ms
      // batches after upstream streaming do not reset the kickoff grace window to zero.
      const effectiveElapsedMs =
        priorSilentBatches > 0 || (stepIndex > 0 && elapsedTurnSilentMs >= 3_000)
          ? Math.max(cumulativeToolWaitMs, elapsedTurnSilentMs)
          : cumulativeToolWaitMs;
      const delayMs = Math.max(0, configuredGrace - effectiveElapsedMs);
      void isLongTaskToolName;
      if (delayMs === 0) {
        emitNow(substantive);
        return;
      }
      armedAtMs = Date.now();
      timer = setTimeout(() => {
        timer = undefined;
        armedAtMs = null;
        emitNow(substantive);
      }, delayMs);
      timer.unref?.();
    },
    shouldEmitBeforeHandoff(yieldRequested: boolean): boolean {
      if (!isEligible()) return false;
      if (yieldRequested) return true;
      const rawGrace = process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS;
      if (rawGrace !== undefined && rawGrace.trim() !== '') {
        const explicitGrace = Number(rawGrace);
        if (Number.isFinite(explicitGrace) && explicitGrace >= 0) {
          return Date.now() - observedTurnStartMs >= explicitGrace;
        }
      }
      const elapsedSinceTurnStart = Math.max(0, Date.now() - observedTurnStartMs);
      return cumulativeToolWaitMs >= DEFAULT_PRE_TOOL_KICKOFF_GRACE_MS || elapsedSinceTurnStart >= 3_000;
    },
    emitBeforeHandoff(userPrompt?: string) {
      return emitNow([], userPrompt);
    },
    cancel: clearTimer,
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}
