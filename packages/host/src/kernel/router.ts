import type {
  AdaptiveTier,
  EffortLevel,
  ModelCatalogSyncResult,
  ModelModality,
  ModelPricingPerMillion,
  ModelProfile,
  ModelProvider,
  ModelRoutingConfig,
  ModelRoute,
  ModelTestResult,
  ScenarioKey,
  ScenarioRoute,
  SyncedModelEntry,
} from '@rokbot/protocol';
import {
  exportUsagePricesFile,
  getModelsDevCatalogMeta,
  loadModelsDevCache,
  resolveModelPricing,
  resolveModelReference,
  setModelsDevCacheDir,
  syncModelsDevCatalog,
} from './model-pricing.js';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import {
  buildCodexOAuthHeaders,
  classifyModelModality,
  CODEX_CLIENT_VERSION,
  countModelsByModality,
  extractModelFamily,
  inferModelContextWindow,
  inferModelDisplayName,
  isOpenRouterBaseUrl,
  mergeBuiltinMediaModels,
  modelSupportsNativeVision,
  parseCodexModelsPayload,
  parseOpenRouterModelsPayload,
} from './model-catalog.js';
import type { MagpiePluginHost } from './magpie-plugin-host.js';
import { OAuthTransientError, type ModelOAuthManager } from './oauth-providers.js';
import { mergeProviderHeaders, resolveCommonProviderDefaultHeaders } from './provider-catalog.js';
import { isTransientNetworkError } from '../util/fetch-retry.js';
import { computeSessionPromptCacheKey } from './providers/canonical-json.js';
import { createCursorChatFetch, fetchCursorModels } from './providers/cursor-adapter.js';
import { DemoLlmProvider } from './providers/demo.js';
import {
  createChatClassifierDecisionProvider,
  createDedicatedDecisionProvider,
  createProvider,
  detectDecisionProviderKind,
  type DecisionProvider,
} from './providers/index.js';
import {
  isInputTokenLimitError,
  isQuotaExhaustedError,
  parseContextLimitDetailsFromError,
} from './providers/model-errors.js';
import {
  clampSupportedEffort,
  extractProviderContextWindow,
  extractProviderEfforts,
  resolveModelCapabilities,
  summaryThresholdFor,
} from './providers/model-policy.js';
import { joinUrl } from './providers/sse-lines.js';
import {
  computeRetryBackoffMs,
  isRetryableRateLimitOrOverload,
  resolveMaxRetryAfterMs,
  resolveMaxTransientRetries,
  resolveRetryBudget,
} from './engine/retry-policy.js';
import { createProviderAdaptationState,
  ProviderError,
  type FetchLike,
  type LlmProvider,
  type ProviderAdaptationState,
  type StreamEvent,
  type StreamRequest,
} from './providers/types.js';

function isDefaultFourEffortSeed(efforts?: readonly string[]): boolean {
  if (!efforts || efforts.length === 0) return true;
  const nonDefault = efforts.filter((e) => e !== 'default');
  return (
    nonDefault.length === 3 &&
    nonDefault.includes('low') &&
    nonDefault.includes('medium') &&
    nonDefault.includes('high')
  );
}

function resolveEffectiveProfileEfforts(
  profile: Pick<ModelProfile, 'model' | 'efforts' | 'effortsMode'>,
  syncedList?: readonly SyncedModelEntry[],
): EffortLevel[] {
  if (profile.effortsMode === 'manual' && profile.efforts && profile.efforts.length > 0) {
    return profile.efforts;
  }
  const modelLower = profile.model.toLowerCase();
  const liveHit = Array.isArray(syncedList)
    ? syncedList.find((m) => m && typeof m.id === 'string' && m.id.toLowerCase() === modelLower)
    : undefined;
  const inferred =
    liveHit?.efforts && liveHit.efforts.length > 0
      ? liveHit.efforts
      : resolveModelCapabilities(profile.model).efforts;
  const existing = profile.efforts ?? [];
  const existingNonDefault: string[] = existing.filter((e) => e !== 'default');
  if (
    inferred &&
    inferred.length > 0 &&
    (existing.length === 0 ||
      isDefaultFourEffortSeed(existing) ||
      inferred.some((e: string) => e !== 'default' && !existingNonDefault.includes(e)))
  ) {
    const merged: EffortLevel[] = ['default'];
    for (const e of inferred) {
      if (e !== 'default' && !merged.includes(e as EffortLevel)) {
        merged.push(e as EffortLevel);
      }
    }
    return merged;
  }
  return existing.length > 0 ? existing : ['default', 'low', 'medium', 'high'];
}

export const OBSERVED_CEILING_TTL_MS = 6 * 60 * 60 * 1000;
export const OBSERVED_PERSIST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_OBSERVED_CEILINGS = 256;
export const MAX_ROUTE_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_ADAPTATIONS = 256;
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

/**
 * Keep the configured threshold available for inspection, including in manual mode.
 * Preserve the legacy 0-window/0-threshold pair, which represented auto detection.
 */
function configuredContextLimits(profile: {
  contextWindowTokens?: number;
  summaryThresholdTokens?: number;
  contextMode?: 'auto' | 'manual';
}): { contextWindowTokens?: number; summaryThresholdTokens?: number } {
  const { contextWindowTokens: window, summaryThresholdTokens: threshold } = profile;
  const hasWindow = window !== undefined && window > 0;
  const hasThreshold = threshold !== undefined && (threshold > 0 || (threshold === 0 && window !== 0));
  return {
    ...(hasWindow ? { contextWindowTokens: window } : {}),
    ...(hasThreshold ? { summaryThresholdTokens: threshold } : {}),
  };
}

export function normalizeApiKeyInput(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  cleaned = cleaned.replace(/^bearer\s+/i, '').trim();
  return cleaned || undefined;
}

export function normalizeOpenRouterBaseUrl(baseUrl: string): string {
  if (!isOpenRouterBaseUrl(baseUrl)) return baseUrl;
  try {
    const u = new URL(baseUrl);
    if (u.protocol === 'http:') u.protocol = 'https:';
    if (u.hostname.toLowerCase() === 'www.openrouter.ai') u.hostname = 'openrouter.ai';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return baseUrl.replace(/^http:\/\//i, 'https://').replace(/\/+$/, '');
  }
}

export function maskApiKeyPreview(key?: string): string | undefined {
  if (!key || typeof key !== 'string') return undefined;
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function resolveActiveProviderCredentials(provCfg: ModelProvider): {
  apiKey?: string;
  apiFormat: 'openai' | 'openai-responses' | 'anthropic';
  baseUrl: string;
  headers?: Record<string, string>;
  activeKeyId?: string;
} {
  const keys = Array.isArray(provCfg.apiKeys) ? provCfg.apiKeys : [];
  const activeEntry =
    keys.find((k) => k && k.active !== false && Boolean(normalizeApiKeyInput(k.apiKey))) ??
    keys.find((k) => k && Boolean(normalizeApiKeyInput(k.apiKey)));
  const apiKey = normalizeApiKeyInput(activeEntry?.apiKey) ?? normalizeApiKeyInput(provCfg.apiKey);
  const isOR = isOpenRouterBaseUrl(provCfg.baseUrl) || isOpenRouterBaseUrl(provCfg.extraEndpoints?.openai);
  const proto = activeEntry?.protocol && activeEntry.protocol !== 'any' ? activeEntry.protocol : undefined;
  let apiFormat: 'openai' | 'openai-responses' | 'anthropic' = provCfg.apiFormat;
  let baseUrl = provCfg.baseUrl;
  if (proto === 'anthropic') {
    apiFormat = 'anthropic';
    baseUrl = provCfg.extraEndpoints?.anthropic || (isOR ? 'https://openrouter.ai/api' : provCfg.baseUrl);
  } else if (proto === 'openai-responses') {
    apiFormat = 'openai-responses';
    baseUrl = provCfg.extraEndpoints?.['openai-responses'] || provCfg.baseUrl;
  } else if (proto === 'openai') {
    apiFormat = 'openai';
    baseUrl = provCfg.extraEndpoints?.openai || provCfg.baseUrl;
  }
  if (isOR || isOpenRouterBaseUrl(baseUrl)) {
    baseUrl = normalizeOpenRouterBaseUrl(baseUrl);
  }
  const catalogDefaults = resolveCommonProviderDefaultHeaders(baseUrl, [
    provCfg.baseUrl,
    provCfg.extraEndpoints?.openai,
  ]);
  if (isOR || isOpenRouterBaseUrl(baseUrl)) {
    catalogDefaults['HTTP-Referer'] ??= 'https://rokbot.dev';
    catalogDefaults['X-Title'] ??= 'RokBot';
  }
  const mergedHeaders = mergeProviderHeaders(catalogDefaults, provCfg.headers);
  return {
    ...(apiKey ? { apiKey } : {}),
    apiFormat,
    baseUrl,
    ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
    ...(activeEntry?.id ? { activeKeyId: activeEntry.id } : {}),
  };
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
  private readonly activeUserRequests = new Map<string, number>();
  private readonly activeProviderRequests = new Map<string, number>();
  private oauthManager?: ModelOAuthManager;
  private magpiePlugins?: MagpiePluginHost;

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
    this.oauthManager = opts.oauthManager;
    this.magpiePlugins = opts.magpiePlugins;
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
    this.oauthManager = oauthManager;
  }

  setMagpiePlugins(magpiePlugins: MagpiePluginHost): void {
    this.magpiePlugins = magpiePlugins;
  }

  isDemoForced(): boolean {
    if (this.opts.forceDemo) return true;
    return process.env.ROKBOT_DEMO_LLM === '1';
  }

  private isOAuthProviderConnected(p: ModelProvider): boolean {
    if (p.authType !== 'oauth' || !p.oauthAccountId) return false;
    if (this.oauthManager) {
      return this.oauthManager.hasConnectedAccount(p.oauthAccountId);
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
    const row = this.db.getModelConfigRow();
    const rawSynced = this.db.getJsonScope<Record<string, { models?: SyncedModelEntry[] }>>('model_catalog_synced_v2', {});
    const provById = new Map(row.config.providers.map((p) => [p.id, p]));
    const mdCache = loadModelsDevCache(this.db.dataDir);
    const publicConfig = {
      version: 1 as const,
      providers: row.config.providers.map((p) => {
        const acct = p.oauthAccountId && this.oauthManager ? this.oauthManager.getAccountSummary(p.oauthAccountId) : null;
        const oauthStatus = acct
          ? acct.status === 'expiring'
            ? 'connected'
            : acct.status
          : p.oauthStatus;
        const oauthExpiresAtMs = acct?.expiresAtMs ?? p.oauthExpiresAtMs;
        const activeCred = resolveActiveProviderCredentials(p);
        const hasKey =
          p.baseUrl === 'demo://local'
            ? true
            : p.authType === 'oauth'
              ? this.isOAuthProviderConnected(p)
              : Boolean(activeCred.apiKey && activeCred.apiKey.length > 0);
        const redactedApiKeys = Array.isArray(p.apiKeys)
          ? p.apiKeys.map((k) => ({
              id: k.id,
              ...(k.label ? { label: k.label } : {}),
              hasApiKey: Boolean(k.apiKey && k.apiKey.trim().length > 0),
              ...(maskApiKeyPreview(k.apiKey) ? { keyPreview: maskApiKeyPreview(k.apiKey) } : {}),
              protocol: k.protocol ?? 'any',
              ...(k.concurrencyLimit !== undefined ? { concurrencyLimit: k.concurrencyLimit } : {}),
              ...(k.spendLimitUsd !== undefined ? { spendLimitUsd: k.spendLimitUsd } : {}),
              active: k.active !== false,
            }))
          : undefined;
        const keyPreview = p.authType === 'oauth' || p.baseUrl === 'demo://local' ? undefined : maskApiKeyPreview(activeCred.apiKey);
        return {
          id: p.id,
          name: p.name,
          apiFormat: p.apiFormat,
          baseUrl: p.baseUrl,
          hasApiKey: hasKey,
          ...(keyPreview ? { keyPreview } : {}),
          ...(redactedApiKeys && redactedApiKeys.length > 0 ? { apiKeys: redactedApiKeys } : {}),
          ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
          ...(p.planType !== undefined ? { planType: p.planType } : {}),
          ...(p.websiteUrl !== undefined ? { websiteUrl: p.websiteUrl } : {}),
          ...(p.defaultContextWindowTokens !== undefined ? { defaultContextWindowTokens: p.defaultContextWindowTokens } : {}),
          ...(p.defaultMaxOutputTokens !== undefined ? { defaultMaxOutputTokens: p.defaultMaxOutputTokens } : {}),
          ...(p.modelContextWindows !== undefined ? { modelContextWindows: p.modelContextWindows } : {}),
          ...(p.defaultSummaryThresholdTokens !== undefined ? { defaultSummaryThresholdTokens: p.defaultSummaryThresholdTokens } : {}),
          ...(p.modelSummaryThresholds !== undefined ? { modelSummaryThresholds: p.modelSummaryThresholds } : {}),
          ...(p.defaultMaxImagesPerRequest !== undefined ? { defaultMaxImagesPerRequest: p.defaultMaxImagesPerRequest } : {}),
          ...(p.modelMaxImagesPerRequest !== undefined ? { modelMaxImagesPerRequest: p.modelMaxImagesPerRequest } : {}),
          ...(p.enabledMediaModels !== undefined ? { enabledMediaModels: p.enabledMediaModels } : {}),
          ...(p.fetchModelsList !== undefined ? { fetchModelsList: p.fetchModelsList } : {}),
          ...(p.streamEnabled !== undefined ? { streamEnabled: p.streamEnabled } : {}),
          ...(p.errorHandling !== undefined ? { errorHandling: p.errorHandling } : {}),
          ...(p.iconKey !== undefined ? { iconKey: p.iconKey } : {}),
          ...(p.iconDataUrl !== undefined ? { iconDataUrl: p.iconDataUrl } : {}),
          ...(p.headers !== undefined ? { headers: p.headers } : {}),
          ...(p.extraEndpoints !== undefined ? { extraEndpoints: p.extraEndpoints } : {}),
          ...(p.modelMaxOutputTokens !== undefined ? { modelMaxOutputTokens: p.modelMaxOutputTokens } : {}),
          ...(p.fallbackProfileId !== undefined ? { fallbackProfileId: p.fallbackProfileId } : {}),
          ...(p.onlyViaRouting !== undefined ? { onlyViaRouting: p.onlyViaRouting } : {}),
          ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
          ...(p.modelPricing !== undefined ? { modelPricing: p.modelPricing } : {}),
          ...(p.billingCurrency !== undefined ? { billingCurrency: p.billingCurrency } : {}),
          ...(p.authType !== undefined ? { authType: p.authType } : {}),
          ...(p.oauthProviderId !== undefined ? { oauthProviderId: p.oauthProviderId } : {}),
          ...(p.oauthAccountId !== undefined ? { oauthAccountId: p.oauthAccountId } : {}),
          ...(acct?.accountLabel !== undefined
            ? { accountLabel: acct.accountLabel }
            : p.accountLabel !== undefined
              ? { accountLabel: p.accountLabel }
              : {}),
          ...(oauthStatus !== undefined ? { oauthStatus } : {}),
          ...(oauthExpiresAtMs !== undefined ? { oauthExpiresAtMs } : {}),
        };
      }),
      profiles: row.config.profiles.map((pr) => {
        const prov = provById.get(pr.providerId);
        const resolvedPricing = resolveModelPricing(pr.model, {
          profilePricing: pr.pricing,
          dataDir: this.db.dataDir,
          providerId: pr.providerId,
          provider: prov,
          syncedCatalogs: rawSynced,
          mdCache,
        });
        const effectiveEfforts = resolveEffectiveProfileEfforts(pr, rawSynced[pr.providerId]?.models);
        return {
          ...pr,
          efforts: effectiveEfforts,
          ...(resolvedPricing ? { pricing: resolvedPricing } : {}),
        };
      }),
      defaultRoute: row.config.defaultRoute,
      botRoutes: row.config.botRoutes,
      botVoiceRoutes: row.config.botVoiceRoutes ?? {},
      scenarioRoutes: row.config.scenarioRoutes,
    };
    return {
      ok: true,
      config: publicConfig,
      configured: Boolean(row.config.defaultRoute),
      needsModel: this.needsModel(),
      routingMigrated: true,
      pricingCatalogMeta: getModelsDevCatalogMeta(this.db.dataDir),
      reload: {
        revision: String(row.revision),
        status: row.status === 'ok' ? 'applied' : row.status,
        error: row.error,
        updatedAt: row.updatedAt,
      },
      canConfigureModel,
    };
  }

  updateConfig(incoming: unknown, migrateLegacyRouting = false): ReturnType<ModelRouter['getPublicResponse']> {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      throw new HttpError(400, 'invalid model config');
    }
    const raw = incoming as Record<string, unknown>;
    if ('legacyRouting' in raw && !migrateLegacyRouting) {
      throw new HttpError(409, 'legacy routing requires migrateLegacyRouting: true');
    }
    if (raw.version !== 1) {
      throw new HttpError(400, 'model config version must be 1');
    }
    if (!Array.isArray(raw.providers) || raw.providers.length === 0) {
      throw new HttpError(400, 'providers must have at least 1 entry');
    }
    if (!Array.isArray(raw.profiles) || raw.profiles.length === 0) {
      throw new HttpError(400, 'profiles must have at least 1 entry');
    }

    const existing = this.db.getModelConfigRow().config;
    const oldProviders = new Map<string, ModelProvider>();
    for (const p of existing.providers) {
      oldProviders.set(p.id, p);
    }

    const providers: ModelProvider[] = raw.providers.map((item) => {
      const p = item as Record<string, unknown>;
      const id = String(p.id ?? '').trim();
      const name = String(p.name ?? id).trim();
      const rawFmt = String(p.apiFormat ?? 'openai').trim();
      const apiFormat = (rawFmt === 'openai-chat' ? 'openai' : rawFmt) as 'openai' | 'openai-responses' | 'anthropic';
      const baseUrl = String(p.baseUrl ?? '').trim();
      if (!id || !baseUrl || !['openai', 'openai-responses', 'anthropic'].includes(apiFormat)) {
        throw new HttpError(400, `invalid provider entry: ${id || 'missing id'}`);
      }
      const prev = oldProviders.get(id);
      // Write-only apiKey: preserve existing key if omitted
      const incomingKey = normalizeApiKeyInput(p.apiKey);
      const apiKey = incomingKey ?? prev?.apiKey;
      const authType =
        p.authType === 'api-key' || p.authType === 'oauth' || p.authType === 'none'
          ? p.authType
          : prev?.authType;
      const oauthProviderId =
        typeof p.oauthProviderId === 'string' && p.oauthProviderId.trim()
          ? p.oauthProviderId.trim()
          : prev?.oauthProviderId;
      const oauthAccountId =
        typeof p.oauthAccountId === 'string' && p.oauthAccountId.trim()
          ? p.oauthAccountId.trim()
          : prev?.oauthAccountId;
      const accountLabel =
        typeof p.accountLabel === 'string' ? p.accountLabel : prev?.accountLabel;
      const oauthStatus =
        p.oauthStatus === 'connected' || p.oauthStatus === 'expired' || p.oauthStatus === 'error'
          ? p.oauthStatus
          : prev?.oauthStatus;
      const oauthExpiresAtMs =
        typeof p.oauthExpiresAtMs === 'number' && Number.isFinite(p.oauthExpiresAtMs)
          ? p.oauthExpiresAtMs
          : prev?.oauthExpiresAtMs;

      const enabled = typeof p.enabled === 'boolean' ? p.enabled : prev?.enabled;
      const planType = typeof p.planType === 'string' && p.planType.trim() ? p.planType.trim() : prev?.planType;
      const websiteUrl =
        typeof p.websiteUrl === 'string' && p.websiteUrl.trim() ? p.websiteUrl.trim() : prev?.websiteUrl;
      const defaultContextWindowTokens =
        p.defaultContextWindowTokens === null || p.defaultContextWindowTokens === 0
          ? undefined
          : typeof p.defaultContextWindowTokens === 'number' && p.defaultContextWindowTokens > 0
            ? Math.round(p.defaultContextWindowTokens)
            : prev?.defaultContextWindowTokens;
      const defaultMaxOutputTokens =
        p.defaultMaxOutputTokens === null || p.defaultMaxOutputTokens === 0
          ? undefined
          : typeof p.defaultMaxOutputTokens === 'number' && p.defaultMaxOutputTokens > 0
            ? Math.round(p.defaultMaxOutputTokens)
            : prev?.defaultMaxOutputTokens;
      const iconKey =
        p.iconKey === null || p.iconKey === ''
          ? undefined
          : typeof p.iconKey === 'string' && p.iconKey.trim()
            ? p.iconKey.trim().slice(0, 64)
            : prev?.iconKey;
      const iconDataUrl =
        p.iconDataUrl === null || p.iconDataUrl === ''
          ? undefined
          : typeof p.iconDataUrl === 'string' && p.iconDataUrl.startsWith('data:image/') && p.iconDataUrl.length <= 65536
            ? p.iconDataUrl
            : prev?.iconDataUrl;
      let headers: Record<string, string> | undefined = prev?.headers;
      if (p.headers === null) {
        headers = undefined;
      } else if (p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers)) {
        const cleaned: Record<string, string> = {};
        let count = 0;
        for (const [hk, hv] of Object.entries(p.headers as Record<string, unknown>)) {
          if (count >= 24) break;
          const k = hk.trim();
          const v = String(hv ?? '').trim();
          if (k && v && !/[\r\n]/.test(k) && !/[\r\n]/.test(v)) {
            cleaned[k] = v;
            count++;
          }
        }
        headers = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      }
      let extraEndpoints: Record<string, string> | undefined = prev?.extraEndpoints;
      if (p.extraEndpoints === null) {
        extraEndpoints = undefined;
      } else if (p.extraEndpoints && typeof p.extraEndpoints === 'object' && !Array.isArray(p.extraEndpoints)) {
        const cleaned: Record<string, string> = {};
        for (const [ek, ev] of Object.entries(p.extraEndpoints as Record<string, unknown>)) {
          const k = ek.trim();
          const v = String(ev ?? '').trim();
          if (k && /^https?:\/\//i.test(v)) {
            cleaned[k] = v;
          }
        }
        extraEndpoints = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      }
      let modelMaxOutputTokens: Record<string, number> | undefined = prev?.modelMaxOutputTokens;
      if (p.modelMaxOutputTokens === null) {
        modelMaxOutputTokens = undefined;
      } else if (p.modelMaxOutputTokens && typeof p.modelMaxOutputTokens === 'object' && !Array.isArray(p.modelMaxOutputTokens)) {
        const cleaned: Record<string, number> = {};
        for (const [mk, mv] of Object.entries(p.modelMaxOutputTokens as Record<string, unknown>)) {
          const k = mk.trim();
          const n = Number(mv);
          if (k && Number.isFinite(n) && n > 0) cleaned[k] = Math.round(n);
        }
        modelMaxOutputTokens = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      }
      const fallbackProfileId =
        p.fallbackProfileId === null || p.fallbackProfileId === ''
          ? undefined
          : typeof p.fallbackProfileId === 'string' && p.fallbackProfileId.trim()
            ? p.fallbackProfileId.trim()
            : prev?.fallbackProfileId;
      const onlyViaRouting =
        typeof p.onlyViaRouting === 'boolean' ? p.onlyViaRouting : prev?.onlyViaRouting;
      const timeoutMs =
        p.timeoutMs === null || p.timeoutMs === 0
          ? undefined
          : typeof p.timeoutMs === 'number' && Number.isFinite(p.timeoutMs) && p.timeoutMs > 0
            ? Math.max(5_000, Math.min(600_000, Math.round(p.timeoutMs)))
            : prev?.timeoutMs;

      const parseNumRecord = (
        incoming: unknown,
        previous?: Record<string, number>,
      ): Record<string, number> | undefined => {
        if (incoming === null) return undefined;
        if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
          const cleaned: Record<string, number> = {};
          for (const [mk, mv] of Object.entries(incoming as Record<string, unknown>)) {
            const k = mk.trim();
            const n = Number(mv);
            if (k && Number.isFinite(n) && n > 0) cleaned[k] = Math.round(n);
          }
          return Object.keys(cleaned).length > 0 ? cleaned : undefined;
        }
        return previous;
      };

      const parsePricingRecord = (
        incoming: unknown,
        previous?: Record<string, ModelPricingPerMillion>,
      ): Record<string, ModelPricingPerMillion> | undefined => {
        if (incoming === null) return undefined;
        if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
          const cleaned: Record<string, ModelPricingPerMillion> = {};
          for (const [mk, mv] of Object.entries(incoming as Record<string, unknown>)) {
            const k = mk.trim();
            if (!k || !mv || typeof mv !== 'object' || Array.isArray(mv)) continue;
            const po = mv as Record<string, unknown>;
            const input = Number(po.input);
            const output = Number(po.output);
            if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) continue;
            const cacheRead = typeof po.cacheRead === 'number' && Number.isFinite(po.cacheRead) && po.cacheRead >= 0 ? po.cacheRead : undefined;
            const cacheWrite = typeof po.cacheWrite === 'number' && Number.isFinite(po.cacheWrite) && po.cacheWrite >= 0 ? po.cacheWrite : undefined;
            const reasoning = typeof po.reasoning === 'number' && Number.isFinite(po.reasoning) && po.reasoning >= 0 ? po.reasoning : undefined;
            const currency = po.currency === 'CNY' ? 'CNY' : po.currency === 'USD' ? 'USD' : undefined;
            const source =
              po.source === 'custom' || po.source === 'openrouter' || po.source === 'models.dev' || po.source === 'builtin'
                ? po.source
                : 'custom';
            cleaned[k] = {
              input,
              output,
              ...(cacheRead !== undefined ? { cacheRead } : {}),
              ...(cacheWrite !== undefined ? { cacheWrite } : {}),
              ...(reasoning !== undefined ? { reasoning } : {}),
              ...(currency ? { currency } : {}),
              source,
            };
          }
          return Object.keys(cleaned).length > 0 ? cleaned : undefined;
        }
        return previous;
      };
      const modelPricing = parsePricingRecord(p.modelPricing, prev?.modelPricing);
      const billingCurrency =
        p.billingCurrency === 'CNY' || p.billingCurrency === 'USD' ? p.billingCurrency : prev?.billingCurrency;

      const modelContextWindows = parseNumRecord(p.modelContextWindows, prev?.modelContextWindows);
      const modelSummaryThresholds = parseNumRecord(p.modelSummaryThresholds, prev?.modelSummaryThresholds);
      const modelMaxImagesPerRequest = parseNumRecord(p.modelMaxImagesPerRequest, prev?.modelMaxImagesPerRequest);
      const defaultSummaryThresholdTokens =
        p.defaultSummaryThresholdTokens === null || p.defaultSummaryThresholdTokens === 0
          ? undefined
          : typeof p.defaultSummaryThresholdTokens === 'number' && p.defaultSummaryThresholdTokens > 0
            ? Math.round(p.defaultSummaryThresholdTokens)
            : prev?.defaultSummaryThresholdTokens;
      const defaultMaxImagesPerRequest =
        p.defaultMaxImagesPerRequest === null || p.defaultMaxImagesPerRequest === 0
          ? undefined
          : typeof p.defaultMaxImagesPerRequest === 'number' && p.defaultMaxImagesPerRequest > 0
            ? Math.round(p.defaultMaxImagesPerRequest)
            : prev?.defaultMaxImagesPerRequest;
      const fetchModelsList =
        typeof p.fetchModelsList === 'boolean' ? p.fetchModelsList : prev?.fetchModelsList;
      const streamEnabled =
        typeof p.streamEnabled === 'boolean' ? p.streamEnabled : prev?.streamEnabled;
      const errorHandling =
        p.errorHandling === 'host' || p.errorHandling === 'passthrough'
          ? p.errorHandling
          : prev?.errorHandling;

      let enabledMediaModels: Record<string, string[]> | undefined = prev?.enabledMediaModels;
      if (p.enabledMediaModels === null) {
        enabledMediaModels = undefined;
      } else if (
        p.enabledMediaModels &&
        typeof p.enabledMediaModels === 'object' &&
        !Array.isArray(p.enabledMediaModels)
      ) {
        const cleaned: Record<string, string[]> = {};
        for (const [mod, arr] of Object.entries(p.enabledMediaModels as Record<string, unknown>)) {
          if (Array.isArray(arr)) {
            const ids = Array.from(
              new Set(arr.map((x) => String(x ?? '').trim()).filter(Boolean)),
            );
            if (mod.trim()) cleaned[mod.trim()] = ids;
          }
        }
        enabledMediaModels = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      }

      let apiKeys: ModelProvider['apiKeys'] = prev?.apiKeys;
      let syncedTopApiKey = apiKey;
      if (p.apiKeys === null) {
        apiKeys = undefined;
      } else if (Array.isArray(p.apiKeys)) {
        const prevById = new Map((prev?.apiKeys ?? []).map((k) => [k.id, k]));
        const nextKeys: NonNullable<ModelProvider['apiKeys']> = [];
        let anyEntryProvidedSecret = false;
        for (const rawEntry of p.apiKeys) {
          if (!rawEntry || typeof rawEntry !== 'object') continue;
          const ke = rawEntry as Record<string, unknown>;
          const kid = String(ke.id ?? '').trim() || `key-${nextKeys.length + 1}`;
          const prevEntry = prevById.get(kid);
          const rawSecret = normalizeApiKeyInput(ke.apiKey);
          if (rawSecret) anyEntryProvidedSecret = true;
          const keptSecret = rawSecret ?? prevEntry?.apiKey ?? (nextKeys.length === 0 && !prev?.apiKeys?.length ? prev?.apiKey : undefined);
          const protoRaw = String(ke.protocol ?? prevEntry?.protocol ?? 'any');
          const protocol = (['any', 'openai', 'openai-responses', 'anthropic'].includes(protoRaw)
            ? protoRaw
            : 'any') as 'any' | 'openai' | 'openai-responses' | 'anthropic';
          const concurrencyLimit =
            ke.concurrencyLimit === null || ke.concurrencyLimit === ''
              ? undefined
              : typeof ke.concurrencyLimit === 'number' && Number.isFinite(ke.concurrencyLimit) && ke.concurrencyLimit >= 0
                ? Math.round(ke.concurrencyLimit)
                : prevEntry?.concurrencyLimit;
          const spendLimitUsd =
            ke.spendLimitUsd === null || ke.spendLimitUsd === ''
              ? undefined
              : typeof ke.spendLimitUsd === 'number' && Number.isFinite(ke.spendLimitUsd) && ke.spendLimitUsd >= 0
                ? ke.spendLimitUsd
                : prevEntry?.spendLimitUsd;
          const active = typeof ke.active === 'boolean' ? ke.active : (prevEntry?.active ?? false);
          const label =
            ke.label === null || ke.label === ''
              ? undefined
              : typeof ke.label === 'string' && ke.label.trim()
                ? ke.label.trim()
                : prevEntry?.label;
          nextKeys.push({
            id: kid,
            ...(label ? { label } : {}),
            ...(keptSecret ? { apiKey: keptSecret } : {}),
            protocol,
            ...(concurrencyLimit !== undefined ? { concurrencyLimit } : {}),
            ...(spendLimitUsd !== undefined ? { spendLimitUsd } : {}),
            active,
          });
        }
        if (nextKeys.length > 0) {
          if (!nextKeys.some((k) => k.active)) {
            nextKeys[0]!.active = true;
          }
          if (incomingKey && !anyEntryProvidedSecret) {
            const actIdx = nextKeys.findIndex((k) => k.active);
            const targetIdx = actIdx >= 0 ? actIdx : 0;
            nextKeys[targetIdx] = { ...nextKeys[targetIdx]!, apiKey: incomingKey, active: true };
          }
          apiKeys = nextKeys;
          const activeKeyEntry = nextKeys.find((k) => k.active && k.apiKey) ?? nextKeys.find((k) => k.apiKey);
          syncedTopApiKey = activeKeyEntry?.apiKey ?? incomingKey;
        } else {
          apiKeys = undefined;
          syncedTopApiKey = incomingKey;
        }
      } else if (incomingKey && Array.isArray(prev?.apiKeys) && prev.apiKeys.length > 0) {
        const actIdx = prev.apiKeys.findIndex((k) => k.active !== false);
        const targetIdx = actIdx >= 0 ? actIdx : 0;
        apiKeys = prev.apiKeys.map((k, idx) =>
          idx === targetIdx ? { ...k, apiKey: incomingKey, active: true } : k,
        );
      }

      return {
        id,
        name,
        apiFormat,
        baseUrl,
        ...(enabled !== undefined ? { enabled } : {}),
        ...(planType ? { planType } : {}),
        ...(websiteUrl ? { websiteUrl } : {}),
        ...(defaultContextWindowTokens ? { defaultContextWindowTokens } : {}),
        ...(defaultMaxOutputTokens ? { defaultMaxOutputTokens } : {}),
        ...(modelContextWindows ? { modelContextWindows } : {}),
        ...(defaultSummaryThresholdTokens ? { defaultSummaryThresholdTokens } : {}),
        ...(modelSummaryThresholds ? { modelSummaryThresholds } : {}),
        ...(defaultMaxImagesPerRequest ? { defaultMaxImagesPerRequest } : {}),
        ...(modelMaxImagesPerRequest ? { modelMaxImagesPerRequest } : {}),
        ...(enabledMediaModels ? { enabledMediaModels } : {}),
        ...(fetchModelsList !== undefined ? { fetchModelsList } : {}),
        ...(streamEnabled !== undefined ? { streamEnabled } : {}),
        ...(errorHandling !== undefined ? { errorHandling } : {}),
        ...(iconKey ? { iconKey } : {}),
        ...(iconDataUrl ? { iconDataUrl } : {}),
        ...(headers ? { headers } : {}),
        ...(extraEndpoints ? { extraEndpoints } : {}),
        ...(modelMaxOutputTokens ? { modelMaxOutputTokens } : {}),
        ...(fallbackProfileId ? { fallbackProfileId } : {}),
        ...(onlyViaRouting !== undefined ? { onlyViaRouting } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(modelPricing ? { modelPricing } : {}),
        ...(billingCurrency ? { billingCurrency } : {}),
        ...(syncedTopApiKey ? { apiKey: syncedTopApiKey } : {}),
        ...(apiKeys ? { apiKeys } : {}),
        ...(authType !== undefined ? { authType } : {}),
        ...(oauthProviderId !== undefined ? { oauthProviderId } : {}),
        ...(oauthAccountId !== undefined ? { oauthAccountId } : {}),
        ...(accountLabel !== undefined ? { accountLabel } : {}),
        ...(oauthStatus !== undefined ? { oauthStatus } : {}),
        ...(oauthExpiresAtMs !== undefined ? { oauthExpiresAtMs } : {}),
      };
    });

    const providerIds = new Set(providers.map((p) => p.id));
    const oldProfilesById = new Map(existing.profiles.map((pr) => [pr.id, pr]));
    const parseProfilePricing = (rawP: unknown): ModelPricingPerMillion | undefined => {
      if (rawP === null || rawP === undefined || typeof rawP !== 'object' || Array.isArray(rawP)) return undefined;
      const po = rawP as Record<string, unknown>;
      const input = Number(po.input);
      const output = Number(po.output);
      if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) return undefined;
      const cacheRead = typeof po.cacheRead === 'number' && Number.isFinite(po.cacheRead) && po.cacheRead >= 0 ? po.cacheRead : undefined;
      const cacheWrite = typeof po.cacheWrite === 'number' && Number.isFinite(po.cacheWrite) && po.cacheWrite >= 0 ? po.cacheWrite : undefined;
      const reasoning = typeof po.reasoning === 'number' && Number.isFinite(po.reasoning) && po.reasoning >= 0 ? po.reasoning : undefined;
      const currency = po.currency === 'CNY' ? 'CNY' : po.currency === 'USD' ? 'USD' : undefined;
      const source =
        po.source === 'custom' || po.source === 'openrouter' || po.source === 'models.dev' || po.source === 'builtin'
          ? po.source
          : 'custom';
      return {
        input,
        output,
        ...(cacheRead !== undefined ? { cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(currency ? { currency } : {}),
        source,
      };
    };
    const profiles = raw.profiles.map((item) => {
      const pr = item as Record<string, unknown>;
      const id = String(pr.id ?? '').trim();
      const name = String(pr.name ?? id).trim();
      const providerId = String(pr.providerId ?? '').trim();
      const model = String(pr.model ?? '').trim();
      if (!id || !providerIds.has(providerId) || !model) {
        throw new HttpError(400, `invalid profile entry: ${id || 'missing id'}`);
      }
      const prevPr = oldProfilesById.get(id);
      const contextMode = pr.contextMode === 'auto' || pr.contextMode === 'manual' ? pr.contextMode : prevPr?.contextMode;
      const effortsMode = pr.effortsMode === 'auto' || pr.effortsMode === 'manual' ? pr.effortsMode : prevPr?.effortsMode;
      const pricing = pr.pricing === null ? undefined : (parseProfilePricing(pr.pricing) ?? prevPr?.pricing);
      return {
        id,
        name,
        providerId,
        model,
        ...(Array.isArray(pr.efforts) ? { efforts: pr.efforts.map((e) => String(e) as EffortLevel) } : {}),
        ...(effortsMode ? { effortsMode } : {}),
        ...(typeof pr.contextWindowTokens === 'number' ? { contextWindowTokens: pr.contextWindowTokens } : {}),
        ...(typeof pr.summaryThresholdTokens === 'number' ? { summaryThresholdTokens: pr.summaryThresholdTokens } : {}),
        ...(contextMode ? { contextMode } : {}),
        ...(pricing ? { pricing } : {}),
      };
    });

    const profileIds = new Set(profiles.map((p) => p.id));
    const defaultRoute = raw.defaultRoute as ModelRoute | null;
    if (!defaultRoute || typeof defaultRoute.profileId !== 'string' || !profileIds.has(defaultRoute.profileId)) {
      throw new HttpError(400, 'defaultRoute.profileId must reference a valid profile');
    }

    const validateRoute = (r: ModelRoute): ModelRoute => {
      if (!profileIds.has(r.profileId)) throw new HttpError(400, `unknown profileId: ${r.profileId}`);
      const fallbacks = Array.isArray(r.fallbacks) ? r.fallbacks.slice(0, 12) : [];
      for (const fb of fallbacks) {
        if (!profileIds.has(fb.profileId)) throw new HttpError(400, `unknown fallback profileId: ${fb.profileId}`);
      }
      return {
        profileId: r.profileId,
        effort: (r.effort || 'default') as EffortLevel,
        fallbacks: fallbacks.map((fb) => ({
          profileId: fb.profileId,
          effort: (fb.effort || 'default') as EffortLevel,
          ...(fb.order !== undefined ? { order: fb.order } : {}),
        })),
      };
    };

    const botRoutes: Record<string, ModelRoute> = {};
    if (raw.botRoutes && typeof raw.botRoutes === 'object') {
      for (const [k, v] of Object.entries(raw.botRoutes as Record<string, ModelRoute>)) {
        if (v) botRoutes[k] = validateRoute(v);
      }
    }

    const botVoiceRoutes: Record<string, ScenarioRoute> = {};
    if (raw.botVoiceRoutes && typeof raw.botVoiceRoutes === 'object') {
      for (const [k, v] of Object.entries(raw.botVoiceRoutes as Record<string, ScenarioRoute>)) {
        if (v && typeof v.profileId === 'string' && profileIds.has(v.profileId)) {
          botVoiceRoutes[k] = {
            profileId: v.profileId,
            effort: (v.effort || 'default') as EffortLevel,
          };
        }
      }
    }

    const scenarioRoutes: Partial<Record<ScenarioKey, ScenarioRoute>> = {};
    if (raw.scenarioRoutes && typeof raw.scenarioRoutes === 'object') {
      for (const [k, v] of Object.entries(raw.scenarioRoutes as Record<string, ScenarioRoute>)) {
        if (v && profileIds.has(v.profileId)) {
          scenarioRoutes[k as ScenarioKey] = {
            profileId: v.profileId,
            effort: (v.effort || 'default') as EffortLevel,
          };
        }
      }
    }

    let nextAdaptiveRouting: ModelRoutingConfig['adaptiveRouting'] | undefined;
    if (raw.adaptiveRouting === null) {
      nextAdaptiveRouting = undefined;
    } else if (raw.adaptiveRouting !== undefined) {
      if (raw.adaptiveRouting && typeof raw.adaptiveRouting === 'object' && !Array.isArray(raw.adaptiveRouting)) {
        const ar = raw.adaptiveRouting as Record<string, unknown>;
        const classifierModel = typeof ar.classifierModel === 'string' ? ar.classifierModel.trim() : '';
        const classifierProviderId =
          typeof ar.classifierProviderId === 'string' && ar.classifierProviderId.trim()
            ? ar.classifierProviderId.trim()
            : undefined;
        if (classifierModel) {
          const validTiers: Partial<Record<AdaptiveTier, { profileId: string; effort: EffortLevel }>> = {};
          if (ar.tiers && typeof ar.tiers === 'object' && !Array.isArray(ar.tiers)) {
            for (const tier of ['simple', 'medium', 'complex'] as const) {
              const tv = (ar.tiers as Record<string, unknown>)[tier];
              if (tv && typeof tv === 'object' && !Array.isArray(tv)) {
                const tr = tv as Record<string, unknown>;
                const pid = typeof tr.profileId === 'string' ? tr.profileId.trim() : '';
                if (pid && profileIds.has(pid)) {
                  validTiers[tier] = {
                    profileId: pid,
                    effort: ((typeof tr.effort === 'string' && tr.effort.trim()) || 'auto') as EffortLevel,
                  };
                }
              }
            }
          }
          nextAdaptiveRouting = {
            enabled: Boolean(ar.enabled),
            classifierModel,
            ...(classifierProviderId ? { classifierProviderId } : {}),
            tiers: Object.keys(validTiers).length > 0 ? validTiers : null,
          };
        }
      }
    } else if (existing.adaptiveRouting !== undefined) {
      nextAdaptiveRouting = existing.adaptiveRouting;
    }

    const nextConfig: ModelRoutingConfig = {
      version: 1,
      providers,
      profiles,
      defaultRoute: validateRoute(defaultRoute),
      botRoutes,
      botVoiceRoutes,
      scenarioRoutes,
      ...(nextAdaptiveRouting !== undefined ? { adaptiveRouting: nextAdaptiveRouting } : {}),
    };
    this.db.saveModelConfig(nextConfig, 'ok', null);
    this.providerCooldownUntil.clear();
    this.routeCooldownUntil.clear();
    this.adaptationStates.clear();
    this.pinnedCandidate.clear();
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
    const idx = config.profiles.findIndex((p) => p.id === profileId);
    if (idx === -1) {
      throw new HttpError(404, `profile not found: ${profileId}`);
    }
    const existing = config.profiles[idx]!;
    const next: ModelProfile = { ...existing };

    if (typeof patch.name === 'string' && patch.name.trim()) {
      next.name = patch.name.trim().slice(0, 120);
    }
    if (patch.contextWindowTokens === null) {
      delete next.contextWindowTokens;
    } else if (typeof patch.contextWindowTokens === 'number' && Number.isFinite(patch.contextWindowTokens)) {
      const v = Math.round(patch.contextWindowTokens);
      if (v < 0 || v > 100_000_000) throw new HttpError(400, 'invalid contextWindowTokens');
      next.contextWindowTokens = v;
    }
    if (patch.summaryThresholdTokens === null) {
      delete next.summaryThresholdTokens;
    } else if (typeof patch.summaryThresholdTokens === 'number' && Number.isFinite(patch.summaryThresholdTokens)) {
      const v = Math.round(patch.summaryThresholdTokens);
      if (v < 0 || v > 100_000_000) throw new HttpError(400, 'invalid summaryThresholdTokens');
      next.summaryThresholdTokens = v;
    }
    // Keep summary threshold strictly below context window when both are positive
    if (next.contextWindowTokens && next.contextWindowTokens > 0) {
      if (next.summaryThresholdTokens && next.summaryThresholdTokens >= next.contextWindowTokens) {
        next.summaryThresholdTokens = Math.max(1_024, Math.floor(next.contextWindowTokens * 0.75));
      } else if (
        patch.contextWindowTokens !== undefined && patch.summaryThresholdTokens === undefined &&
        configuredContextLimits(existing).summaryThresholdTokens === undefined
      ) {
        next.summaryThresholdTokens = Math.max(1_024, Math.floor(next.contextWindowTokens * 0.75));
      }
    }
    if (patch.contextMode === 'auto' || patch.contextMode === 'manual') {
      next.contextMode = patch.contextMode;
    }
    if (patch.resetPricing || patch.pricing === null) {
      delete next.pricing;
    } else if (patch.pricing && typeof patch.pricing === 'object') {
      const input = Number(patch.pricing.input);
      const output = Number(patch.pricing.output);
      if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) {
        throw new HttpError(400, 'invalid pricing');
      }
      const cacheRead =
        typeof patch.pricing.cacheRead === 'number' && Number.isFinite(patch.pricing.cacheRead) && patch.pricing.cacheRead >= 0
          ? patch.pricing.cacheRead
          : undefined;
      const cacheWrite =
        typeof patch.pricing.cacheWrite === 'number' && Number.isFinite(patch.pricing.cacheWrite) && patch.pricing.cacheWrite >= 0
          ? patch.pricing.cacheWrite
          : undefined;
      const currency = patch.pricing.currency === 'CNY' ? 'CNY' : 'USD';
      next.pricing = {
        input,
        output,
        ...(cacheRead !== undefined ? { cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
        currency,
        source: 'custom',
      };
    }

    const nextProfiles = [...config.profiles];
    nextProfiles[idx] = next;
    const nextConfig: ModelRoutingConfig = { ...config, profiles: nextProfiles };
    this.db.saveModelConfig(nextConfig, 'ok', null);
    this.providerCooldownUntil.clear();
    this.routeCooldownUntil.clear();
    this.pinnedCandidate.clear();
    this.refreshExportedUsagePrices();

    const response = this.getPublicResponse(true);
    const enriched = response.config.profiles.find((p) => p.id === profileId) ?? next;
    return { profile: enriched, response };
  }

  reloadFromDb(opts?: { agentId?: string }): ReturnType<ModelRouter['getPublicResponse']> {
    if (opts?.agentId) {
      const prefix = `${opts.agentId}:`;
      for (const key of this.pinnedCandidate.keys()) {
        if (key.startsWith(prefix)) {
          this.pinnedCandidate.delete(key);
        }
      }
    } else {
      this.providerCooldownUntil.clear();
      this.routeCooldownUntil.clear();
      this.adaptationStates.clear();
      this.pinnedCandidate.clear();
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

    let provCfg: ModelProvider | undefined;
    let modelId = '';
    let supportedGenerationMethods: string[] | undefined;

    if (opts?.scenario) {
      const scRoute = config.scenarioRoutes?.[opts.scenario];
      if (!scRoute?.profileId) return null;
      const profile = config.profiles.find((p) => p.id === scRoute.profileId);
      if (!profile) return null;
      provCfg = config.providers.find((p) => p.id === profile.providerId);
      modelId = profile.model;
    } else if (opts?.modelId) {
      const rawModel = opts.modelId.trim();
      if (!rawModel) return null;

      // 1) Profile ID match
      const matchedProfile = config.profiles.find((p) => p.id === rawModel);
      if (matchedProfile) {
        provCfg = config.providers.find((p) => p.id === matchedProfile.providerId);
        modelId = matchedProfile.model;
      }

      // 2) Explicit providerId hint
      if (!provCfg && opts.providerId) {
        const hintProv = config.providers.find((p) => p.id === opts.providerId);
        if (hintProv) {
          provCfg = hintProv;
          modelId = rawModel;
        }
      }

      // 3) providerId/modelId syntax
      if (!provCfg) {
        const slashIdx = rawModel.indexOf('/');
        if (slashIdx > 0) {
          const maybeProvId = rawModel.slice(0, slashIdx);
          const maybeProv = config.providers.find((p) => p.id === maybeProvId);
          if (maybeProv) {
            provCfg = maybeProv;
            modelId = rawModel.slice(slashIdx + 1).trim();
          }
        }
      }

      // 4) Search synced catalog across enabled non-demo providers
      if (!provCfg) {
        const catalog = this.getSyncedCatalogV2();
        const lowerRaw = rawModel.toLowerCase();
        for (const p of config.providers) {
          if (p.enabled === false || p.baseUrl === 'demo://local') continue;
          const entries = catalog[p.id]?.models ?? [];
          const hit = entries.find((e) => e.id.toLowerCase() === lowerRaw);
          if (hit) {
            provCfg = p;
            modelId = hit.id;
            break;
          }
        }
      }

      // 5) Vendor heuristic fallback
      if (!provCfg) {
        const enabledReal = config.providers.filter((p) => p.enabled !== false && p.baseUrl !== 'demo://local');
        if (/(?:^|\/)gemini-decision/i.test(rawModel)) {
          provCfg = enabledReal.find(
            (p) =>
              p.oauthProviderId === 'google-gemini' ||
              p.baseUrl.toLowerCase().includes('generativelanguage.googleapis.com'),
          );
        } else if (/(?:^|\/)(?:omni-moderation|text-moderation)/i.test(rawModel)) {
          provCfg = enabledReal.find(
            (p) => p.id.includes('openai') || p.baseUrl.toLowerCase().includes('api.openai.com'),
          );
        } else if (/(?:^|\/|-)rerank/i.test(rawModel)) {
          provCfg = enabledReal.find(
            (p) =>
              /cohere|jina|siliconflow/i.test(p.id) ||
              /api\.cohere\.com|api\.jina\.ai|api\.siliconflow\.cn/i.test(p.baseUrl) ||
              Boolean(p.extraEndpoints?.decision),
          );
        }
        if (!provCfg) {
          const defProf = config.defaultRoute
            ? config.profiles.find((p) => p.id === config.defaultRoute!.profileId)
            : undefined;
          provCfg =
            (defProf ? enabledReal.find((p) => p.id === defProf.providerId) : undefined) ?? enabledReal[0];
        }
        modelId = rawModel;
      }
    } else {
      return null;
    }

    if (!provCfg || !modelId || provCfg.enabled === false || provCfg.baseUrl === 'demo://local') {
      return null;
    }

    const activeCred = resolveActiveProviderCredentials(provCfg);
    let baseUrl = activeCred.baseUrl;
    let apiKey = activeCred.apiKey;
    let authMode: 'api-key' | 'oauth' = 'api-key';
    let headers: Record<string, string> | undefined = activeCred.headers ? { ...activeCred.headers } : undefined;

    if (provCfg.authType === 'oauth' && provCfg.oauthAccountId && this.oauthManager) {
      const meta = await this.oauthManager
        .resolveAccessTokenWithMeta(provCfg.oauthAccountId)
        .catch(() => null);
      if (!meta?.token) return null;
      apiKey = meta.token;
      authMode = 'oauth';
      const oauthHeaders = this.buildOAuthHeaders(provCfg.oauthProviderId, meta.token, meta.chatgptAccountId);
      if (oauthHeaders || provCfg.headers) {
        headers = { ...(oauthHeaders ?? {}), ...(provCfg.headers ?? {}) };
      }
    } else if (!apiKey) {
      let isLocalUrl = false;
      try {
        const host = new URL(baseUrl).hostname.toLowerCase();
        isLocalUrl = host === '127.0.0.1' || host === 'localhost' || host === '::1';
      } catch {
        isLocalUrl = false;
      }
      if (!isLocalUrl) return null;
    }

    const endpointUrl = provCfg.extraEndpoints?.decision?.trim() || undefined;
    const kind = detectDecisionProviderKind(
      {
        apiFormat: activeCred.apiFormat,
        baseUrl,
        oauthProviderId: provCfg.oauthProviderId,
        extraEndpoints: provCfg.extraEndpoints,
      },
      modelId,
      { supportedGenerationMethods },
    );
    if (kind !== 'chat-classifier') {
      return {
        providerId: provCfg.id,
        model: modelId,
        provider: createDedicatedDecisionProvider(
          kind,
          {
            id: provCfg.id,
            model: modelId,
            baseUrl,
            apiKey,
            authMode,
            ...(headers ? { headers } : {}),
            ...(endpointUrl ? { endpointUrl } : {}),
          },
          this.opts.fetchImpl,
        ),
      };
    }
    const llmProvider = createProvider(
      {
        id: provCfg.id,
        name: provCfg.name,
        apiFormat: activeCred.apiFormat,
        baseUrl,
        apiKey,
        authMode,
        ...(provCfg.oauthProviderId ? { oauthProviderId: provCfg.oauthProviderId } : {}),
        ...(headers ? { headers } : {}),
      },
      this.opts.fetchImpl,
    );
    return {
      providerId: provCfg.id,
      model: modelId,
      provider: createChatClassifierDecisionProvider({ id: provCfg.id, model: modelId, provider: llmProvider }),
    };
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
    const ar = config.adaptiveRouting;
    if (!ar?.enabled || !ar.classifierModel?.trim() || !ar.tiers) {
      return base;
    }
    const hasValidTier = (['simple', 'medium', 'complex'] as const).some((tier) => {
      const pid = ar.tiers?.[tier]?.profileId;
      return Boolean(pid && config.profiles.some((p) => p.id === pid));
    });
    if (!hasValidTier) return base;

    let gate: { provider: DecisionProvider; providerId: string; model: string } | null = null;
    try {
      gate = await this.resolveDecisionProvider({
        providerId: ar.classifierProviderId,
        modelId: ar.classifierModel,
      });
      if (!gate) return base;
      const res = await gate.provider.decide({
        instruction:
          'Classify the user task difficulty into exactly one label: simple (quick Q&A, greetings, trivial edits), medium (standard coding/writing/analysis), or complex (multi-step debugging, architecture, deep reasoning). Reply with only the label.',
        input: promptText.slice(0, 4000),
        candidates: ['simple', 'medium', 'complex'],
        timeoutMs: opts?.timeoutMs ?? 2500,
        signal: opts?.signal,
      });
      const label = res.label;
      this.recordDecisionLog({
        agentId,
        scenario: 'adaptiveRouting',
        providerId: gate.providerId,
        model: gate.model,
        ok: Boolean(label),
        label,
        latencyMs: res.latencyMs,
        ...(res.usage ? { usage: res.usage } : {}),
      });
      if (label === 'simple' || label === 'medium' || label === 'complex') {
        const tierCfg = ar.tiers[label];
        if (tierCfg?.profileId && config.profiles.some((p) => p.id === tierCfg.profileId)) {
          const orderedItems = [
            { profileId: tierCfg.profileId, effort: tierCfg.effort || 'default' },
            ...base.orderedItems.filter((item) => item.profileId !== tierCfg.profileId),
          ];
          return { ...base, orderedItems, adaptiveTier: label };
        }
      }
    } catch (err) {
      if (gate) {
        this.recordDecisionLog({
          agentId,
          scenario: 'adaptiveRouting',
          providerId: gate.providerId,
          model: gate.model,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Fail-safe: adaptive classification errors/timeouts always fall back to base route.
    }
    return base;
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
    const ar = config.adaptiveRouting;
    if (!ar?.enabled || !ar.classifierModel?.trim() || !ar.tiers) {
      return base;
    }
    const hasValidTier = (['simple', 'medium', 'complex'] as const).some((tier) => {
      const pid = ar.tiers?.[tier]?.profileId;
      return Boolean(pid && config.profiles.some((p) => p.id === pid));
    });
    if (!hasValidTier) return base;

    let gate: { provider: DecisionProvider; providerId: string; model: string } | null = null;
    try {
      gate = await this.resolveDecisionProvider({
        providerId: ar.classifierProviderId,
        modelId: ar.classifierModel,
      });
      if (!gate) return base;
      const res = await gate.provider.decide({
        instruction:
          'Classify the delegated worker task difficulty into exactly one label: simple (quick lookup, single read, trivial edit), medium (standard coding/research/writing/analysis), or complex (multi-step debugging, architecture, deep reasoning). Reply with only the label.',
        input: promptText.slice(0, 4000),
        candidates: ['simple', 'medium', 'complex'],
        timeoutMs: opts?.timeoutMs ?? 600,
        signal: opts?.signal,
      });
      const label = res.label;
      this.recordDecisionLog({
        agentId,
        scenario: 'workerAdaptiveRouting',
        providerId: gate.providerId,
        model: gate.model,
        ok: Boolean(label),
        label,
        latencyMs: res.latencyMs,
        ...(res.usage ? { usage: res.usage } : {}),
      });
      if (label === 'simple' || label === 'medium' || label === 'complex') {
        const tierCfg = ar.tiers[label];
        if (tierCfg?.profileId && config.profiles.some((p) => p.id === tierCfg.profileId)) {
          const orderedItems = [
            { profileId: tierCfg.profileId, effort: tierCfg.effort || 'default' },
            ...base.orderedItems.filter((item) => item.profileId !== tierCfg.profileId),
          ];
          return { ...base, orderedItems, adaptiveTier: label };
        }
      }
    } catch (err) {
      if (gate) {
        this.recordDecisionLog({
          agentId,
          scenario: 'workerAdaptiveRouting',
          providerId: gate.providerId,
          model: gate.model,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Fail-safe: worker adaptive classification errors/timeouts always fall back to base route.
    }
    return base;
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
            this.opts.fetchImpl,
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

  private buildOAuthHeaders(
    oauthProviderId?: string,
    accessToken?: string,
    chatgptAccountId?: string | null,
  ): Record<string, string> | undefined {
    if (oauthProviderId === 'github-copilot') {
      return {
        'Editor-Version': 'vscode/1.99.3',
        'Editor-Plugin-Version': 'copilot-chat/0.26.7',
        'User-Agent': 'GitHubCopilotChat/0.26.7',
        'Copilot-Integration-Id': 'vscode-chat',
        'Openai-Intent': 'conversation-panel',
        'X-GitHub-Api-Version': '2025-04-01',
      };
    }
    if (oauthProviderId === 'openai-codex' && accessToken) {
      return buildCodexOAuthHeaders(accessToken, chatgptAccountId);
    }
    if (oauthProviderId === 'anthropic-claude') {
      return {
        'anthropic-beta': 'oauth-2025-04-20',
      };
    }
    if (oauthProviderId === 'qwen-portal') {
      const ua = `QwenCode/0.10.3 (${process.platform}; ${process.arch})`;
      return {
        'X-DashScope-AuthType': 'qwen-oauth',
        'X-DashScope-CacheControl': 'enable',
        'X-DashScope-UserAgent': ua,
        'User-Agent': ua,
      };
    }
    return undefined;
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
      this.oauthManager
    ) {
      const meta = await this.oauthManager.resolveAccessTokenWithMeta(provCfg.oauthAccountId, { forceRefresh }).catch((err) => {
        if (err instanceof ProviderError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof OAuthTransientError || isTransientNetworkError(err)) {
          throw new ProviderError(`OAuth token refresh network error: ${msg}`, null, true, provCfg.id);
        }
        throw new ProviderError(msg, 401, false, provCfg.id);
      });
      const oauthHeaders = this.buildOAuthHeaders(provCfg.oauthProviderId, meta.token, meta.chatgptAccountId);
      if (
        provCfg.oauthProviderId?.startsWith('magpie:') &&
        this.magpiePlugins &&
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
        const rt = await this.magpiePlugins.createRuntimeFetch(mpId, provCfg.oauthAccountId, {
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
          rt.fetchImpl ?? this.opts.fetchImpl,
        );
      }
      const isCursor =
        provCfg.oauthProviderId === 'cursor' || provCfg.baseUrl.toLowerCase().includes('api2.cursor.sh');
      const fetchFn = isCursor
        ? await createCursorChatFetch(meta.token, { customFetchImpl: this.opts.fetchImpl })
        : this.opts.fetchImpl;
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
          this.pinnedCandidate.set(pinKey, {
            profileId: cand.profileId,
            primaryProfileId: candidates[0]?.profileId ?? cand.profileId,
            expiresAtMs: Date.now() + 5 * 60_000,
          });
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
            this.oauthManager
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
    const start = Date.now();
    const { config } = this.db.getModelConfigRow();
    const opts = typeof input === 'string' ? { profileId: input } : input ?? {};

    let pid = opts.profileId ?? config.defaultRoute?.profileId ?? config.profiles[0]?.id ?? 'prof-demo';
    const savedProfile = config.profiles.find((p) => p.id === pid);
    const savedProvider =
      (opts.providerId ? config.providers.find((p) => p.id === opts.providerId) : undefined) ??
      (savedProfile ? config.providers.find((p) => p.id === savedProfile.providerId) : undefined);

    if (!opts.baseUrl && !opts.apiFormat && !savedProfile) {
      throw new HttpError(404, `unknown profile: ${pid}`);
    }
    if (!opts.baseUrl && opts.apiFormat !== 'demo' && !savedProvider) {
      throw new HttpError(404, `unknown provider: ${savedProfile?.providerId ?? opts.providerId ?? 'unknown'}`);
    }

    const savedProvActiveCred =
      savedProvider && savedProvider.baseUrl !== 'demo://local' && savedProvider.authType !== 'oauth'
        ? resolveActiveProviderCredentials(savedProvider)
        : null;
    const rawBaseUrl = opts.baseUrl?.trim() || savedProvActiveCred?.baseUrl || savedProvider?.baseUrl || 'demo://local';
    const baseUrl = normalizeOpenRouterBaseUrl(rawBaseUrl);
    const apiFormat =
      opts.apiFormat ||
      (baseUrl === 'demo://local' ? 'demo' : savedProvActiveCred?.apiFormat ?? savedProvider?.apiFormat ?? 'openai');
    const isOAuth =
      !opts.apiKey &&
      savedProvider?.authType === 'oauth' &&
      Boolean(savedProvider.oauthAccountId) &&
      Boolean(this.oauthManager);
    let apiKey =
      normalizeApiKeyInput(opts.apiKey) ??
      (isOAuth ? undefined : savedProvActiveCred?.apiKey ?? normalizeApiKeyInput(savedProvider?.apiKey));
    if (isOAuth && savedProvider?.oauthAccountId && this.oauthManager) {
      try {
        apiKey = await this.oauthManager.resolveAccessToken(savedProvider.oauthAccountId);
      } catch (err) {
        const latencyMs = Date.now() - start;
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          profileId: pid,
          providerId: savedProvider.id,
          model: opts.model?.trim() || savedProfile?.model || 'rokbot-demo-1',
          reply: '',
          replyPreview: '',
          latencyMs,
          error: msg,
          message: msg,
          testedAtMs: Date.now(),
        };
      }
    }
    const model = opts.model?.trim() || savedProfile?.model || 'rokbot-demo-1';
    const providerId = savedProvider?.id || opts.providerId || 'inline-test';
    if (!opts.profileId && opts.baseUrl) pid = 'inline-profile';

    const useDemo = baseUrl === 'demo://local' || apiFormat === 'demo';
    if (!useDemo && !isOAuth) {
      if (apiKey && /^https?:\/\//i.test(apiKey)) {
        const msg = '当前 API Key 误填为网址而非密钥，请在「账号」中点击编辑并填入有效的 API Key (如 sk-or-v1-...)';
        return {
          ok: false,
          profileId: pid,
          providerId,
          model,
          reply: '',
          replyPreview: '',
          latencyMs: Date.now() - start,
          statusCode: 400,
          error: msg,
          message: msg,
          testedAtMs: Date.now(),
        };
      }
      if (!apiKey && isOpenRouterBaseUrl(baseUrl)) {
        const msg = '未配置 OpenRouter API Key，请先在「账号」中填写有效密钥 (sk-or-v1-...)';
        return {
          ok: false,
          profileId: pid,
          providerId,
          model,
          reply: '',
          replyPreview: '',
          latencyMs: Date.now() - start,
          statusCode: 401,
          error: msg,
          message: msg,
          testedAtMs: Date.now(),
        };
      }
    }
    const extraDefaultHeaders = resolveCommonProviderDefaultHeaders(baseUrl);
    if (isOpenRouterBaseUrl(baseUrl)) {
      extraDefaultHeaders['HTTP-Referer'] ??= 'https://rokbot.dev';
      extraDefaultHeaders['X-Title'] ??= 'RokBot';
    }
    const baseCredHeaders = mergeProviderHeaders(
      extraDefaultHeaders,
      savedProvActiveCred?.headers ?? savedProvider?.headers,
    );
    const isMagpieTest =
      isOAuth &&
      Boolean(savedProvider?.oauthProviderId?.startsWith('magpie:')) &&
      Boolean(savedProvider?.oauthAccountId) &&
      Boolean(this.magpiePlugins);
    const isCursorTest =
      !isMagpieTest &&
      isOAuth &&
      (savedProvider?.oauthProviderId === 'cursor' || baseUrl.toLowerCase().includes('api2.cursor.sh'));
    const oauthHeaders = isOAuth ? this.buildOAuthHeaders(savedProvider?.oauthProviderId, apiKey) : undefined;
    const magpieRuntime =
      isMagpieTest && savedProvider?.oauthProviderId && savedProvider?.oauthAccountId && this.magpiePlugins
        ? await this.magpiePlugins.createRuntimeFetch(
            savedProvider.oauthProviderId.slice('magpie:'.length),
            savedProvider.oauthAccountId,
          )
        : null;
    const cursorFetchFor = async (tok?: string) =>
      magpieRuntime?.fetchImpl
        ? magpieRuntime.fetchImpl
        : isCursorTest && tok
          ? createCursorChatFetch(tok, { customFetchImpl: this.opts.fetchImpl })
          : this.opts.fetchImpl;
    const buildTestProvider = (tok?: string, customFetch?: FetchLike) => {
      const mergedHdrs =
        baseCredHeaders || oauthHeaders || magpieRuntime?.headers
          ? { ...(baseCredHeaders ?? {}), ...(oauthHeaders ?? {}), ...(magpieRuntime?.headers ?? {}) }
          : undefined;
      return useDemo
        ? new DemoLlmProvider(providerId, 0)
        : createProvider(
            {
              id: providerId,
              name: savedProvider?.name ?? 'Inline Test',
              apiFormat: apiFormat as 'openai' | 'openai-responses' | 'anthropic',
              baseUrl: magpieRuntime?.baseUrl || baseUrl,
              ...(magpieRuntime?.apiKey || tok ? { apiKey: magpieRuntime?.apiKey || tok } : {}),
              ...(isOAuth ? { authMode: 'oauth' as const } : {}),
              ...(savedProvider?.oauthProviderId ? { oauthProviderId: savedProvider.oauthProviderId } : {}),
              ...(mergedHdrs ? { headers: mergedHdrs } : {}),
            },
            customFetch ?? this.opts.fetchImpl,
          );
    };

    const modelDecisionKind = !useDemo
      ? detectDecisionProviderKind(
          {
            apiFormat,
            baseUrl: magpieRuntime?.baseUrl || baseUrl,
            oauthProviderId: savedProvider?.oauthProviderId,
          },
          model,
        )
      : 'chat-classifier';
    const isDecisionTest =
      !useDemo && (classifyModelModality(model) === 'decision' || modelDecisionKind !== 'chat-classifier');
    const decisionKind = isDecisionTest
      ? detectDecisionProviderKind(
          {
            apiFormat,
            baseUrl: magpieRuntime?.baseUrl || baseUrl,
            oauthProviderId: savedProvider?.oauthProviderId,
            extraEndpoints: savedProvider?.extraEndpoints,
          },
          model,
        )
      : 'chat-classifier';

    try {
      if (isDecisionTest) {
        const epOverride = savedProvider?.extraEndpoints?.decision?.trim() || undefined;
        const mergedHeaders =
          oauthHeaders || magpieRuntime?.headers || baseCredHeaders
            ? { ...(baseCredHeaders ?? {}), ...(oauthHeaders ?? {}), ...(magpieRuntime?.headers ?? {}) }
            : undefined;
        const buildDecisionTestProvider = (tok?: string, customFetch?: FetchLike): DecisionProvider => {
          const effBase = magpieRuntime?.baseUrl || baseUrl;
          const effKey = magpieRuntime?.apiKey || tok;
          if (decisionKind !== 'chat-classifier') {
            return createDedicatedDecisionProvider(
              decisionKind,
              {
                id: providerId,
                model,
                baseUrl: effBase,
                ...(effKey ? { apiKey: effKey } : {}),
                ...(isOAuth ? { authMode: 'oauth' as const } : {}),
                ...(mergedHeaders ? { headers: mergedHeaders } : {}),
                ...(epOverride ? { endpointUrl: epOverride } : {}),
              },
              customFetch ?? this.opts.fetchImpl,
            );
          }
          return createChatClassifierDecisionProvider({
            id: providerId,
            model,
            provider: buildTestProvider(tok, customFetch),
          });
        };

        let retriedDecisionOAuth = false;
        let decProvider = buildDecisionTestProvider(apiKey, await cursorFetchFor(apiKey));
        let decRes;
        while (true) {
          try {
            decRes = await decProvider.decide({
              instruction: 'Connectivity check. Reply OK.',
              input: 'Health check ping',
              candidates: ['OK', 'FAIL'],
              timeoutMs: 12_000,
            });
            break;
          } catch (innerErr) {
            const st = innerErr instanceof ProviderError ? innerErr.status : null;
            if (
              !retriedDecisionOAuth &&
              st === 401 &&
              isOAuth &&
              savedProvider?.oauthAccountId &&
              this.oauthManager
            ) {
              retriedDecisionOAuth = true;
              const refreshed = await this.oauthManager.resolveAccessToken(savedProvider.oauthAccountId, {
                forceRefresh: true,
              });
              decProvider = buildDecisionTestProvider(refreshed, await cursorFetchFor(refreshed));
              continue;
            }
            throw innerErr;
          }
        }
        const reply =
          decisionKind === 'openai-moderation'
            ? decRes.flagged
              ? 'Moderation OK (flagged)'
              : 'Moderation OK (unflagged)'
            : decisionKind === 'rerank'
              ? decRes.label
                ? `Rerank OK: ${decRes.label}`
                : 'Rerank OK'
              : decRes.label || decRes.rawLabel || 'Decision OK';
        const latencyMs = Date.now() - start;
        return {
          ok: true,
          profileId: pid,
          providerId,
          model,
          reply,
          replyPreview: reply.slice(0, 200),
          latencyMs,
          statusCode: 200,
          error: null,
          message: 'Decision endpoint verified',
          testedAtMs: Date.now(),
        };
      }

      let reply = '';
      let ttftMs: number | undefined;
      let provider = buildTestProvider(apiKey, await cursorFetchFor(apiKey));
      let retriedOAuth = false;
      while (true) {
        try {
          reply = '';
          ttftMs = undefined;
          for await (const ev of provider.stream({
            model,
            messages: [{ role: 'user', content: 'Reply with a short hello and confirm connectivity.' }],
            maxOutputTokens: 32,
          })) {
            if (ev.type === 'text') {
              if (ttftMs === undefined) ttftMs = Date.now() - start;
              reply += ev.delta;
            }
          }
          break;
        } catch (innerErr) {
          const st = innerErr instanceof ProviderError ? innerErr.status : null;
          if (
            !retriedOAuth &&
            !reply &&
            st === 401 &&
            isOAuth &&
            savedProvider?.oauthAccountId &&
            this.oauthManager
          ) {
            retriedOAuth = true;
            const refreshed = await this.oauthManager.resolveAccessToken(savedProvider.oauthAccountId, {
              forceRefresh: true,
            });
            provider = buildTestProvider(refreshed, await cursorFetchFor(refreshed));
            continue;
          }
          throw innerErr;
        }
      }
      const latencyMs = Date.now() - start;
      return {
        ok: true,
        profileId: pid,
        providerId,
        model,
        reply,
        replyPreview: reply.slice(0, 200),
        latencyMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        statusCode: 200,
        error: null,
        message: 'Connection verified',
        testedAtMs: Date.now(),
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const statusCode = err instanceof ProviderError && err.status !== null ? err.status : undefined;
      const error = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        profileId: pid,
        providerId,
        model,
        reply: '',
        replyPreview: '',
        latencyMs,
        ...(statusCode !== undefined ? { statusCode } : {}),
        error,
        message: error,
        testedAtMs: Date.now(),
      };
    }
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
    const raw = this.db.getJsonScope<
      Record<
        string,
        {
          models?: SyncedModelEntry[];
          syncedAtMs?: number;
          clientVersion?: string;
          source?: 'live' | 'fallback';
          error?: string | null;
        }
      >
    >('model_catalog_synced_v2', {});
    const { config } = this.db.getModelConfigRow();
    const out: Record<
      string,
      {
        models: SyncedModelEntry[];
        syncedAtMs: number;
        clientVersion?: string;
        source: 'live' | 'fallback';
        error?: string | null;
        counts: Record<ModelModality, number>;
      }
    > = {};

    for (const p of config.providers) {
      const stored = raw[p.id];
      const baseModels = Array.isArray(stored?.models) ? stored!.models : [];
      const merged = mergeBuiltinMediaModels(baseModels, p);
      out[p.id] = {
        models: merged,
        syncedAtMs: typeof stored?.syncedAtMs === 'number' ? stored.syncedAtMs : 0,
        ...(stored?.clientVersion ? { clientVersion: stored.clientVersion } : {}),
        source: stored?.source === 'live' ? 'live' : 'fallback',
        error: stored?.error ?? null,
        counts: countModelsByModality(merged),
      };
    }
    return out;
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
    const modelId = input.model.trim();
    if (!modelId) throw new HttpError(400, 'model id is required');
    const { config } = this.db.getModelConfigRow();
    const provider = config.providers.find((p) => p.id === providerId);
    if (!provider) throw new HttpError(404, `provider not found: ${providerId}`);

    const modality = input.modality ?? classifyModelModality(modelId);
    const entry: SyncedModelEntry = {
      id: modelId,
      displayName: inferModelDisplayName(modelId, input.displayName),
      modality,
      ...(modality === 'chat'
        ? { contextWindowTokens: inferModelContextWindow(modelId, input.contextWindowTokens) }
        : input.contextWindowTokens
          ? { contextWindowTokens: input.contextWindowTokens }
          : {}),
      family: extractModelFamily(modelId),
      source: 'manual',
    };

    const existingV2 = this.db.getJsonScope<
      Record<string, { models: SyncedModelEntry[]; syncedAtMs: number; source: 'live' | 'fallback'; error?: string | null }>
    >('model_catalog_synced_v2', {});
    const cur = existingV2[providerId] ?? { models: [], syncedAtMs: Date.now(), source: 'fallback' as const };
    const filtered = (cur.models ?? []).filter((m) => m.id !== modelId);
    existingV2[providerId] = {
      ...cur,
      models: [entry, ...filtered],
      syncedAtMs: cur.syncedAtMs || Date.now(),
    };
    this.db.setJsonScope('model_catalog_synced_v2', existingV2);

    const existingLegacy = this.db.getJsonScope<Record<string, string[]>>('model_catalog_synced', {});
    const legIds = new Set(existingLegacy[providerId] ?? []);
    legIds.add(modelId);
    existingLegacy[providerId] = [...legIds];
    this.db.setJsonScope('model_catalog_synced', existingLegacy);

    let profileCreated: ModelProfile | undefined;
    if (modality !== 'chat' && modality !== 'decision' && modality !== 'embedding') {
      const enabledKey =
        modality === 'image' || modality === 'video' || modality === 'stt' || modality === 'tts' || modality === 'realtime'
          ? modality
          : null;
      if (enabledKey && Array.isArray(provider.enabledMediaModels?.[enabledKey])) {
        this.db.mutateModelConfig((cfg) => {
          const p = cfg.providers.find((x) => x.id === providerId);
          const list = p?.enabledMediaModels?.[enabledKey];
          if (p && Array.isArray(list) && !list.includes(modelId)) {
            p.enabledMediaModels = {
              ...(p.enabledMediaModels ?? {}),
              [enabledKey]: [...list, modelId],
            };
          }
          return { config: cfg };
        });
      }
    }
    if (input.enableProfile && (modality === 'chat' || modality === 'decision')) {
      this.db.mutateModelConfig((cfg) => {
        const exists = cfg.profiles.find((pr) => pr.providerId === providerId && pr.model === modelId);
        if (!exists) {
          const ctx = entry.contextWindowTokens ?? 128_000;
          const inferredEfforts = resolveModelCapabilities(modelId).efforts;
          const prof: ModelProfile = {
            id: `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            name: `${provider.name} · ${entry.displayName}`,
            providerId,
            model: modelId,
            efforts: (inferredEfforts.length > 0
              ? ['default', ...inferredEfforts]
              : ['default', 'low', 'medium', 'high']) as EffortLevel[],
            contextWindowTokens: ctx,
            summaryThresholdTokens: Math.round(ctx * 0.75),
          };
          cfg.profiles.push(prof);
          profileCreated = prof;
        }
        return { config: cfg };
      });
    }

    return { entry, ...(profileCreated ? { profileCreated } : {}) };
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
    const { config } = this.db.getModelConfigRow();
    const opts = typeof input === 'string' ? { providerId: input } : input ?? {};
    const provider = opts.providerId
      ? config.providers.find((p) => p.id === opts.providerId)
      : config.providers.find((p) => p.baseUrl !== 'demo://local') ?? config.providers[0];

    const providerId = provider?.id ?? opts.providerId ?? 'prov-demo';
    const baseUrl = opts.baseUrl?.trim() || provider?.baseUrl || 'demo://local';
    const apiFormat = opts.apiFormat || provider?.apiFormat || 'openai';
    const oauthProviderId = provider?.oauthProviderId;
    const isOAuth =
      !opts.apiKey &&
      provider?.authType === 'oauth' &&
      Boolean(provider.oauthAccountId) &&
      Boolean(this.oauthManager);
    const isCodexBackend =
      oauthProviderId === 'openai-codex' || baseUrl.toLowerCase().includes('chatgpt.com/backend-api/codex');
    const isCursorBackend =
      oauthProviderId === 'cursor' || baseUrl.toLowerCase().includes('api2.cursor.sh');
    const isGeminiNative =
      (oauthProviderId === 'google-gemini' || baseUrl.toLowerCase().includes('generativelanguage.googleapis.com')) &&
      !baseUrl.toLowerCase().includes('/openai');
    let apiKey =
      normalizeApiKeyInput(opts.apiKey) ??
      (provider ? resolveActiveProviderCredentials(provider).apiKey : undefined);
    let chatgptAccountId: string | null = null;
    const syncedAtMs = Date.now();

    if (baseUrl === 'demo://local') {
      const demoEntries: SyncedModelEntry[] = [
        {
          id: 'rokbot-demo-1',
          displayName: 'RokBot Demo',
          modality: 'chat',
          contextWindowTokens: 128_000,
          family: 'rokbot-demo',
          source: 'builtin',
        },
      ];
      return {
        ok: true,
        providerId,
        syncedAtMs,
        addedCount: 0,
        updatedCount: 0,
        totalCount: demoEntries.length,
        modelIds: demoEntries.map((m) => m.id),
        models: demoEntries,
        source: 'live',
        counts: countModelsByModality(demoEntries),
        error: null,
      };
    }

    const persistSyncedEntries = (
      entries: SyncedModelEntry[],
      source: 'live' | 'fallback',
      errMsg: string | null,
      clientVersion?: string,
    ) => {
      // Preserve user-added manual entries across re-syncs
      const existingV2 = this.db.getJsonScope<
        Record<
          string,
          { models: SyncedModelEntry[]; syncedAtMs: number; clientVersion?: string; source: 'live' | 'fallback'; error?: string | null }
        >
      >('model_catalog_synced_v2', {});
      const prevManual = (existingV2[providerId]?.models ?? []).filter((m) => m.source === 'manual');
      const seenIds = new Set(entries.map((m) => m.id.toLowerCase()));
      const combined = [...entries];
      for (const m of prevManual) {
        if (!seenIds.has(m.id.toLowerCase())) {
          seenIds.add(m.id.toLowerCase());
          combined.push(m);
        }
      }
      const mergedWithBuiltins = mergeBuiltinMediaModels(combined, {
        oauthProviderId,
        apiFormat,
        baseUrl,
      });

      const existingLegacy = this.db.getJsonScope<Record<string, string[]>>('model_catalog_synced', {});
      const prevIds = new Set(existingLegacy[providerId] ?? []);
      const modelIds = mergedWithBuiltins.map((m) => m.id);
      const addedCount = modelIds.filter((id) => !prevIds.has(id)).length;
      const updatedCount = modelIds.length - addedCount;
      existingLegacy[providerId] = modelIds;
      this.db.setJsonScope('model_catalog_synced', existingLegacy);

      existingV2[providerId] = {
        models: mergedWithBuiltins,
        syncedAtMs,
        ...(clientVersion ? { clientVersion } : {}),
        source,
        error: errMsg,
      };
      this.db.setJsonScope('model_catalog_synced_v2', existingV2);

      return { mergedWithBuiltins, modelIds, addedCount, updatedCount };
    };

    const syncProfilesFromLive = (entries: SyncedModelEntry[]): boolean => {
      if (!provider) return false;
      const liveChat = entries.filter((m) => m.modality === 'chat' && !m.hidden);
      if (liveChat.length === 0) return false;

      let changed = false;
      this.db.mutateModelConfig((cfg) => {
        const provProfiles = cfg.profiles.filter((p) => p.providerId === providerId);
        const liveById = new Map(liveChat.map((m) => [m.id, m]));

        // Always update context window / efforts on existing profiles that match live metadata
        for (const p of provProfiles) {
          const live = liveById.get(p.model);
          if (live) {
            if (
              live.contextWindowTokens &&
              p.contextMode !== 'manual' &&
              p.contextWindowTokens !== live.contextWindowTokens
            ) {
              const disabled = configuredContextLimits(p).summaryThresholdTokens === 0;
              p.contextWindowTokens = live.contextWindowTokens;
              if (!disabled) p.summaryThresholdTokens = Math.round(live.contextWindowTokens * 0.75);
              changed = true;
            }
            if (live.efforts && live.efforts.length > 0 && p.effortsMode !== 'manual') {
              const nextEfforts = ['default', ...live.efforts.filter((e) => e !== 'default')] as EffortLevel[];
              const prevEfforts = p.efforts ?? [];
              if (
                prevEfforts.length !== nextEfforts.length ||
                prevEfforts.some((val, idx) => val !== nextEfforts[idx])
              ) {
                p.efforts = nextEfforts;
                changed = true;
              }
            }
          }
        }

        if (!opts.autoImportChatProfiles) {
          return { config: cfg };
        }

        // Determine if current profiles are exclusively outdated static fallback guesses
        const hasAnyMatchingLive = provProfiles.some((p) => liveById.has(p.model));
        const shouldSeedTopLive = provProfiles.length === 0 || (isOAuth && !hasAnyMatchingLive);
        if (shouldSeedTopLive) {
          const usedIds = new Set(cfg.profiles.map((p) => p.id));
          const isOpenRouterProv = isOpenRouterBaseUrl(baseUrl);
          const toSeed = isOpenRouterProv
            ? [
                ...liveChat.filter((m) => m.id === 'openrouter/free'),
                ...liveChat.filter((m) => m.id !== 'openrouter/free' && m.isFree).slice(0, 3),
                ...liveChat.filter((m) => m.id !== 'openrouter/free' && !m.isFree).slice(0, 2),
              ].slice(0, 6)
            : liveChat.slice(0, 6);
          const created: ModelProfile[] = [];
          for (const entry of toSeed) {
            const safeSlug = entry.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'model';
            const provSlug = (oauthProviderId || providerId)
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-|-$/g, '')
              .slice(0, 16) || 'prov';
            let candId = `prof-${provSlug}-${safeSlug}`;
            let n = 2;
            while (usedIds.has(candId)) {
              candId = `prof-${provSlug}-${safeSlug}-${n++}`;
            }
            usedIds.add(candId);
            const ctx = entry.contextWindowTokens ?? 128_000;
            const inferredEfforts =
              entry.efforts && entry.efforts.length > 0
                ? entry.efforts
                : resolveModelCapabilities(entry.id).efforts;
            created.push({
              id: candId,
              name: `${provider.name} · ${entry.displayName}`,
              providerId,
              model: entry.id,
              efforts: (inferredEfforts.length > 0
                ? ['default', ...inferredEfforts.filter((e) => e !== 'default')]
                : ['default', 'low', 'medium', 'high']) as EffortLevel[],
              contextWindowTokens: ctx,
              summaryThresholdTokens: Math.round(ctx * 0.75),
            });
          }

          if (isOAuth && !hasAnyMatchingLive && provProfiles.length > 0) {
            const oldIds = new Set(provProfiles.map((p) => p.id));
            const firstNewId = created[0]!.id;
            cfg.profiles = cfg.profiles.filter((p) => !oldIds.has(p.id));
            cfg.profiles.push(...created);
            if (cfg.defaultRoute && oldIds.has(cfg.defaultRoute.profileId)) {
              cfg.defaultRoute.profileId = firstNewId;
            }
            for (const [bid, br] of Object.entries(cfg.botRoutes)) {
              if (oldIds.has(br.profileId)) cfg.botRoutes[bid] = { ...br, profileId: firstNewId };
            }
            changed = true;
          } else {
            for (const prof of created) {
              if (!cfg.profiles.some((p) => p.providerId === providerId && p.model === prof.model)) {
                cfg.profiles.push(prof);
                changed = true;
              }
            }
          }
        }
        return { config: cfg };
      });
      return changed;
    };

    try {
      if (isOAuth && provider?.oauthAccountId && this.oauthManager) {
        const meta = await this.oauthManager.resolveAccessTokenWithMeta(provider.oauthAccountId);
        apiKey = meta.token;
        chatgptAccountId = meta.chatgptAccountId;
      }
      if (
        oauthProviderId?.startsWith('magpie:') &&
        this.magpiePlugins &&
        provider?.oauthAccountId
      ) {
        const mpId = oauthProviderId.slice('magpie:'.length);
        const mpEntries = await this.magpiePlugins.fetchModels(mpId, provider.oauthAccountId);
        const saved = persistSyncedEntries(mpEntries, 'live', null);
        const profilesUpdated = syncProfilesFromLive(mpEntries);
        return {
          ok: true,
          providerId,
          syncedAtMs,
          addedCount: saved.addedCount,
          updatedCount: saved.updatedCount,
          totalCount: saved.mergedWithBuiltins.length,
          modelIds: saved.modelIds,
          models: saved.mergedWithBuiltins,
          source: 'live',
          counts: countModelsByModality(saved.mergedWithBuiltins),
          profilesUpdated,
          error: null,
        };
      }
      if (isCursorBackend && apiKey) {
        const cursorEntries = await fetchCursorModels(apiKey, {
          refresh: true,
          fetchImpl: this.opts.fetchImpl,
        });
        const saved = persistSyncedEntries(cursorEntries, 'live', null);
        const profilesUpdated = syncProfilesFromLive(cursorEntries);
        return {
          ok: true,
          providerId,
          syncedAtMs,
          addedCount: saved.addedCount,
          updatedCount: saved.updatedCount,
          totalCount: saved.mergedWithBuiltins.length,
          modelIds: saved.modelIds,
          models: saved.mergedWithBuiltins,
          source: 'live',
          counts: countModelsByModality(saved.mergedWithBuiltins),
          profilesUpdated,
          error: null,
        };
      }
      const fetchFn = this.opts.fetchImpl ?? (globalThis.fetch as FetchLike);
      const isOpenRouter = isOpenRouterBaseUrl(baseUrl);
      if (isOpenRouter) {
        const cleanOrBase = baseUrl.replace(/\/+$/, '').replace(/\/models.*$/i, '');
        const orHeaders: Record<string, string> = {
          Accept: 'application/json',
          'HTTP-Referer': 'https://rokbot.dev',
          'X-Title': 'RokBot',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...(provider?.headers ?? {}),
        };
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 15_000);
        timer.unref?.();
        let allJson: unknown;
        let videoJson: unknown = null;
        try {
          const [allResp, vidResp] = await Promise.all([
            fetchFn(`${cleanOrBase}/models?output_modalities=all`, {
              method: 'GET',
              headers: orHeaders,
              signal: ac.signal,
            }),
            fetchFn(`${cleanOrBase}/videos/models`, {
              method: 'GET',
              headers: orHeaders,
              signal: ac.signal,
            }).catch(() => null),
          ]);
          if (!allResp.ok) {
            const txt = await allResp.text().catch(() => '');
            return {
              ok: false,
              providerId,
              syncedAtMs,
              addedCount: 0,
              updatedCount: 0,
              totalCount: 0,
              modelIds: [],
              error: `HTTP ${allResp.status}: ${txt.slice(0, 200)}`,
            };
          }
          allJson = await allResp.json();
          if (vidResp && vidResp.ok) {
            videoJson = await vidResp.json().catch(() => null);
          }
        } finally {
          clearTimeout(timer);
        }
        const orEntries = parseOpenRouterModelsPayload(allJson, videoJson);
        const saved = persistSyncedEntries(orEntries, 'live', null);
        const profilesUpdated = syncProfilesFromLive(saved.mergedWithBuiltins);
        this.refreshExportedUsagePrices();
        return {
          ok: true,
          providerId,
          syncedAtMs,
          addedCount: saved.addedCount,
          updatedCount: saved.updatedCount,
          totalCount: saved.mergedWithBuiltins.length,
          modelIds: saved.modelIds,
          models: saved.mergedWithBuiltins,
          source: 'live',
          counts: countModelsByModality(saved.mergedWithBuiltins),
          profilesUpdated,
          error: null,
        };
      }
      const url = (() => {
        const trimmed = baseUrl.replace(/\/+$/, '');
        if (isCodexBackend) {
          return `${trimmed}/models?client_version=${encodeURIComponent(CODEX_CLIENT_VERSION)}`;
        }
        if (isGeminiNative) {
          return joinUrl(trimmed, '/models');
        }
        if (apiFormat === 'anthropic') {
          if (trimmed.endsWith('/models')) return trimmed;
          try {
            const parsed = new URL(trimmed);
            if (parsed.pathname === '' || parsed.pathname === '/') {
              return `${trimmed}/v1/models`;
            }
          } catch {
            // non-URL relative base path
          }
        }
        return joinUrl(trimmed, '/models');
      })();

      const buildHeaders = (tok?: string): Record<string, string> => {
        if (isCodexBackend && tok) {
          return buildCodexOAuthHeaders(tok, chatgptAccountId);
        }
        const headers: Record<string, string> = {
          Accept: 'application/json',
          ...mergeProviderHeaders(resolveCommonProviderDefaultHeaders(baseUrl), provider?.headers),
        };
        if (apiFormat === 'anthropic') {
          headers['anthropic-version'] = '2023-06-01';
          if (isOAuth) {
            if (tok) headers.Authorization = `Bearer ${tok}`;
            headers['anthropic-beta'] = 'oauth-2025-04-20';
          } else if (tok) {
            headers['x-api-key'] = tok;
          }
        } else if (tok) {
          if (!isOAuth && (isGeminiNative || (/\/v1beta(?:\/|$)/i.test(baseUrl) && !/\/openai(?:\/|$)/i.test(baseUrl)))) {
            headers['x-goog-api-key'] = tok;
          } else {
            headers.Authorization = `Bearer ${tok}`;
          }
        }
        const oauthHeaders = isOAuth ? this.buildOAuthHeaders(oauthProviderId, tok, chatgptAccountId) : undefined;
        if (oauthHeaders) {
          Object.assign(headers, oauthHeaders);
        }
        return headers;
      };

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 12_000);
      timer.unref?.();
      let resp: Response;
      try {
        resp = await fetchFn(url, { method: 'GET', headers: buildHeaders(apiKey), signal: ac.signal });
        if (resp.status === 401 && isOAuth && provider?.oauthAccountId && this.oauthManager) {
          const meta = await this.oauthManager.resolveAccessTokenWithMeta(provider.oauthAccountId, {
            forceRefresh: true,
          });
          apiKey = meta.token;
          chatgptAccountId = meta.chatgptAccountId;
          resp = await fetchFn(url, { method: 'GET', headers: buildHeaders(apiKey), signal: ac.signal });
        }
      } finally {
        clearTimeout(timer);
      }

      if (!resp.ok) {
        const txt = await resp.text();
        // Anthropic OAuth tokens often receive 403/404 on /v1/models; fall back cleanly to curated models
        if (isOAuth && oauthProviderId === 'anthropic-claude' && (resp.status === 403 || resp.status === 404)) {
          const fallbackIds = ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'];
          const fallbackEntries: SyncedModelEntry[] = fallbackIds.map((id) => {
            const capEfforts = resolveModelCapabilities(id).efforts;
            return {
              id,
              displayName: inferModelDisplayName(id),
              modality: 'chat',
              contextWindowTokens: inferModelContextWindow(id),
              ...(capEfforts.length > 0 ? { efforts: capEfforts } : {}),
              family: extractModelFamily(id),
              source: 'fallback',
            };
          });
          const saved = persistSyncedEntries(fallbackEntries, 'fallback', null);
          const profilesUpdated = syncProfilesFromLive(saved.mergedWithBuiltins);
          return {
            ok: true,
            providerId,
            syncedAtMs,
            addedCount: saved.addedCount,
            updatedCount: saved.updatedCount,
            totalCount: saved.mergedWithBuiltins.length,
            modelIds: saved.modelIds,
            models: saved.mergedWithBuiltins,
            source: 'fallback',
            counts: countModelsByModality(saved.mergedWithBuiltins),
            profilesUpdated,
            error: null,
          };
        }
        return {
          ok: false,
          providerId,
          syncedAtMs,
          addedCount: 0,
          updatedCount: 0,
          totalCount: 0,
          modelIds: [],
          error: `HTTP ${resp.status}: ${txt.slice(0, 200)}`,
        };
      }

      const json = (await resp.json()) as Record<string, unknown>;
      let entries: SyncedModelEntry[];
      if (isCodexBackend) {
        entries = parseCodexModelsPayload(json);
      } else {
        const rawList = Array.isArray(json.data)
          ? (json.data as unknown[])
          : Array.isArray(json.models)
            ? (json.models as unknown[])
            : [];
        const seen = new Set<string>();
        entries = [];
        for (const item of rawList) {
          if (typeof item === 'string') {
            const id = item.replace(/^models\//, '').trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            entries.push({
              id,
              displayName: inferModelDisplayName(id),
              modality: classifyModelModality(id),
              contextWindowTokens: inferModelContextWindow(id),
              family: extractModelFamily(id),
              source: 'live',
            });
            continue;
          }
          if (!item || typeof item !== 'object') continue;
          const obj = item as Record<string, unknown>;
          if (obj.visibility === 'hide') continue;
          const rawId =
            (typeof obj.slug === 'string' && obj.slug.trim()) ||
            (typeof obj.id === 'string' && obj.id.trim()) ||
            (typeof obj.name === 'string' && obj.name.trim()) ||
            '';
          const id = rawId.replace(/^models\//, '').trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);

          const rawDisplay =
            (typeof obj.display_name === 'string' && obj.display_name) ||
            (typeof obj.displayName === 'string' && obj.displayName) ||
            (typeof obj.name === 'string' && !obj.name.startsWith('models/') && obj.name !== id ? obj.name : undefined);
          const rawCtx = extractProviderContextWindow(obj);
          const maxOut =
            (typeof obj.max_output_tokens === 'number' && obj.max_output_tokens > 0 && Math.round(obj.max_output_tokens)) ||
            (typeof obj.outputTokenLimit === 'number' && obj.outputTokenLimit > 0 && Math.round(obj.outputTokenLimit)) ||
            undefined;
          const outputModalities = Array.isArray(obj.output_modalities)
            ? obj.output_modalities.filter((x): x is string => typeof x === 'string')
            : undefined;
          const inputModalities = Array.isArray(obj.input_modalities)
            ? obj.input_modalities.filter((x): x is string => typeof x === 'string')
            : undefined;
          const efforts = extractProviderEfforts(obj);
          const supportedGenerationMethods = Array.isArray(obj.supported_generation_methods)
            ? obj.supported_generation_methods.filter((x): x is string => typeof x === 'string')
            : Array.isArray(obj.supportedGenerationMethods)
              ? obj.supportedGenerationMethods.filter((x): x is string => typeof x === 'string')
              : undefined;
          const modality = classifyModelModality(id, {
            outputModalities,
            type: typeof obj.type === 'string' ? obj.type : undefined,
            ...(supportedGenerationMethods && supportedGenerationMethods.length > 0
              ? { supportedGenerationMethods }
              : {}),
            ...(maxOut !== undefined ? { maxOutputTokens: maxOut } : {}),
          });
          const costPerMillion = modality === 'chat' ? resolveModelPricing(id) : undefined;
          const refMaxOut = maxOut ?? resolveModelReference(id).maxOutputTokens;
          entries.push({
            id,
            displayName: inferModelDisplayName(id, rawDisplay),
            modality,
            contextWindowTokens: inferModelContextWindow(id, rawCtx),
            ...(refMaxOut ? { maxOutputTokens: refMaxOut } : {}),
            ...(efforts && efforts.length > 0 ? { efforts } : {}),
            ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
            ...(costPerMillion ? { costPerMillion } : {}),
            family: extractModelFamily(id),
            source: 'live',
          });
        }
      }

      const saved = persistSyncedEntries(
        entries,
        'live',
        null,
        isCodexBackend ? CODEX_CLIENT_VERSION : undefined,
      );
      const profilesUpdated = syncProfilesFromLive(saved.mergedWithBuiltins);
      this.refreshExportedUsagePrices();

      return {
        ok: true,
        providerId,
        syncedAtMs,
        addedCount: saved.addedCount,
        updatedCount: saved.updatedCount,
        totalCount: saved.mergedWithBuiltins.length,
        modelIds: saved.modelIds,
        models: saved.mergedWithBuiltins,
        source: 'live',
        counts: countModelsByModality(saved.mergedWithBuiltins),
        profilesUpdated,
        ...(isCodexBackend ? { clientVersion: CODEX_CLIENT_VERSION } : {}),
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        providerId,
        syncedAtMs,
        addedCount: 0,
        updatedCount: 0,
        totalCount: 0,
        modelIds: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  listCatalog() {
    const { config } = this.db.getModelConfigRow();
    const syncedCatalogs = this.getSyncedCatalogV2();
    const models: {
      id: string;
      efforts: EffortLevel[];
      source: 'provider' | 'reference';
      contextWindowTokens: number;
      summaryThresholdTokens: number;
    }[] = config.profiles.map((p) => ({
      id: p.model,
      efforts: resolveEffectiveProfileEfforts(p, syncedCatalogs[p.providerId]?.models),
      source: 'provider' as const,
      contextWindowTokens: 128_000,
      summaryThresholdTokens: 96_000,
      ...configuredContextLimits(p),
    }));
    const syncedMap = this.db.getJsonScope<Record<string, string[]>>('model_catalog_synced', {});
    for (const ids of Object.values(syncedMap)) {
      for (const id of ids) {
        if (!models.some((m) => m.id === id)) {
          models.push({
            id,
            efforts: ['default', 'low', 'medium', 'high'],
            source: 'provider',
            contextWindowTokens: 128_000,
            summaryThresholdTokens: 96_000,
          });
        }
      }
    }
    const reference: {
      id: string;
      efforts: EffortLevel[];
      source: 'reference';
      contextWindowTokens: number;
      summaryThresholdTokens: number;
    }[] = [
      { id: 'rokbot-demo-1', efforts: ['default', 'low', 'medium', 'high'], source: 'reference', contextWindowTokens: 128_000, summaryThresholdTokens: 96_000 },
      { id: 'gpt-4.1', efforts: ['default', 'low', 'medium', 'high'], source: 'reference', contextWindowTokens: 128_000, summaryThresholdTokens: 96_000 },
      { id: 'claude-sonnet-4-20250514', efforts: ['default', 'low', 'medium', 'high'], source: 'reference', contextWindowTokens: 200_000, summaryThresholdTokens: 150_000 },
    ];
    for (const r of reference) {
      if (!models.some((m) => m.id === r.id)) models.push(r);
    }
    return { ok: true, models };
  }
}
