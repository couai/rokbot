import type { AdminDeps } from '../route-deps.js';
import type {
  LegacyConflictStrategy,
  LegacyHostMigrationBundle,
  LegacyMigrationImportOptions,
  LegacyMigrationImportResult,
} from './bundle.js';

// One set of selection rules, counters and timestamps is shared by every import phase.
export function createImportContext(
  deps: AdminDeps,
  actorUserId: string,
  bundle: LegacyHostMigrationBundle,
  opts: LegacyMigrationImportOptions,
) {
  const conflictStrategy: LegacyConflictStrategy =
    opts.conflictStrategy === 'overwrite' || opts.conflictStrategy === 'skip' ? opts.conflictStrategy : 'merge';
  const pauseImportedAutomations = opts.pauseImportedAutomations !== false;
  const selected =
    Array.isArray(opts.selectedSections) && opts.selectedSections.length > 0
      ? new Set(opts.selectedSections)
      : null;
  const wants = (section: string) => !selected || selected.has(section);
  const selectedBots =
    Array.isArray(opts.selectedBotIds) && opts.selectedBotIds.length > 0 ? new Set(opts.selectedBotIds) : null;
  const overrides = opts.apiKeyOverrides ?? {};

  const now = Date.now();
  const warnings = [...bundle.warnings];
  const restored: LegacyMigrationImportResult['restored'] = {
    modelRouting: 0,
    modelProvidersWithKeys: 0,
    externalServices: 0,
    users: 0,
    agents: 0,
    transcripts: 0,
    memories: 0,
    attachments: 0,
    assets: 0,
    avatars: 0,
    skills: 0,
    automations: 0,
    tasks: 0,
    voiceCalls: 0,
    devices: 0,
    suggestionHabits: 0,
    connectors: 0,
    autoApproveRules: 0,
    webhooks: 0,
    canvases: 0,
    proactive: 0,
    settings: 0,
    usage: 0,
  };
  const skipped: Record<string, number> = {};
  const bumpSkip = (k: string) => {
    skipped[k] = (skipped[k] ?? 0) + 1;
  };
  const missingApiKeyProviders: Array<{ id: string; name: string; baseUrl: string }> = [];

  return {
    deps,
    actorUserId,
    bundle,
    opts,
    conflictStrategy,
    pauseImportedAutomations,
    wants,
    selectedBots,
    overrides,
    now,
    warnings,
    restored,
    skipped,
    bumpSkip,
    missingApiKeyProviders,
  };
}

export type LegacyImportContext = ReturnType<typeof createImportContext>;
