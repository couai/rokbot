import type { ScenarioKey } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { hasVisibleText, isSilentSentinelText } from '../util/silent-reply.js';
import {
  estimateChatMessagesSize,
  estimateTextTokens,
  formatSemanticToolStep,
  summarizeToolDetail,
} from './engine/index.js';
import { computeUsageCostUsd } from './model-pricing.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { ChatMessage, ToolCall, Usage } from './providers/types.js';
import type { ModelRouter } from './router.js';
import { isExactConstrainedReplyPrompt, type TurnDelivery } from './turn-delivery.js';
import type { TurnOptions } from './turn-options.js';

export const DEFAULT_BLOCKING_TOOL_WAIT_MS = 3_500;
export const DEFAULT_TURN_SILENCE_THRESHOLD_MS = 8_000;
export const DEFAULT_MULTISTEP_SILENCE_THRESHOLD_MS = 9_000;
export const DEFAULT_SIDECAR_TIMEOUT_MS = 4_500;

export const INSTANT_DELIVERY_TOOL_NAMES = new Set([
  'SendToUser',
  'SendVoiceNote',
  'send_voice_note',
  'CallUser',
  'call_user',
  'ReactToMessage',
  'react_to_message',
  'add_reaction',
  'render_card',
  'render_pdf',
  'send_file',
  'box_send_file',
]);

export interface InFlightKickoffDeps {
  db: HostDatabase;
  bus: EventBus;
  router: ModelRouter;
  isDemoLlmMode: () => boolean;
  isAgentAlive: (id: string) => boolean;
}

export interface InFlightKickoffParams {
  conversation: AgentRecord;
  speaker: AgentRecord;
  userId: string;
  requestId: string;
  author?: { id: string; name: string; kind: 'agent' };
  isGroup: boolean;
  isHiddenTurn: boolean;
  turnOpts?: TurnOptions;
  turnSignal: AbortSignal;
  delivery: TurnDelivery;
  getUserPrompt: () => string;
  blockingToolWaitMs?: number;
  turnSilenceThresholdMs?: number;
  multiStepSilenceThresholdMs?: number;
  sidecarTimeoutMs?: number;
}

function buildFallbackKickoffText(semanticLabel: string, isZh: boolean): string {
  if (isZh) {
    return `收到，我正在${semanticLabel}，有结果马上同步你。`;
  }
  const lowered = semanticLabel
    ? semanticLabel.charAt(0).toLowerCase() + semanticLabel.slice(1)
    : 'working on your request';
  return `On it — ${lowered}, I'll update you shortly.`;
}

function sanitizeKickoffText(raw: string, isGroup: boolean): string {
  let cleaned = stripThinkTagBlocks(raw).replace(/\s+/g, ' ').trim();
  if (isGroup) {
    cleaned = cleaned.replace(/@\S+/g, '').replace(/\s+/g, ' ').trim();
  }
  return cleaned;
}

/**
 * Last-line safeguard for turns where the main model starts slow blocking tool
 * execution (or enters step >= 2) without emitting any user-visible reply.
 * Generates one crisp first-person kickoff bubble via a tiny sidecar call (or
 * a clean localized semantic fallback) and aborts immediately if the main model
 * emits visible text first.
 */
export function createInFlightKickoffGuard(deps: InFlightKickoffDeps, params: InFlightKickoffParams) {
  const {
    conversation, speaker, userId, requestId, author, isGroup, isHiddenTurn, turnOpts, turnSignal, delivery,
  } = params;
  const convId = conversation.id;
  const blockingToolWaitMs = params.blockingToolWaitMs ?? DEFAULT_BLOCKING_TOOL_WAIT_MS;
  const turnSilenceThresholdMs = params.turnSilenceThresholdMs ?? DEFAULT_TURN_SILENCE_THRESHOLD_MS;
  const multiStepSilenceThresholdMs = params.multiStepSilenceThresholdMs ?? DEFAULT_MULTISTEP_SILENCE_THRESHOLD_MS;
  const sidecarTimeoutMs = params.sidecarTimeoutMs ?? DEFAULT_SIDECAR_TIMEOUT_MS;

  let disposed = false;
  let inFlight = false;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let activeKickoffAbort: AbortController | undefined;
  let unsubscribeVisible: (() => void) | undefined;

  const isEligible = (): boolean => {
    if (disposed || turnSignal.aborted) return false;
    if (process.env.ROKBOT_INFLIGHT_KICKOFF === '0') return false;
    if (isGroup || isHiddenTurn || turnOpts?.isOnboarding || turnOpts?.role === 'automation') return false;
    if (deps.isDemoLlmMode()) return false;
    if (delivery.visible || delivery.streamingVisible || delivery.inFlightKickoffSent) return false;
    if (isExactConstrainedReplyPrompt(params.getUserPrompt())) return false;
    return true;
  };

  const clearPendingTimer = () => {
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
  };

  const cleanupKickoffAbort = () => {
    if (unsubscribeVisible) {
      unsubscribeVisible();
      unsubscribeVisible = undefined;
    }
    activeKickoffAbort = undefined;
  };

  const publishKickoff = (finalText: string, syntheticFallback: boolean): void => {
    if (
      disposed ||
      turnSignal.aborted ||
      delivery.visible ||
      delivery.streamingVisible ||
      delivery.inFlightKickoffSent ||
      !deps.db.db.open ||
      !deps.isAgentAlive(convId)
    ) {
      return;
    }
    const entryPayload = {
      kind: 'send-message' as const,
      id: `kickoff-${uuid().slice(0, 12)}`,
      requestId,
      streaming: false,
      ...(author ? { author } : {}),
      ...(syntheticFallback ? { syntheticFallback: true } : {}),
      message: { type: 'text' as const, content: finalText },
      timestampMs: Date.now(),
    };
    const entry = deps.db.appendTranscriptEntry(convId, entryPayload);
    deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: convId, entry },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
    delivery.recordInFlightKickoff(finalText);
  };

  const fireKickoff = (activeTool?: ToolCall): void => {
    if (inFlight || !isEligible()) return;
    inFlight = true;
    clearPendingTimer();

    const userPrompt = params.getUserPrompt();
    const isZh = /[\u4e00-\u9fff]/.test(userPrompt);
    const semanticLabel = activeTool
      ? formatSemanticToolStep(
          activeTool.name,
          summarizeToolDetail(activeTool.name, activeTool.arguments),
          isZh ? 'zh' : 'en',
          activeTool.arguments,
        )
      : isZh
        ? '处理你的请求'
        : 'working on your request';

    const kickoffAbort = new AbortController();
    activeKickoffAbort = kickoffAbort;
    const onTurnAbort = () => kickoffAbort.abort();
    turnSignal.addEventListener('abort', onTurnAbort, { once: true });
    unsubscribeVisible = delivery.onVisible(() => kickoffAbort.abort());

    void (async () => {
      let text = '';
      let syntheticFallback = false;
      try {
        const hasSummRoute = Boolean(
          deps.db.getModelConfigRow().config.scenarioRoutes?.summarization?.profileId,
        );
        const summCand = hasSummRoute ? deps.router.resolveCandidates(speaker.id, 'summarization')[0] : undefined;
        const useScenario: ScenarioKey | undefined =
          summCand && summCand.providerId !== 'prov-demo' ? 'summarization' : undefined;
        const candidate = useScenario ? summCand! : deps.router.resolveCandidates(speaker.id)[0];

        const ownerUserId = conversation.ownerUserId ?? userId;
        const userQuota = ownerUserId ? deps.db.getUserQuota(ownerUserId) : null;
        const activeKeyObj = candidate?.providerConfig?.apiKeys?.find((k) => k.active) ?? candidate?.providerConfig?.apiKeys?.[0];
        const tightConcurrency =
          (userQuota?.concurrencyLimit !== null && userQuota?.concurrencyLimit !== undefined && userQuota.concurrencyLimit > 0 && userQuota.concurrencyLimit <= 1) ||
          Boolean(activeKeyObj?.concurrencyLimit && activeKeyObj.concurrencyLimit > 0 && activeKeyObj.concurrencyLimit <= 1);

        if (candidate && candidate.providerId !== 'prov-demo' && !tightConcurrency) {
          const personaExcerpt = (speaker.instructions || speaker.description || '').slice(0, 350).trim();
          const sysParts = [
            `You are ${speaker.name}.`,
            personaExcerpt,
            isZh
              ? '你刚收到用户消息并已在后台开始执行工具，但用户还看不到任何回复。请用自然的第一人称（“我”）写**唯一一句**极简开场（8–24个汉字），告诉用户你正在处理什么。禁止使用 Markdown、禁止出现内部工具名或下划线标识、禁止 @ 任何人、禁止声称任务已经完成、禁止输出引号包裹。'
              : 'You just started working on the user request with tools, and the user has seen no reply yet. Write **one single** natural first-person ("I") kickoff sentence (<=15 words) saying what you are doing right now. No Markdown, no raw tool names, no @mentions, no claiming the task is finished, no surrounding quotes.',
          ].filter(Boolean);
          const messages: ChatMessage[] = [
            { role: 'system', content: sysParts.join('\n\n') },
            {
              role: 'user',
              content: isZh
                ? `用户请求：${userPrompt.slice(0, 300)}\n当前动作：${semanticLabel}`
                : `User request: ${userPrompt.slice(0, 300)}\nCurrent action: ${semanticLabel}`,
            },
          ];
          const sidecarEffort = candidate.efforts?.includes('minimal')
            ? 'minimal'
            : candidate.efforts?.includes('low')
              ? 'low'
              : undefined;
          const sideStartMs = Date.now();
          let sideFirstTokenMs: number | null = null;
          let sideUsage: Usage | null = null;
          let lastCandInfo = {
            providerId: candidate.providerId,
            profileId: candidate.profileId,
            model: candidate.model,
          };
          const combinedSignal = AbortSignal.any([kickoffAbort.signal, AbortSignal.timeout(sidecarTimeoutMs)]);
          let raw = '';
          for await (const { event, candidate: streamCand } of deps.router.streamWithFallback(
            speaker.id,
            {
              messages,
              tools: [],
              ...(sidecarEffort ? { effort: sidecarEffort } : {}),
              signal: combinedSignal,
              metadata: { agentId: convId, botId: speaker.id, sidecar: true, kickoff: true },
            },
            useScenario,
          )) {
            if (kickoffAbort.signal.aborted || delivery.visible || delivery.streamingVisible || delivery.inFlightKickoffSent) break;
            if (streamCand) {
              lastCandInfo = {
                providerId: streamCand.providerId,
                profileId: streamCand.profileId,
                model: streamCand.model,
              };
            }
            if (event.type === 'discard-prefix-as-reasoning') {
              raw = '';
              sideFirstTokenMs = null;
            } else if (event.type === 'text') {
              if (sideFirstTokenMs === null && event.delta.length > 0) sideFirstTokenMs = Date.now();
              raw += event.delta;
            } else if (event.type === 'usage') {
              sideUsage = event.usage;
            }
          }
          const cleaned = sanitizeKickoffText(raw, isGroup);
          if (
            !kickoffAbort.signal.aborted &&
            !delivery.visible &&
            !delivery.streamingVisible &&
            !delivery.inFlightKickoffSent &&
            hasVisibleText(cleaned) &&
            !isSilentSentinelText(cleaned)
          ) {
            text = cleaned;
            const inTok = sideUsage ? sideUsage.input : Math.max(16, estimateChatMessagesSize(messages).tokens);
            const outTok = sideUsage ? sideUsage.output : Math.max(4, estimateTextTokens(cleaned));
            const costUsd = computeUsageCostUsd(
              {
                inputTokens: inTok,
                outputTokens: outTok,
                cachedTokens: sideUsage?.cacheRead,
                cacheWriteTokens: sideUsage?.cacheWrite,
              },
              deps.router.getPricingForModel(lastCandInfo.model, {
                providerId: lastCandInfo.providerId,
                profileId: lastCandInfo.profileId,
              }),
            );
            try {
              deps.db.recordUsage({
                userId: conversation.ownerUserId ?? userId,
                agentId: convId,
                providerId: lastCandInfo.providerId,
                profileId: lastCandInfo.profileId,
                model: lastCandInfo.model,
                kind: 'sidecar',
                status: 'ok',
                input: inTok,
                output: outTok,
                cacheRead: sideUsage?.cacheRead ?? 0,
                cacheWrite: sideUsage?.cacheWrite ?? 0,
                reasoning: sideUsage?.reasoning ?? 0,
                latencyMs: Math.max(1, Date.now() - sideStartMs),
                ...(sideFirstTokenMs !== null
                  ? {
                      ttftMs: Math.max(0, sideFirstTokenMs - sideStartMs),
                      generationMs: Math.max(1, Date.now() - sideFirstTokenMs),
                    }
                  : {}),
                ...(costUsd !== null ? { costUsd } : {}),
              });
            } catch {
              // best-effort usage recording
            }
          }
        }
      } catch {
        // fall through to clean semantic fallback below when still silent
      }

      if (!text && !kickoffAbort.signal.aborted && !turnSignal.aborted && !delivery.visible && !delivery.streamingVisible && !delivery.inFlightKickoffSent) {
        text = sanitizeKickoffText(buildFallbackKickoffText(semanticLabel, isZh), isGroup);
        syntheticFallback = true;
      }

      if (text && !kickoffAbort.signal.aborted) {
        publishKickoff(text, syntheticFallback);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        turnSignal.removeEventListener('abort', onTurnAbort);
        cleanupKickoffAbort();
      });
  };

  return {
    armForToolBatch(toolCalls: readonly ToolCall[]): () => void {
      if (!isEligible() || inFlight || toolCalls.length === 0) return () => {};
      if (toolCalls.some((tc) => INSTANT_DELIVERY_TOOL_NAMES.has(tc.name))) return () => {};
      clearPendingTimer();
      const elapsedMs = Date.now() - delivery.startedAtMs;
      const delayMs = Math.max(blockingToolWaitMs, turnSilenceThresholdMs - elapsedMs);
      const timer = setTimeout(() => {
        pendingTimer = undefined;
        fireKickoff(toolCalls[0]);
      }, delayMs);
      timer.unref?.();
      pendingTimer = timer;
      return () => {
        if (pendingTimer === timer) {
          clearTimeout(timer);
          pendingTimer = undefined;
        }
      };
    },
    maybeTriggerForMultiStep(stepIndex: number, lastToolCalls: readonly ToolCall[]): void {
      if (!isEligible() || inFlight || stepIndex < 2) return;
      if (lastToolCalls.some((tc) => INSTANT_DELIVERY_TOOL_NAMES.has(tc.name))) return;
      if (Date.now() - delivery.startedAtMs < multiStepSilenceThresholdMs) return;
      fireKickoff(lastToolCalls[0]);
    },
    resetForSteer(): void {
      clearPendingTimer();
      activeKickoffAbort?.abort();
      cleanupKickoffAbort();
      inFlight = false;
    },
    dispose(): void {
      disposed = true;
      clearPendingTimer();
      activeKickoffAbort?.abort();
      cleanupKickoffAbort();
    },
  };
}
