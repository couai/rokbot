import type {
  AdaptiveTier,
  CompactionDefaults,
  ContextMode,
  ModelCatalogSyncResult,
  ModelModality,
  ModelPricingPerMillion,
  ModelProfile,
  ModelProvider,
  ModelRoutingConfig,
  ModelTestResult,
  ScenarioKey,
  ScenarioRoute,
  SyncedModelEntry,
} from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import type { MagpiePluginHost } from './magpie-plugin-host.js';
import { getModelsDevCatalogMeta, setModelsDevCacheDir, syncModelsDevCatalog } from './model-pricing.js';
import type { ModelOAuthManager } from './oauth-providers.js';
import { createCursorChatFetch } from './providers/cursor-adapter.js';
import { DemoLlmProvider } from './providers/demo.js';
import { createProvider, type DecisionProvider } from './providers/index.js';
import type { FetchLike, LlmProvider, ProviderAdaptationState, StreamEvent, StreamRequest } from './providers/types.js';
import { addCustomCatalogModel, listModelCatalog, readSyncedCatalog, syncModelCatalog } from './router-catalog.js';
import { parseModelConfig, patchCompactionDefaults, publicModelConfig } from './router-config.js';
import { buildOAuthHeaders, type ProviderRuntime } from './router-credentials.js';
import { classifyAdaptiveRoute, resolveDecisionProvider } from './router-decision.js';
import { probeModelProfile } from './router-probe.js';
import { normalizeLegacyProfileContextModes, patchModelProfile } from './router-profiles.js';
import { clearResolvedCandidateCache, getCandidateCooldownUntil, resolveCandidates } from './router/candidates.js';
import {
  clearObservedContextCeilings,
  getAdaptationState,
  getObservedContextCeiling,
  recordObservedContextCeiling,
  type ObservedCeilingEntry,
} from './router/context-limits.js';
import {
  hasRealConfiguredKey,
  isLocalProviderBaseUrl,
  isOAuthProviderConnected,
  magpieRequestContext,
  resolveProviderToken,
} from './router/provider.js';
import { firstEnabledCandidate, resolveReviewRoute, resolveVoiceCallRoute, snapshotRoute } from './router/routes.js';
import { streamWithFallback } from './router/stream.js';
import type { ResolvedCandidate, RoutingLogEntry, TurnRouteSnapshot } from './router/types.js';
import { getPricingForModel, recordDecisionLog, refreshExportedUsagePrices } from './router/usage.js';

export {
  maskApiKeyPreview,
  normalizeApiKeyInput,
  normalizeOpenRouterBaseUrl,
  resolveActiveProviderCredentials,
} from './router-credentials.js';
export { MAX_OBSERVED_CEILINGS, OBSERVED_CEILING_TTL_MS, OBSERVED_PERSIST_TTL_MS } from './router/context-limits.js';
export { MAX_ROUTE_COOLDOWN_MS } from './router/stream.js';
export type { ResolvedCandidate, RoutingLogEntry, TurnRouteSnapshot } from './router/types.js';

const MAX_ROUTE_PINS = 256;
const MAX_OAUTH_PROVIDERS_CACHE = 64;

interface CachedOAuthProviderEntry {
  fetchImpl: FetchLike | undefined;
  oauthManager: ModelOAuthManager | undefined;
  provider: LlmProvider;
}

function buildOAuthProviderCacheKey(
  provCfg: ModelProvider,
  baseUrl: string,
  apiKey: string,
  headers: Record<string, string> | undefined,
  variant: string,
): string {
  const headerEntries = headers
    ? Object.keys(headers)
        .sort()
        .map((k) => [k, headers[k]])
    : null;
  return JSON.stringify([
    variant,
    provCfg.id,
    provCfg.name,
    provCfg.apiFormat,
    baseUrl,
    provCfg.oauthProviderId ?? '',
    provCfg.oauthAccountId ?? '',
    apiKey,
    headerEntries,
  ]);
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
  private readonly oauthProviderCache = new Map<string, CachedOAuthProviderEntry>();
  private observedCeilingVersion = 0;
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
    clearResolvedCandidateCache(this.demoProvider);
    refreshExportedUsagePrices(this.db);
  }

  getPricingForModel(
    modelId: string,
    opts: { providerId?: string; profileId?: string } = {},
  ): ModelPricingPerMillion | undefined {
    return getPricingForModel(this.db, modelId, opts);
  }

  getPricingCatalogMeta() {
    return getModelsDevCatalogMeta(this.db.dataDir);
  }

  setOAuthManager(oauthManager: ModelOAuthManager): void {
    this.runtime.oauthManager = oauthManager;
    this.oauthProviderCache.clear();
  }

  setMagpiePlugins(magpiePlugins: MagpiePluginHost): void {
    this.runtime.magpiePlugins = magpiePlugins;
  }

  getTransientRetryDelaysMs(): number[] {
    return this.opts.transientRetryDelaysMs ?? [350, 1000];
  }

  isDemoForced(): boolean {
    if (this.opts.forceDemo) return true;
    return process.env.ROKBOT_DEMO_LLM === '1';
  }

  private isOAuthProviderConnected(p: ModelProvider): boolean {
    return isOAuthProviderConnected(this.runtime, p);
  }

  private isLocalProviderBaseUrl(baseUrl?: string): boolean {
    return isLocalProviderBaseUrl(baseUrl);
  }

  hasRealConfiguredKey(): boolean {
    return hasRealConfiguredKey(
      this.db,
      (provider) => this.isOAuthProviderConnected(provider),
      (baseUrl) => this.isLocalProviderBaseUrl(baseUrl),
    );
  }

  resolveReviewRoute(agentId: string): {
    mode: 'bot-review' | 'global-review' | 'bot-default';
    route: ScenarioRoute | null;
    hasDedicatedRoute: boolean;
  } {
    return resolveReviewRoute(this.db, agentId);
  }

  resolveVoiceCallRoute(agentId: string): {
    mode: 'bot-voice' | 'global-voice' | 'bot-default';
    route: ScenarioRoute | null;
    hasDedicatedRoute: boolean;
  } {
    return resolveVoiceCallRoute(this.db, agentId);
  }

  /**
   * Resolve the first enabled, non-demo, vision-capable candidate for read-only
   * voice live-screen inspection when the active voice call model is text-only.
   */
  resolveVisionFallbackCandidate(agentId: string): ResolvedCandidate | null {
    return firstEnabledCandidate(this, agentId, ['computerUse', 'subagent', undefined], true);
  }

  /**
   * Resolve the first enabled, non-demo, vision-capable candidate for background
   * watch-along screen observation. Prefers the voice route when multimodal.
   */
  resolveVisionObserverCandidate(agentId: string): ResolvedCandidate | null {
    return firstEnabledCandidate(this, agentId, ['voiceCall', 'subagent', 'computerUse', undefined], true);
  }

  /**
   * Resolve the first enabled, non-demo text candidate for compacting watch-along
   * scene logs into chapter summaries.
   */
  resolveFastTextSummaryCandidate(agentId: string): ResolvedCandidate | null {
    return firstEnabledCandidate(this, agentId, ['summarization', 'voiceCall', 'subagent', undefined], false);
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
    this.oauthProviderCache.clear();
    clearResolvedCandidateCache(this.demoProvider);
    this.refreshExportedUsagePrices();
    return this.getPublicResponse(true);
  }

  updateProfileQuick(
    profileId: string,
    patch: {
      contextWindowTokens?: number | null;
      summaryThresholdTokens?: number | null;
      contextMode?: ContextMode;
      pricing?: ModelPricingPerMillion | null;
      resetPricing?: boolean;
      name?: string;
    },
  ): { profile: ModelProfile; response: ReturnType<ModelRouter['getPublicResponse']> } {
    const { config } = this.db.getModelConfigRow();
    const { next, nextConfig } = patchModelProfile(config, profileId, patch);
    this.saveConfigAndResetPins(nextConfig);

    const response = this.getPublicResponse(true);
    const enriched = response.config.profiles.find((p) => p.id === profileId) ?? next;
    return { profile: enriched, response };
  }

  /** Writes the implicit `inherit` context mode of legacy profiles; returns how many changed. */
  normalizeLegacyContextModes(): number {
    const { config, changed } = normalizeLegacyProfileContextModes(this.db.getModelConfigRow().config);
    if (changed > 0) this.saveConfigAndResetPins(config);
    return changed;
  }

  /** Global defaults applied to every profile whose context mode is `inherit`. */
  getCompactionDefaults(): CompactionDefaults | undefined {
    return this.db.getModelConfigRow().config.compaction?.defaults;
  }

  updateCompactionDefaults(patch: { mode?: 'auto' | 'manual' | null; thresholdTokens?: number | null }) {
    const nextConfig = patchCompactionDefaults(this.db.getModelConfigRow().config, patch);
    this.saveConfigAndResetPins(nextConfig);
    return this.getPublicResponse(true);
  }

  private saveConfigAndResetPins(nextConfig: ModelRoutingConfig): void {
    this.db.saveModelConfig(nextConfig, 'ok', null);
    this.providerCooldownUntil.clear();
    this.routeCooldownUntil.clear();
    this.pinnedCandidate.clear();
    this.routePinUsers.clear();
    this.oauthProviderCache.clear();
    clearResolvedCandidateCache(this.demoProvider);
    this.refreshExportedUsagePrices();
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
      this.oauthProviderCache.clear();
      clearResolvedCandidateCache(this.demoProvider);
    }
    const row = this.db.getModelConfigRow();
    if (!opts?.agentId) {
      this.db.saveModelConfig(row.config, 'ok', null);
    }
    return this.getPublicResponse(true);
  }

  clearObservedContextCeilings(): void {
    clearObservedContextCeilings(this.db, this.observedCeilings);
    this.observedCeilingVersion += 1;
    clearResolvedCandidateCache(this.demoProvider);
  }

  private getAdaptationState(apiFormat: string, baseUrl: string, model: string): ProviderAdaptationState {
    return getAdaptationState(this.adaptationStates, apiFormat, baseUrl, model);
  }

  getObservedContextCeiling(
    apiFormat: string,
    baseUrl: string,
    model: string,
    now = Date.now(),
  ): { contextWindowTokens: number; summaryThresholdTokens: number } | undefined {
    return getObservedContextCeiling(this.db, this.observedCeilings, apiFormat, baseUrl, model, now);
  }

  recordObservedContextCeiling(
    cand: Pick<ResolvedCandidate, 'model' | 'contextWindowTokens' | 'providerConfig' | 'provider'>,
    errorMessage: string,
    maxTokens?: number,
    now = Date.now(),
  ): ObservedCeilingEntry | null {
    const entry = recordObservedContextCeiling(this.db, this.observedCeilings, cand, errorMessage, maxTokens, now);
    if (entry) {
      this.observedCeilingVersion += 1;
      clearResolvedCandidateCache(this.demoProvider);
    }
    return entry;
  }

  snapshotRoute(agentId: string, scenario?: ScenarioKey): TurnRouteSnapshot {
    return snapshotRoute(this.db, agentId, scenario, (id) => this.resolveVoiceCallRoute(id));
  }

  async resolveDecisionProvider(opts?: {
    scenario?: ScenarioKey;
    providerId?: string;
    modelId?: string;
  }): Promise<{ provider: DecisionProvider; providerId: string; model: string } | null> {
    if (this.isDemoForced()) return null;
    const { config } = this.db.getModelConfigRow();
    return resolveDecisionProvider(config, this.runtime, () => readSyncedCatalog(this.db, { readonly: true }), opts);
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

  resolveCandidates(
    agentId: string,
    scenario?: ScenarioKey,
    snapshot?: TurnRouteSnapshot,
    opts?: { sidecar?: boolean },
  ): ResolvedCandidate[] {
    return resolveCandidates({
      db: this.db,
      runtime: this.runtime,
      demoProvider: this.demoProvider,
      providerCooldownUntil: this.providerCooldownUntil,
      routeCooldownUntil: this.routeCooldownUntil,
      pinnedCandidate: this.pinnedCandidate,
      routePinUsers: this.routePinUsers,
      isDemoForced: () => this.isDemoForced(),
      snapshotRoute: (id, sc) => this.snapshotRoute(id, sc),
      getSyncedCatalogV2: () => readSyncedCatalog(this.db, { readonly: true }),
      getObservedCeilingVersion: () => this.observedCeilingVersion,
      getObservedContextCeiling: (...args) => this.getObservedContextCeiling(...args),
    }, agentId, scenario, snapshot, opts);
  }

  /**
   * Non-mutating capacity probe for low-priority sidecar calls (suggestions / completion).
   * Allows concurrent execution whenever spare capacity or a dedicated sidecar route exists,
   * while yielding immediately if account or provider concurrency slots are genuinely saturated.
   */
  hasSidecarCapacity(agentId: string, scenario: ScenarioKey = 'suggestions'): { ok: boolean; reason?: string } {
    if (this.isDemoForced()) return { ok: false, reason: 'demo-forced' };
    const resolvedAgentId = agentId || 'main';
    const ownerAgent = this.db.getAgentRecord(resolvedAgentId);
    const ownerUserId = ownerAgent?.ownerUserId;
    const fgActive = Boolean(ownerAgent?.isRunning || ownerAgent?.isComposingMessage);

    if (ownerUserId) {
      const ownerUser = this.db.getUserById(ownerUserId);
      const isAdmin = ownerUser?.role === 'admin';
      const quota = this.db.getUserQuota(ownerUserId);
      if (!quota.enabled && !isAdmin) {
        return { ok: false, reason: 'quota-disabled' };
      }
      if (quota.concurrencyLimit !== null && quota.concurrencyLimit > 0) {
        const curUser = this.activeUserRequests.get(ownerUserId) ?? 0;
        if (curUser >= quota.concurrencyLimit) {
          return { ok: false, reason: 'user-concurrency-saturated' };
        }
        if (fgActive && quota.concurrencyLimit === 1) {
          return { ok: false, reason: 'user-concurrency-reserved' };
        }
      }
    }

    const candidates = this.resolveCandidates(resolvedAgentId, scenario, undefined, { sidecar: true })
      .filter(
        (c) =>
          c.providerId !== 'prov-demo' &&
          c.providerConfig?.enabled !== false &&
          c.providerConfig?.baseUrl !== 'demo://local',
      );
    if (candidates.length === 0) {
      return { ok: false, reason: 'no-real-candidate' };
    }

    const fgPrimaryProviderId = fgActive
      ? this.resolveCandidates(resolvedAgentId, undefined)[0]?.providerId
      : undefined;
    const cooldownState = {
      providerCooldownUntil: this.providerCooldownUntil,
      routeCooldownUntil: this.routeCooldownUntil,
    };
    const now = Date.now();
    for (const cand of candidates) {
      if (getCandidateCooldownUntil(cooldownState, cand, true) > now) continue;
      const activeKeyObj =
        cand.providerConfig?.apiKeys?.find((k) => k.active) ?? cand.providerConfig?.apiKeys?.[0];
      if (activeKeyObj?.concurrencyLimit && activeKeyObj.concurrencyLimit > 0) {
        const curProv = this.activeProviderRequests.get(cand.providerId) ?? 0;
        if (curProv >= activeKeyObj.concurrencyLimit) continue;
        if (fgActive && activeKeyObj.concurrencyLimit === 1 && cand.providerId === fgPrimaryProviderId) {
          continue;
        }
      }
      return { ok: true };
    }
    return { ok: false, reason: 'provider-saturated' };
  }

  private async getCachedOAuthProvider(
    cacheKey: string,
    fetchImpl: FetchLike | undefined,
    forceRefresh: boolean,
    factory: () => LlmProvider | Promise<LlmProvider>,
  ): Promise<LlmProvider> {
    const existing = this.oauthProviderCache.get(cacheKey);
    if (
      !forceRefresh &&
      existing &&
      existing.fetchImpl === fetchImpl &&
      existing.oauthManager === this.runtime.oauthManager
    ) {
      this.oauthProviderCache.delete(cacheKey);
      this.oauthProviderCache.set(cacheKey, existing);
      return existing.provider;
    }
    const provider = await factory();
    if (this.oauthProviderCache.has(cacheKey)) {
      this.oauthProviderCache.delete(cacheKey);
    } else if (this.oauthProviderCache.size >= MAX_OAUTH_PROVIDERS_CACHE) {
      const oldest = this.oauthProviderCache.keys().next().value;
      if (oldest !== undefined) this.oauthProviderCache.delete(oldest);
    }
    this.oauthProviderCache.set(cacheKey, {
      fetchImpl,
      oauthManager: this.runtime.oauthManager,
      provider,
    });
    return provider;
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
      const meta = await resolveProviderToken(this.runtime.oauthManager, provCfg, provCfg.oauthAccountId, forceRefresh);
      const oauthHeaders = buildOAuthHeaders(provCfg.oauthProviderId, meta.token, meta.chatgptAccountId);
      if (
        provCfg.oauthProviderId?.startsWith('magpie:') &&
        this.runtime.magpiePlugins &&
        provCfg.oauthAccountId
      ) {
        const mpId = provCfg.oauthProviderId.slice('magpie:'.length);
        const rt = await this.runtime.magpiePlugins.createRuntimeFetch(
          mpId, provCfg.oauthAccountId, magpieRequestContext(cand.model, reqCtx),
        );
        const baseUrl = rt.baseUrl || provCfg.baseUrl;
        const apiKey = rt.apiKey || meta.token;
        const headers = { ...(oauthHeaders ?? {}), ...(provCfg.headers ?? {}), ...rt.headers };
        const fetchFn = rt.fetchImpl ?? this.runtime.fetchImpl;
        const cacheKey = buildOAuthProviderCacheKey(provCfg, baseUrl, apiKey, headers, 'magpie');
        return this.getCachedOAuthProvider(cacheKey, fetchFn, forceRefresh, () =>
          createProvider(
            {
              id: provCfg.id,
              name: provCfg.name,
              apiFormat: provCfg.apiFormat,
              baseUrl,
              apiKey,
              authMode: 'oauth',
              oauthProviderId: provCfg.oauthProviderId,
              headers,
            },
            fetchFn,
          ),
        );
      }
      const isCursor =
        provCfg.oauthProviderId === 'cursor' || provCfg.baseUrl.toLowerCase().includes('api2.cursor.sh');
      const headers = (oauthHeaders || provCfg.headers)
        ? { ...(oauthHeaders ?? {}), ...(provCfg.headers ?? {}) }
        : undefined;
      const cacheKey = buildOAuthProviderCacheKey(
        provCfg,
        provCfg.baseUrl,
        meta.token,
        headers,
        isCursor ? 'cursor' : 'oauth',
      );
      return this.getCachedOAuthProvider(cacheKey, this.runtime.fetchImpl, forceRefresh, async () => {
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
            ...(headers ? { headers } : {}),
          },
          fetchFn,
        );
      });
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
    const routeSnapshot = snapshot ?? this.snapshotRoute(agentId, scenario);
    const candidates = this.resolveCandidates(agentId, scenario, routeSnapshot, {
      sidecar: req.metadata?.sidecar === true,
    });
    yield* streamWithFallback({
      db: this.db,
      runtime: this.runtime,
      opts: this.opts,
      activeUserRequests: this.activeUserRequests,
      activeProviderRequests: this.activeProviderRequests,
      providerCooldownUntil: this.providerCooldownUntil,
      routeCooldownUntil: this.routeCooldownUntil,
      pinnedCandidate: this.pinnedCandidate,
      routePinUsers: this.routePinUsers,
      isDemoForced: () => this.isDemoForced(),
      getAdaptationState: (...args) => this.getAdaptationState(...args),
      buildProviderForCandidate: (...args) => this.buildProviderForCandidate(...args),
      recordObservedContextCeiling: (...args) => this.recordObservedContextCeiling(...args),
      recordLog: (entry) => this.recordLog(entry),
      trimRoutePins: () => this.trimRoutePins(),
    }, candidates, agentId, req, scenario, selectMessagesForProvider, routeSnapshot);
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
    recordDecisionLog(this.db, (item) => this.recordLog(item), entry);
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
    return listModelCatalog(this.db, () => readSyncedCatalog(this.db, { readonly: true }));
  }
}
