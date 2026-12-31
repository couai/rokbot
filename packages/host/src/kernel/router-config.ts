import type {
  AdaptiveTier,
  CompactionDefaults,
  ContextMode,
  EffortLevel,
  ModelCompactionConfig,
  ModelPricingPerMillion,
  ModelProvider,
  ModelRoutingConfig,
  ModelRoute,
  ScenarioKey,
  ScenarioRoute,
  SyncedModelEntry,
} from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { getModelsDevCatalogMeta, loadModelsDevCache, resolveModelPricing } from './model-pricing.js';
import type { ModelOAuthManager } from './oauth-providers.js';
import { maskApiKeyPreview, normalizeApiKeyInput, resolveActiveProviderCredentials } from './router-credentials.js';
import { normalizeLegacyProfileContextModes, resolveEffectiveProfileEfforts } from './router-profiles.js';

export function publicModelConfig(
  db: HostDatabase,
  canConfigureModel: boolean,
  oauthManager: ModelOAuthManager | undefined,
  isOAuthProviderConnected: (p: ModelProvider) => boolean,
  needsModel: () => boolean,
) {
  const row = db.getModelConfigRow();
  const rawSynced = db.getJsonScope<Record<string, { models?: SyncedModelEntry[] }>>('model_catalog_synced_v2', {});
  const provById = new Map(row.config.providers.map((p) => [p.id, p]));
  const mdCache = loadModelsDevCache(db.dataDir);
  const publicConfig = {
    version: 1 as const,
    providers: row.config.providers.map((p) => {
      const acct = p.oauthAccountId && oauthManager ? oauthManager.getAccountSummary(p.oauthAccountId) : null;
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
            ? isOAuthProviderConnected(p)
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
        dataDir: db.dataDir,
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
    botReviewRoutes: row.config.botReviewRoutes ?? {},
    scenarioRoutes: row.config.scenarioRoutes,
    ...(row.config.adaptiveRouting !== undefined ? { adaptiveRouting: row.config.adaptiveRouting } : {}),
    ...(row.config.compaction !== undefined ? { compaction: row.config.compaction } : {}),
  };
  return {
    ok: true,
    config: publicConfig,
    configured: Boolean(row.config.defaultRoute),
    needsModel: needsModel(),
    routingMigrated: true,
    pricingCatalogMeta: getModelsDevCatalogMeta(db.dataDir),
    reload: {
      revision: String(row.revision),
      status: row.status === 'ok' ? 'applied' : row.status,
      error: row.error,
      updatedAt: row.updatedAt,
    },
    canConfigureModel,
  };
}

function parseProvider(item: unknown, oldProviders: ReadonlyMap<string, ModelProvider>): ModelProvider {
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
}

function parseProfilePricing(rawP: unknown): ModelPricingPerMillion | undefined {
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
}

const MAX_THRESHOLD_TOKENS = 100_000_000;

/** Global compaction defaults shared by every profile whose context mode is `inherit`. */
export function parseCompactionDefaults(raw: unknown): CompactionDefaults {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid compaction.defaults');
  }
  const d = raw as Record<string, unknown>;
  const { mode, thresholdTokens } = d;
  if (mode !== undefined && mode !== 'auto' && mode !== 'manual') {
    throw new HttpError(400, 'compaction.defaults.mode must be auto or manual');
  }
  if (
    thresholdTokens !== undefined &&
    (typeof thresholdTokens !== 'number' || !Number.isInteger(thresholdTokens) || thresholdTokens < 0 || thresholdTokens > MAX_THRESHOLD_TOKENS)
  ) {
    throw new HttpError(400, 'invalid compaction.defaults.thresholdTokens');
  }
  return {
    ...(mode ? { mode } : {}),
    ...(thresholdTokens !== undefined ? { thresholdTokens } : {}),
  };
}

function parseCompactionConfig(raw: unknown): ModelCompactionConfig | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid compaction config');
  }
  const defaults = (raw as Record<string, unknown>).defaults;
  return { ...(defaults ? { defaults: parseCompactionDefaults(defaults) } : {}) };
}

/** Merge a partial patch into the stored defaults; `null` clears a field. */
export function patchCompactionDefaults(
  config: ModelRoutingConfig,
  patch: { mode?: 'auto' | 'manual' | null; thresholdTokens?: number | null },
): ModelRoutingConfig {
  const current = config.compaction?.defaults ?? {};
  const mode = patch.mode === undefined ? current.mode : patch.mode;
  const thresholdTokens = patch.thresholdTokens === undefined ? current.thresholdTokens : patch.thresholdTokens;
  return {
    ...config,
    compaction: {
      defaults: parseCompactionDefaults({
        ...(mode ? { mode } : {}),
        ...(thresholdTokens !== null && thresholdTokens !== undefined ? { thresholdTokens } : {}),
      }),
    },
  };
}

export function parseModelConfig(
  db: HostDatabase,
  incoming: unknown,
  migrateLegacyRouting: boolean,
): ModelRoutingConfig {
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

  const existing = db.getModelConfigRow().config;
  const oldProviders = new Map<string, ModelProvider>();
  for (const p of existing.providers) {
    oldProviders.set(p.id, p);
  }

  const providers = raw.providers.map((item) => parseProvider(item, oldProviders));

  const providerIds = new Set(providers.map((p) => p.id));
  const oldProfilesById = new Map(existing.profiles.map((pr) => [pr.id, pr]));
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
    const sameTarget = Boolean(prevPr && prevPr.model === model && prevPr.providerId === providerId);
    const contextMode =
      pr.contextMode === 'auto' || pr.contextMode === 'manual' || pr.contextMode === 'inherit'
        ? pr.contextMode
        : prevPr?.contextMode;
    const effortsMode = pr.effortsMode === 'auto' || pr.effortsMode === 'manual' ? pr.effortsMode : prevPr?.effortsMode;
    const pricing = pr.pricing === null ? undefined : (parseProfilePricing(pr.pricing) ?? prevPr?.pricing);
    const supportsVision =
      typeof pr.supportsVision === 'boolean'
        ? pr.supportsVision
        : pr.supportsVision === null
          ? undefined
          : sameTarget
            ? prevPr?.supportsVision
            : undefined;
    return {
      id,
      name,
      providerId,
      model,
      ...(typeof supportsVision === 'boolean' ? { supportsVision } : {}),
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
  const botReviewRoutes: Record<string, ScenarioRoute> = {};
  if (raw.botReviewRoutes && typeof raw.botReviewRoutes === 'object') {
    for (const [k, v] of Object.entries(raw.botReviewRoutes as Record<string, ScenarioRoute>)) {
      if (v && typeof v.profileId === 'string' && profileIds.has(v.profileId)) {
        botReviewRoutes[k] = {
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

  // Like adaptiveRouting, an omitted `compaction` block keeps the stored global defaults.
  let nextCompaction: ModelRoutingConfig['compaction'] | undefined;
  if (raw.compaction === null) {
    nextCompaction = undefined;
  } else if (raw.compaction !== undefined) {
    nextCompaction = parseCompactionConfig(raw.compaction);
  } else if (existing.compaction !== undefined) {
    nextCompaction = existing.compaction;
  }

  const nextConfig: ModelRoutingConfig = {
    version: 1,
    providers,
    profiles,
    defaultRoute: validateRoute(defaultRoute),
    botRoutes,
    botVoiceRoutes,
    botReviewRoutes,
    scenarioRoutes,
    ...(nextAdaptiveRouting !== undefined ? { adaptiveRouting: nextAdaptiveRouting } : {}),
    ...(nextCompaction !== undefined ? { compaction: nextCompaction } : {}),
  };
  // The explicit migrate hook also writes the implicit `inherit` context mode of legacy profiles.
  return migrateLegacyRouting ? normalizeLegacyProfileContextModes(nextConfig).config : nextConfig;
}
