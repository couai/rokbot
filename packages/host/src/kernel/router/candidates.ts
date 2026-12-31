import type { ScenarioKey, SyncedModelEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { defaultAutoCompactionThreshold, effectiveContextMode } from '../compaction.js';
import { inferModelVisionCapability, type ModelVisionCapability } from '../model-catalog.js';
import { resolveModelReference } from '../model-pricing.js';
import { DemoLlmProvider } from '../providers/demo.js';
import { createProvider } from '../providers/index.js';
import { clampSupportedEffort } from '../providers/model-policy.js';
import { resolveActiveProviderCredentials, type ProviderRuntime } from '../router-credentials.js';
import { configuredContextLimits, resolveEffectiveProfileEfforts } from '../router-profiles.js';
import type { ResolvedCandidate, RouteState, TurnRouteSnapshot } from './types.js';

interface CandidateContext extends RouteState {
  db: HostDatabase;
  runtime: ProviderRuntime;
  demoProvider: DemoLlmProvider;
  isDemoForced(): boolean;
  snapshotRoute(agentId: string, scenario?: ScenarioKey): TurnRouteSnapshot;
  getSyncedCatalogV2(): Record<string, { models: SyncedModelEntry[] }>;
  getObservedContextCeiling(
    apiFormat: string,
    baseUrl: string,
    model: string,
    now: number,
  ): { contextWindowTokens: number; summaryThresholdTokens: number } | undefined;
}

export function resolveCandidates(
  ctx: CandidateContext,
  agentId: string,
  scenario?: ScenarioKey,
  snapshot?: TurnRouteSnapshot,
): ResolvedCandidate[] {
  const { config } = ctx.db.getModelConfigRow();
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
  const compactionDefaults = config.compaction?.defaults;
  const syncedCatalogs = ctx.getSyncedCatalogV2();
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
      ctx.isDemoForced() ||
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
          ctx.runtime.fetchImpl,
        );

    // Explicit auto/manual keeps the profile's own policy; `inherit` follows the global defaults.
    const explicitMode = profile.contextMode === 'auto' || profile.contextMode === 'manual' ? profile.contextMode : undefined;
    const contextMode = effectiveContextMode(profile, compactionDefaults);
    const configuredLimits = configuredContextLimits(profile);
    const baseCtx =
      provCfg.modelContextWindows?.[profile.model] ??
      configuredLimits.contextWindowTokens ??
      provCfg.defaultContextWindowTokens ??
      128_000;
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
        : resolveModelReference(profile.model, {
            dataDir: ctx.db.dataDir,
            providerId: provCfg.id,
            provider: provCfg,
            syncedCatalogs,
          }).inputModalities;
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

    const cand: ResolvedCandidate = {
      providerId: provCfg.id,
      profileId: profile.id,
      model: profile.model,
      effort: clampedEffort,
      ...(effectiveEfforts.length > 0 ? { efforts: effectiveEfforts } : {}),
      contextWindowTokens: effectiveCtx,
      summaryThresholdTokens: effectiveSummary,
      contextMode: !primary && routeSummaryDisabled ? 'manual' : contextMode,
      supportsVision,
      visionCapability,
      ...(refInputModalities && refInputModalities.length > 0 ? { inputModalities: refInputModalities } : {}),
      provider,
      providerConfig: provCfg,
    };
    if (provCfg.enabled === false) {
      disabledCands.push(cand);
      continue;
    }
    const provCoolUntil = ctx.providerCooldownUntil.get(provCfg.id) ?? 0;
    const routeCoolUntil = ctx.routeCooldownUntil.get(profile.id) ?? 0;
    if (Math.max(provCoolUntil, routeCoolUntil) > now) {
      cooled.push(cand);
    } else {
      healthy.push(cand);
    }
  }

  const out = healthy.length > 0 ? [...healthy, ...cooled] : cooled.length > 0 ? cooled : disabledCands;
  const pinKey = `${agentId}:${scenario ?? 'chat'}`;
  const pinned = ctx.pinnedCandidate.get(pinKey);
  if (pinned && pinned.expiresAtMs <= now && !ctx.routePinUsers.has(pinKey)) ctx.pinnedCandidate.delete(pinKey);
  const primaryProfileId = ordered[0]?.profileId ?? '';
  if (pinned && pinned.expiresAtMs > now && pinned.primaryProfileId === primaryProfileId) {
    const idx = out.findIndex((c) => c.profileId === pinned.profileId);
    if (
      idx > 0 &&
      Math.max(
        ctx.providerCooldownUntil.get(out[idx]!.providerId) ?? 0,
        ctx.routeCooldownUntil.get(out[idx]!.profileId) ?? 0,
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
      visionCapability: 'unsupported',
      provider: ctx.demoProvider,
    });
  }
  return out;
}
