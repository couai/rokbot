import type { HostDatabase } from '../../storage/db.js';
import { parseContextLimitDetailsFromError } from '../providers/model-errors.js';
import { summaryThresholdFor } from '../providers/model-policy.js';
import { createProviderAdaptationState, type ProviderAdaptationState } from '../providers/types.js';
import { resolveActiveProviderCredentials } from '../router-credentials.js';
import type { ResolvedCandidate } from './types.js';

export const OBSERVED_CEILING_TTL_MS = 6 * 60 * 60 * 1000;
export const OBSERVED_PERSIST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_OBSERVED_CEILINGS = 256;
const MAX_ADAPTATIONS = 256;
const OBSERVED_CEILINGS_SCOPE = 'model_observed_ceilings';

export interface ObservedCeilingEntry {
  contextWindowTokens: number;
  summaryThresholdTokens: number;
  observedAt: number;
  confirmCount: number;
  persisted: boolean;
}

function candidateAdaptationKey(apiFormat: string, baseUrl: string, model: string): string {
  return `${apiFormat}\n${baseUrl}\n${model}`;
}

export function clearObservedContextCeilings(db: HostDatabase, observedCeilings: Map<string, ObservedCeilingEntry>): void {
  observedCeilings.clear();
  try {
    db.setJsonScope(OBSERVED_CEILINGS_SCOPE, {});
  } catch {
    // ignore if DB closed
  }
}

export function getAdaptationState(
  adaptationStates: Map<string, ProviderAdaptationState>,
  apiFormat: string,
  baseUrl: string,
  model: string,
): ProviderAdaptationState {
  const key = candidateAdaptationKey(apiFormat, baseUrl, model);
  let state = adaptationStates.get(key);
  if (state) {
    adaptationStates.delete(key);
    adaptationStates.set(key, state);
    return state;
  }
  state = createProviderAdaptationState();
  if (adaptationStates.size >= MAX_ADAPTATIONS) {
    const oldest = adaptationStates.keys().next().value;
    if (oldest !== undefined) adaptationStates.delete(oldest);
  }
  adaptationStates.set(key, state);
  return state;
}

export function getObservedContextCeiling(
  db: HostDatabase,
  observedCeilings: Map<string, ObservedCeilingEntry>,
  apiFormat: string,
  baseUrl: string,
  model: string,
  now = Date.now(),
): { contextWindowTokens: number; summaryThresholdTokens: number } | undefined {
  const key = candidateAdaptationKey(apiFormat, baseUrl, model);
  const mem = observedCeilings.get(key);
  if (mem && now - mem.observedAt < OBSERVED_CEILING_TTL_MS) {
    return {
      contextWindowTokens: mem.contextWindowTokens,
      summaryThresholdTokens: mem.summaryThresholdTokens,
    };
  }
  if (mem) observedCeilings.delete(key);
  try {
    const persisted = db.getJsonScope<Record<string, ObservedCeilingEntry>>(OBSERVED_CEILINGS_SCOPE, {});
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

export function recordObservedContextCeiling(
  db: HostDatabase,
  observedCeilings: Map<string, ObservedCeilingEntry>,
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

  let existing = observedCeilings.get(key);
  if (existing && now - existing.observedAt >= OBSERVED_CEILING_TTL_MS) {
    observedCeilings.delete(key);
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
    observedCeilings.delete(key);
  } else if (observedCeilings.size >= MAX_OBSERVED_CEILINGS) {
    for (const [k, v] of observedCeilings) {
      if (now - v.observedAt >= OBSERVED_CEILING_TTL_MS) observedCeilings.delete(k);
    }
    while (observedCeilings.size >= MAX_OBSERVED_CEILINGS) {
      const oldest = observedCeilings.keys().next().value;
      if (oldest === undefined) break;
      observedCeilings.delete(oldest);
    }
  }
  observedCeilings.set(key, entry);

  if (shouldPersist) {
    try {
      const all = db.getJsonScope<Record<string, ObservedCeilingEntry>>(OBSERVED_CEILINGS_SCOPE, {});
      all[key] = entry;
      db.setJsonScope(OBSERVED_CEILINGS_SCOPE, all);
    } catch {
      // ignore persistence failure
    }
  }
  return entry;
}
