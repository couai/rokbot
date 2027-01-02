import type { ScenarioKey } from '@rokbot/protocol';
import { sleepAbortable } from '../util/fetch-retry.js';
import { autoCompactionThreshold, compactMessagesInPlaceForOverflow } from './compaction.js';
import { turnReminder, type SentPrefixState } from './context-planner.js';
import {
  checkForAgentMessageLooping, classifyWorkerToolDomain, createLoopReminderMessage,
  createMaxStepsWrapUpPrompt, createSubagentMaxStepsFallbackText, estimateChatMessagesSize,
  formatUserFacingTurnError, STREAM_INTERRUPTION_CONTINUATION_PROMPT, TurnStateHandle,
} from './engine/index.js';
import { computeUsageCostUsd } from './model-pricing.js';
import { resolvePromptCacheRetentionMs } from './prompt-retention.js';
import { isInputTokenLimitError } from './providers/index.js';
import { ThinkTagSplitter } from './providers/think-tag-filter.js';
import type { ChatMessage, ToolCall, Usage } from './providers/types.js';
import { createContinuationOverlapFilter } from './turn-stream.js';
import { prepareWorkerContext } from './worker/context.js';
import { formatWorkerTimeoutMessage, WorkerWallClockTimeoutError } from './worker/authorization.js';
import { createWorkerToolStep, isWorkerBookkeepingTool } from './worker/execution.js';
import { admitWorker, WorkerSession } from './worker/lifecycle.js';
import type { WorkerHandle, WorkerLoopDeps, WorkerParams } from './worker/types.js';

export { rebaseWorktreePath, rebaseWorktreeToolArgs, WorktreePathEscapeError } from './engine/worktree-isolation.js';

function resolveStepCostUsd(
  usage: Usage,
  pricing: ReturnType<WorkerLoopDeps['router']['getPricingForModel']>,
): number | null {
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    return usage.costUsd;
  }
  return computeUsageCostUsd(
    {
      inputTokens: usage.input,
      outputTokens: usage.output,
      cachedTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
    },
    pricing,
  );
}

/** Run one isolated or forked worker, including the model loop, tool journal and session checkpoints. */
export class WorkerLoop {
  constructor(private readonly deps: WorkerLoopDeps) {}

  executeSubagentLoop(params: WorkerParams): WorkerHandle {
    const admission = admitWorker(this.deps, params);
    if ('record' in admission) return admission;
    const { speaker, conv } = admission;
    const isFork = params.fork === true;
    const isHandoff = Boolean(params.handoff);
    const inheritParentRoute = isFork || isHandoff;
    const configuredCuaRoute = this.deps.db.getModelConfigRow().config.scenarioRoutes?.computerUse;
    const subScenario: ScenarioKey | undefined = inheritParentRoute
      ? undefined
      : params.scenario
        ? params.scenario
        : params.subagentType === 'computerUse' && configuredCuaRoute?.profileId
          ? 'computerUse'
          : 'subagent';
    let routeSnapshot = params.handoff?.routeSnapshot ?? this.deps.router.snapshotRoute(speaker.id, subScenario);
    let routeCandidates = this.deps.router.resolveCandidates(speaker.id, subScenario, routeSnapshot);
    let subCandidate = routeCandidates[0];
    const cachedForkParent = isFork ? this.deps.getSentPrefixState(`${conv.id}:${speaker.id}:chat`) : null;
    if (inheritParentRoute && !params.pinnedModelOverride) {
      const targetProfileId = isHandoff ? params.handoff?.profileId : undefined;
      const targetProviderId = isHandoff
        ? (params.handoff?.providerId ?? params.handoff?.sentState?.providerId)
        : cachedForkParent?.providerId;
      const targetModel = isHandoff
        ? (params.handoff?.model ?? params.handoff?.sentState?.model)
        : cachedForkParent?.model;
      const matched =
        (targetProfileId
          ? routeCandidates.find((c) => c.profileId === targetProfileId)
          : undefined) ??
        (targetProviderId
          ? routeCandidates.find(
              (c) => c.providerId === targetProviderId && (!targetModel || c.model === targetModel),
            ) ?? routeCandidates.find((c) => c.providerId === targetProviderId)
          : undefined);
      if (matched && matched.profileId !== subCandidate?.profileId) {
        subCandidate = matched;
        const matchedItem = routeSnapshot.orderedItems.find((item) => item.profileId === matched.profileId);
        if (matchedItem) {
          routeSnapshot = {
            ...routeSnapshot,
            orderedItems: [
              matchedItem,
              ...routeSnapshot.orderedItems.filter((item) => item.profileId !== matched.profileId),
            ],
          };
          routeCandidates = this.deps.router.resolveCandidates(speaker.id, subScenario, routeSnapshot);
          subCandidate = routeCandidates[0] ?? matched;
        }
      }
    }
    let pinnedModel =
      params.pinnedModelOverride ??
      params.handoff?.model ??
      (isFork && cachedForkParent?.model ? cachedForkParent.model : subCandidate?.model);
    const computeSubFastEffortOverride = (cand: typeof subCandidate): string | undefined => {
      if (inheritParentRoute) return undefined;
      if (params.subagentType !== 'computerUse' || process.env.ROKBOT_CUA_FAST_EFFORT === '0') return undefined;
      if (subScenario === 'computerUse' && configuredCuaRoute?.effort && configuredCuaRoute.effort !== 'default') {
        return undefined;
      }
      const curEffort = String(cand?.effort ?? '').toLowerCase();
      // Respect explicit user-selected effort (e.g. medium/high/xhigh/max/ultra/persistent) unless force-overridden.
      if (
        process.env.ROKBOT_CUA_FAST_EFFORT !== 'force' &&
        curEffort !== '' &&
        curEffort !== 'default' &&
        curEffort !== 'auto'
      ) {
        return undefined;
      }
      if (curEffort === 'none' || curEffort === 'minimal' || curEffort === 'low') return undefined;
      if (cand?.efforts?.includes('low')) return 'low';
      return undefined;
    };
    let subFastEffortOverride: string | undefined = computeSubFastEffortOverride(subCandidate);
    const session = new WorkerSession(this.deps, params, speaker, conv, pinnedModel);

    return session.run(async (ctx) => {
      if (ctx.signal.aborted) {
        return session.abort(ctx, []);
      }
      const shouldAdaptRoute =
        !inheritParentRoute && !params.resumeSessionId && !params.pinnedModelOverride && subScenario !== 'computerUse';
      const shouldPreclassifyDomain = !inheritParentRoute;
      const [adaptedSnapshotRes, preclassifiedDomain] = await Promise.all([
        shouldAdaptRoute
          ? this.deps.router
              .resolveWorkerAdaptiveRouteSnapshot(speaker.id, params.prompt, {
                baseScenario: subScenario,
                signal: ctx.signal,
                timeoutMs: 600,
              })
              .catch(() => null)
          : Promise.resolve(null),
        shouldPreclassifyDomain
          ? (async () => {
              const hasDomainGate =
                !params.resumeSessionId &&
                !this.deps.isDemoLlmMode() &&
                Boolean(this.deps.db.getModelConfigRow().config.scenarioRoutes?.decisionGate?.profileId);
              return await classifyWorkerToolDomain({
                // "Continue" should keep the original worker domain, without
                // another decision-provider request on a sticky resume.
                promptText: params.resumeOriginalPrompt ?? params.prompt,
                subagentType: params.subagentType,
                resolveDecisionProvider: hasDomainGate
                  ? async () => (await this.deps.router.resolveDecisionProvider({ scenario: 'decisionGate' }).catch(() => null))?.provider ?? null
                  : undefined,
                timeoutMs: 450,
                signal: ctx.signal,
              });
            })()
          : Promise.resolve('GENERAL' as const),
      ]);
      if (adaptedSnapshotRes?.adaptiveTier) {
        routeSnapshot = adaptedSnapshotRes;
        routeCandidates = this.deps.router.resolveCandidates(speaker.id, subScenario, routeSnapshot);
        subCandidate = routeCandidates[0];
        pinnedModel = subCandidate?.model ?? pinnedModel;
        subFastEffortOverride = computeSubFastEffortOverride(subCandidate);
        session.pinModel(pinnedModel);
      }
      const context = await prepareWorkerContext(
        session, ctx, subScenario, preclassifiedDomain, subCandidate?.supportsVision === true,
      );
      const { messages, initialForkSentState } = context;

      const maxSteps = Math.max(1, Math.min(64, params.handoff?.maxRemainingSteps ?? params.maxSteps ?? 24));
      const subWindowLimit = subCandidate?.contextWindowTokens ?? 128_000;
      const autoCompactWorker = autoCompactionThreshold(subCandidate, this.deps.router.getCompactionDefaults?.()) > 0;
      const turnState = new TurnStateHandle({ maxSteps });
      let finalText = '';
      let loopBrokeEarly = false;
      let lastStepExecutedToolCalls = false;
      let lastCandidateInfo = {
        providerId:
          params.handoff?.providerId ??
          (isFork && cachedForkParent?.providerId ? cachedForkParent.providerId : subCandidate?.providerId) ??
          'prov-default',
        profileId: params.handoff?.profileId ?? subCandidate?.profileId ?? 'prof-default',
        model: pinnedModel ?? 'unknown',
      };
      session.persist(ctx, 'running', messages);

      // Pre-step semantic compaction when resuming a heavy sticky worker (> 70% window).
      if (
        autoCompactWorker &&
        params.resumeMessages &&
        params.resumeMessages.length > 0 &&
        estimateChatMessagesSize(messages).tokens >= Math.floor(subWindowLimit * 0.7)
      ) {
        const preCompacted = await compactMessagesInPlaceForOverflow({
          agentId: conv.id,
          messages,
          attempt: 1,
          summarizer: this.deps.summarizer,
          useLlm: !this.deps.isDemoLlmMode(),
          signal: ctx.signal,
          streamSummaryFn: this.deps.isDemoLlmMode() ? undefined : (p) => this.deps.summaries.streamSummaryText(p),
        });
        if (ctx.signal.aborted) {
          return session.abort(ctx, messages);
        }
        if (preCompacted) {
          messages.splice(0, messages.length, ...preCompacted.messages);
          this.deps.observations.lastObservedWorkerContext.delete(ctx.subagentId);
          session.persist(ctx, 'running', messages);
        }
      }

      let workerOverflowRetries = 0;
      const MAX_WORKER_OVERFLOW_RETRIES = 2;
      let skipWorkerStepReset = false;
      let pendingWorkerText = '';
      let activeWorkerContinuationPair: [ChatMessage, ChatMessage] | null = null;
      const clearWorkerContinuation = () => {
        if (!activeWorkerContinuationPair) return;
        const [aMsg, uMsg] = activeWorkerContinuationPair;
        activeWorkerContinuationPair = null;
        const idx = messages.indexOf(aMsg);
        if (idx >= 0 && messages[idx + 1] === uMsg) {
          messages.splice(idx, 2);
        }
      };
      let workerSentState: SentPrefixState | null = initialForkSentState;
      let workerCompactionSeq = initialForkSentState?.compactionSeq ?? 0;
      const resolveProviderApiFormat = (providerId: string): string => {
        if (subCandidate?.providerId === providerId) {
          return subCandidate.provider?.apiFormat ?? subCandidate.providerConfig?.apiFormat ?? '';
        }
        const candMatch = routeCandidates.find((c) => c.providerId === providerId);
        if (candMatch) {
          return candMatch.provider?.apiFormat ?? candMatch.providerConfig?.apiFormat ?? '';
        }
        return (
          this.deps.db.getModelConfigRow().config.providers.find((p) => p.id === providerId)?.apiFormat ?? ''
        );
      };
      const planWorker = () => {
        const subApiFormat = resolveProviderApiFormat(lastCandidateInfo.providerId);
        return this.deps.planRequestContext(
          params.peerDelegation ? speaker.id : conv.id, messages, workerSentState, subWindowLimit, ctx.signal,
          `${lastCandidateInfo.providerId}\n${lastCandidateInfo.model}`,
          resolvePromptCacheRetentionMs(subApiFormat, lastCandidateInfo.model), workerCompactionSeq,
        );
      };
      for (turnState.stepIndex = 0; turnState.stepIndex < turnState.maxSteps; turnState.stepIndex++) {
        if (!skipWorkerStepReset) turnState.resetPerStepCounters();
        skipWorkerStepReset = false;
        lastStepExecutedToolCalls = false;
        if (ctx.signal.aborted) {
          return session.abort(ctx, messages);
        }
        if (session.deadlineMs > 0 && Date.now() >= session.deadlineMs) {
          const msg = formatWorkerTimeoutMessage(session.timeoutMs);
          return session.fail(ctx, messages, finalText, msg);
        }
        if (params.maxTokenBudget && session.tokensUsed >= params.maxTokenBudget) {
          const msg = `Subagent exceeded token budget (${session.tokensUsed} / ${params.maxTokenBudget}).`;
          return session.fail(ctx, messages, finalText, msg);
        }
        const steers = ctx.drainSteers();
        for (const steerText of steers) {
          messages.push({
            role: 'user',
            content: `[Steering instruction from parent]: ${steerText}`,
          });
        }

        let textAccum = pendingWorkerText;
        pendingWorkerText = '';
        let sawUsage = false;
        const stepStartMs = Date.now();
        let stepFirstTokenMs: number | null = null;
        const toolCalls: ToolCall[] = [];
        const subThinkSplitter = new ThinkTagSplitter();
        const continuationFilter = createContinuationOverlapFilter(textAccum, (delta) => {
          textAccum += delta;
        });
        let workerPlan = await planWorker();
        if (autoCompactWorker && estimateChatMessagesSize(workerPlan.messages).tokens >= Math.floor(subWindowLimit * 0.78)) {
          const compacted = await compactMessagesInPlaceForOverflow({
            agentId: conv.id,
            messages: workerPlan.messages,
            attempt: 1,
            summarizer: this.deps.summarizer,
            useLlm: !this.deps.isDemoLlmMode(),
            signal: ctx.signal,
            streamSummaryFn: this.deps.isDemoLlmMode() ? undefined : (p) => this.deps.summaries.streamSummaryText(p),
          });
          if (ctx.signal.aborted) {
            return session.abort(ctx, messages);
          }
          if (compacted) {
            clearWorkerContinuation();
            messages.splice(0, messages.length, ...compacted.messages);
            workerCompactionSeq++;
            workerPlan = await planWorker();
            this.deps.observations.lastObservedWorkerContext.delete(ctx.subagentId);
          }
        }
        const stepTools = createWorkerToolStep(session, ctx, context, turnState.stepIndex);
        const prevWorkerObs = this.deps.observations.lastObservedWorkerContext.get(ctx.subagentId);
        if (prevWorkerObs) {
          this.deps.observations.lastObservedWorkerContext.set(ctx.subagentId, { ...prevWorkerObs, inFlight: true });
        } else {
          this.deps.observations.lastObservedWorkerContext.set(ctx.subagentId, {
            inputTokens: estimateChatMessagesSize(workerPlan.messages).tokens,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            contextWindowTokens: subWindowLimit,
            model: lastCandidateInfo.model,
            providerId: lastCandidateInfo.providerId,
            observedAtMs: Date.now(),
            inFlight: true,
          });
        }
        try {
          for await (const { event, candidate } of this.deps.router.streamWithFallback(
            speaker.id,
            {
              messages: workerPlan.messages,
              tools: stepTools.tools,
              toolOrder: 'session',
              ...(typeof context.baseToolCount === 'number' ? { baseToolCount: context.baseToolCount } : {}),
              ...(subFastEffortOverride ? { effort: subFastEffortOverride } : {}),
              signal: ctx.signal,
              metadata: {
                agentId: conv.id,
                botId: speaker.id,
                botName: speaker.name,
                subagentType: params.subagentType,
                subagentId: ctx.subagentId,
                ...(params.userId ? { tenantKey: params.userId } : {}),
                ...(context.shareParentCacheKey ? { forkShareParentCache: true } : {}),
              },
            },
            subScenario,
            routeSnapshot,
            workerPlan.selectMessagesForProvider,
          )) {
            lastCandidateInfo = {
              providerId: candidate.providerId,
              profileId: candidate.profileId,
              model: candidate.model,
            };
            if (event.type === 'discard-prefix-as-reasoning') {
              continuationFilter.reset();
              textAccum = '';
            } else if (event.type === 'text') {
              if (stepFirstTokenMs === null && event.delta.length > 0) stepFirstTokenMs = Date.now();
              for (const part of subThinkSplitter.push(event.delta)) {
                if (part.type === 'discard-prefix-as-reasoning') {
                  continuationFilter.reset();
                  textAccum = '';
                } else if (part.type === 'text') {
                  continuationFilter.push(part.delta);
                }
              }
            } else if (event.type === 'tool-call') {
              if (stepFirstTokenMs === null) stepFirstTokenMs = Date.now();
              for (const part of subThinkSplitter.finish()) {
                if (part.type === 'discard-prefix-as-reasoning') {
                  continuationFilter.reset();
                  textAccum = '';
                } else if (part.type === 'text') {
                  continuationFilter.push(part.delta);
                }
              }
              continuationFilter.flush();
              toolCalls.push(event.call);
              stepTools.prefetch(event.call);
            } else if (event.type === 'usage') {
              sawUsage = true;
              const u = event.usage;
              session.tokensUsed +=
                u.input + u.output + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.reasoning ?? 0);
              this.deps.observations.lastObservedWorkerContext.set(ctx.subagentId, {
                inputTokens: u.input,
                cacheReadTokens: u.cacheRead ?? 0,
                cacheWriteTokens: u.cacheWrite ?? 0,
                outputTokens: u.output,
                contextWindowTokens: subWindowLimit,
                model: lastCandidateInfo.model,
                providerId: lastCandidateInfo.providerId,
                observedAtMs: Date.now(),
                inFlight: true,
              });
              const costUsd = resolveStepCostUsd(
                u,
                this.deps.router.getPricingForModel(lastCandidateInfo.model, {
                  providerId: lastCandidateInfo.providerId,
                  profileId: lastCandidateInfo.profileId,
                }),
              );
              this.deps.db.recordUsage({
                userId: params.userId,
                agentId: conv.id,
                subagentId: ctx.subagentId,
                providerId: lastCandidateInfo.providerId,
                profileId: lastCandidateInfo.profileId,
                model: lastCandidateInfo.model,
                kind: 'subagent',
                input: u.input,
                output: u.output,
                cacheRead: u.cacheRead,
                cacheWrite: u.cacheWrite,
                reasoning: u.reasoning,
                latencyMs: Math.max(1, Date.now() - stepStartMs),
                ttftMs: stepFirstTokenMs !== null ? Math.max(0, stepFirstTokenMs - stepStartMs) : undefined,
                generationMs: stepFirstTokenMs !== null ? Math.max(1, Date.now() - stepFirstTokenMs) : undefined,
                ...(costUsd !== null ? { costUsd } : {}),
              });
            }
          }
        } catch (streamErr) {
          stepTools.discardAll();
          if (ctx.signal.aborted) {
            return session.abort(ctx, messages);
          }
          const errMsg = streamErr instanceof Error ? streamErr.message : String(streamErr);
          const errStatus =
            streamErr && typeof streamErr === 'object' && 'status' in streamErr
              ? Number((streamErr as { status?: unknown }).status)
              : undefined;
          const errCode =
            streamErr && typeof streamErr === 'object' && 'code' in streamErr
              ? String((streamErr as { code?: unknown }).code ?? '')
              : undefined;
          if (
            textAccum.trim().length === 0 &&
            toolCalls.length === 0 &&
            autoCompactWorker &&
            workerOverflowRetries < MAX_WORKER_OVERFLOW_RETRIES &&
            isInputTokenLimitError({ status: errStatus, code: errCode, message: errMsg })
          ) {
            workerOverflowRetries += 1;
            const compacted = await compactMessagesInPlaceForOverflow({
              agentId: conv.id,
              messages,
              attempt: workerOverflowRetries,
              summarizer: this.deps.summarizer,
              useLlm: !this.deps.isDemoLlmMode(),
              signal: ctx.signal,
              streamSummaryFn: this.deps.isDemoLlmMode() ? undefined : (p) => this.deps.summaries.streamSummaryText(p),
            });
            if (ctx.signal.aborted) {
              return session.abort(ctx, messages);
            }
            if (compacted) {
              clearWorkerContinuation();
              messages.splice(0, messages.length, ...compacted.messages);
              workerSentState = null;
              workerCompactionSeq++;
              this.deps.observations.lastObservedWorkerContext.delete(ctx.subagentId);
              session.persist(ctx, 'running', messages);
              turnState.stepIndex = Math.max(-1, turnState.stepIndex - 1);
              continue;
            }
          }
          const userErr = formatUserFacingTurnError(streamErr, params.prompt);
          if (userErr !== errMsg) {
            console.warn(`[rokbot-host] worker failed for ${conv.id} (subagent=${ctx.subagentId}): ${errMsg}`);
          }
          return session.fail(ctx, messages, finalText, userErr);
        }
        for (const part of subThinkSplitter.finish()) {
          if (part.type === 'discard-prefix-as-reasoning') {
            continuationFilter.reset();
            textAccum = '';
          } else if (part.type === 'text') {
            continuationFilter.push(part.delta);
          }
        }
        continuationFilter.flush();
        if (!sawUsage && (textAccum.length > 0 || toolCalls.length > 0)) {
          const estIn = Math.max(16, Math.ceil(estimateChatMessagesSize(workerPlan.messages).tokens));
          const estOut = Math.max(8, Math.ceil(textAccum.length / 4));
          session.tokensUsed += estIn + estOut;
          this.deps.db.recordUsage({
            userId: params.userId,
            agentId: conv.id,
            subagentId: ctx.subagentId,
            providerId: lastCandidateInfo.providerId,
            profileId: lastCandidateInfo.profileId,
            model: lastCandidateInfo.model,
            kind: 'subagent',
            input: estIn,
            output: estOut,
            latencyMs: Math.max(1, Date.now() - stepStartMs),
            ttftMs: stepFirstTokenMs !== null ? Math.max(0, stepFirstTokenMs - stepStartMs) : undefined,
            generationMs: stepFirstTokenMs !== null ? Math.max(1, Date.now() - stepFirstTokenMs) : undefined,
          });
        }

        workerSentState = workerPlan.nextSentState;
        this.deps.contextCacheTracker.record(
          { scope: `${lastCandidateInfo.providerId}\n${lastCandidateInfo.model}`, prefixMessages: workerPlan.messages },
          this.deps.observations.lastObservedWorkerContext.get(ctx.subagentId)?.cacheReadTokens,
        );
        ctx.recordStep();
        session.stepsCompleted += 1;
        if (textAccum.trim()) {
          finalText = textAccum.trim();
          // New text after an earlier non-terminal SendToUser only invalidates prior delivery when
          // the worker actually continues with substantive non-bookkeeping tool calls (never on
          // terminal closing summaries or memory/file bookkeeping follow-ups).
          if (
            session.deliveredToUser &&
            !session.endAfterSendToUser &&
            toolCalls.some((tc) => !isWorkerBookkeepingTool(tc.name))
          ) {
            session.deliveredToUser = false;
          }
        }
        if (toolCalls.length === 0 || ctx.signal.aborted) {
          stepTools.discardAll();
          loopBrokeEarly = true;
          break;
        }

        clearWorkerContinuation();
        messages.push({ role: 'assistant', content: textAccum, toolCalls });
        try {
          await stepTools.execute(toolCalls, workerPlan.messages);
        } catch (err) {
          // In-flight reads can reject on cancellation before the next loop checkpoint.
          if (ctx.signal.aborted) return session.abort(ctx, messages);
          if (err instanceof WorkerWallClockTimeoutError) {
            return session.fail(ctx, messages, finalText, err.message);
          }
          throw err;
        }
        if (session.deadlineMs > 0 && Date.now() >= session.deadlineMs) {
          return session.fail(ctx, messages, finalText, formatWorkerTimeoutMessage(session.timeoutMs));
        }

        session.persist(ctx, 'running', messages);
        lastStepExecutedToolCalls = toolCalls.length > 0;
        if (session.endAfterSendToUser) {
          loopBrokeEarly = true;
          break;
        }
        const loopCheck = checkForAgentMessageLooping({
          currentMessages: messages,
          isToolCall: true,
          minRepetitions: 3,
          shouldOnlyCheckToolArgs: true,
        });
        if (loopCheck.loopDetected) {
          if (turnState.onMultiMessageLoopDetected() === 'nudge') {
            messages.push(
              createLoopReminderMessage({
                kind: loopCheck.loopKind,
                evidenceFingerprint: loopCheck.evidenceFingerprint,
              }),
            );
          } else {
            loopBrokeEarly = true;
            break;
          }
        }
      }

      if (ctx.signal.aborted) {
        return session.abort(ctx, messages);
      }
      if (!loopBrokeEarly && lastStepExecutedToolCalls) {
        messages.push({ role: 'user', content: createMaxStepsWrapUpPrompt(maxSteps) });
        let wrapUpText = '';
        const wrapThinkSplitter = new ThinkTagSplitter();
        const wrapStepStartMs = Date.now();
        let wrapFirstTokenMs: number | null = null;
        try {
          const wrapPlan = await planWorker();
          for await (const { event, candidate } of this.deps.router.streamWithFallback(
            speaker.id,
            {
              messages: wrapPlan.messages,
              tools: [],
              signal: ctx.signal,
              metadata: {
                agentId: conv.id,
                botId: speaker.id,
                botName: speaker.name,
                subagentType: params.subagentType,
                subagentId: ctx.subagentId,
                ...(params.userId ? { tenantKey: params.userId } : {}),
                ...(context.shareParentCacheKey ? { forkShareParentCache: true } : {}),
              },
            },
            subScenario,
            routeSnapshot,
            wrapPlan.selectMessagesForProvider,
          )) {
            lastCandidateInfo = {
              providerId: candidate.providerId,
              profileId: candidate.profileId,
              model: candidate.model,
            };
            if (event.type === 'discard-prefix-as-reasoning') {
              wrapUpText = '';
            } else if (event.type === 'text') {
              if (wrapFirstTokenMs === null && event.delta.length > 0) wrapFirstTokenMs = Date.now();
              for (const part of wrapThinkSplitter.push(event.delta)) {
                if (part.type === 'discard-prefix-as-reasoning') wrapUpText = '';
                else if (part.type === 'text') wrapUpText += part.delta;
              }
            } else if (event.type === 'usage') {
              const u = event.usage;
              session.tokensUsed +=
                u.input + u.output + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.reasoning ?? 0);
              const costUsd = resolveStepCostUsd(
                u,
                this.deps.router.getPricingForModel(lastCandidateInfo.model, {
                  providerId: lastCandidateInfo.providerId,
                  profileId: lastCandidateInfo.profileId,
                }),
              );
              this.deps.db.recordUsage({
                userId: params.userId,
                agentId: conv.id,
                subagentId: ctx.subagentId,
                providerId: lastCandidateInfo.providerId,
                profileId: lastCandidateInfo.profileId,
                model: lastCandidateInfo.model,
                kind: 'subagent',
                input: u.input,
                output: u.output,
                cacheRead: u.cacheRead,
                cacheWrite: u.cacheWrite,
                reasoning: u.reasoning,
                latencyMs: Math.max(1, Date.now() - wrapStepStartMs),
                ttftMs: wrapFirstTokenMs !== null ? Math.max(0, wrapFirstTokenMs - wrapStepStartMs) : undefined,
                generationMs: wrapFirstTokenMs !== null ? Math.max(1, Date.now() - wrapFirstTokenMs) : undefined,
                ...(costUsd !== null ? { costUsd } : {}),
              });
            }
          }
          ctx.signal.throwIfAborted();
          workerSentState = wrapPlan.nextSentState;
          this.deps.contextCacheTracker.record({
            scope: `${lastCandidateInfo.providerId}\n${lastCandidateInfo.model}`, prefixMessages: wrapPlan.messages,
          });
          for (const part of wrapThinkSplitter.finish()) {
            if (part.type === 'discard-prefix-as-reasoning') wrapUpText = '';
            else if (part.type === 'text') wrapUpText += part.delta;
          }
        } catch {
          if (ctx.signal.aborted) {
            return session.abort(ctx, messages);
          }
        }
        if (ctx.signal.aborted) {
          return session.abort(ctx, messages);
        }
        const trimmed = wrapUpText.trim();
        finalText = trimmed || createSubagentMaxStepsFallbackText(maxSteps);
      }
      return session.finish(ctx, messages, finalText);
    });
  }
}
