import type { ScenarioKey } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import type { ChatHistory } from './chat-history.js';
import { autoCompactionThreshold } from './compaction.js';
import type { ContextObservations } from './context-observations.js';
import type { ContextPlan, SentPrefixState } from './context-planner.js';
import { estimateChatMessagesSize, partitionDeferredTools } from './engine/index.js';
import { resolvePromptCacheRetentionMs } from './prompt-retention.js';
import type { ChatMessage } from './providers/types.js';
import type { ModelRouter, ResolvedCandidate, TurnRouteSnapshot } from './router.js';
import type { ToolRunner } from './tools.js';
import type { TurnOptions } from './turn-options.js';
import { createStepTools } from './turn-step-tools.js';
import type { ToolInteraction } from './turn-tool-pause.js';

const CUA_MIDTURN_SWITCH_MAX_WARM_TOKENS = 64_000;

export interface StepRequestDeps {
  db: HostDatabase;
  router: ModelRouter;
  tools: ToolRunner;
  history: ChatHistory;
  lastObservedContext: ContextObservations['lastObservedContext'];
  planRequestContext: (agentId: string, messages: ChatMessage[], previous: SentPrefixState | null,
    maxContextTokens: number, signal: AbortSignal, scope: string, retentionMs: number, compactionSeq: number) => Promise<ContextPlan>;
}

/** Until the router emits its first event there is no provider to attribute reasoning to. */
export type StepCandidate = Omit<ResolvedCandidate, 'provider'> & { provider?: ResolvedCandidate['provider'] };

/** Resolve the route and tools once. Only the context planner constructs the provider messages. */
export function prepareStepRequest(deps: StepRequestDeps, params: ToolInteraction & {
  messages: ChatMessage[];
  sentState: SentPrefixState | null;
  scenario?: ScenarioKey;
  routeSnapshot: TurnRouteSnapshot;
  lastStepWasCuaVisual: boolean;
  dualBrainEnabled: boolean;
  turnOpts?: TurnOptions;
  shareParentPrefixForAutomation?: boolean;
  stepSignal: AbortSignal;
}) {
  const { speaker, userId, requestId, author, dualBrainEnabled, messages, stepSignal,
    sentState, lastStepWasCuaVisual, scenario, routeSnapshot } = params;
  const convId = params.conversation.id;
  const cuaFastEffortEnabled = process.env.ROKBOT_CUA_FAST_EFFORT !== '0';
  const forceMidTurnCuaFast = process.env.ROKBOT_CUA_FAST_EFFORT === 'force';
  const estimatedWarmTokens = sentState?.rebuiltTokens ?? estimateChatMessagesSize(messages).tokens;
  const freezeWarmEnvelope =
    !forceMidTurnCuaFast && estimatedWarmTokens >= CUA_MIDTURN_SWITCH_MAX_WARM_TOKENS;
  const configuredCuaRoute = deps.db.getModelConfigRow().config.scenarioRoutes?.computerUse;
  const stepScenario: ScenarioKey | undefined =
    lastStepWasCuaVisual && configuredCuaRoute?.profileId
      ? 'computerUse'
      : scenario;
  const stepRouteSnapshot =
    stepScenario === 'computerUse'
      ? deps.router.snapshotRoute(speaker.id, 'computerUse')
      : routeSnapshot;
  const activeCandidate = deps.router.resolveCandidates(speaker.id, stepScenario, stepRouteSnapshot)[0];
  const stepEffortOverride: string | undefined = (() => {
    if (!lastStepWasCuaVisual || !cuaFastEffortEnabled || freezeWarmEnvelope) return undefined;
    if (stepScenario === 'computerUse' && configuredCuaRoute?.effort && configuredCuaRoute.effort !== 'default') {
      return undefined;
    }
    const curEffort = String(activeCandidate?.effort ?? '').toLowerCase();
    // Respect explicit user-selected effort (e.g. medium/high/xhigh/max/ultra/persistent) unless force-overridden.
    if (!forceMidTurnCuaFast && curEffort !== '' && curEffort !== 'default' && curEffort !== 'auto') {
      return undefined;
    }
    if (curEffort === 'none' || curEffort === 'minimal' || curEffort === 'low') return undefined;
    if (activeCandidate?.efforts?.includes('low')) return 'low';
    return undefined;
  })();
  const prevObs = deps.lastObservedContext.get(convId);
  if (prevObs) {
    deps.lastObservedContext.set(convId, { ...prevObs, inFlight: true });
  } else if (activeCandidate) {
    deps.lastObservedContext.set(convId, {
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      contextWindowTokens: activeCandidate.contextWindowTokens ?? 128_000,
      model: activeCandidate.model,
      providerId: activeCandidate.providerId,
      providerName: activeCandidate.providerConfig?.name ?? activeCandidate.providerId,
      apiFormat: activeCandidate.providerConfig?.apiFormat ?? activeCandidate.provider?.apiFormat ?? 'unknown',
      observedAtMs: Date.now(),
      inFlight: true,
    });
  }
  const initialCandidate: StepCandidate = {
    providerId: 'prov-demo',
    profileId: 'prof-demo',
    model: 'rokbot-demo-1',
    effort: activeCandidate?.effort ?? 'default',
    contextWindowTokens: 128_000,
    summaryThresholdTokens: autoCompactionThreshold(activeCandidate),
  };

  // Two-phase KV-cache-preserving batch pruning + historical image eviction/optional compression.
  const windowLimit = activeCandidate?.contextWindowTokens ?? 128_000;
  const visionKey = activeCandidate?.supportsVision === true;
  const isProactiveTurn = Boolean(
    params.turnOpts?.proactiveTurn || params.turnOpts?.role === 'automation' || params.turnOpts?.isOnboarding,
  );
  const toolListingProactiveTurn = isProactiveTurn && !params.shareParentPrefixForAutomation;
  const allPermittedTools = deps.tools.getToolsForAgent(speaker.id, {
    conversationAgentId: convId,
    userId,
    modelSupportsVision: visionKey,
    proactiveTurn: toolListingProactiveTurn,
  });
  const activatedSet = deps.history.getEffectiveActivatedTools(convId);
  const partitionedTools = partitionDeferredTools(
    allPermittedTools,
    activatedSet,
    deps.history.getDeferredPartitionOptions(convId, speaker, false, userId),
  );
  const frontdeskResolved = dualBrainEnabled
    ? deps.history.resolveDualBrainFrontdeskTools(
        allPermittedTools,
        activatedSet,
        partitionedTools.deferredCatalog,
      )
    : null;
  const offeredTools = frontdeskResolved ? frontdeskResolved.offeredTools : partitionedTools.activeTools;
  const hasDeferredTools = offeredTools.some(t => t.name === 'ToolSearch' && (!t.source || t.source === 'builtin')) && (frontdeskResolved
    ? frontdeskResolved.onDemandCatalog.length > 0
    : partitionedTools.deferredActive);
  // Permitted direct calls do not change the schema. Only ToolSearch
  // explicitly activates additional schemas after permission filtering.
  const offeredToolNames = frontdeskResolved
    ? frontdeskResolved.offeredToolNames
    : new Set(allPermittedTools.map((t) => t.name));
  const stepTools = createStepTools(deps.tools, {
    speaker, userId, convId, requestId, author, dualBrainEnabled, offeredTools, offeredToolNames, stepSignal,
    modelSupportsVision: visionKey,
    proactiveTurn: isProactiveTurn,
  });
  const activeApiFormat = activeCandidate?.provider?.apiFormat ?? activeCandidate?.providerConfig?.apiFormat ?? '';
  const activeScope = `${activeCandidate?.providerId ?? initialCandidate.providerId}\n${activeCandidate?.model ?? initialCandidate.model}`;
  const cacheRetentionMs = resolvePromptCacheRetentionMs(
    activeApiFormat,
    activeCandidate?.model ?? initialCandidate.model,
  );
  const stepCompactionSeq = deps.db.getLatestActiveCompaction(convId)?.seq ?? 0;
  const plan = deps.planRequestContext(
    convId, messages, sentState, windowLimit, stepSignal, activeScope, cacheRetentionMs, stepCompactionSeq,
  );
  return {
    stepScenario, stepRouteSnapshot, stepEffortOverride, initialCandidate,
    offeredTools, offeredToolNames, hasDeferredTools, stepTools, stepCompactionSeq, plan,
  };
}
