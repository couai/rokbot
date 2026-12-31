import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { formatSemanticToolStep, summarizeTaskIntent } from './engine/index.js';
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

export function resolveCatchUpReplyTarget(
  db: HostDatabase,
  agentId: string,
  targetUserEntryId?: string,
  targetUserSeq?: number,
): string | undefined {
  const id = typeof targetUserEntryId === 'string' ? targetUserEntryId.trim() : '';
  if (!id || typeof targetUserSeq !== 'number' || targetUserSeq <= 0 || !db.db?.open) {
    return undefined;
  }
  const tail = db.getTranscriptTail(agentId, undefined, 40).entries;
  const hasIntervening = tail.some((e) => {
    if ((e as { branched?: boolean }).branched) return false;
    if (typeof e.seq !== 'number' || e.seq <= targetUserSeq) return false;
    if (e.id === id) return false;
    if (e.kind === 'message') {
      return (e as { role?: string }).role === 'user';
    }
    if (e.kind === 'user-attachment') return true;
    if (e.kind === 'send-message') {
      return !(typeof e.id === 'string' && e.id.startsWith('kickoff-'));
    }
    return false;
  });
  return hasIntervening ? id : undefined;
}

export function buildKickoffStatusText(params: {
  toolCalls: readonly ToolCall[];
  userPrompt: string;
}): string {
  const { toolCalls, userPrompt } = params;
  const isZh = /[\u4e00-\u9fff]/.test(userPrompt);
  const firstTool = toolCalls[0];
  if (firstTool) {
    const rawDetail =
      typeof firstTool.arguments?.command === 'string'
        ? firstTool.arguments.command
        : typeof firstTool.arguments?.path === 'string'
          ? firstTool.arguments.path
          : typeof firstTool.arguments?.query === 'string'
            ? firstTool.arguments.query
            : typeof firstTool.arguments?.prompt === 'string'
              ? firstTool.arguments.prompt
              : '';
    const label = formatSemanticToolStep(firstTool.name, rawDetail, isZh ? 'zh' : 'en').trim();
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
  isDemoLlmMode: () => boolean;
  getTargetUserPrompt: () => string;
  getCatchUpReplyTo?: () => string | undefined;
}) {
  const {
    convId, ownerUserId, requestId, author, delivery, isGroup, isHiddenTurn, turnOpts,
    isDemoLlmMode, getTargetUserPrompt, getCatchUpReplyTo,
  } = params;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const isEligible = (): boolean => {
    if (disposed || isGroup || isHiddenTurn || turnOpts?.isOnboarding || turnOpts?.role === 'automation') {
      return false;
    }
    if (isDemoLlmMode() || delivery.hasAnyVisibleOrKickoff) return false;
    const userPrompt = getTargetUserPrompt();
    if (isExactConstrainedReplyPrompt(userPrompt)) return false;
    return true;
  };

  const clearTimer = () => {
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
    const replyTo = getCatchUpReplyTo?.();
    delivery.recordInFlightKickoff();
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
    deps.bus.publish('transcript', { type: 'appended', agentId: convId, entry }, { ownerUserId, agentId: convId });
    return true;
  };

  return {
    armForToolBatch(toolCalls: readonly ToolCall[], stepIndex: number) {
      clearTimer();
      if (!isEligible()) return;
      const substantive = toolCalls.filter((tc) => !KICKOFF_SKIP_TOOLS.has(tc.name));
      if (substantive.length === 0) return;

      const rawGrace = Number(process.env.ROKBOT_PRE_TOOL_KICKOFF_GRACE_MS);
      const configuredGrace =
        Number.isFinite(rawGrace) && rawGrace >= 0 ? rawGrace : DEFAULT_PRE_TOOL_KICKOFF_GRACE_MS;
      const delayMs = configuredGrace;
      void stepIndex;
      void isLongTaskToolName;
      if (delayMs === 0) {
        emitNow(substantive);
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        emitNow(substantive);
      }, delayMs);
      timer.unref?.();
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
