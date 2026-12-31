import { describe, expect, it } from 'vitest';
import {
  AgentSummarySchema,
  AutoApproveAuditEntrySchema,
  AutoApproveRuleSchema,
  AutomationJobSchema,
  AutomationSummarySchema,
  AutomationWebhookCredentialSchema,
  BOT_AVATAR_STYLE_IDS,
  BackupExportBundleSchema,
  BotAvatarStyleSchema,
  BotToolPermissionsSchema,
  CanvasListResponseSchema,
  ConnectPairRequestSchema,
  ConnectorAccountSchema,
  ConnectorCatalogItemSchema,
  ConnectorCategorySchema,
  ConnectorHealthResultSchema,
  ConnectorToolDefSchema,
  CreateAgentRequestSchema,
  CuaActionRequestSchema,
  CuaActionResultSchema,
  CuaDisplayInfoSchema,
  CuaDriverStatusSchema,
  CuaPermissionStatusSchema,
  CuaWindowInfoSchema,
  GOLDEN_ADMIN_CONSOLE,
  GOLDEN_AUTOMATIONS,
  GOLDEN_CANVASES,
  GOLDEN_CONNECTORS,
  GOLDEN_CUA,
  GOLDEN_GROUP_CHAT,
  GOLDEN_MODEL_ROUTING,
  GOLDEN_PARITY,
  GOLDEN_PLUGINS,
  GOLDEN_SSE_EVENTS,
  GOLDEN_TRANSCRIPT_ENTRIES,
  GOLDEN_USAGE_REPORT,
  GOLDEN_VOICE,
  HostSseEnvelopeSchema,
  InstalledConnectorSchema,
  LocalModelResponseSchema,
  ModelCatalogSyncResultSchema,
  ModelRoutingConfigSchema,
  ModelTestResultSchema,
  PluginCommandResponseSchema,
  PluginListResponseSchema,
  PluginSseEventSchema,
  ProactiveBotConfigSchema,
  RegisteredDesktopComputerSchema,
  RokBotAppPackageSchema,
  SkillRevisionSchema,
  TokenUsageSummarySchema,
  ToolPermissionLevelSchema,
  TranscriptEntryKindSchema,
  TranscriptEntrySchema,
  TranscriptWindowResponseSchema,
  UpdateAgentRequestSchema,
  UsageReportResponseSchema,
  VoiceRealtimeServerEventSchema,
  VoiceSessionResponseSchema,
  WebhookDeliveryLogSchema,
  derivePendingAction,
  isEntryDeletable,
  normaliseTranscriptEntry,
  parseRokBotConnectUri,
  parseRokBotInAppUri,
} from '../src/index.js';

describe('@rokbot/protocol schemas and golden fixtures', () => {
  it('covers all 14 transcript entry kinds in GOLDEN_TRANSCRIPT_ENTRIES', () => {
    const expectedKinds = new Set(TranscriptEntryKindSchema.options);
    expect(expectedKinds.size).toBe(14);

    const seenKinds = new Set<string>();
    for (const entry of GOLDEN_TRANSCRIPT_ENTRIES) {
      const parsed = TranscriptEntrySchema.parse(entry);
      seenKinds.add(parsed.kind);
    }
    expect(seenKinds).toEqual(expectedKinds);
  });

  it('rejects malformed transcript entries and invalid ConnectPairRequest', () => {
    expect(() =>
      TranscriptEntrySchema.parse({
        kind: 'approval',
        id: 'bad-1',
        status: 'pending',
        timestampMs: 1000,
      }),
    ).toThrow();

    expect(() =>
      ConnectPairRequestSchema.parse({
        deviceName: 'Pixel',
        platform: 'android',
        username: 'alice',
      }),
    ).toThrow();

    expect(
      ConnectPairRequestSchema.parse({
        deviceName: 'Pixel',
        platform: 'android',
        username: 'alice',
        password: 'secret',
      }).username,
    ).toBe('alice');
  });

  it('validates group chat summary and transcript', () => {
    const group = AgentSummarySchema.parse(GOLDEN_GROUP_CHAT.group);
    expect(group.isGroup).toBe(true);
    expect(group.memberIds).toHaveLength(3);
    for (const entry of GOLDEN_GROUP_CHAT.transcript) {
      expect(() => TranscriptEntrySchema.parse(entry)).not.toThrow();
    }
  });

  it('validates model routing config and rejects >12 fallbacks', () => {
    const cfg = ModelRoutingConfigSchema.parse(GOLDEN_MODEL_ROUTING.config);
    expect(cfg.defaultRoute?.profileId).toBe('prof-claude');
    expect(() => LocalModelResponseSchema.parse(GOLDEN_MODEL_ROUTING.response)).not.toThrow();

    const tooManyFallbacks = Array.from({ length: 13 }, (_, i) => ({
      profileId: `p-${i}`,
      effort: 'default' as const,
    }));
    expect(() =>
      ModelRoutingConfigSchema.parse({
        ...GOLDEN_MODEL_ROUTING.config,
        defaultRoute: {
          profileId: 'prof-claude',
          effort: 'medium',
          fallbacks: tooManyFallbacks,
        },
      }),
    ).toThrow();
  });

  it('validates usage report, plugins, canvas, automations, voice, and SSE envelopes', () => {
    expect(UsageReportResponseSchema.parse(GOLDEN_USAGE_REPORT).version).toBe(2);
    expect(PluginListResponseSchema.parse(GOLDEN_PLUGINS.list).machines).toHaveLength(1);
    expect(PluginCommandResponseSchema.parse(GOLDEN_PLUGINS.commandResult).ok).toBe(true);
    for (const ev of GOLDEN_PLUGINS.events) {
      expect(() => PluginSseEventSchema.parse(ev)).not.toThrow();
    }
    expect(CanvasListResponseSchema.parse(GOLDEN_CANVASES).canvases).toHaveLength(1);
    for (const item of GOLDEN_AUTOMATIONS.items) {
      expect(() => AutomationSummarySchema.parse(item)).not.toThrow();
    }
    expect(() => AutomationWebhookCredentialSchema.parse(GOLDEN_AUTOMATIONS.webhook)).not.toThrow();
    expect(() => VoiceSessionResponseSchema.parse(GOLDEN_VOICE.session)).not.toThrow();
    for (const vev of GOLDEN_VOICE.events) {
      expect(() => VoiceRealtimeServerEventSchema.parse(vev)).not.toThrow();
    }
    for (const sse of GOLDEN_SSE_EVENTS) {
      expect(() => HostSseEnvelopeSchema.parse(sse)).not.toThrow();
    }
  });

  it('normalises wire approval/form cards, tolerates unknown kinds, and computes deletability & pendingAction', () => {
    const wireApproval = {
      kind: 'send-message' as const,
      id: 'wire-apr-1',
      seq: 1,
      timestampMs: 10_000,
      message: {
        type: 'local-tool-permission',
        ask: {
          requestId: 'req-ask-1',
          status: 'pending',
          title: 'Allow file write',
          subtitle: '[Worker: generalPurpose · Fix README typos] Requires approval',
          command: 'touch notes.md',
          expiresAtMs: 50_000,
          source: {
            kind: 'worker',
            subagentId: 'sub-123',
            subagentType: 'generalPurpose',
            taskSummary: 'Fix README typos',
          },
        },
      },
    };
    const normApr = normaliseTranscriptEntry(wireApproval, 20_000);
    expect(normApr.kind).toBe('approval');
    if (normApr.kind === 'approval') {
      expect(normApr.approvalType).toBe('local-tool-permission');
      expect(normApr.status).toBe('pending');
      expect(normApr.requestId).toBe('req-ask-1');
      expect(normApr.subtitle).toBe('[Worker: generalPurpose · Fix README typos] Requires approval');
      expect(normApr.source).toEqual({
        kind: 'worker',
        subagentId: 'sub-123',
        subagentType: 'generalPurpose',
        taskSummary: 'Fix README typos',
      });
    }

    const wireWidget = {
      kind: 'send-message' as const,
      id: 'wire-widget-1',
      seq: 2,
      timestampMs: 15_000,
      message: {
        type: 'widget',
        widget: { prompt: 'Proceed with release?', options: ['Yes', 'No'] },
      },
      respondedValue: null,
    };
    const normForm = normaliseTranscriptEntry(wireWidget, 20_000);
    expect(normForm.kind).toBe('form');
    if (normForm.kind === 'form') {
      expect(normForm.formType).toBe('widget');
      expect(normForm.resolved).toBe(false);
    }

    expect(derivePendingAction([wireApproval, wireWidget], 20_000)).toEqual({
      kind: 'question',
      since: 15_000,
      entryId: 'wire-widget-1',
    });

    const parsedWindow = TranscriptWindowResponseSchema.parse({
      entries: [
        wireApproval,
        { kind: 'runner-event', id: 'internal-1', timestampMs: 16_000 },
        { kind: 'future-v2-card', id: 'unknown-1', timestampMs: 17_000, extra: true },
      ],
    });
    expect(parsedWindow.entries).toHaveLength(3);
    expect(isEntryDeletable(GOLDEN_TRANSCRIPT_ENTRIES[2]!)).toBe(true); // user message
    expect(isEntryDeletable(GOLDEN_TRANSCRIPT_ENTRIES[4]!)).toBe(false); // tool-call
    expect(isEntryDeletable(wireApproval)).toBe(false); // approval send-message card protected
    expect(isEntryDeletable(wireWidget)).toBe(false); // widget send-message card protected

    const steppedWidget = {
      kind: 'send-message' as const,
      id: 'wire-widget-steps',
      seq: 3,
      timestampMs: 25_000,
      message: {
        type: 'widget',
        widget: {
          prompt: 'Trip',
          multiSelect: true,
          allowCustom: true,
          options: [{ label: 'Paris' }],
          steps: [
            { prompt: 'Where?', options: [{ label: 'Paris' }, { label: 'Rome' }] },
            { prompt: 'When?', options: [{ label: 'May' }, { label: 'June' }], multiSelect: true },
          ],
        },
      },
      respondedValue: null,
    };
    const normStepped = normaliseTranscriptEntry(steppedWidget, 30_000);
    expect(normStepped.kind).toBe('form');
    if (normStepped.kind === 'form') {
      expect(normStepped.multiSelect).toBe(true);
      expect(normStepped.allowCustom).toBe(true);
      expect(normStepped.options).toEqual([{ label: 'Paris' }]);
      expect(normStepped.steps).toHaveLength(2);
      expect(normStepped.steps?.[0]?.prompt).toBe('Where?');
      expect(normStepped.steps?.[1]?.multiSelect).toBe(true);
    }
    expect(derivePendingAction([steppedWidget], 30_000)).toEqual({
      kind: 'question',
      since: 25_000,
      entryId: 'wire-widget-steps',
    });
  });

  it('validates BotAvatarStyleSchema with orb default and avatarStyle on agent/update schemas', () => {
    expect(BOT_AVATAR_STYLE_IDS).toEqual(['orb', 'chassis', 'antenna', 'visor', 'pixel', 'official']);
    expect(BotAvatarStyleSchema.parse(undefined)).toBe('orb');
    for (const style of BOT_AVATAR_STYLE_IDS) {
      expect(BotAvatarStyleSchema.parse(style)).toBe(style);
    }
    expect(BotAvatarStyleSchema.parse('official')).toBe('official');
    expect(() => BotAvatarStyleSchema.parse('unknown-style')).toThrow();

    const parsedGroup = AgentSummarySchema.parse(GOLDEN_GROUP_CHAT.group);
    expect(parsedGroup.avatarStyle).toBe('orb');

    // Backward compatibility: omitting avatarStyle remains valid
    const legacyAgent = AgentSummarySchema.parse({
      id: 'legacy-1',
      name: 'Legacy Bot',
      createdAtMs: 1000,
      updatedAtMs: 1000,
    });
    expect(legacyAgent.avatarStyle).toBeUndefined();

    const createReq = CreateAgentRequestSchema.parse({ name: 'Orb Bot', avatarStyle: 'visor' });
    expect(createReq.avatarStyle).toBe('visor');

    const createOfficialReq = CreateAgentRequestSchema.parse({ name: 'Grok Style Bot', avatarStyle: 'official' });
    expect(createOfficialReq.avatarStyle).toBe('official');

    const nameOnlyUpdate = UpdateAgentRequestSchema.parse({
      id: 'agent-1',
      profile: { name: 'Renamed' },
    });
    expect(nameOnlyUpdate.avatarStyle).toBeUndefined();
    expect(nameOnlyUpdate.profile?.avatarStyle).toBeUndefined();

    const styleUpdate = UpdateAgentRequestSchema.parse({
      id: 'agent-1',
      profile: { avatarStyle: 'antenna' },
    });
    expect(styleUpdate.profile?.avatarStyle).toBe('antenna');

    const officialUpdate = UpdateAgentRequestSchema.parse({
      id: 'agent-1',
      profile: { avatarStyle: 'official' },
      avatarStyle: 'official',
    });
    expect(officialUpdate.profile?.avatarStyle).toBe('official');
    expect(officialUpdate.avatarStyle).toBe('official');
  });

  it('validates Wave 3A connectors, MCP, OAuth, and app package schemas', () => {
    expect(ConnectorCategorySchema.options).toEqual([
      'office',
      'comm',
      'dev',
      'data',
      'sales',
      'finance',
      'design',
      'local',
      'custom',
    ]);
    expect(ToolPermissionLevelSchema.options).toEqual(['allow', 'ask', 'deny']);

    for (const item of GOLDEN_CONNECTORS.catalog) {
      expect(ConnectorCatalogItemSchema.parse(item).category).toBe('dev');
    }
    for (const acct of GOLDEN_CONNECTORS.accounts) {
      expect(ConnectorAccountSchema.parse(acct).status).toBe('active');
    }
    for (const conn of GOLDEN_CONNECTORS.installed) {
      expect(InstalledConnectorSchema.parse(conn).status).toBe('connected');
    }
    for (const tool of GOLDEN_CONNECTORS.tools) {
      expect(ConnectorToolDefSchema.parse(tool).enabled).toBe(true);
    }
    expect(BotToolPermissionsSchema.parse(GOLDEN_CONNECTORS.permissions).tools.list_pull_requests).toBe(
      'allow',
    );
    expect(ConnectorHealthResultSchema.parse(GOLDEN_CONNECTORS.health).ok).toBe(true);
    expect(RokBotAppPackageSchema.parse(GOLDEN_CONNECTORS.appPackage).id).toBe('app-release-hub');
  });

  it('validates Wave 3A Desktop CUA schemas and rejects malformed actions', () => {
    expect(CuaDriverStatusSchema.parse(GOLDEN_CUA.status).running).toBe(true);
    for (const display of GOLDEN_CUA.displays) {
      expect(CuaDisplayInfoSchema.parse(display).isPrimary).toBe(true);
    }
    for (const win of GOLDEN_CUA.windows) {
      expect(CuaWindowInfoSchema.parse(win).appName).toBe('RokBot');
    }
    expect(CuaPermissionStatusSchema.parse(GOLDEN_CUA.permissions).accessibility).toBe('granted');
    for (const action of GOLDEN_CUA.actions) {
      expect(() => CuaActionRequestSchema.parse(action)).not.toThrow();
    }
    expect(() =>
      CuaActionRequestSchema.parse({ action: 'click', x: 'bad', y: 10 }),
    ).toThrow();
    expect(CuaActionResultSchema.parse(GOLDEN_CUA.actionResult).ok).toBe(true);
    for (const comp of GOLDEN_CUA.computers) {
      expect(RegisteredDesktopComputerSchema.parse(comp).cuaReady).toBe(true);
    }
  });

  it('validates Wave 3A admin analytics, auto-approve, backup, and parity schemas', () => {
    expect(TokenUsageSummarySchema.parse(GOLDEN_ADMIN_CONSOLE.tokenUsage).totalTokens).toBe(148_000);
    expect(ModelCatalogSyncResultSchema.parse(GOLDEN_ADMIN_CONSOLE.catalogSync).totalCount).toBe(12);
    expect(ModelTestResultSchema.parse(GOLDEN_ADMIN_CONSOLE.modelTest).ok).toBe(true);
    for (const rule of GOLDEN_ADMIN_CONSOLE.autoApproveRules) {
      expect(AutoApproveRuleSchema.parse(rule).action).toBe('allow');
    }
    for (const entry of GOLDEN_ADMIN_CONSOLE.autoApproveAudit) {
      expect(AutoApproveAuditEntrySchema.parse(entry).decision).toBe('allow');
    }
    expect(BackupExportBundleSchema.parse(GOLDEN_ADMIN_CONSOLE.backupBundle).version).toBe(1);

    expect(SkillRevisionSchema.parse(GOLDEN_PARITY.skillRevision).version).toBe(2);
    expect(AutomationJobSchema.parse(GOLDEN_PARITY.automationJob).status).toBe('succeeded');
    expect(WebhookDeliveryLogSchema.parse(GOLDEN_PARITY.webhookLog).statusCode).toBe(202);
    expect(ProactiveBotConfigSchema.parse(GOLDEN_PARITY.proactiveConfig).mode).toBe('digest');
  });

  it('parses rokbot-local://connect deep links and rejects invalid URIs', () => {
    expect(parseRokBotConnectUri(GOLDEN_PARITY.connectUri)).toEqual({
      url: 'https://host.example.com:18080',
      username: 'alice',
      password: 'secret-pass',
      token: 'tok-abc',
      auto: true,
      tab: 'connectors',
      theme: 'dark',
    });

    expect(
      parseRokBotConnectUri('rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18080&auto=false&theme=light'),
    ).toEqual({
      url: 'http://127.0.0.1:18080',
      auto: false,
      theme: 'light',
    });

    expect(parseRokBotConnectUri('rokbot-local://connect?url=https://rokbot.local&auto')).toEqual({
      url: 'https://rokbot.local',
      auto: true,
    });

    // Reject non-connect routes, missing url, or non-http(s) target url
    expect(parseRokBotConnectUri('rokbot-local://agent/main')).toBeNull();
    expect(parseRokBotConnectUri('rokbot-local://connect?username=alice')).toBeNull();
    expect(parseRokBotConnectUri('rokbot-local://connect?url=javascript:alert(1)')).toBeNull();
    expect(parseRokBotConnectUri('https://host.example.com/connect?url=https://a.com')).toBeNull();
    expect(parseRokBotConnectUri('')).toBeNull();
  });

  it('supports optional voice_memo and attachment transcript/durationMs/peaks fields backward-compatibly', () => {
    const legacyMsg = TranscriptEntrySchema.parse({
      kind: 'message',
      id: 'legacy-msg-1',
      timestampMs: 1000,
      role: 'user',
      content: 'hello',
      attachments: [{ file_name: 'note.txt', custom: 42 }],
    });
    expect(legacyMsg.kind).toBe('message');

    const voiceMemoMsg = TranscriptEntrySchema.parse({
      kind: 'message',
      id: 'vm-msg-1',
      timestampMs: 2000,
      role: 'user',
      content: '',
      voice_memo: true,
      attachments: [
        {
          file_name: 'memo.m4a',
          transcript: 'Hello world',
          durationMs: 4200,
          peaks: [0.1, 0.5, 0.9, 0.3],
        },
      ],
    });
    expect(voiceMemoMsg.voice_memo).toBe(true);
    if (voiceMemoMsg.kind === 'message') {
      expect(voiceMemoMsg.attachments?.[0]?.transcript).toBe('Hello world');
      expect(voiceMemoMsg.attachments?.[0]?.durationMs).toBe(4200);
      expect(voiceMemoMsg.attachments?.[0]?.peaks).toEqual([0.1, 0.5, 0.9, 0.3]);
    }

    const voiceAttachmentEntry = TranscriptEntrySchema.parse({
      kind: 'user-attachment',
      id: 'vm-att-1',
      timestampMs: 3000,
      file_path: '/tmp/memo.webm',
      file_name: 'memo.webm',
      voice_memo: true,
      transcript: 'Transcribed memo',
      durationMs: 3100,
      peaks: [0.2, 0.8],
    });
    expect(voiceAttachmentEntry.voice_memo).toBe(true);
    if (voiceAttachmentEntry.kind === 'user-attachment') {
      expect(voiceAttachmentEntry.transcript).toBe('Transcribed memo');
      expect(voiceAttachmentEntry.durationMs).toBe(3100);
      expect(voiceAttachmentEntry.peaks).toEqual([0.2, 0.8]);
    }

    const synthesizingVoiceMemo = TranscriptEntrySchema.parse({
      kind: 'send-message',
      id: 'voice-synth-1',
      timestampMs: 3100,
      voice_memo: true,
      message: {
        type: 'voice',
        voice_memo: true,
        content: '',
        attachments: [
          {
            kind: 'audio',
            fileName: 'voice-synth-1.mp3',
            mimeType: 'audio/mpeg',
            durationMs: 2400,
            transcript: 'Synthesizing voice memo',
            audioStatus: 'synthesizing',
          },
        ],
      },
    });
    expect(synthesizingVoiceMemo.voice_memo).toBe(true);
    if (synthesizingVoiceMemo.kind === 'send-message') {
      const atts = synthesizingVoiceMemo.message.attachments as Array<Record<string, unknown>>;
      expect(atts[0]?.audioStatus).toBe('synthesizing');
    }

    const failedVoiceMemo = TranscriptEntrySchema.parse({
      kind: 'send-message',
      id: 'voice-fail-1',
      timestampMs: 3200,
      voice_memo: true,
      message: {
        type: 'voice',
        voice_memo: true,
        content: '',
        attachments: [
          {
            kind: 'audio',
            fileName: 'voice-fail-1.mp3',
            mimeType: 'audio/mpeg',
            durationMs: 2400,
            transcript: 'Failed voice memo',
            audioStatus: 'failed',
            audioError: 'HTTP 401 Invalid API key',
          },
        ],
      },
    });
    if (failedVoiceMemo.kind === 'send-message') {
      const atts = failedVoiceMemo.message.attachments as Array<Record<string, unknown>>;
      expect(atts[0]?.audioStatus).toBe('failed');
      expect(atts[0]?.audioError).toBe('HTTP 401 Invalid API key');
    }
  });

  it('supports Phase A media dimensions/sizeBytes, approval metadata fields, and rokbot:// / rokbot:// deep links', () => {
    const imgMsg = TranscriptEntrySchema.parse({
      kind: 'message',
      id: 'img-meta-1',
      timestampMs: 4000,
      role: 'user',
      content: 'photo',
      attachments: [{ sizeBytes: 120400, width: 1280, height: 720, durationMs: 0 }],
    });
    if (imgMsg.kind === 'message') {
      expect(imgMsg.attachments?.[0]?.sizeBytes).toBe(120400);
      expect(imgMsg.attachments?.[0]?.width).toBe(1280);
      expect(imgMsg.attachments?.[0]?.height).toBe(720);
    }

    const ua = TranscriptEntrySchema.parse({
      kind: 'user-attachment',
      id: 'ua-meta-1',
      timestampMs: 4500,
      file_path: '/tmp/shot.png',
      file_name: 'shot.png',
      sizeBytes: 64000,
      width: 800,
      height: 600,
    });
    if (ua.kind === 'user-attachment') {
      expect(ua.width).toBe(800);
      expect(ua.height).toBe(600);
      expect(ua.sizeBytes).toBe(64000);
    }

    const normApr = normaliseTranscriptEntry({
      kind: 'send-message',
      id: 'apr-meta-1',
      timestampMs: 5000,
      message: {
        type: 'local-tool-permission',
        ask: {
          requestId: 'req-meta-1',
          status: 'pending',
          title: 'Run rm -rf',
          command: 'rm -rf ./tmp',
          caution: 'Destructive filesystem operation',
          rulePreview: 'allow bash(rm -rf ./tmp)',
          surface: 'terminal',
          approvalGroupId: 'grp-batch-1',
        },
      },
    });
    expect(normApr.kind).toBe('approval');
    if (normApr.kind === 'approval') {
      expect(normApr.caution).toBe('Destructive filesystem operation');
      expect(normApr.rulePreview).toBe('allow bash(rm -rf ./tmp)');
      expect(normApr.surface).toBe('terminal');
      expect(normApr.approvalGroupId).toBe('grp-batch-1');
    }

    expect(parseRokBotInAppUri('rokbot://agent/main?entryId=m-99')).toEqual({
      kind: 'agent',
      agentId: 'main',
      entryId: 'm-99',
    });
    expect(parseRokBotInAppUri('rokbot://settings/models')).toEqual({
      kind: 'settings',
      anchor: 'models',
    });
    expect(parseRokBotInAppUri('rokbot://connectors/accounts')).toEqual({
      kind: 'connectors',
      tab: 'accounts',
    });
    expect(parseRokBotInAppUri('rokbot://voice/bot-1')).toEqual({
      kind: 'voice',
      agentId: 'bot-1',
    });
    expect(parseRokBotInAppUri('https://example.com')).toBeNull();
  });
});
