import type {
  AdaptiveTier,
  ModelCatalogSyncResult,
  ModelModality,
  ModelPricingPerMillion,
  ModelProfile,
  ModelProvider,
  ModelTestResult,
  ScenarioKey,
  ScenarioRoute,
  SyncedModelEntry,
} from '@rokbot/protocol';
import {
  exportUsagePricesFile,
  getModelsDevCatalogMeta,
  resolveModelPricing,
  resolveModelReference,
  setModelsDevCacheDir,
  syncModelsDevCatalog,
} from './model-pricing.js';
import type { HostDatabase } from '../storage/db.js';
import { modelSupportsNativeVision } from './model-catalog.js';
import type { MagpiePluginHost } from './magpie-plugin-host.js';
import { OAuthTransientError, type ModelOAuthManager } from './oauth-providers.js';
import { isTransientNetworkError } from '../util/fetch-retry.js';
import { computeSessionPromptCacheKey } from './providers/canonical-json.js';
import { createCursorChatFetch } from './providers/cursor-adapter.js';
import { DemoLlmProvider } from './providers/demo.js';
import { createProvider, type DecisionProvider } from './providers/index.js';
import {
  isInputTokenLimitError,
  isQuotaExhaustedError,
  parseContextLimitDetailsFromError,
} from './providers/model-errors.js';
import { clampSupportedEffort, summaryThresholdFor } from './providers/model-policy.js';
import {
  computeRetryBackoffMs,
  isRetryableRateLimitOrOverload,
  resolveMaxRetryAfterMs,
  resolveMaxTransientRetries,
  resolveRetryBudget,
} from './engine/retry-policy.js';
import {
  createProviderAdaptationState,
  ProviderError,
  type FetchLike,
  type LlmProvider,
  type ProviderAdaptationState,
  type StreamEvent,
  type StreamRequest,
} from './providers/types.js';
import { addCustomCatalogModel, listModelCatalog, readSyncedCatalog, syncModelCatalog } from './router-catalog.js';
import { parseModelConfig, publicModelConfig } from './router-config.js';
import { buildOAuthHeaders, resolveActiveProviderCredentials, type ProviderRuntime } from './router-credentials.js';
import { classifyAdaptiveRoute, resolveDecisionProvider } from './router-decision.js';
import { probeModelProfile } from './router-probe.js';
import { configuredContextLimits, patchModelProfile, resolveEffectiveProfileEfforts } from './router-profiles.js';

export {
  maskApiKeyPreview,
  normalizeApiKeyInput,
  normalizeOpenRouterBaseUrl,
  resolveActiveProviderCredentials,
} from './router-credentials.js';

export const OBSERVED_CEILING_TTL_MS = 6 * 60 * 60 * 1000;
export const OBSERVED_PERSIST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_OBSERVED_CEILINGS = 256;
export const MAX_ROUTE_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_ADAPTATIONS = 256;
const MAX_ROUTE_PINS = 256;
const OBSERVED_CEILINGS_SCOPE = 'model_observed_ceilings';

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface ObservedCeilingEntry {
  contextWindowTokens: number;
  summaryThresholdTokens: number;
  observedAt: number;
  confirmCount: number;
  persisted: boolean;
}

function candidateAdaptationKey(apiFormat: string, baseUrl: string, model: string): string {
  return `${apiFormat}\n${baseUrl}\n${model}`;
}

export interface ResolvedCandidate {
  providerId: string;
  profileId: string;
  model: string;
  effort: string;
  efforts?: readonly string[];
  contextWindowTokens: number;
  summaryThresholdTokens: number;
  contextMode?: 'auto' | 'manual';
  supportsVision?: boolean;
  inputModalities?: string[];
  provider: LlmProvider;
  providerConfig?: ModelProvider;
}

export interface TurnRouteSnapshot {
  agentId: string;
  scenario?: ScenarioKey;
  revision: number;
  orderedItems: { profileId: string; effort: string }[];
}

export interface RoutingLogEntry {
  atMs: number;
  agentId: string;
  scenario?: string;
  profileId: string;
  providerId: string;
  model: string;
  attempt: number;
  ok: boolean;
  label?: string | null;
  latencyMs?: number;
  error?: string;
}

export class ModelRouter {
  private readonly routingLog: RoutingLogEntry[] = [];
  private readonly demoProvider = new DemoLlmProvider('prov-demo');
  private readonly providerCooldownUntil = new Map<string, number>();
  private readonly routeCooldownUntil = new Map<string, number>();
  private readonly adaptationStates = new Map<string, ProviderAdaptationState>();
  private readonly observedCeilings = new Map<string, ObservedCeilingEntry>();
  private readonly pinnedCandidate = new Map<string, { profileId: string; primaryProfileId: string; expiresAtMs: number }>();
  private readonly routePinUsers = new Map<string, { active: number }>();
  private readonly activeUserRequests = new Map<string, number>();
  private readonly activeProviderRequests = new Map<string, number>();
  private readonly runtime: ProviderRuntime;

  constructor(
    private readonly db: HostDatabase,
    private readonly opts: {
      forceDemo?: boolean;
      fetchImpl?: FetchLike;
      oauthManager?: ModelOAuthManager;
      magpiePlugins?: MagpiePluginHost;
      transientRetryDelaysMs?: number[];
    } = {},
  ) {
    // Share the live integrations across async probes, catalog sync and streaming.
    this.runtime = {
      oauthManager: opts.oauthManager,
      magpiePlugins: opts.magpiePlugins,
      get fetchImpl() { return opts.fetchImpl; },
    };
    if (this.db.dataDir) {
      setModelsDevCacheDir(this.db.dataDir);
      if (process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC !== '1' && process.env.NODE_ENV !== 'test') {
        void syncModelsDevCatalog(this.db.dataDir, { fetchImpl: opts.fetchImpl as typeof fetch | undefined })
          .then((res) => {
            if (res.ok) {
              this.refreshExportedUsagePrices();
            }
          })
          .catch(() => {});
      }
      this.refreshExportedUsagePrices();
    }
  }

  refreshExportedUsagePrices(): void {
    try {
      const { config } = this.db.getModelConfigRow();
      const rawSynced = this.db.getJsonScope<Record<string, { models?: SyncedModelEntry[] }>>('model_catalog_synced_v2', {});
      exportUsagePricesFile(this.db.dataDir, config, rawSynced);
    } catch {
      // ignore if DB not yet initialized or closed
    }
  }

  getPricingForModel(
    modelId: string,
    opts: { providerId?: string; profileId?: string } = {},
  ): ModelPricingPerMillion | undefined {
    const { config } = this.db.getModelConfigRow();
    const profile = opts.profileId
      ? config.profiles.find((p) => p.id === opts.profileId)
      : config.profiles.find((p) => p.model === modelId && (!opts.providerId || p.providerId === opts.providerId));
    const provider = config.providers.find((p) => p.id === (opts.providerId ?? profile?.providerId));
    const rawSynced = this.db.getJsonScope<Record<string, { models?: SyncedModelEntry[] }>>('model_catalog_synced_v2', {});
    return resolveModelPricing(modelId, {
      profilePricing: profile?.pricing,
      dataDir: this.db.dataDir,
      providerId: provider?.id,
      provider,
      syncedCatalogs: rawSynced,
    });
  }

  getPricingCatalogMeta() {
    return getModelsDevCatalogMeta(this.db.dataDir);
  }

  setOAuthManager(oauthManager: ModelOAuthManager): void {
    this.runtime.oauthManager = oauthManager;
  }

  setMagpiePlugins(magpiePlugins: MagpiePluginHost): void {
    this.runtime.magpiePlugins = magpiePlugins;
  }

  isDemoForced(): boolean {
    if (this.opts.forceDemo) return true;
    return process.env.ROKBOT_DEMO_LLM === '1';
  }

  private isOAuthProviderConnected(p: ModelProvider): boolean {
    if (p.authType !== 'oauth' || !p.oauthAccountId) return false;
    if (this.runtime.oauthManager) {
      return this.runtime.oauthManager.hasConnectedAccount(p.oauthAccountId);
    }
    return p.oauthStatus !== 'expired' && p.oauthStatus !== 'error';
  }

  private isLocalProviderBaseUrl(baseUrl?: string): boolean {
    if (!baseUrl) return false;
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      return (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host === '[::1]' ||
        host === '0.0.0.0' ||
        host === 'host.docker.internal' ||
        host.endsWith('.local')
      );
    } catch {
      return false;
    }
  }

  hasRealConfiguredKey(): boolean {
    const { config } = this.db.getModelConfigRow();
    const defProfile = config.defaultRoute
      ? config.profiles.find((p) => p.id === config.defaultRoute?.profileId)
      : undefined;
    const defProvider = defProfile
      ? config.providers.find((p) => p.id === defProfile.providerId)
      : undefined;
    if (defProvider && defProvider.enabled !== false && defProvider.baseUrl !== 'demo://local') {
      if (defProvider.authType === 'oauth') {
        if (this.isOAuthProviderConnected(defProvider)) return true;
      } else {
        return true;
      }
    }
    return config.providers.some((p) => {
      if (p.enabled === false || p.baseUrl === 'demo://local') return false;
      if (p.authType === 'oauth') return this.isOAuthProviderConnected(p);
      return (
        Boolean(resolveActiveProviderCredentials(p).apiKey) ||
        p.authType === 'none' ||
        this.isLocalProviderBaseUrl(p.baseUrl)
      );
    });
  }

  resolveVoiceCallRoute(agentId: string): {
    mode: 'bot-voice' | 'global-voice' | 'bot-default';
    route: ScenarioRoute | null;
    hasDedicatedRoute: boolean;
  } {
    const { config } = this.db.getModelConfigRow();
    const validProfileIds = new Set(config.profiles.map((p) => p.id));
    const botVoice = config.botVoiceRoutes?.[agentId];
    if (botVoice?.profileId && validProfileIds.has(botVoice.profileId)) {
      return { mode: 'bot-voice', route: botVoice, hasDedicatedRoute: true };
    }
    const globalVoice = config.scenarioRoutes?.voiceCall;
    if (globalVoice?.profileId && validProfileIds.has(globalVoice.profileId)) {
      return { mode: 'global-voice', route: globalVoice, hasDedicatedRoute: true };
    }
    return { mode: 'bot-default', route: null, hasDedicatedRoute: false };
  }

  /**
   * Resolve the first enabled, non-demo, vision-capable candidate for read-only
   * voice live-screen inspection when the active voice call model is text-only.
   */
  resolveVisionFallbackCandidate(agentId: string): ResolvedCandidate | null {
    const scenarios: Array<ScenarioKey | undefined> = ['computerUse', 'subagent', undefined];
    for (const sc of scenarios) {
      const cands = this.resolveCandidates(agentId, sc);
      for (const cand of cands) {
        if (
          cand.supportsVision === true &&
          cand.providerId !== 'prov-demo' &&
          cand.providerConfig?.enabled !== false &&
          cand.providerConfig?.baseUrl !== 'demo://local'
        ) {
          return cand;
        }
      }
    }
    return null;
  }

  /**
   * Resolve the first enabled, non-demo, vision-capable candidate for background
   * watch-along screen observation. Prefers the voice route when multimodal.
   */
  resolveVisionObserverCandidate(agentId: string): ResolvedCandidate | null {
    const scenarios: Array<ScenarioKey | undefined> = ['voiceCall', 'subagent', 'computerUse', undefined];
    for (const sc of scenarios) {
      const cands = this.resolveCandidates(agentId, sc);
      for (const cand of cands) {
        if (
          cand.supportsVision === true &&
          cand.providerId !== 'prov-demo' &&
          cand.providerConfig?.enabled !== false &&
          cand.providerConfig?.baseUrl !== 'demo://local'
        ) {
          return cand;
        }
      }
    }
    return null;
  }

  /**
   * Resolve the first enabled, non-demo text candidate for compacting watch-along
   * scene logs into chapter summaries.
   */
  resolveFastTextSummaryCandidate(agentId: string): ResolvedCandidate | null {
    const scenarios: Array<ScenarioKey | undefined> = ['summarization', 'voiceCall', 'subagent', undefined];
    for (const sc of scenarios) {
      const cands = this.resolveCandidates(agentId, sc);
      for (const cand of cands) {
        if (
          cand.providerId !== 'prov-demo' &&
          cand.providerConfig?.enabled !== false &&
          cand.providerConfig?.baseUrl !== 'demo://local'
        ) {
          return cand;
        }
      }
    }
    return null;
  }

  isDemoForAgent(agentId: string, scenario?: ScenarioKey): boolean {
    if (this.isDemoForced()) return true;
    const cands = this.resolveCandidates(agentId, scenario);
    return (
      cands.length === 0 ||
      cands.every(
        (c) => c.providerId === 'prov-demo' || c.providerConfig?.baseUrl === 'demo://local',
      )
    );
  }

  needsModel(): boolean {
    if (this.isDemoForced()) return false;
    // Demo provider is ready out of the box when prov-demo is default
    const { config } = this.db.getModelConfigRow();
    return !config.defaultRoute || config.profiles.length === 0;
  }

  getPublicResponse(canConfigureModel: boolean) {
    return publicModelConfig(
      this.db,
      canConfigureModel,
      this.runtime.oauthManager,
      (provider) => this.isOAuthProviderConnected(provider),
      () => this.needsModel(),
    );
  }

  updateConfig(incoming: unknown, migrateLegacyRouting = false): ReturnType<ModelRouter['getPublicResponse']> {
    const nextConfig = parseModelConfig(this.db, incoming, migrateLegacyRouting);
    this.db.saveModelConfig(nextConfig, 'ok', null);
    this.providerCooldownUntil.clear();
    this.routeCooldownUntil.clear();
    this.adaptationStates.clear();
    this.pinnedCandidate.clear();
    this.routePinUsers.clear();
    this.refreshExportedUsagePrices();
    return this.getPublicResponse(true);
  }

  updateProfileQuick(
    profileId: string,
    patch: {
      contextWindowTokens?: number | null;
      summaryThresholdTokens?: number | null;
      contextMode?: 'auto' | 'manual';
      pricing?: ModelPricingPerMillion | null;
      resetPricing?: boolean;
      name?: string;
    },
  ): { profile: ModelProfile; response: ReturnType<ModelRouter['getPublicResponse']> } {
    const { config } = this.db.getModelConfigRow();
    const { next, nextConfig } = patchModelProfile(config, profileId, patch);
    this.db.saveModelConfig(nextConfig, 'ok', null);
    this.providerCooldownUntil.clear();
    this.routeCooldownUntil.clear();
    this.pinnedCandidate.clear();
    this.routePinUsers.clear();
    this.refreshExportedUsagePrices();

    const response = this.getPublicResponse(true);
    const enriched = response.config.profiles.find((p) => p.id === profileId) ?? next;
    return { profile: enriched, response };
  }

  clearAgentPins(agentId: string): void {
    const prefix = `${agentId}:`;
    for (const cache of [this.pinnedCandidate, this.routePinUsers]) {
      for (const key of cache.keys()) {
        if (key.startsWith(prefix)) cache.delete(key);
      }
    }
  }

  private trimRoutePins(): void {
    // Ordered by last success. Temporary overflow is limited to active streams.
    const now = Date.now();
    for (const [key, pin] of this.pinnedCandidate) {
      if (this.pinnedCandidate.size <= MAX_ROUTE_PINS && pin.expiresAtMs > now) break;
      if (!this.routePinUsers.has(key)) this.pinnedCandidate.delete(key);
    }
  }

  reloadFromDb(opts?: { agentId?: string }): ReturnType<ModelRouter['getPublicResponse']> {
    if (opts?.agentId) {
      this.clearAgentPins(opts.agentId);
    } else {
      this.providerCooldownUntil.clear();
      this.routeCooldownUntil.clear();
      this.adaptationStates.clear();
      this.pinnedCandidate.clear();
      this.routePinUsers.clear();
    }
    const row = this.db.getModelConfigRow();
    if (!opts?.agentId) {
      this.db.saveModelConfig(row.config, 'ok', null);
    }
    return this.getPublicResponse(true);
  }

  clearObservedContextCeilings(): void {
    this.observedCeilings.clear();
    try {
      this.db.setJsonScope(OBSERVED_CEILINGS_SCOPE, {});
    } catch {
      // ignore if DB closed
    }
  }

  private getAdaptationState(apiFormat: string, baseUrl: string, model: string): ProviderAdaptationState {
    const key = candidateAdaptationKey(apiFormat, baseUrl, model);
    let state = this.adaptationStates.get(key);
    if (state) {
      this.adaptationStates.delete(key);
      this.adaptationStates.set(key, state);
      return state;
    }
    state = createProviderAdaptationState();
    if (this.adaptationStates.size >= MAX_ADAPTATIONS) {
      const oldest = this.adaptationStates.keys().next().value;
      if (oldest !== undefined) this.adaptationStates.delete(oldest);
    }
    this.adaptationStates.set(key, state);
    return state;
  }

  getObservedContextCeiling(
    apiFormat: string,
    baseUrl: string,
    model: string,
    now = Date.now(),
  ): { contextWindowTokens: number; summaryThresholdTokens: number } | undefined {
    const key = candidateAdaptationKey(apiFormat, baseUrl, model);
    const mem = this.observedCeilings.get(key);
    if (mem && now - mem.observedAt < OBSERVED_CEILING_TTL_MS) {
      return {
        contextWindowTokens: mem.contextWindowTokens,
        summaryThresholdTokens: mem.summaryThresholdTokens,
      };
    }
    if (mem) this.observedCeilings.delete(key);
    try {
      const persisted = this.db.getJsonScope<Record<string, ObservedCeilingEntry>>(OBSERVED_CEILINGS_SCOPE, {});
      const entry = persisted[key];
      if (
        entry &&
        Number.isSafeInteger(entry.contextWindowTokens) &&
        entry.contextWindowTokens >= 1_024 &&
        now - entry.observedAt < OBSERVED_PERSIST_TTL_MS
      ) {
        return {
          contextWindowTokens: entry.contextWindowTokens,
          summaryThresholdTokens: entry.summaryThresholdTokens,
        };
      }
    } catch {
      // ignore read errors
    }
    return undefined;
  }

  recordObservedContextCeiling(
    cand: Pick<ResolvedCandidate, 'model' | 'contextWindowTokens' | 'providerConfig' | 'provider'>,
    errorMessage: string,
    maxTokens?: number,
    now = Date.now(),
  ): ObservedCeilingEntry | null {
    const parsed = parseContextLimitDetailsFromError(errorMessage);
    const observedLimit = parsed?.limit;
    if (!observedLimit || !Number.isSafeInteger(observedLimit) || observedLimit < 1_024) return null;
    const activeCred = cand.providerConfig ? resolveActiveProviderCredentials(cand.providerConfig) : undefined;
    const apiFormat = activeCred?.apiFormat ?? cand.providerConfig?.apiFormat ?? cand.provider.apiFormat;
    const baseUrl = activeCred?.baseUrl ?? cand.providerConfig?.baseUrl ?? '';
    const key = candidateAdaptationKey(apiFormat, baseUrl, cand.model);

    let existing = this.observedCeilings.get(key);
    if (existing && now - existing.observedAt >= OBSERVED_CEILING_TTL_MS) {
      this.observedCeilings.delete(key);
      existing = undefined;
    }

    const effectiveWindow = existing?.contextWindowTokens ?? cand.contextWindowTokens ?? 0;
    if (effectiveWindow > 0 && observedLimit > effectiveWindow) return null;

    const observedThreshold = summaryThresholdFor(observedLimit, {
      apiFormat,
      model: cand.model,
      maxTokens,
      outputReserve: parsed.reserve,
    });
    const nextWindow = existing ? Math.min(existing.contextWindowTokens, observedLimit) : observedLimit;
    const nextThreshold =
      nextWindow === observedLimit
        ? observedThreshold
        : Math.min(existing!.summaryThresholdTokens, observedThreshold);
    const confirmCount =
      existing && existing.contextWindowTokens === observedLimit ? existing.confirmCount + 1 : 1;
    const shouldPersist = Boolean(parsed.isComparison || confirmCount >= 2);
    const entry: ObservedCeilingEntry = {
      contextWindowTokens: nextWindow,
      summaryThresholdTokens: nextThreshold,
      observedAt: now,
      confirmCount,
      persisted: Boolean(existing?.persisted || shouldPersist),
    };

    if (existing) {
      this.observedCeilings.delete(key);
    } else if (this.observedCeilings.size >= MAX_OBSERVED_CEILINGS) {
      for (const [k, v] of this.observedCeilings) {
        if (now - v.observedAt >= OBSERVED_CEILING_TTL_MS) this.observedCeilings.delete(k);
      }
      while (this.observedCeilings.size >= MAX_OBSERVED_CEILINGS) {
        const oldest = this.observedCeilings.keys().next().value;
        if (oldest === undefined) break;
        this.observedCeilings.delete(oldest);
      }
    }
    this.observedCeilings.set(key, entry);

    if (shouldPersist) {
      try {
        const all = this.db.getJsonScope<Record<string, ObservedCeilingEntry>>(OBSERVED_CEILINGS_SCOPE, {});
        all[key] = entry;
        this.db.setJsonScope(OBSERVED_CEILINGS_SCOPE, all);
      } catch {
        // ignore persistence failure
      }
    }
    return entry;
  }

  snapshotRoute(agentId: string, scenario?: ScenarioKey): TurnRouteSnapshot {
    const { config, revision } = this.db.getModelConfigRow();
    const validProfileIds = new Set(config.profiles.map((p) => p.id));
    let scRoute: ScenarioRoute | undefined;
    if (scenario === 'voiceCall') {
      scRoute = this.resolveVoiceCallRoute(agentId).route ?? undefined;
    } else if (scenario) {
      const candidateSc = config.scenarioRoutes?.[scenario];
      if (candidateSc?.profileId && validProfileIds.has(candidateSc.profileId)) {
        scRoute = candidateSc;
      }
    }
    const baseRoute = config.botRoutes?.[agentId] ?? config.defaultRoute;
    const route = scRoute
      ? {
          profileId: scRoute.profileId,
          effort: scRoute.effort,
          fallbacks: baseRoute ? [{ profileId: baseRoute.profileId, effort: baseRoute.effort }, ...(baseRoute.fallbacks ?? [])] : [],
        }
      : baseRoute;

    const seenProfile = new Set<string>();
    const orderedItems: { profileId: string; effort: string }[] = [];
    if (route) {
      const pushOrdered = (profileId: string, effort: string) => {
        if (seenProfile.has(profileId)) return;
        seenProfile.add(profileId);
        orderedItems.push({ profileId, effort });
      };
      pushOrdered(route.profileId, route.effort || 'default');
      for (const f of route.fallbacks ?? []) {
        pushOrdered(f.profileId, f.effort || route.effort || 'default');
      }
    }
    return { agentId, scenario, revision, orderedItems };
  }

  async resolveDecisionProvider(opts?: {
    scenario?: ScenarioKey;
    providerId?: string;
    modelId?: string;
  }): Promise<{ provider: DecisionProvider; providerId: string; model: string } | null> {
    if (this.isDemoForced()) return null;
    const { config } = this.db.getModelConfigRow();
    return resolveDecisionProvider(config, this.runtime, () => this.getSyncedCatalogV2(), opts);
  }

  async resolveAdaptiveRouteSnapshot(
    agentId: string,
    promptText: string,
    opts?: { scenario?: ScenarioKey; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TurnRouteSnapshot & { adaptiveTier?: AdaptiveTier }> {
    const base = this.snapshotRoute(agentId, opts?.scenario);
    if (opts?.scenario || this.isDemoForced() || !promptText.trim()) {
      return base;
    }
    const { config } = this.db.getModelConfigRow();
    return classifyAdaptiveRoute(this, config, base, agentId, promptText, 'adaptiveRouting', opts);
  }

  /**
   * Worker-only adaptive routing: keeps the main conversation thread pinned for KV cache
   * and persona stability, while choosing a cost/capability tier when launching background
   * or delegated worker sub-threads via an optional decision model (e.g. JEV).
   */
  async resolveWorkerAdaptiveRouteSnapshot(
    agentId: string,
    promptText: string,
    opts?: { baseScenario?: ScenarioKey; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TurnRouteSnapshot & { adaptiveTier?: AdaptiveTier }> {
    const base = this.snapshotRoute(agentId, opts?.baseScenario);
    if (this.isDemoForced() || !promptText.trim()) {
      return base;
    }
    const { config } = this.db.getModelConfigRow();
    if (opts?.baseScenario === 'computerUse' && config.scenarioRoutes?.computerUse?.profileId) {
      return base;
    }
    return classifyAdaptiveRoute(this, config, base, agentId, promptText, 'workerAdaptiveRouting', opts);
  }

  resolveCandidates(agentId: string, scenario?: ScenarioKey, snapshot?: TurnRouteSnapshot): ResolvedCandidate[] {
    const { config } = this.db.getModelConfigRow();
    const ordered = snapshot ? snapshot.orderedItems : this.snapshotRoute(agentId, scenario).orderedItems;

    if (ordered.length === 0) {
      return [
        {
          providerId: 'prov-demo',
          profileId: 'prof-demo',
          model: 'rokbot-demo-1',
          effort: 'default',
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 96_000,
          supportsVision: false,
          provider: this.demoProvider,
        },
      ];
    }

    const now = Date.now();
    const syncedCatalogs = this.getSyncedCatalogV2();
    const healthy: ResolvedCandidate[] = [];
    const cooled: ResolvedCandidate[] = [];
    const disabledCands: ResolvedCandidate[] = [];
    const seenProfileIds = new Set<string>();
    let routeSummaryDisabled = false;
    const queue = [...ordered];
    for (let qi = 0; qi < queue.length; qi++) {
      const item = queue[qi]!;
      if (seenProfileIds.has(item.profileId)) continue;
      seenProfileIds.add(item.profileId);
      const profile = config.profiles.find((p) => p.id === item.profileId);
      if (!profile) continue;
      const provCfg = config.providers.find((p) => p.id === profile.providerId);
      if (!provCfg) continue;

      if (provCfg.fallbackProfileId && !seenProfileIds.has(provCfg.fallbackProfileId)) {
        queue.push({ profileId: provCfg.fallbackProfileId, effort: 'default' });
      }

      const activeCred = resolveActiveProviderCredentials(provCfg);
      const useDemo =
        this.isDemoForced() ||
        provCfg.baseUrl === 'demo://local' ||
        (!activeCred.apiKey && provCfg.authType !== 'oauth' && provCfg.id === 'prov-demo');

      const provider = useDemo
        ? new DemoLlmProvider(provCfg.id)
        : createProvider(
            {
              id: provCfg.id,
              name: provCfg.name,
              apiFormat: activeCred.apiFormat,
              baseUrl: activeCred.baseUrl,
              apiKey: activeCred.apiKey,
              authMode: provCfg.authType === 'oauth' ? 'oauth' : 'api-key',
              ...(provCfg.oauthProviderId ? { oauthProviderId: provCfg.oauthProviderId } : {}),
              ...(activeCred.headers ? { headers: activeCred.headers } : {}),
            },
            this.runtime.fetchImpl,
          );

      const configuredLimits = configuredContextLimits(profile);
      const baseCtx =
        provCfg.modelContextWindows?.[profile.model] ??
        configuredLimits.contextWindowTokens ??
        provCfg.defaultContextWindowTokens ??
        128_000;
      const baseSummary = configuredLimits.summaryThresholdTokens === 0
        ? 0
        : provCfg.modelSummaryThresholds?.[profile.model] ??
          configuredLimits.summaryThresholdTokens ??
          provCfg.defaultSummaryThresholdTokens ??
          Math.round(baseCtx * 0.75);
      const observed = this.getObservedContextCeiling(activeCred.apiFormat, activeCred.baseUrl, profile.model, now);
      const effectiveCtx = observed ? Math.min(baseCtx, observed.contextWindowTokens) : baseCtx;
      const effectiveSummary = observed
        ? Math.min(baseSummary, observed.summaryThresholdTokens, Math.max(1, effectiveCtx - 1))
        : baseSummary;
      // Resolve the primary's policy before cooldown sorting and fallback pinning.
      // A temporary failover cannot opt a manual conversation into summarization.
      const primary = item.profileId === ordered[0]?.profileId;
      if (primary) routeSummaryDisabled = profile.contextMode === 'manual' || effectiveSummary === 0;
      const syncedList = syncedCatalogs[provCfg.id]?.models;
      const effectiveEfforts = resolveEffectiveProfileEfforts(profile, syncedList);
      const clampedEffort = clampSupportedEffort(item.effort, effectiveEfforts) ?? item.effort;
      const modelLower = profile.model.toLowerCase();
      const syncedHit = Array.isArray(syncedList)
        ? syncedList.find((m) => m && typeof m.id === 'string' && m.id.toLowerCase() === modelLower)
        : undefined;
      const refInputModalities =
        syncedHit && Array.isArray(syncedHit.inputModalities) && syncedHit.inputModalities.length > 0
          ? syncedHit.inputModalities
          : resolveModelReference(profile.model, {
              dataDir: this.db.dataDir,
              providerId: provCfg.id,
              provider: provCfg,
              syncedCatalogs,
            }).inputModalities;
      const supportsVision =
        useDemo || provCfg.baseUrl === 'demo://local'
          ? false
          : modelSupportsNativeVision(profile.model, { inputModalities: refInputModalities });

      const cand: ResolvedCandidate = {
        providerId: provCfg.id,
        profileId: profile.id,
        model: profile.model,
        effort: clampedEffort,
        ...(effectiveEfforts.length > 0 ? { efforts: effectiveEfforts } : {}),
        contextWindowTokens: effectiveCtx,
        summaryThresholdTokens: effectiveSummary,
        contextMode: !primary && routeSummaryDisabled ? 'manual' : profile.contextMode,
        supportsVision,
        ...(refInputModalities && refInputModalities.length > 0 ? { inputModalities: refInputModalities } : {}),
        provider,
        providerConfig: provCfg,
      };
      if (provCfg.enabled === false) {
        disabledCands.push(cand);
        continue;
      }
      const provCoolUntil = this.providerCooldownUntil.get(provCfg.id) ?? 0;
      const routeCoolUntil = this.routeCooldownUntil.get(profile.id) ?? 0;
      if (Math.max(provCoolUntil, routeCoolUntil) > now) {
        cooled.push(cand);
      } else {
        healthy.push(cand);
      }
    }

    const out = healthy.length > 0 ? [...healthy, ...cooled] : cooled.length > 0 ? cooled : disabledCands;
    const pinKey = `${agentId}:${scenario ?? 'chat'}`;
    const pinned = this.pinnedCandidate.get(pinKey);
    if (pinned && pinned.expiresAtMs <= now && !this.routePinUsers.has(pinKey)) this.pinnedCandidate.delete(pinKey);
    const primaryProfileId = ordered[0]?.profileId ?? '';
    if (pinned && pinned.expiresAtMs > now && pinned.primaryProfileId === primaryProfileId) {
      const idx = out.findIndex((c) => c.profileId === pinned.profileId);
      if (
        idx > 0 &&
        Math.max(
          this.providerCooldownUntil.get(out[idx]!.providerId) ?? 0,
          this.routeCooldownUntil.get(out[idx]!.profileId) ?? 0,
        ) <= now
      ) {
        const [chosen] = out.splice(idx, 1);
        if (chosen) out.unshift(chosen);
      }
    }

    if (out.length === 0) {
      out.push({
        providerId: 'prov-demo',
        profileId: 'prof-demo',
        model: 'rokbot-demo-1',
        effort: 'default',
        contextWindowTokens: 128_000,
        summaryThresholdTokens: 96_000,
        supportsVision: false,
        provider: this.demoProvider,
      });
    }
    return out;
  }

  private async buildProviderForCandidate(
    cand: ResolvedCandidate,
    forceRefresh = false,
    reqCtx?: { agentId?: string; metadata?: Record<string, unknown> },
  ): Promise<LlmProvider> {
    const provCfg = cand.providerConfig;
    if (
      !this.isDemoForced() &&
      provCfg &&
      provCfg.baseUrl !== 'demo://local' &&
      provCfg.authType === 'oauth' &&
      provCfg.oauthAccountId &&
      this.runtime.oauthManager
    ) {
      const meta = await this.runtime.oauthManager.resolveAccessTokenWithMeta(provCfg.oauthAccountId, { forceRefresh }).catch((err) => {
        if (err instanceof ProviderError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof OAuthTransientError || isTransientNetworkError(err)) {
          throw new ProviderError(`OAuth token refresh network error: ${msg}`, null, true, provCfg.id);
        }
        throw new ProviderError(msg, 401, false, provCfg.id);
      });
      const oauthHeaders = buildOAuthHeaders(provCfg.oauthProviderId, meta.token, meta.chatgptAccountId);
      if (
        provCfg.oauthProviderId?.startsWith('magpie:') &&
        this.runtime.magpiePlugins &&
        provCfg.oauthAccountId
      ) {
        const mpId = provCfg.oauthProviderId.slice('magpie:'.length);
        const sessionMeta = {
          ...(reqCtx?.metadata ?? {}),
          ...(reqCtx?.agentId ? { agentId: reqCtx.agentId } : {}),
        };
        const sessionId =
          typeof sessionMeta.agentId === 'string' && sessionMeta.agentId.trim().length > 0
            ? computeSessionPromptCacheKey(cand.model, undefined, undefined, sessionMeta)
            : undefined;
        const rt = await this.runtime.magpiePlugins.createRuntimeFetch(mpId, provCfg.oauthAccountId, {
          ...(sessionId ? { sessionId } : {}),
          modelId: cand.model,
          ...(reqCtx?.agentId ? { agentId: reqCtx.agentId } : {}),
        });
        return createProvider(
          {
            id: provCfg.id,
            name: provCfg.name,
            apiFormat: provCfg.apiFormat,
            baseUrl: rt.baseUrl || provCfg.baseUrl,
            apiKey: rt.apiKey || meta.token,
            authMode: 'oauth',
            oauthProviderId: provCfg.oauthProviderId,
            headers: { ...(oauthHeaders ?? {}), ...(provCfg.headers ?? {}), ...rt.headers },
          },
          rt.fetchImpl ?? this.runtime.fetchImpl,
        );
      }
      const isCursor =
        provCfg.oauthProviderId === 'cursor' || provCfg.baseUrl.toLowerCase().includes('api2.cursor.sh');
      const fetchFn = isCursor
        ? await createCursorChatFetch(meta.token, { customFetchImpl: this.runtime.fetchImpl })
        : this.runtime.fetchImpl;
      return createProvider(
        {
          id: provCfg.id,
          name: provCfg.name,
          apiFormat: provCfg.apiFormat,
          baseUrl: provCfg.baseUrl,
          apiKey: meta.token,
          authMode: 'oauth',
          ...(provCfg.oauthProviderId ? { oauthProviderId: provCfg.oauthProviderId } : {}),
          ...((oauthHeaders || provCfg.headers) ? { headers: { ...(oauthHeaders ?? {}), ...(provCfg.headers ?? {}) } } : {}),
        },
        fetchFn,
      );
    }
    return cand.provider;
  }

  async *streamWithFallback(
    agentId: string,
    req: Omit<StreamRequest, 'model' | 'effort'> & { effort?: string },
    scenario?: ScenarioKey,
    snapshot?: TurnRouteSnapshot,
    selectMessagesForProvider?: (maxImages?: number) => StreamRequest['messages'],
  ): AsyncGenerator<{ event: StreamEvent; candidate: ResolvedCandidate }, void, void> {
    let candidates = this.resolveCandidates(agentId, scenario, snapshot);
    const ownerAgent = this.db.getAgentRecord(agentId);
    const ownerUserId = ownerAgent?.ownerUserId;
    const ownerUser = ownerUserId ? this.db.getUserById(ownerUserId) : null;
    const isAdmin = ownerUser?.role === 'admin';
    let acquiredUserSlot = false;
    let acquiredProviderId: string | null = null;

    if (ownerUserId) {
      const quota = this.db.getUserQuota(ownerUserId);
      if (!quota.enabled && !isAdmin) {
        throw new ProviderError('Account model quota is disabled by administrator', 429, false);
      }
      if (!isAdmin) {
        if (quota.allowedProfileIds && quota.allowedProfileIds.length > 0) {
          candidates = candidates.filter((c) => quota.allowedProfileIds!.includes(c.profileId));
        }
        if (quota.allowedProviderIds && quota.allowedProviderIds.length > 0) {
          candidates = candidates.filter((c) => quota.allowedProviderIds!.includes(c.providerId));
        }
        if (candidates.length === 0) {
          throw new ProviderError('No permitted model profile available for this account quota', 403, false);
        }
      }
      const nowMs = Date.now();
      if (quota.dailySpendLimitUsd !== null || quota.dailyTokenLimit !== null) {
        const daily = this.db.getUserSpendAndTokens(ownerUserId, nowMs - 86_400_000);
        if (quota.dailySpendLimitUsd !== null && daily.spendUsd >= quota.dailySpendLimitUsd) {
          throw new ProviderError(`Daily spend limit reached ($${quota.dailySpendLimitUsd.toFixed(2)})`, 429, false);
        }
        if (quota.dailyTokenLimit !== null && daily.totalTokens >= quota.dailyTokenLimit) {
          throw new ProviderError(`Daily token limit reached (${quota.dailyTokenLimit})`, 429, false);
        }
      }
      if (quota.monthlySpendLimitUsd !== null) {
        const monthly = this.db.getUserSpendAndTokens(ownerUserId, nowMs - 30 * 86_400_000);
        if (monthly.spendUsd >= quota.monthlySpendLimitUsd) {
          throw new ProviderError(`Monthly spend limit reached ($${quota.monthlySpendLimitUsd.toFixed(2)})`, 429, false);
        }
      }
      if (quota.concurrencyLimit !== null && quota.concurrencyLimit > 0) {
        const cur = this.activeUserRequests.get(ownerUserId) ?? 0;
        if (cur >= quota.concurrencyLimit) {
          throw new ProviderError(`Account concurrency limit reached (${quota.concurrencyLimit})`, 429, true);
        }
        this.activeUserRequests.set(ownerUserId, cur + 1);
        acquiredUserSlot = true;
      }
    }

    const pinKey = `${agentId}:${scenario ?? 'chat'}`;
    // Removing this identity on reset also fences a late completion for a
    // deleted agent, even if a new stream has since reused the same key.
    const users = this.routePinUsers.get(pinKey) ?? { active: 0 };
    users.active++;
    this.routePinUsers.set(pinKey, users);
    let lastError: unknown;

    try {
      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i]!;
        const activeKeyObj = cand.providerConfig?.apiKeys?.find((k) => k.active) ?? cand.providerConfig?.apiKeys?.[0];
        if (activeKeyObj?.spendLimitUsd && activeKeyObj.spendLimitUsd > 0) {
          const provSpend = this.db.getProviderSpendUsd(cand.providerId, Date.now() - 30 * 86_400_000);
          if (provSpend >= activeKeyObj.spendLimitUsd) {
            lastError = new ProviderError(`Provider key spend limit reached ($${activeKeyObj.spendLimitUsd.toFixed(2)})`, 429, false, cand.providerId);
            continue;
          }
        }
        if (activeKeyObj?.concurrencyLimit && activeKeyObj.concurrencyLimit > 0) {
          const curProv = this.activeProviderRequests.get(cand.providerId) ?? 0;
          if (curProv >= activeKeyObj.concurrencyLimit) {
            lastError = new ProviderError(`Provider key concurrency limit reached (${activeKeyObj.concurrencyLimit})`, 429, true, cand.providerId);
            continue;
          }
          this.activeProviderRequests.set(cand.providerId, curProv + 1);
          acquiredProviderId = cand.providerId;
        }
        let emittedVisibleOutput = false;
        let strippedParams = false;
        let retriedOAuth = false;
        let transientRetries = 0;
        const retryDelays = this.opts.transientRetryDelaysMs ?? [350, 1000];
        let activeProvider: LlmProvider | null = null;
        const activeCred = cand.providerConfig ? resolveActiveProviderCredentials(cand.providerConfig) : undefined;
        const adaptation = activeCred
          ? this.getAdaptationState(activeCred.apiFormat, activeCred.baseUrl, cand.model)
          : undefined;
        attemptLoop: while (true) {
        try {
          if (!activeProvider) {
            activeProvider = await this.buildProviderForCandidate(cand, false, {
              agentId,
              metadata: req.metadata,
            });
          }
          const effectiveMaxOutput =
            req.maxOutputTokens ??
            cand.providerConfig?.modelMaxOutputTokens?.[cand.model] ??
            cand.providerConfig?.defaultMaxOutputTokens;
          const effectiveIdleTimeout = req.idleTimeoutMs ?? cand.providerConfig?.timeoutMs;
          const maxImagesLimit =
            cand.providerConfig?.modelMaxImagesPerRequest?.[cand.model] ??
            cand.providerConfig?.defaultMaxImagesPerRequest;
          const effectiveMessages = (() => {
            // Planned requests own the final image selection, including on failover.
            if (selectMessagesForProvider) return selectMessagesForProvider(maxImagesLimit);
            if (!maxImagesLimit || maxImagesLimit <= 0) return req.messages;
            let remaining = maxImagesLimit;
            const out = req.messages.slice();
            for (let mi = out.length - 1; mi >= 0; mi--) {
              const m = out[mi]!;
              if (m.role !== 'user' || !m.images || m.images.length === 0) continue;
              if (remaining <= 0) {
                const droppedNote = '[Earlier image omitted due to request image limit]';
                out[mi] = {
                  ...m,
                  images: undefined,
                  content: m.content ? `${m.content}\n${droppedNote}` : droppedNote,
                };
              } else if (m.images.length > remaining) {
                out[mi] = { ...m, images: m.images.slice(-remaining) };
                remaining = 0;
              } else {
                remaining -= m.images.length;
              }
            }
            return out;
          })();
          // Buffer hidden pre-visible events (reasoning, signature, usage) until first text/tool-call/done
          // so retries/fallbacks never leak duplicate reasoning or double-counted usage downstream.
          const bufferedEvents: StreamEvent[] = [];
          const targetEffort = strippedParams ? 'default' : (req.effort ?? cand.effort);
          for await (const event of activeProvider.stream({
            ...req,
            messages: effectiveMessages,
            model: cand.model,
            effort: targetEffort,
            ...(strippedParams ? { temperature: undefined } : {}),
            ...(cand.efforts ? { efforts: cand.efforts } : {}),
            ...(adaptation ? { providerAdaptation: adaptation } : {}),
            ...(effectiveMaxOutput ? { maxOutputTokens: effectiveMaxOutput } : {}),
            ...(effectiveIdleTimeout ? { idleTimeoutMs: effectiveIdleTimeout } : {}),
            promptCache: req.promptCache ?? true,
            statelessReasoning: req.statelessReasoning ?? true,
          })) {
            if (!emittedVisibleOutput) {
              if (event.type === 'text' || event.type === 'tool-call') {
                emittedVisibleOutput = true;
                for (const prevEv of bufferedEvents) {
                  yield { event: prevEv, candidate: cand };
                }
                bufferedEvents.length = 0;
                yield { event, candidate: cand };
              } else if (event.type === 'done') {
                for (const prevEv of bufferedEvents) {
                  yield { event: prevEv, candidate: cand };
                }
                bufferedEvents.length = 0;
                yield { event, candidate: cand };
              } else if (event.type === 'discard-prefix-as-reasoning') {
                // No visible text has been forwarded yet during pre-visible buffering.
              } else {
                bufferedEvents.push(event);
              }
            } else {
              yield { event, candidate: cand };
            }
          }
          if (bufferedEvents.length > 0) {
            for (const prevEv of bufferedEvents) {
              yield { event: prevEv, candidate: cand };
            }
            bufferedEvents.length = 0;
          }
          this.providerCooldownUntil.delete(cand.providerId);
          this.routeCooldownUntil.delete(cand.profileId);
          if (this.routePinUsers.get(pinKey) === users) {
            this.pinnedCandidate.delete(pinKey);
            this.pinnedCandidate.set(pinKey, {
              profileId: cand.profileId,
              primaryProfileId: candidates[0]?.profileId ?? cand.profileId,
              expiresAtMs: Date.now() + 5 * 60_000,
            });
          }
          this.recordLog({
            atMs: Date.now(),
            agentId,
            scenario,
            profileId: cand.profileId,
            providerId: cand.providerId,
            model: cand.model,
            attempt: i + 1,
            ok: true,
          });
          return;
        } catch (err) {
          lastError = err;
          const errMsg = err instanceof Error ? err.message : String(err);
          const status = err instanceof ProviderError ? err.status : null;
          const code = err instanceof ProviderError ? err.code : undefined;
          const retryAfter = err instanceof ProviderError ? err.retryAfterMs : undefined;

          // Learn observed provider context ceilings from overflow errors.
          if (
            isInputTokenLimitError({ status, code, message: errMsg })
          ) {
            this.recordObservedContextCeiling(cand, errMsg, req.maxOutputTokens);
          }

          // OAuth 401 forced refresh + retry once before visible output starts
          if (
            activeProvider !== null &&
            !emittedVisibleOutput &&
            !retriedOAuth &&
            status === 401 &&
            !this.isDemoForced() &&
            cand.providerConfig?.authType === 'oauth' &&
            cand.providerConfig?.oauthAccountId &&
            this.runtime.oauthManager
          ) {
            retriedOAuth = true;
            try {
              activeProvider = await this.buildProviderForCandidate(cand, true, {
                agentId,
                metadata: req.metadata,
              });
              continue attemptLoop;
            } catch (refreshErr) {
              lastError = refreshErr;
            }
          }
          // Adaptive unsupported-param drop (only when the error explicitly names effort/temperature, never unrelated params)
          if (
            !emittedVisibleOutput &&
            !strippedParams &&
            status === 400 &&
            /(?:unsupported|unknown|invalid)[^\n]*(?:reasoning_effort|reasoning\.effort|\beffort\b|\btemperature\b)/i.test(errMsg) &&
            !/reasoning\.summary/i.test(errMsg)
          ) {
            strippedParams = true;
            continue attemptLoop;
          }

          // Transient TLS / socket disconnect / stream reset or last-resort 429/5xx auto-retry before surfacing error
          if (!emittedVisibleOutput && !req.signal?.aborted) {
            const isQuotaErrLocal = isQuotaExhaustedError({ status, code, message: errMsg });
            const isTransientNetwork = err instanceof ProviderError && err.retryable && status === null;
            const isTransientLastResort =
              err instanceof ProviderError &&
              isRetryableRateLimitOrOverload({
                status,
                code,
                retryable: err.retryable,
                isQuotaErr: isQuotaErrLocal,
              }) &&
              i + 1 >= candidates.length;
            const budget = resolveRetryBudget(scenario, req.retryBudget);
            const maxTransientRetries = isTransientNetwork
              ? retryDelays.length
              : isTransientLastResort
                ? resolveMaxTransientRetries(budget)
                : 0;
            if (transientRetries < maxTransientRetries) {
              const delayMs = isTransientLastResort
                ? computeRetryBackoffMs({
                    attempt: transientRetries,
                    retryAfterMs: retryAfter,
                    maxRetryAfterMs: resolveMaxRetryAfterMs(budget),
                    budget,
                  })
                : (retryDelays[transientRetries] ?? 500);
              transientRetries += 1;
              await sleepAbortable(delayMs, req.signal);
              if (!req.signal?.aborted) {
                continue attemptLoop;
              }
            }
          }

          const isQuotaErr = isQuotaExhaustedError({ status, code, message: errMsg });
          const now = Date.now();
          if (isQuotaErr) {
            this.providerCooldownUntil.set(cand.providerId, now + MAX_ROUTE_COOLDOWN_MS);
            // Skip subsequent candidates sharing the exact same exhausted API key.
            const exhaustedKey = cand.providerConfig?.apiKey;
            if (exhaustedKey) {
              const before = candidates.slice(0, i + 1);
              const later = candidates.slice(i + 1).filter((item) => item.providerConfig?.apiKey !== exhaustedKey);
              candidates = [...before, ...later];
            }
          } else if (
            status === 429 ||
            status === 503 ||
            status === 529 ||
            code === 'overloaded_error'
          ) {
            const waitMs =
              retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter, MAX_ROUTE_COOLDOWN_MS)
                : 15_000;
            this.routeCooldownUntil.set(cand.profileId, now + waitMs);
            this.providerCooldownUntil.set(cand.providerId, now + waitMs);
          } else if (status !== null && status >= 500) {
            this.routeCooldownUntil.set(cand.profileId, now + 15_000);
          } else if (status === 401 || status === 402 || status === 403) {
            this.providerCooldownUntil.set(cand.providerId, now + 60_000);
          }

          this.recordLog({
            atMs: now,
            agentId,
            scenario,
            profileId: cand.profileId,
            providerId: cand.providerId,
            model: cand.model,
            attempt: i + 1,
            ok: false,
            error: errMsg,
          });
          const retryable = err instanceof ProviderError ? err.retryable : false;
          const canFallback =
            retryable ||
            isQuotaErr ||
            status === 401 ||
            status === 402 ||
            status === 403 ||
            status === 404;
          if (!emittedVisibleOutput && canFallback && i + 1 < candidates.length && !req.signal?.aborted) {
            const backoffMs = Math.min(150, 30 * 2 ** i);
            await sleepAbortable(backoffMs, req.signal);
            if (!req.signal?.aborted) {
              break attemptLoop;
            }
          }
          throw lastError;
        }
      }
      if (acquiredProviderId) {
        const nextProv = (this.activeProviderRequests.get(acquiredProviderId) ?? 1) - 1;
        if (nextProv <= 0) this.activeProviderRequests.delete(acquiredProviderId);
        else this.activeProviderRequests.set(acquiredProviderId, nextProv);
        acquiredProviderId = null;
      }
    }

    if (lastError) throw lastError;
    } finally {
      if (--users.active === 0 && this.routePinUsers.get(pinKey) === users) this.routePinUsers.delete(pinKey);
      this.trimRoutePins();
      if (acquiredProviderId) {
        const nextProv = (this.activeProviderRequests.get(acquiredProviderId) ?? 1) - 1;
        if (nextProv <= 0) this.activeProviderRequests.delete(acquiredProviderId);
        else this.activeProviderRequests.set(acquiredProviderId, nextProv);
      }
      if (acquiredUserSlot && ownerUserId) {
        const nextUser = (this.activeUserRequests.get(ownerUserId) ?? 1) - 1;
        if (nextUser <= 0) this.activeUserRequests.delete(ownerUserId);
        else this.activeUserRequests.set(ownerUserId, nextUser);
      }
    }
  }

  private recordLog(entry: RoutingLogEntry): void {
    this.routingLog.push(entry);
    if (this.routingLog.length > 200) this.routingLog.shift();
  }

  recordDecisionLog(entry: {
    agentId: string;
    userId?: string;
    scenario: string;
    providerId: string;
    model: string;
    ok: boolean;
    label?: string | null;
    latencyMs?: number;
    usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    error?: string;
  }): void {
    this.recordLog({
      atMs: Date.now(),
      agentId: entry.agentId,
      scenario: entry.scenario,
      profileId: `${entry.providerId}/${entry.model}`,
      providerId: entry.providerId,
      model: entry.model,
      attempt: 1,
      ok: entry.ok,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.latencyMs !== undefined ? { latencyMs: entry.latencyMs } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    });
    if (this.db.db.open) {
      try {
        const resolvedUserId =
          entry.userId ??
          this.db.getAgentRecord(entry.agentId)?.ownerUserId ??
          this.db.getFirstAdminUser()?.id;
        if (resolvedUserId) {
          this.db.recordUsage({
            userId: resolvedUserId,
            agentId: entry.agentId,
            providerId: entry.providerId,
            profileId: `${entry.providerId}/${entry.model}`,
            model: entry.model,
            kind: 'decision',
            status: entry.ok ? 'ok' : 'error',
            input: entry.usage?.input ?? 0,
            output: entry.usage?.output ?? 0,
            cacheRead: entry.usage?.cacheRead ?? 0,
            cacheWrite: entry.usage?.cacheWrite ?? 0,
            ...(entry.latencyMs !== undefined ? { latencyMs: Math.max(1, Math.round(entry.latencyMs)) } : {}),
          });
        }
      } catch {
        // Best-effort usage ledger recording: never fail decision routing on DB edge cases.
      }
    }
  }

  getRoutingLog(): RoutingLogEntry[] {
    return [...this.routingLog];
  }

  async testProfile(
    input?:
      | string
      | {
          profileId?: string;
          providerId?: string;
          apiFormat?: 'openai' | 'openai-responses' | 'anthropic' | 'demo';
          baseUrl?: string;
          apiKey?: string;
          model?: string;
        },
  ): Promise<
    ModelTestResult & {
      replyPreview: string;
      statusCode?: number;
      message: string;
    }
  > {
    return probeModelProfile(this.db, this.runtime, input);
  }

  getSyncedCatalogV2(): Record<
    string,
    {
      models: SyncedModelEntry[];
      syncedAtMs: number;
      clientVersion?: string;
      source: 'live' | 'fallback';
      error?: string | null;
      counts: Record<ModelModality, number>;
    }
  > {
    return readSyncedCatalog(this.db);
  }

  addCustomCatalogModel(
    providerId: string,
    input: {
      model: string;
      modality?: ModelModality;
      displayName?: string;
      contextWindowTokens?: number;
      enableProfile?: boolean;
    },
  ): { entry: SyncedModelEntry; profileCreated?: ModelProfile } {
    return addCustomCatalogModel(this.db, providerId, input);
  }

  async syncCatalog(
    input:
      | string
      | {
          providerId?: string;
          apiFormat?: 'openai' | 'openai-responses' | 'anthropic';
          baseUrl?: string;
          apiKey?: string;
          autoImportChatProfiles?: boolean;
        },
  ): Promise<
    ModelCatalogSyncResult & {
      models?: SyncedModelEntry[];
      source?: 'live' | 'fallback';
      counts?: Record<ModelModality, number>;
      profilesUpdated?: boolean;
      clientVersion?: string;
    }
  > {
    return syncModelCatalog(this.db, this.runtime, () => this.refreshExportedUsagePrices(), input);
  }

  listCatalog() {
    return listModelCatalog(this.db, () => this.getSyncedCatalogV2());
  }
}
