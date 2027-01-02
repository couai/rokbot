import type { ScenarioKey } from '@rokbot/protocol';
import { getHostGuiCapabilityRevision } from '../box/host-os-drivers.js';
import type { HostDatabase } from '../storage/db.js';
import { observeToolPolicyRevision } from '../storage/tool-policy-revision.js';
import type { ChatHistory } from './chat-history.js';
import { autoCompactionThreshold } from './compaction.js';
import type { ContextObservations } from './context-observations.js';
import type { ContextPlan, SentPrefixState } from './context-planner.js';
import { estimateChatMessagesSize, partitionDeferredTools } from './engine/index.js';
import { normalizeExtraAllowedTools, resolveRoleToolPolicy } from './tools/role-policy.js';
import { filterImmutableToolCatalog, unwrapImmutableToolCatalog } from './tools/tool-lookup.js';
import { resolvePromptCacheRetentionMs } from './prompt-retention.js';
import type { ChatMessage, ToolSpec } from './providers/types.js';
import type { ModelRouter, ResolvedCandidate, TurnRouteSnapshot } from './router.js';
import type { ToolRunner } from './tools.js';
import type { TurnOptions } from './turn-options.js';
import { createStepTools } from './turn-step-tools.js';
import type { ToolInteraction } from './turn-tool-pause.js';

const CUA_MIDTURN_SWITCH_MAX_WARM_TOKENS = 64_000;

interface CachedStepToolSurface {
  offeredTools: ToolSpec[];
  baseToolCount: number;
  offeredToolNames: Set<string>;
  hasDeferredTools: boolean;
}

const STEP_TOOL_SURFACE_CACHE_MAX_VARIANTS = 8;
const stepToolSurfaceCache = new WeakMap<readonly ToolSpec[], Map<string, CachedStepToolSurface>>();

function createToolSurfaceCacheKey(
  activatedSet: ReadonlySet<string>,
  partOpts: ReturnType<ChatHistory['getDeferredPartitionOptions']>,
): string {
  const act = activatedSet.size > 0 ? [...activatedSet].join('\0') : '';
  return `${partOpts.enabled ? 1 : 0}|${partOpts.threshold ?? ''}|${partOpts.hideHeavyTools ? 1 : 0}|${partOpts.managedShell ? 1 : 0}|${partOpts.memoryEnabled ? 1 : 0}|${partOpts.isGroup ? 1 : 0}|${act}`;
}

export interface StepRequestDeps {
  db: HostDatabase;
  router: ModelRouter;
  tools: ToolRunner & { getToolPolicyRevision?: () => string | number };
  history: ChatHistory;
  lastObservedContext: ContextObservations['lastObservedContext'];
  planRequestContext: (agentId: string, messages: ChatMessage[], previous: SentPrefixState | null,
    maxContextTokens: number, signal: AbortSignal, scope: string, retentionMs: number, compactionSeq: number) => Promise<ContextPlan>;
}

/** Per-turn memoized tool surface and compaction sequence for `prepareStepRequest`. */
export interface StepRequestTurnCache {
  toolSurface?: {
    scopeKey: string;
    policyRevision: string;
    allPermittedTools: ToolSpec[];
    activatedSet: Set<string>;
    partOpts: ReturnType<ChatHistory['getDeferredPartitionOptions']>;
    offeredTools: ToolSpec[];
    baseToolCount: number;
    offeredToolNames: Set<string>;
    hasDeferredTools: boolean;
  };
  permittedCatalog?: {
    scopeKey: string;
    policyRevision: string;
    allPermittedTools: ToolSpec[];
    offeredToolNames: Set<string>;
  };
  rolePolicy?: {
    key: string;
    policy: ReturnType<typeof resolveRoleToolPolicy>;
  };
  compactionDefaults?: ReturnType<ModelRouter['getCompactionDefaults']>;
  compaction?: {
    convId: string;
    seq: number;
  };
  invalidateTools(): void;
  invalidateCompaction(): void;
}

/** Create a per-turn memoization container scoped to one `runTurnSteps` execution. */
export function createStepRequestTurnCache(): StepRequestTurnCache {
  return {
    invalidateTools() {
      this.toolSurface = undefined;
      this.permittedCatalog = undefined;
    },
    invalidateCompaction() {
      this.compaction = undefined;
    },
  };
}

const dbPolicyRevisionReaders = new WeakMap<object, () => string>();

/** Shared SQLite tool-policy revision observer (installs one unified trigger set per DB). */
export function observeStepToolPolicyRevision(db: HostDatabase['db']): () => string {
  return observeToolPolicyRevision(db);
}

function getDbPolicyRevisionReader(db: HostDatabase['db']): () => string {
  let reader = dbPolicyRevisionReaders.get(db);
  if (!reader) {
    reader = observeStepToolPolicyRevision(db);
    dbPolicyRevisionReaders.set(db, reader);
  }
  return reader;
}

function readTurnToolPolicyRevision(deps: StepRequestDeps, visionKey: boolean, convId: string): string | null {
  const db = deps.db?.db;
  if (db?.inTransaction) return null;
  const parts: Array<string | number | boolean | undefined> = [visionKey];
  const explicit = deps.tools.getToolPolicyRevision?.();
  if (explicit !== undefined) parts.push(explicit);
  if (db?.open && typeof db.exec === 'function' && typeof db.prepare === 'function') {
    parts.push(getDbPolicyRevisionReader(db)());
  }
  const runner = deps.tools as {
    connectors?: { pluginRegistry?: { getRevision?: () => number } };
    cuaRelay?: { getPluginToolsRevision?: () => number };
  };
  const hasLiveWorkers = (deps.db.getLiveWorkersForAgent?.(convId)?.length ?? 0) > 0;
  const hasLiveBgJobs =
    deps.db.getLiveBackgroundJobsForAgent?.(convId)?.some((j) => j.status === 'running') ?? false;
  parts.push(
    getHostGuiCapabilityRevision(),
    process.env.DISPLAY,
    process.env.WAYLAND_DISPLAY,
    process.env.ROKBOT_DEFERRED_TOOLS,
    runner.connectors?.pluginRegistry?.getRevision?.(),
    runner.cuaRelay?.getPluginToolsRevision?.(),
    hasLiveWorkers,
    hasLiveBgJobs,
  );
  return JSON.stringify(parts);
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
  dedupeHiddenReplies?: boolean;
  turnOpts?: TurnOptions;
  shareParentPrefixForAutomation?: boolean;
  stepSignal: AbortSignal;
  promoteSignal?: AbortSignal;
  defaultReplyTo?: () => string | undefined;
  targetUserEntryId?: string;
  turnCache?: StepRequestTurnCache;
}) {
  const { speaker, userId, requestId, author, messages, stepSignal,
    sentState, lastStepWasCuaVisual, scenario, routeSnapshot } = params;
  const convId = params.conversation.id;
  const cuaFastEffortEnabled = lastStepWasCuaVisual && process.env.ROKBOT_CUA_FAST_EFFORT !== '0';
  const forceMidTurnCuaFast = lastStepWasCuaVisual && process.env.ROKBOT_CUA_FAST_EFFORT === 'force';
  const configuredCuaRoute = lastStepWasCuaVisual
    ? deps.db.getModelConfigRow().config.scenarioRoutes?.computerUse
    : undefined;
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
    if (!lastStepWasCuaVisual || !cuaFastEffortEnabled) return undefined;
    if (!forceMidTurnCuaFast) {
      const estimatedWarmTokens = sentState?.rebuiltTokens ?? estimateChatMessagesSize(messages).tokens;
      if (estimatedWarmTokens >= CUA_MIDTURN_SWITCH_MAX_WARM_TOKENS) return undefined;
    }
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
    contextWindowTokens: activeCandidate?.contextWindowTokens ?? 128_000,
    summaryThresholdTokens: autoCompactionThreshold(
      activeCandidate,
      activeCandidate && 'compactionDefaults' in activeCandidate
        ? activeCandidate.compactionDefaults
        : (params.turnCache
            ? (params.turnCache.compactionDefaults ??= deps.router.getCompactionDefaults?.())
            : deps.router.getCompactionDefaults?.()),
    ),
  };

  // Two-phase KV-cache-preserving batch pruning + historical image eviction/optional compression.
  const windowLimit = activeCandidate?.contextWindowTokens ?? 128_000;
  const visionKey = activeCandidate?.supportsVision === true;
  const isProactiveTurn = Boolean(
    params.turnOpts?.proactiveTurn || params.turnOpts?.role === 'automation' || params.turnOpts?.isOnboarding,
  );
  const shareParentPrefix =
    Boolean(params.shareParentPrefixForAutomation) ||
    params.turnOpts?.role === undefined ||
    params.turnOpts?.role === 'parent';
  const toolListingProactiveTurn = isProactiveTurn && !shareParentPrefix;
  const isAutomationTurn = params.turnOpts?.role === 'automation' || Boolean(params.turnOpts?.automationRun);
  const automationIdKey = isAutomationTurn ? (params.turnOpts?.automationRun?.automationId?.trim() ?? '') : '';
  const extraAllowedKey = isAutomationTurn
    ? normalizeExtraAllowedTools(params.turnOpts?.automationRun?.extraAllowedTools).sort().join('\x01')
    : '';
  const rolePolicyKey = isAutomationTurn
    ? `${params.turnOpts?.role ?? ''}\0${automationIdKey}\0${extraAllowedKey}`
    : '';
  let rolePolicy: ReturnType<typeof resolveRoleToolPolicy>;
  if (params.turnCache?.rolePolicy?.key === rolePolicyKey) {
    rolePolicy = params.turnCache.rolePolicy.policy;
  } else {
    rolePolicy = resolveRoleToolPolicy(params.turnOpts?.role, params.turnOpts?.automationRun);
    if (params.turnCache) {
      params.turnCache.rolePolicy = { key: rolePolicyKey, policy: rolePolicy };
    }
  }
  const hideDeniedInIsolatedAutomation = isAutomationTurn && !params.shareParentPrefixForAutomation && rolePolicy.deny.size > 0;
  const toolScopeKey = `${convId}\0${speaker.id}\0${userId}\0${toolListingProactiveTurn ? 1 : 0}\0${hideDeniedInIsolatedAutomation ? 1 : 0}\0${rolePolicyKey}`;
  const policyRevision = params.turnCache ? readTurnToolPolicyRevision(deps, visionKey, convId) : null;
  const turnCachedSurface =
    params.turnCache &&
    policyRevision !== null &&
    params.turnCache.toolSurface?.scopeKey === toolScopeKey &&
    params.turnCache.toolSurface.policyRevision === policyRevision
      ? params.turnCache.toolSurface
      : undefined;

  let offeredTools: ToolSpec[];
  let baseToolCount: number;
  let offeredToolNames: Set<string>;
  let hasDeferredTools: boolean;

  if (turnCachedSurface) {
    offeredTools = turnCachedSurface.offeredTools;
    baseToolCount = turnCachedSurface.baseToolCount;
    offeredToolNames = turnCachedSurface.offeredToolNames;
    hasDeferredTools = turnCachedSurface.hasDeferredTools;
  } else {
    const cachedCatalog =
      params.turnCache &&
      policyRevision !== null &&
      params.turnCache.permittedCatalog?.scopeKey === toolScopeKey &&
      params.turnCache.permittedCatalog.policyRevision === policyRevision
        ? params.turnCache.permittedCatalog
        : undefined;
    let allPermittedTools: ToolSpec[];
    if (cachedCatalog) {
      allPermittedTools = cachedCatalog.allPermittedTools;
      offeredToolNames = cachedCatalog.offeredToolNames;
    } else {
      const basePermittedTools = deps.tools.getToolsForAgent(speaker.id, {
        conversationAgentId: convId,
        userId,
        modelSupportsVision: visionKey,
        proactiveTurn: toolListingProactiveTurn,
      });
      const policyFilterKey = hideDeniedInIsolatedAutomation
        ? `${[...rolePolicy.deny].sort().join('\0')}\x01${[...rolePolicy.selfScoped].sort().join('\0')}`
        : '';
      allPermittedTools = hideDeniedInIsolatedAutomation
        ? filterImmutableToolCatalog(
            basePermittedTools,
            policyFilterKey,
            (t) => !rolePolicy.deny.has(t.name) || rolePolicy.selfScoped.has(t.name),
          )
        : basePermittedTools;
      // Permitted direct calls do not change the schema. Only ToolSearch
      // explicitly activates additional schemas after permission filtering.
      offeredToolNames = new Set(allPermittedTools.map((t) => t.name));
      if (params.turnCache && policyRevision !== null) {
        params.turnCache.permittedCatalog = {
          scopeKey: toolScopeKey,
          policyRevision,
          allPermittedTools,
          offeredToolNames,
        };
      }
    }
    const activatedSet = deps.history.getEffectiveActivatedTools(convId);
    const partOpts = deps.history.getDeferredPartitionOptions(convId, speaker, false, userId);
    const surfaceKey = createToolSurfaceCacheKey(activatedSet, partOpts);
    const catalogIdentity = unwrapImmutableToolCatalog(allPermittedTools);
    let bySurface = stepToolSurfaceCache.get(catalogIdentity);
    let cachedSurface = bySurface?.get(surfaceKey);
    if (!cachedSurface) {
      const partitionedTools = partitionDeferredTools(allPermittedTools, activatedSet, partOpts);
      offeredTools = partitionedTools.activeTools;
      baseToolCount = partitionedTools.baseToolCount;
      hasDeferredTools =
        offeredTools.some(t => t.name === 'ToolSearch' && (!t.source || t.source === 'builtin')) &&
        partitionedTools.deferredActive;
      cachedSurface = { offeredTools, baseToolCount, offeredToolNames, hasDeferredTools };
      if (!bySurface) {
        bySurface = new Map();
        stepToolSurfaceCache.set(catalogIdentity, bySurface);
      } else if (bySurface.size >= STEP_TOOL_SURFACE_CACHE_MAX_VARIANTS) {
        const oldestKey = bySurface.keys().next().value;
        if (oldestKey !== undefined) bySurface.delete(oldestKey);
      }
      bySurface.set(surfaceKey, cachedSurface);
    } else {
      if (bySurface && bySurface.size > 1) {
        bySurface.delete(surfaceKey);
        bySurface.set(surfaceKey, cachedSurface);
      }
      offeredTools = cachedSurface.offeredTools;
      baseToolCount = cachedSurface.baseToolCount;
      offeredToolNames = cachedSurface.offeredToolNames;
      hasDeferredTools = cachedSurface.hasDeferredTools;
    }
    if (params.turnCache && policyRevision !== null) {
      params.turnCache.toolSurface = {
        scopeKey: toolScopeKey,
        policyRevision,
        allPermittedTools,
        activatedSet,
        partOpts,
        offeredTools,
        baseToolCount,
        offeredToolNames,
        hasDeferredTools,
      };
    }
  }
  const stepTools = createStepTools(deps.tools, {
    speaker, userId, convId, requestId, author,
    isHiddenTurn: params.dedupeHiddenReplies ?? Boolean(params.turnOpts?.hiddenPrompt),
    requireVisibleReply: Boolean(params.turnOpts?.requireVisibleReply),
    defaultReplyTo: params.defaultReplyTo,
    ...(params.targetUserEntryId ?? params.turnOpts?.targetUserEntryId
      ? { targetUserEntryId: params.targetUserEntryId ?? params.turnOpts?.targetUserEntryId }
      : {}),
    offeredTools, offeredToolNames, stepSignal,
    ...(params.promoteSignal ? { promoteSignal: params.promoteSignal } : {}),
    modelSupportsVision: visionKey,
    proactiveTurn: isProactiveTurn,
    role: params.turnOpts?.role,
    scenario: stepScenario ?? 'chat',
    automationRun: params.turnOpts?.automationRun,
    approvalExpiredFallback: params.turnOpts?.approvalExpiredFallback,
  });
  const activeApiFormat = activeCandidate?.provider?.apiFormat ?? activeCandidate?.providerConfig?.apiFormat ?? '';
  const activeScope = `${activeCandidate?.providerId ?? initialCandidate.providerId}\n${activeCandidate?.model ?? initialCandidate.model}`;
  const cacheRetentionMs = resolvePromptCacheRetentionMs(
    activeApiFormat,
    activeCandidate?.model ?? initialCandidate.model,
  );
  let stepCompactionSeq: number;
  if (params.turnCache?.compaction?.convId === convId) {
    stepCompactionSeq = params.turnCache.compaction.seq;
  } else {
    stepCompactionSeq = deps.db.getLatestActiveCompaction(convId)?.seq ?? 0;
    if (params.turnCache) {
      params.turnCache.compaction = { convId, seq: stepCompactionSeq };
    }
  }
  const plan = deps.planRequestContext(
    convId, messages, sentState, windowLimit, stepSignal, activeScope, cacheRetentionMs, stepCompactionSeq,
  );
  return {
    stepScenario, stepRouteSnapshot, stepEffortOverride, initialCandidate,
    offeredTools, baseToolCount, offeredToolNames, hasDeferredTools, stepTools, stepCompactionSeq, plan,
  };
}
