import type { LegacyHostMigrationBundle, LegacyMigrationPreview } from './bundle.js';

export function buildLegacyMigrationPreview(previewId: string, bundle: LegacyHostMigrationBundle): LegacyMigrationPreview {
  const providers = (bundle.modelRouting?.providers ?? []).map((p) => {
    const hasKey = Boolean(p.apiKey && p.apiKey.length > 0);
    return {
      id: p.id,
      name: p.name,
      apiFormat: p.apiFormat,
      baseUrl: p.baseUrl,
      hasApiKey: hasKey,
      ...(p.authType ? { authType: p.authType } : {}),
    };
  });
  const missingApiKeyProviders = providers
    .filter((p) => !p.hasApiKey && p.baseUrl !== 'demo://local' && p.authType !== 'oauth')
    .map(({ id, name, apiFormat, baseUrl }) => ({ id, name, apiFormat, baseUrl }));

  let transcripts = 0;
  let attachments = 0;
  let automations = 0;
  let memories = Object.keys(bundle.userMemories).length;

  const bots = bundle.agents.map((a) => {
    const msgCnt = a.transcriptEntries?.length ?? 0;
    const attCnt = a.attachments?.length ?? 0;
    const autoCnt = a.automations?.length ?? 0;
    transcripts += msgCnt;
    attachments += attCnt;
    automations += autoCnt;
    if (a.memory?.trim()) memories += 1;
    const prof = a.profile ?? {};
    const meta = a.metadata ?? {};
    return {
      id: a.id,
      name: String(prof.name ?? meta.name ?? a.id),
      title: String(prof.title ?? meta.title ?? ''),
      messagesCount: msgCnt,
      attachmentsCount: attCnt,
      automationsCount: autoCnt,
      hasMemory: Boolean(a.memory?.trim()),
      hasAvatar: Boolean(a.avatarImage?.base64),
    };
  });

  return {
    previewId,
    sourceKind: bundle.sourceKind,
    exportedAt: bundle.exportedAt,
    includesCredentials: bundle.includesCredentials,
    counts: {
      providers: providers.length,
      profiles: bundle.modelRouting?.profiles.length ?? 0,
      users: bundle.users.length,
      agents: bundle.agents.length,
      transcripts,
      memories,
      attachments,
      skills: bundle.skills.length,
      automations,
      connectors: bundle.connectors.length,
      autoApproveRules: bundle.autoApprove.rules.length,
      webhooks: bundle.webhooks.length,
      canvases: bundle.canvases.length,
      proactive: Object.keys(bundle.proactive).length,
      externalServices: Object.keys(bundle.externalServices).length,
      usage: bundle.usage.length,
      hasSettings: Object.keys(bundle.settings).length > 0,
    },
    providers,
    missingApiKeyProviders,
    bots,
    warnings: [...bundle.warnings],
  };
}
