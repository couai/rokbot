import type { ModelPricingPerMillion, SyncedModelEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { exportUsagePricesFile, resolveModelPricing } from '../model-pricing.js';
import type { RoutingLogEntry } from './types.js';

export function refreshExportedUsagePrices(db: HostDatabase): void {
  try {
    const { config } = db.getModelConfigRow();
    const rawSynced = db.getJsonScope<Record<string, { models?: SyncedModelEntry[] }>>('model_catalog_synced_v2', {});
    exportUsagePricesFile(db.dataDir, config, rawSynced);
  } catch {
    // ignore if DB not yet initialized or closed
  }
}

export function getPricingForModel(
  db: HostDatabase,
  modelId: string,
  opts: { providerId?: string; profileId?: string } = {},
): ModelPricingPerMillion | undefined {
  const { config } = db.getModelConfigRow();
  const profile = opts.profileId
    ? config.profiles.find((p) => p.id === opts.profileId)
    : config.profiles.find((p) => p.model === modelId && (!opts.providerId || p.providerId === opts.providerId));
  const provider = config.providers.find((p) => p.id === (opts.providerId ?? profile?.providerId));
  const rawSynced = db.getJsonScope<Record<string, { models?: SyncedModelEntry[] }>>('model_catalog_synced_v2', {});
  return resolveModelPricing(modelId, {
    profilePricing: profile?.pricing,
    dataDir: db.dataDir,
    providerId: provider?.id,
    provider,
    syncedCatalogs: rawSynced,
  });
}

export function recordDecisionLog(
  db: HostDatabase,
  recordLog: (entry: RoutingLogEntry) => void,
  entry: {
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
  },
): void {
  recordLog({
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
  if (db.db.open) {
    try {
      const resolvedUserId =
        entry.userId ??
        db.getAgentRecord(entry.agentId)?.ownerUserId ??
        db.getFirstAdminUser()?.id;
      if (resolvedUserId) {
        db.recordUsage({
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
