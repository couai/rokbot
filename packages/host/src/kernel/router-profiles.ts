import type {
  ContextMode,
  EffortLevel,
  ModelPricingPerMillion,
  ModelProfile,
  ModelProvider,
  ModelRoutingConfig,
  SyncedModelEntry,
} from '@rokbot/protocol';
import { HttpError } from '../util/http.js';
import { defaultAutoCompactionThreshold } from './compaction.js';
import { resolveModelReference } from './model-pricing.js';
import { resolveModelCapabilities } from './providers/model-policy.js';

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

export function resolveEffectiveProfileEfforts(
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

/**
 * Keep the configured threshold available for inspection, including in manual mode.
 * Preserve the legacy 0-window/0-threshold pair, which represented auto detection.
 */
export function configuredContextLimits(profile: {
  contextWindowTokens?: number;
  summaryThresholdTokens?: number;
  contextMode?: ContextMode;
}): { contextWindowTokens?: number; summaryThresholdTokens?: number } {
  const { contextWindowTokens: window, summaryThresholdTokens: threshold } = profile;
  const hasWindow = window !== undefined && window > 0;
  const hasThreshold = threshold !== undefined && (threshold > 0 || (threshold === 0 && window !== 0));
  return {
    ...(hasWindow ? { contextWindowTokens: window } : {}),
    ...(hasThreshold ? { summaryThresholdTokens: threshold } : {}),
  };
}

/**
 * Resolve effective context window tokens for a profile:
 * provider per-model override > explicit profile setting > provider default >
 * known model reference (synced catalog / models.dev / curated spec) > 128K fallback.
 */
export function resolveEffectiveContextWindow(
  profile: Pick<ModelProfile, 'model' | 'contextWindowTokens' | 'summaryThresholdTokens' | 'contextMode'>,
  provider?: Pick<
    ModelProvider,
    'id' | 'modelContextWindows' | 'defaultContextWindowTokens' | 'modelPricing' | 'oauthProviderId' | 'baseUrl'
  >,
  opts: {
    dataDir?: string;
    syncedCatalogs?: Record<string, { models?: SyncedModelEntry[] }>;
    ref?: ReturnType<typeof resolveModelReference>;
  } = {},
): number {
  const provModelCtx = provider?.modelContextWindows?.[profile.model];
  if (provModelCtx !== undefined) return provModelCtx;
  const configuredLimits = configuredContextLimits(profile);
  if (configuredLimits.contextWindowTokens !== undefined) return configuredLimits.contextWindowTokens;
  if (provider?.defaultContextWindowTokens !== undefined) return provider.defaultContextWindowTokens;
  const ref =
    opts.ref ??
    resolveModelReference(profile.model, {
      dataDir: opts.dataDir,
      providerId: provider?.id,
      provider,
      syncedCatalogs: opts.syncedCatalogs,
    });
  if (ref.contextWindowTokens && ref.contextWindowTokens >= 1_024) {
    return ref.contextWindowTokens;
  }
  return 128_000;
}

/**
 * Profiles saved before the tri-state context mode existed carry no `contextMode` and
 * resolve as `inherit`. Write that value out so the stored config is self-describing.
 * One legacy combination means something else: a stored threshold of 0 (where `inherit` would
 * now derive one) switched automatic compaction off, so it becomes `manual` to keep that intent.
 * The stored threshold is left untouched. Idempotent: a second pass changes nothing.
 */
export function normalizeLegacyProfileContextModes(config: ModelRoutingConfig): { config: ModelRoutingConfig; changed: number } {
  let changed = 0;
  const profiles = config.profiles.map((profile) => {
    if (profile.contextMode !== undefined) return profile;
    changed++;
    // Same test the explicit-mode resolution uses, so the legacy 0-window/0-threshold pair
    // (auto detection) still becomes `inherit` rather than manual.
    const legacyDisabled = configuredContextLimits(profile).summaryThresholdTokens === 0;
    return { ...profile, contextMode: legacyDisabled ? 'manual' as const : 'inherit' as const };
  });
  return changed === 0 ? { config, changed } : { config: { ...config, profiles }, changed };
}

export function patchModelProfile(
  config: ModelRoutingConfig,
  profileId: string,
  patch: {
    contextWindowTokens?: number | null;
    summaryThresholdTokens?: number | null;
    contextMode?: ContextMode;
    pricing?: ModelPricingPerMillion | null;
    resetPricing?: boolean;
    name?: string;
  },
) {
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
      next.summaryThresholdTokens = Math.max(1_024, defaultAutoCompactionThreshold(next.contextWindowTokens));
    } else if (
      patch.contextWindowTokens !== undefined && patch.summaryThresholdTokens === undefined &&
      configuredContextLimits(existing).summaryThresholdTokens === undefined
    ) {
      next.summaryThresholdTokens = Math.max(1_024, defaultAutoCompactionThreshold(next.contextWindowTokens));
    }
  }
  if (patch.contextMode === 'inherit' || patch.contextMode === 'auto' || patch.contextMode === 'manual') {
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
  return { next, nextConfig };
}
