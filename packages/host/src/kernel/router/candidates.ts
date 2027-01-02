import type { ScenarioKey, SyncedModelEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { defaultAutoCompactionThreshold, effectiveContextMode } from '../compaction.js';
import { inferModelVisionCapability, type ModelVisionCapability } from '../model-catalog.js';
import { resolveModelReference } from '../model-pricing.js';
import { DemoLlmProvider } from '../providers/demo.js';
import { createProvider, type FetchLike, type LlmProvider, type ProviderConfig } from '../providers/index.js';
import { clampSupportedEffort } from '../providers/model-policy.js';
import { resolveActiveProviderCredentials, type ProviderRuntime } from '../router-credentials.js';
import {
  configuredContextLimits,
  resolveEffectiveContextWindow,
  resolveEffectiveProfileEfforts,
} from '../router-profiles.js';
import type { ResolvedCandidate, RouteState, TurnRouteSnapshot } from './types.js';

export const SIDECAR_COOLDOWN_PREFIX = '\0sidecar:';

const MAX_CACHED_PROVIDERS_PER_ROUTER = 64;
const MAX_CACHED_BASE_CANDIDATE_SETS = 64;
const OBSERVED_CEILING_CACHE_TTL_MS = 60_000;

interface CachedProviderEntry {
  fetchImpl: FetchLike | undefined;
  provider: LlmProvider;
}

interface CachedBaseCandidateSet {
  syncedCatalogRef: Record<string, { models: SyncedModelEntry[] }>;
  fetchImpl: FetchLike | undefined;
  observedCeilingVersion: number;
  minCeilingExpiryMs: number;
  candidates: ResolvedCandidate[];
}

const routerProviderCache = new WeakMap<object, Map<string, CachedProviderEntry>>();
const routerDemoProviderCache = new WeakMap<object, Map<string, DemoLlmProvider>>();
const routerBaseCandidatesCache = new WeakMap<object, Map<string, CachedBaseCandidateSet>>();

export function clearResolvedCandidateCache(scopeKey: unknown): void {
  if (!scopeKey || typeof scopeKey !== 'object') return;
  routerBaseCandidatesCache.delete(scopeKey);
}

function getCachedDemoProvider(scopeKey: unknown, providerId: string): DemoLlmProvider {
  if (!scopeKey || typeof scopeKey !== 'object') {
    return new DemoLlmProvider(providerId);
  }
  let byId = routerDemoProviderCache.get(scopeKey);
  if (!byId) {
    byId = new Map();
    routerDemoProviderCache.set(scopeKey, byId);
  }
  let cached = byId.get(providerId);
  if (!cached) {
    cached = new DemoLlmProvider(providerId);
    if (byId.size >= MAX_CACHED_PROVIDERS_PER_ROUTER) {
      const oldest = byId.keys().next().value;
      if (oldest !== undefined) byId.delete(oldest);
    }
    byId.set(providerId, cached);
  }
  return cached;
}

function buildProviderCacheKey(cfg: ProviderConfig): string {
  const headerEntries = cfg.headers
    ? Object.keys(cfg.headers)
        .sort()
        .map((k) => [k, cfg.headers![k]])
    : undefined;
  return JSON.stringify([
    cfg.id,
    cfg.name,
    cfg.apiFormat,
    cfg.baseUrl,
    cfg.apiKey ?? '',
    cfg.authMode ?? '',
    cfg.oauthProviderId ?? '',
    headerEntries ?? null,
  ]);
}

function getCachedProvider(
  scopeKey: unknown,
  cfg: ProviderConfig,
  fetchImpl: FetchLike | undefined,
): LlmProvider {
  if (!scopeKey || typeof scopeKey !== 'object') {
    return createProvider(cfg, fetchImpl);
  }
  let cache = routerProviderCache.get(scopeKey);
  if (!cache) {
    cache = new Map();
    routerProviderCache.set(scopeKey, cache);
  }
  const key = buildProviderCacheKey(cfg);
  const existing = cache.get(key);
  if (existing && existing.fetchImpl === fetchImpl) {
    cache.delete(key);
    cache.set(key, existing);
    return existing.provider;
  }
  const provider = createProvider(cfg, fetchImpl);
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHED_PROVIDERS_PER_ROUTER) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { fetchImpl, provider });
  return provider;
}

export function sidecarCooldownKey(id: string): string {
  return `${SIDECAR_COOLDOWN_PREFIX}${id}`;
}

export function getCandidateCooldownUntil(
  state: Pick<RouteState, 'providerCooldownUntil' | 'routeCooldownUntil'>,
  cand: Pick<ResolvedCandidate, 'providerId' | 'profileId'>,
  includeSidecar = false,
): number {
  const foregroundCooldown = Math.max(
    state.providerCooldownUntil.get(cand.providerId) ?? 0,
    state.routeCooldownUntil.get(cand.profileId) ?? 0,
  );
  if (!includeSidecar) return foregroundCooldown;
  const sidecarCooldown = Math.max(
    state.providerCooldownUntil.get(sidecarCooldownKey(cand.providerId)) ?? 0,
    state.routeCooldownUntil.get(sidecarCooldownKey(cand.profileId)) ?? 0,
  );
  return Math.max(foregroundCooldown, sidecarCooldown);
}

export function partitionCandidatesByCooldown(
  candidates: readonly ResolvedCandidate[],
  state: Pick<RouteState, 'providerCooldownUntil' | 'routeCooldownUntil'>,
  now: number,
  opts?: { sidecar?: boolean },
): ResolvedCandidate[] {
  const includeSidecar = opts?.sidecar === true;
  const healthy: ResolvedCandidate[] = [];
  const cooled: ResolvedCandidate[] = [];
  const disabled: ResolvedCandidate[] = [];
  for (const cand of candidates) {
    if (cand.providerConfig?.enabled === false) {
      disabled.push(cand);
      continue;
    }
    if (getCandidateCooldownUntil(state, cand, includeSidecar) > now) {
      cooled.push(cand);
    } else {
      healthy.push(cand);
    }
  }
  return healthy.length > 0
    ? [...healthy, ...cooled, ...disabled]
    : cooled.length > 0
      ? [...cooled, ...disabled]
      : disabled;
}

interface CandidateContext extends RouteState {
  db: HostDatabase;
  runtime: ProviderRuntime;
  demoProvider: DemoLlmProvider;
  isDemoForced(): boolean;
  snapshotRoute(agentId: string, scenario?: ScenarioKey): TurnRouteSnapshot;
  getSyncedCatalogV2(): Record<string, { models: SyncedModelEntry[] }>;
  getObservedCeilingVersion?(): number;
  getObservedContextCeiling(
    apiFormat: string,
    baseUrl: string,
    model: string,
    now: number,
  ): { contextWindowTokens: number; summaryThresholdTokens: number } | undefined;
}

function buildBaseCandidates(
  ctx: CandidateContext,
  config: ReturnType<HostDatabase['getModelConfigRow']>['config'],
  ordered: readonly { profileId: string; effort: string }[],
  syncedCatalogs: Record<string, { models: SyncedModelEntry[] }>,
  isDemoForced: boolean,
  now: number,
): { candidates: ResolvedCandidate[]; hadObservedCeiling: boolean } {
  const compactionDefaults = config.compaction?.defaults;
  const candidates: ResolvedCandidate[] = [];
  const seenProfileIds = new Set<string>();
  let routeSummaryDisabled = false;
  let hadObservedCeiling = false;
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
      isDemoForced ||
      provCfg.baseUrl === 'demo://local' ||
      (!activeCred.apiKey && provCfg.authType !== 'oauth' && provCfg.id === 'prov-demo');

    const provider = useDemo
      ? getCachedDemoProvider(ctx.demoProvider, provCfg.id)
      : getCachedProvider(
          ctx.demoProvider,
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
          ctx.runtime.fetchImpl,
        );

    // Explicit auto/manual keeps the profile's own policy; `inherit` follows the global defaults.
    const explicitMode = profile.contextMode === 'auto' || profile.contextMode === 'manual' ? profile.contextMode : undefined;
    const contextMode = effectiveContextMode(profile, compactionDefaults);
    const configuredLimits = configuredContextLimits(profile);
    const modelRef = resolveModelReference(profile.model, {
      dataDir: ctx.db.dataDir,
      providerId: provCfg.id,
      provider: provCfg,
      syncedCatalogs,
    });
    const baseCtx = resolveEffectiveContextWindow(profile, provCfg, {
      dataDir: ctx.db.dataDir,
      syncedCatalogs,
      ref: modelRef,
    });
    // One global threshold serves every inheriting profile, so it can exceed a smaller profile's
    // window; clamp it like patchModelProfile does or compaction could never trigger for that model.
    const globalRaw = explicitMode ? undefined : compactionDefaults?.thresholdTokens;
    const globalThreshold =
      globalRaw !== undefined && globalRaw > 0 && globalRaw >= baseCtx
        ? Math.max(1_024, defaultAutoCompactionThreshold(baseCtx))
        : globalRaw;
    // `inherit` ignores the profile's own threshold entirely: the global threshold decides, otherwise
    // the provider chain and derivation, so a stale profile-level value (0 included) never overrides
    // what the Admin UI reports as inherited.
    const modelSummary = provCfg.modelSummaryThresholds?.[profile.model];
    const derivedSummary = provCfg.defaultSummaryThresholdTokens ?? defaultAutoCompactionThreshold(baseCtx);
    const baseSummary = explicitMode
      ? configuredLimits.summaryThresholdTokens === 0
        ? 0
        : modelSummary ?? configuredLimits.summaryThresholdTokens ?? derivedSummary
      : globalThreshold !== undefined && globalThreshold > 0
        ? globalThreshold
        : modelSummary ?? derivedSummary;
    const observed = ctx.getObservedContextCeiling(activeCred.apiFormat, activeCred.baseUrl, profile.model, now);
    if (observed) hadObservedCeiling = true;
    const effectiveCtx = observed ? Math.min(baseCtx, observed.contextWindowTokens) : baseCtx;
    const effectiveSummary = observed
      ? Math.min(baseSummary, observed.summaryThresholdTokens, Math.max(1, effectiveCtx - 1))
      : baseSummary;
    // Resolve the primary's policy before cooldown sorting and fallback pinning.
    // A temporary failover cannot opt a manual conversation into summarization.
    const primary = item.profileId === ordered[0]?.profileId;
    if (primary) routeSummaryDisabled = contextMode === 'manual' || effectiveSummary === 0;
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
        : modelRef.inputModalities;
    const inferredVision: ModelVisionCapability =
      useDemo || provCfg.baseUrl === 'demo://local'
        ? 'unsupported'
        : inferModelVisionCapability(profile.model, { inputModalities: refInputModalities });
    const visionCapability: ModelVisionCapability =
      useDemo || provCfg.baseUrl === 'demo://local' || profile.supportsVision === false
        ? 'unsupported'
        : profile.supportsVision === true && inferredVision === 'unknown'
          ? 'supported'
          : inferredVision;
    const supportsVision = visionCapability === 'supported';

    candidates.push({
      providerId: provCfg.id,
      profileId: profile.id,
      model: profile.model,
      effort: clampedEffort,
      ...(effectiveEfforts.length > 0 ? { efforts: effectiveEfforts } : {}),
      contextWindowTokens: effectiveCtx,
      summaryThresholdTokens: effectiveSummary,
      contextMode: !primary && routeSummaryDisabled ? 'manual' : contextMode,
      compactionDefaults,
      supportsVision,
      visionCapability,
      ...(refInputModalities && refInputModalities.length > 0 ? { inputModalities: refInputModalities } : {}),
      provider,
      providerConfig: provCfg,
    });
  }
  return { candidates, hadObservedCeiling };
}

export function resolveCandidates(
  ctx: CandidateContext,
  agentId: string,
  scenario?: ScenarioKey,
  snapshot?: TurnRouteSnapshot,
  opts?: { sidecar?: boolean },
): ResolvedCandidate[] {
  const modelRow = ctx.db.getModelConfigRow();
  const ordered = snapshot ? snapshot.orderedItems : ctx.snapshotRoute(agentId, scenario).orderedItems;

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
        visionCapability: 'unsupported',
        provider: ctx.demoProvider,
      },
    ];
  }

  const now = Date.now();
  const syncedCatalogs = ctx.getSyncedCatalogV2();
  const isDemoForced = ctx.isDemoForced();
  const ceilingVersion = ctx.getObservedCeilingVersion?.() ?? 0;
  const scopeKey = ctx.demoProvider;

  let baseCandidates: ResolvedCandidate[] | null = null;
  let cacheMap: Map<string, CachedBaseCandidateSet> | undefined;
  let cacheKey = '';
  if (scopeKey && typeof scopeKey === 'object') {
    cacheMap = routerBaseCandidatesCache.get(scopeKey);
    if (!cacheMap) {
      cacheMap = new Map();
      routerBaseCandidatesCache.set(scopeKey, cacheMap);
    }
    const orderedKey = ordered.map((x) => `${x.profileId}\0${x.effort}`).join('\n');
    cacheKey = `${modelRow.revision}\0${modelRow.updatedAt}\0${isDemoForced ? 1 : 0}\0${orderedKey}`;
    const cached = cacheMap.get(cacheKey);
    if (
      cached &&
      cached.syncedCatalogRef === syncedCatalogs &&
      cached.fetchImpl === ctx.runtime.fetchImpl &&
      cached.observedCeilingVersion === ceilingVersion &&
      now < cached.minCeilingExpiryMs
    ) {
      cacheMap.delete(cacheKey);
      cacheMap.set(cacheKey, cached);
      baseCandidates = cached.candidates;
    }
  }

  if (!baseCandidates) {
    const built = buildBaseCandidates(ctx, modelRow.config, ordered, syncedCatalogs, isDemoForced, now);
    baseCandidates = built.candidates;
    if (cacheMap) {
      if (cacheMap.has(cacheKey)) {
        cacheMap.delete(cacheKey);
      } else if (cacheMap.size >= MAX_CACHED_BASE_CANDIDATE_SETS) {
        const oldest = cacheMap.keys().next().value;
        if (oldest !== undefined) cacheMap.delete(oldest);
      }
      cacheMap.set(cacheKey, {
        syncedCatalogRef: syncedCatalogs,
        fetchImpl: ctx.runtime.fetchImpl,
        observedCeilingVersion: ceilingVersion,
        minCeilingExpiryMs: built.hadObservedCeiling ? now + OBSERVED_CEILING_CACHE_TTL_MS : Number.POSITIVE_INFINITY,
        candidates: baseCandidates,
      });
    }
  }

  const healthy: ResolvedCandidate[] = [];
  const cooled: ResolvedCandidate[] = [];
  const disabledCands: ResolvedCandidate[] = [];
  const includeSidecar = opts?.sidecar === true;
  for (const cand of baseCandidates) {
    if (cand.providerConfig?.enabled === false) {
      disabledCands.push(cand);
      continue;
    }
    if (getCandidateCooldownUntil(ctx, cand, includeSidecar) > now) {
      cooled.push(cand);
    } else {
      healthy.push(cand);
    }
  }

  const out = healthy.length > 0 ? [...healthy, ...cooled] : cooled.length > 0 ? cooled : disabledCands;
  if (!opts?.sidecar) {
    const pinKey = `${agentId}:${scenario ?? 'chat'}`;
    const pinned = ctx.pinnedCandidate.get(pinKey);
    if (pinned && pinned.expiresAtMs <= now && !ctx.routePinUsers.has(pinKey)) ctx.pinnedCandidate.delete(pinKey);
    const primaryProfileId = ordered[0]?.profileId ?? '';
    if (pinned && pinned.expiresAtMs > now && pinned.primaryProfileId === primaryProfileId) {
      const idx = out.findIndex((c) => c.profileId === pinned.profileId);
      if (idx > 0 && getCandidateCooldownUntil(ctx, out[idx]!, false) <= now) {
        const [chosen] = out.splice(idx, 1);
        if (chosen) out.unshift(chosen);
      }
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
      visionCapability: 'unsupported',
      provider: ctx.demoProvider,
    });
  }
  return out;
}
