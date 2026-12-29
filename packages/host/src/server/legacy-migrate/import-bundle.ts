import type { AdminDeps } from '../route-deps.js';
import type { LegacyHostMigrationBundle, LegacyMigrationImportOptions, LegacyMigrationImportResult } from './bundle.js';
import { importAgents } from './import-agents.js';
import { createImportContext, type LegacyImportContext } from './import-context.js';
import { importIntegrations } from './import-integrations.js';
import { importServices } from './import-services.js';
import { importSettings } from './import-settings.js';
import { importUsers } from './import-users.js';

function importUsage(ctx: LegacyImportContext, userIdMap: ReadonlyMap<string, string>): void {
  const { deps, actorUserId, bundle, wants, now, restored } = ctx;

  // Optional usage ledger (batched in transaction, preserving original id & timestamp)
  if (wants('usage') && bundle.usage.length > 0) {
    const txUsage = deps.db.db.transaction(() => {
      for (const u of bundle.usage) {
        const uid = userIdMap.get(String(u.userId ?? 'default')) ?? actorUserId;
        const aid = String(u.agentId ?? 'main');
        const createdAtMs =
          typeof u.at === 'string'
            ? Date.parse(u.at) || now
            : typeof u.createdAtMs === 'number' && Number.isFinite(u.createdAtMs)
              ? u.createdAtMs
              : now;
        deps.db.recordUsage({
          id: typeof u.id === 'string' && u.id.trim() ? u.id.trim() : undefined,
          createdAtMs,
          userId: uid,
          agentId: aid,
          providerId: String(u.providerId ?? 'legacy'),
          profileId: String(u.profileId ?? 'legacy'),
          model: String(u.model ?? 'unknown'),
          kind: String(u.kind ?? 'chat'),
          status: String(u.status ?? 'ok'),
          input: Number(u.inputTokens ?? u.input ?? 0),
          output: Number(u.outputTokens ?? u.output ?? 0),
          cacheRead: Number(u.cachedTokens ?? u.cacheRead ?? u.cached ?? 0),
          reasoning: Number(u.reasoningTokens ?? u.reasoning ?? 0),
          latencyMs: typeof u.durationMs === 'number' && Number.isFinite(u.durationMs) ? u.durationMs : undefined,
          ttftMs: typeof u.ttftMs === 'number' && Number.isFinite(u.ttftMs) ? u.ttftMs : undefined,
          generationMs: typeof u.generationMs === 'number' && Number.isFinite(u.generationMs) ? u.generationMs : undefined,
        });
        restored.usage += 1;
      }
    });
    txUsage();
  }
}

export function importLegacyHostBundle(
  deps: AdminDeps,
  actorUserId: string,
  bundle: LegacyHostMigrationBundle,
  opts: LegacyMigrationImportOptions = {},
): LegacyMigrationImportResult {
  const ctx = createImportContext(deps, actorUserId, bundle, opts);
  const { conflictStrategy, restored, skipped, missingApiKeyProviders, warnings } = ctx;

  importServices(ctx);
  const userIdMap = importUsers(ctx);
  importAgents(ctx, userIdMap);
  importIntegrations(ctx);
  importSettings(ctx, userIdMap);
  importUsage(ctx, userIdMap);

  deps.hotReloadConfig?.('all');
  deps.bus.publish('agents-changed', { reason: 'legacy-migration' });
  deps.db.recordSecurityAudit({
    eventType: 'legacy_host_migration',
    actorUserId,
    outcome: 'ok',
    detail: {
      sourceKind: bundle.sourceKind,
      conflictStrategy,
      includesCredentials: bundle.includesCredentials,
      restored,
      skipped,
    },
  });

  return {
    ok: true,
    sourceKind: bundle.sourceKind,
    conflictStrategy,
    restored,
    skipped,
    missingApiKeyProviders,
    warnings,
  };
}
