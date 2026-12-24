import type {
  AutoApproveAuditEntry,
  AutoApproveRule,
  BackupExportBundle,
  ModelCatalogSyncResult,
  ModelTestResult,
  TokenUsageSummary,
} from '../schemas/admin.js';
import type { AgentSummary } from '../schemas/agent.js';
import type {
  BotToolPermissions,
  ConnectorAccount,
  ConnectorCatalogItem,
  ConnectorHealthResult,
  ConnectorToolDef,
  InstalledConnector,
  RokBotAppPackage,
} from '../schemas/connectors.js';
import type {
  CuaActionRequest,
  CuaActionResult,
  CuaDisplayInfo,
  CuaDriverStatus,
  CuaPermissionStatus,
  CuaWindowInfo,
  RegisteredDesktopComputer,
} from '../schemas/cua.js';
import type { HostSseEnvelope } from '../schemas/events.js';
import type {
  AutomationSummary,
  AutomationWebhookCredential,
  CanvasListResponse,
  PluginCommandResponse,
  PluginListResponse,
  PluginSseEvent,
  VoiceRealtimeServerEvent,
  VoiceSessionResponse,
} from '../schemas/features.js';
import type {
  LocalModelResponse,
  ModelRoutingConfig,
  UsageReportResponse,
} from '../schemas/model-usage.js';
import type {
  AutomationJob,
  ProactiveBotConfig,
  SkillRevision,
  WebhookDeliveryLog,
} from '../schemas/parity.js';
import type { TranscriptEntry } from '../schemas/transcript.js';

const BASE_TS = 1765584000000;

/**
 * Golden fixtures covering all 14 transcript entry types.
 */
export const GOLDEN_TRANSCRIPT_ENTRIES: readonly TranscriptEntry[] = [
  {
    kind: 'turn-started',
    id: 'entry-01-turn-started',
    seq: 1,
    turnId: 'turn-100',
    requestId: 'req-100',
    model: 'claude-sonnet-4-5',
    profileId: 'prof-claude',
    timestampMs: BASE_TS,
  },
  {
    kind: 'user-attachment',
    id: 'entry-02-user-attachment',
    seq: 2,
    file_path: '/data/runtime/host-data/agents/agent-default/attachments/build-log.txt',
    file_name: 'build-log.txt',
    mimeType: 'text/plain',
    sizeBytes: 4096,
    batchId: 'batch-100',
    clientNonce: 'nonce-100',
    timestampMs: BASE_TS + 100,
  },
  {
    kind: 'message',
    id: 'entry-03-message',
    seq: 3,
    role: 'user',
    content: 'Please inspect build-log.txt and fix the failing deployment check.',
    isStreaming: false,
    batchId: 'batch-100',
    clientNonce: 'nonce-100',
    timestampMs: BASE_TS + 200,
  },
  {
    kind: 'reasoning',
    id: 'entry-04-reasoning',
    seq: 4,
    content: 'Reading build-log.txt first to identify the failing step and verify workspace permissions.',
    summary: 'Planning log inspection',
    isStreaming: false,
    durationMs: 420,
    timestampMs: BASE_TS + 500,
  },
  {
    kind: 'tool-call',
    id: 'entry-05-tool-call',
    seq: 5,
    toolCallId: 'call-read-1',
    callId: 'call-read-1',
    name: 'read_file',
    toolName: 'read_file',
    title: 'build-log.txt',
    status: 'completed',
    input: { path: 'build-log.txt' },
    timestampMs: BASE_TS + 700,
  },
  {
    kind: 'tool-result',
    id: 'entry-06-tool-result',
    seq: 6,
    toolCallId: 'call-read-1',
    callId: 'call-read-1',
    toolName: 'read_file',
    isError: false,
    output: { exitCode: 0, lines: 42 },
    durationMs: 38,
    timestampMs: BASE_TS + 750,
  },
  {
    kind: 'approval',
    id: 'entry-07-approval',
    seq: 7,
    requestId: 'apr-201',
    approvalType: 'auto-review-approval',
    status: 'pending',
    toolName: 'bash',
    title: 'Run production migration dry-run',
    subtitle: 'Schema validation',
    detail: 'pnpm db:migrate --dry-run',
    reason: 'Database schema check requested before deploy',
    command: 'pnpm db:migrate --dry-run',
    expiresAtMs: BASE_TS + 1_800_000,
    actions: [
      { id: 'deny', label: 'Deny' },
      { id: 'allow-once', label: 'Allow once' },
      { id: 'always', label: 'Always allow' },
    ],
    timestampMs: BASE_TS + 900,
  },
  {
    kind: 'form',
    id: 'entry-08-form',
    seq: 8,
    requestId: 'form-301',
    formType: 'user-form',
    formId: 'deploy-target',
    prompt: 'Choose which environment should receive the patch',
    title: 'Select Deployment Environment',
    description: 'Choose which environment should receive the patch',
    fields: [
      {
        id: 'env',
        label: 'Environment',
        type: 'select',
        required: true,
        options: [
          { label: 'Staging', value: 'staging' },
          { label: 'Production', value: 'production' },
        ],
      },
      {
        id: 'notes',
        label: 'Release Notes',
        type: 'textarea',
        required: false,
      },
    ],
    status: 'pending',
    resolved: false,
    resolution: null,
    timestampMs: BASE_TS + 1100,
  },
  {
    kind: 'handoff',
    id: 'entry-09-handoff',
    seq: 9,
    boxId: 'box-main',
    target: 'user',
    vncUrl: 'https://host.example.com/vnc/desktop/vnc.html?ticket=t-1',
    reason: 'Two-factor verification required in browser session',
    status: 'active',
    resolved: false,
    timestampMs: BASE_TS + 1300,
  },
  {
    kind: 'subagent',
    id: 'entry-10-subagent',
    seq: 10,
    workId: 'sub-work-1',
    subagentId: 'agent-qa',
    name: 'QA Runner',
    title: 'Run smoke tests in parallel',
    status: 'running',
    elapsedMs: 12_500,
    toolCallCount: 4,
    stalled: false,
    lastActivity: 'Executing Vitest suite',
    timestampMs: BASE_TS + 1500,
  },
  {
    kind: 'agent-message',
    id: 'entry-11-agent-message',
    seq: 11,
    role: 'assistant',
    content: '@code-bot Smoke test suite passed (24/24).',
    author: { id: 'agent-qa', name: 'QA Bot', kind: 'agent' },
    fromAgent: { id: 'agent-qa', name: 'QA Bot', kind: 'agent' },
    toAgent: { id: 'agent-coding', name: 'Code Bot', kind: 'agent' },
    timestampMs: BASE_TS + 1800,
  },
  {
    kind: 'context-compaction',
    id: 'entry-12-context-compaction',
    seq: 12,
    summary: 'Summarized earlier log diagnostics into working memory.',
    compactedEntriesCount: 28,
    tokensBefore: 148_000,
    tokensAfter: 18_400,
    timestampMs: BASE_TS + 2000,
  },
  {
    kind: 'send-message',
    id: 'entry-13-send-message',
    seq: 13,
    streaming: false,
    requestId: 'req-100',
    batchId: 'batch-100',
    message: {
      type: 'text',
      content: 'All checks passed and the staging dry-run succeeded.',
    },
    timestampMs: BASE_TS + 2400,
  },
  {
    kind: 'turn-ended',
    id: 'entry-14-turn-ended',
    seq: 14,
    turnId: 'turn-100',
    requestId: 'req-100',
    status: 'ok',
    durationMs: 2500,
    usage: {
      input: 3200,
      output: 480,
      cached: 1600,
      reasoning: 140,
      total: 3680,
    },
    timestampMs: BASE_TS + 2500,
  },
];

export const GOLDEN_GROUP_CHAT: {
  group: AgentSummary;
  transcript: TranscriptEntry[];
} = {
  group: {
    id: 'group-release-ops',
    name: 'Release Ops Squad',
    title: 'Group Chat',
    description: 'Collaborative release triage room',
    role: 'assistant',
    avatarDataUrl: null,
    avatarUrl: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'purple',
    avatarStyle: 'orb',
    createdAt: BASE_TS - 60_000,
    updatedAt: BASE_TS + 3000,
    createdAtMs: BASE_TS - 60_000,
    updatedAtMs: BASE_TS + 3000,
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: { kind: 'text', text: 'Release candidate v1.4.0 tagged.' },
    lastMessageId: 'grp-msg-3',
    lastMessagePreview: 'Release candidate v1.4.0 tagged.',
    lastMessagePreviewSource: null,
    lastMessageAuthorId: 'agent-coding',
    lastMessageAt: BASE_TS + 3000,
    pushMessageContent: null,
    newestEntryId: 'grp-msg-3',
    hasUnread: true,
    unreadCount: 1,
    lastViewedAt: BASE_TS,
    lastActivityAt: BASE_TS + 3000,
    awaitingUserResponse: null,
    pendingAction: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: true,
    memberIds: ['agent-default', 'agent-coding', 'agent-qa'],
  },
  transcript: [
    {
      kind: 'message',
      id: 'grp-msg-1',
      seq: 1,
      role: 'user',
      content: '@Code Companion please verify build; @QA Bot run smoke checks.',
      timestampMs: BASE_TS + 1000,
    },
    {
      kind: 'agent-message',
      id: 'grp-msg-2',
      seq: 2,
      role: 'assistant',
      content: 'Smoke checks green on arm64 & x64.',
      author: { id: 'agent-qa', name: 'QA Bot', kind: 'agent' },
      timestampMs: BASE_TS + 2000,
    },
    {
      kind: 'send-message',
      id: 'grp-msg-3',
      seq: 3,
      streaming: false,
      author: { id: 'agent-coding', name: 'Code Companion', kind: 'agent' },
      message: { type: 'text', content: 'Release candidate v1.4.0 tagged.' },
      timestampMs: BASE_TS + 3000,
    },
  ],
};

export const GOLDEN_MODEL_ROUTING: {
  config: ModelRoutingConfig;
  response: LocalModelResponse;
} = {
  config: {
    version: 1,
    providers: [
      {
        id: 'prov-openai',
        name: 'OpenAI Primary',
        apiFormat: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        hasApiKey: true,
      },
      {
        id: 'prov-anthropic',
        name: 'Anthropic Primary',
        apiFormat: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        hasApiKey: true,
      },
    ],
    profiles: [
      {
        id: 'prof-gpt5',
        name: 'GPT-5',
        providerId: 'prov-openai',
        model: 'gpt-5',
        efforts: ['minimal', 'low', 'medium', 'high'],
        effortsMode: 'manual',
        contextWindowTokens: 400_000,
        summaryThresholdTokens: 160_000,
        contextMode: 'manual',
      },
      {
        id: 'prof-claude',
        name: 'Claude Sonnet 4.5',
        providerId: 'prov-anthropic',
        model: 'claude-sonnet-4-5',
        efforts: ['low', 'medium', 'high'],
        effortsMode: 'manual',
        contextWindowTokens: 200_000,
        summaryThresholdTokens: 120_000,
        contextMode: 'manual',
      },
    ],
    defaultRoute: {
      profileId: 'prof-claude',
      effort: 'medium',
      fallbacks: [{ profileId: 'prof-gpt5', effort: 'medium', order: 0 }],
    },
    botRoutes: {
      'agent-coding': {
        profileId: 'prof-gpt5',
        effort: 'high',
        fallbacks: [{ profileId: 'prof-claude', effort: 'high', order: 0 }],
      },
    },
    scenarioRoutes: {
      suggestions: { profileId: 'prof-gpt5', effort: 'minimal' },
      summarization: { profileId: 'prof-claude', effort: 'low' },
      autoReview: { profileId: 'prof-gpt5', effort: 'medium' },
    },
    adaptiveRouting: {
      enabled: false,
      classifierModel: 'jev-latest',
      tiers: {
        simple: { profileId: 'prof-gpt5', effort: 'auto' },
        medium: { profileId: 'prof-claude', effort: 'auto' },
        complex: { profileId: 'prof-gpt5', effort: 'auto' },
      },
    },
  },
  response: {
    ok: true,
    config: {
      version: 1,
      providers: [
        {
          id: 'prov-openai',
          name: 'OpenAI Primary',
          apiFormat: 'openai-responses',
          baseUrl: 'https://api.openai.com/v1',
          hasApiKey: true,
        },
      ],
      profiles: [
        {
          id: 'prof-gpt5',
          name: 'GPT-5',
          providerId: 'prov-openai',
          model: 'gpt-5',
          efforts: ['minimal', 'low', 'medium', 'high'],
        },
      ],
      defaultRoute: { profileId: 'prof-gpt5', effort: 'medium', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    configured: true,
    needsModel: false,
    routingMigrated: false,
    reload: {
      revision: 'rev-1',
      status: 'applied',
      error: null,
      updatedAt: '2026-12-13T00:00:00.000Z',
    },
    canConfigureModel: true,
  },
};

export const GOLDEN_USAGE_REPORT: UsageReportResponse = {
  version: 2,
  timeZone: 'UTC',
  generatedAt: '2026-12-13T00:00:00.000Z',
  today: '2026-12-13',
  range: {
    id: '7d',
    from: '2026-12-07',
    to: '2026-12-13',
    days: 7,
    unit: 'day',
  },
  previous: { from: '2026-11-30', to: '2026-12-06' },
  filters: {},
  priced: true,
  currency: 'USD',
  totals: {
    requests: 12,
    input: 24000,
    output: 6000,
    cached: 12000,
    cacheWrite: 1000,
    reasoning: 800,
    total: 30000,
    failed: 0,
    cancelled: 0,
    statusRecorded: 12,
    durationRecorded: 12,
    ttftRecorded: 12,
    avgDurationMs: 1450,
    p50DurationMs: 1320,
    p95DurationMs: 2900,
    avgTtftMs: 320,
    p50TtftMs: 280,
    outputTokensPerSec: 48.2,
    totalTokensPerSec: 192.4,
    failureRate: 0,
    cacheHitRate: 0.5,
    cost: 0.1425,
    costRecorded: 12,
  },
  previousTotals: null,
  changes: null,
  series: ['claude-sonnet-4-5', 'gpt-5'],
  buckets: [
    {
      start: '2026-12-13',
      requests: 12,
      total: 30000,
      input: 24000,
      output: 6000,
      cached: 12000,
      cacheWrite: 1000,
      reasoning: 800,
      failed: 0,
      avgDurationMs: 1450,
      p50DurationMs: 1320,
      p95DurationMs: 2900,
      avgTtftMs: 320,
      p50TtftMs: 280,
      outputTokensPerSec: 48.2,
      totalTokensPerSec: 192.4,
      cacheHitRate: 0.5,
      cost: 0.1425,
      models: [{ model: 'claude-sonnet-4-5', total: 30000 }],
    },
  ],
  dimensions: {
    model: [
      {
        key: 'claude-sonnet-4-5',
        label: 'claude-sonnet-4-5',
        share: 1,
        requests: 12,
        input: 24000,
        output: 6000,
        cached: 12000,
        cacheWrite: 1000,
        reasoning: 800,
        total: 30000,
        failed: 0,
        cancelled: 0,
        statusRecorded: 12,
        durationRecorded: 12,
        ttftRecorded: 12,
        avgDurationMs: 1450,
        p50DurationMs: 1320,
        p95DurationMs: 2900,
        avgTtftMs: 320,
        p50TtftMs: 280,
        outputTokensPerSec: 48.2,
        totalTokensPerSec: 192.4,
        failureRate: 0,
        cacheHitRate: 0.5,
        cost: 0.1425,
        costRecorded: 12,
      },
    ],
    provider: [],
    profile: [],
    kind: [],
    agent: [],
    user: [],
  },
  options: {
    model: [{ key: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5', requests: 12 }],
    status: [{ key: 'ok', label: 'ok', requests: 12 }],
  },
  recorded: { rows: 12, agent: 12, duration: 12, status: 12, profile: 12 },
  requests: {
    total: 1,
    offset: 0,
    limit: 50,
    items: [
      {
        id: 'usage-row-1',
        at: '2026-12-13T00:00:00.000Z',
        kind: 'chat',
        model: 'claude-sonnet-4-5',
        agentId: 'agent-default',
        agent: 'Grok Assistant',
        userId: null,
        user: null,
        profileId: 'prof-claude',
        profile: 'Claude Sonnet 4.5',
        providerId: 'prov-anthropic',
        provider: 'Anthropic Primary',
        effort: 'medium',
        input: 2000,
        cached: 1000,
        cacheWrite: 100,
        output: 500,
        reasoning: 80,
        total: 2500,
        durationMs: 1200,
        ttftMs: 250,
        generationMs: 950,
        cacheHitRate: 0.5,
        outputTokensPerSec: 52.6,
        totalTokensPerSec: 208.3,
        status: 'ok',
        error: null,
        cost: 0.012,
        requestId: 'req-100',
      },
    ],
  },
};

export const GOLDEN_PLUGINS: {
  list: PluginListResponse;
  commandResult: PluginCommandResponse;
  events: PluginSseEvent[];
} = {
  list: {
    ok: true,
    machines: [
      {
        machineId: 'mac-studio-e2e',
        hostname: 'Mac Studio',
        platform: 'darwin',
        connected: true,
        plugins: [
          {
            id: 'coding-agents',
            name: 'Coding Agents',
            description: 'Local coding workbench',
            icon: 'terminal',
            category: 'development',
            version: '0.1.0',
            experimental: true,
            enabled: true,
            running: true,
            hasUi: true,
          },
        ],
      },
    ],
  },
  commandResult: {
    ok: true,
    data: {
      sessions: [{ id: 'sess-1', title: 'Workspace fix', status: 'idle' }],
    },
  },
  events: [
    {
      type: 'session.updated',
      machineId: 'mac-studio-e2e',
      pluginId: 'coding-agents',
      sessionId: 'sess-1',
      timestampMs: BASE_TS,
      payload: { status: 'completed' },
    },
  ],
};

export const GOLDEN_CANVASES: CanvasListResponse = {
  canvases: [
    {
      id: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
      agentId: 'agent-default',
      title: 'Release Dashboard',
      visibility: 'public',
      appUrl: 'https://host.example.com/c/3fa85f64-5717-4562-b3fc-2c963f66afa6',
      publicUrl: 'https://host.example.com/share/canvas/tok-abc',
      createdAtMs: BASE_TS - 10_000,
      updatedAtMs: BASE_TS,
    },
  ],
};

export const GOLDEN_AUTOMATIONS: {
  items: AutomationSummary[];
  webhook: AutomationWebhookCredential;
} = {
  items: [
    {
      id: 'auto-daily-digest',
      agentId: 'agent-default',
      name: 'Daily Digest',
      prompt: 'Summarize open PRs and CI status.',
      enabled: true,
      schedule: { kind: 'cron', cron: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
      cron: '0 9 * * 1-5',
      lastRunAtMs: BASE_TS - 86_400_000,
      nextRunAtMs: BASE_TS + 3_600_000,
      lastStatus: 'ok',
    },
  ],
  webhook: {
    automationId: 'auto-daily-digest',
    webhookUrl: 'https://host.example.com/webhooks/automation/auto-daily-digest',
    hasSecret: true,
  },
};

export const GOLDEN_VOICE: {
  session: VoiceSessionResponse;
  events: VoiceRealtimeServerEvent[];
} = {
  session: {
    clientSecret: 'secret-token-value-12345',
    websocketUrl: 'wss://host.example.com/local/voice/realtime',
    model: 'host-configured',
    expiresAtUnixSeconds: Math.floor((BASE_TS + 60_000) / 1000),
  },
  events: [
    {
      event_id: 'vev-1',
      type: 'session.created',
      session: {
        id: 'vs-1',
        object: 'realtime.session',
        audio: {
          input: { format: { type: 'audio/pcm', rate: 24000 } },
          output: { format: { type: 'audio/pcm', rate: 24000 } },
        },
      },
    },
    {
      event_id: 'vev-2',
      type: 'conversation.created',
      conversation: { id: 'call-1', object: 'realtime.conversation' },
    },
    {
      event_id: 'vev-3',
      type: 'input_audio_buffer.speech_started',
      item_id: 'item-1',
      audio_start_ms: 120,
    },
    {
      event_id: 'vev-4',
      type: 'input_audio_buffer.speech_stopped',
      item_id: 'item-1',
      audio_end_ms: 840,
    },
    {
      event_id: 'vev-5',
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-1',
      content_index: 0,
      transcript: 'Hello RokBot',
    },
    {
      event_id: 'vev-6',
      type: 'response.audio_transcript.delta',
      response_id: 'resp-1',
      item_id: 'item-1',
      delta: 'Hi! How can I help?',
    },
    {
      event_id: 'vev-7',
      type: 'response.audio.delta',
      response_id: 'resp-1',
      item_id: 'item-1',
      delta: 'AAAA',
    },
    {
      event_id: 'vev-8',
      type: 'response.done',
      response: { id: 'resp-1', status: 'completed' },
    },
  ],
};

export const GOLDEN_SSE_EVENTS: readonly HostSseEnvelope[] = [
  {
    channel: 'box-disk-pressure',
    payload: null,
  },
  {
    channel: 'agent-upserted',
    payload: {
      activeAgentId: GOLDEN_GROUP_CHAT.group.id,
      agent: GOLDEN_GROUP_CHAT.group,
    },
  },
  {
    channel: 'transcript',
    payload: {
      type: 'appended',
      agentId: 'agent-default',
      entry: GOLDEN_TRANSCRIPT_ENTRIES[12]!,
    },
  },
  {
    channel: 'agent-deleted',
    payload: { id: 'agent-old' },
  },
];

export const GOLDEN_CONNECTORS: {
  catalog: ConnectorCatalogItem[];
  accounts: ConnectorAccount[];
  installed: InstalledConnector[];
  tools: ConnectorToolDef[];
  permissions: BotToolPermissions;
  health: ConnectorHealthResult;
  appPackage: RokBotAppPackage;
} = {
  catalog: [
    {
      id: 'conn-cat-github',
      slug: 'github',
      name: 'GitHub',
      description: 'Repositories, pull requests, and issue triage via MCP.',
      category: 'dev',
      transport: 'http',
      authType: 'oauth',
      homepageUrl: 'https://github.com',
      endpointUrl: 'https://mcp.example.com/github',
      scopes: ['repo', 'read:user'],
      featured: true,
      official: true,
      tags: ['git', 'code-review'],
    },
  ],
  accounts: [
    {
      id: 'acct-gh-1',
      connectorId: 'conn-gh-1',
      label: 'Engineering Org',
      email: 'ops@example.com',
      subject: 'user-42',
      status: 'active',
      scopes: ['repo', 'read:user'],
      expiresAtMs: BASE_TS + 3_600_000,
      connectedAtMs: BASE_TS - 86_400_000,
      lastRefreshedAtMs: BASE_TS - 60_000,
      isDefault: true,
    },
  ],
  installed: [
    {
      id: 'conn-gh-1',
      catalogId: 'conn-cat-github',
      name: 'GitHub Workspace',
      kind: 'mcp-http',
      category: 'dev',
      enabled: true,
      url: 'https://mcp.example.com/github',
      disabledTools: ['delete_repository'],
      accounts: [
        {
          id: 'acct-gh-1',
          connectorId: 'conn-gh-1',
          label: 'Engineering Org',
          status: 'active',
          scopes: ['repo'],
          isDefault: true,
        },
      ],
      activeAccountId: 'acct-gh-1',
      status: 'connected',
      lastCheckedAtMs: BASE_TS,
      error: null,
    },
  ],
  tools: [
    {
      name: 'list_pull_requests',
      connectorId: 'conn-gh-1',
      title: 'List Pull Requests',
      description: 'Lists open pull requests in a repository.',
      inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
      readOnlyHint: true,
      destructiveHint: false,
      enabled: true,
    },
  ],
  permissions: {
    agentId: 'agent-default',
    defaultLevel: 'ask',
    tools: {
      list_pull_requests: 'allow',
      delete_repository: 'deny',
    },
    connectors: {
      'conn-gh-1': 'allow',
    },
    updatedAtMs: BASE_TS,
  },
  health: {
    connectorId: 'conn-gh-1',
    ok: true,
    status: 'healthy',
    latencyMs: 84,
    toolCount: 12,
    oauthValid: true,
    checkedAtMs: BASE_TS,
    message: 'Connected',
    error: null,
  },
  appPackage: {
    id: 'app-release-hub',
    name: 'Release Hub',
    version: '1.2.0',
    description: 'Release checklist and PR insights dashboard.',
    category: 'dev',
    author: 'RokBot',
    connectors: ['conn-cat-github'],
    skills: ['skill-release-notes'],
    permissions: ['connectors.read', 'agents.read'],
    hasUi: true,
    installed: true,
    enabled: true,
  },
};

export const GOLDEN_CUA: {
  status: CuaDriverStatus;
  displays: CuaDisplayInfo[];
  windows: CuaWindowInfo[];
  permissions: CuaPermissionStatus;
  actions: CuaActionRequest[];
  actionResult: CuaActionResult;
  computers: RegisteredDesktopComputer[];
} = {
  status: {
    available: true,
    running: true,
    version: '0.4.0',
    platform: 'macos',
    machineId: 'mac-studio-e2e',
    activeDisplayId: 'disp-1',
    activeWindowId: 'win-101',
    capabilities: ['screenshot', 'click', 'type', 'hotkey', 'scroll'],
    error: null,
    updatedAtMs: BASE_TS,
  },
  displays: [
    {
      id: 'disp-1',
      name: 'Studio Display',
      width: 2560,
      height: 1440,
      scaleFactor: 2,
      x: 0,
      y: 0,
      isPrimary: true,
    },
  ],
  windows: [
    {
      id: 'win-101',
      title: 'RokBot Desktop',
      appName: 'RokBot',
      bundleId: 'dev.rokbot.desktop',
      pid: 4242,
      displayId: 'disp-1',
      bounds: { x: 100, y: 80, width: 1280, height: 800 },
      isFocused: true,
      isMinimized: false,
    },
  ],
  permissions: {
    accessibility: 'granted',
    screenRecording: 'granted',
    automation: 'granted',
    platform: 'macos',
    canPrompt: false,
  },
  actions: [
    { action: 'screenshot', displayId: 'disp-1', format: 'png' },
    { action: 'click', x: 640, y: 420, button: 'left', clickCount: 1 },
    { action: 'hotkey', keys: ['cmd', 'k'] },
  ],
  actionResult: {
    ok: true,
    action: 'screenshot',
    durationMs: 42,
    screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    mimeType: 'image/png',
    width: 2560,
    height: 1440,
    error: null,
  },
  computers: [
    {
      id: 'comp-mac-1',
      label: 'Studio Mac',
      hostname: 'studio.local',
      platform: 'macos',
      arch: 'arm64',
      connected: true,
      cuaReady: true,
      displays: [
        {
          id: 'disp-1',
          name: 'Studio Display',
          width: 2560,
          height: 1440,
          scaleFactor: 2,
          x: 0,
          y: 0,
          isPrimary: true,
        },
      ],
      permissions: {
        accessibility: 'granted',
        screenRecording: 'granted',
        platform: 'macos',
        canPrompt: false,
      },
      capabilities: ['cua', 'shell', 'files'],
      localToolPermission: 'ask',
      lastSeenAtMs: BASE_TS,
    },
  ],
};

export const GOLDEN_ADMIN_CONSOLE: {
  tokenUsage: TokenUsageSummary;
  catalogSync: ModelCatalogSyncResult;
  modelTest: ModelTestResult;
  autoApproveRules: AutoApproveRule[];
  autoApproveAudit: AutoApproveAuditEntry[];
  backupBundle: BackupExportBundle;
} = {
  tokenUsage: {
    period: '7d',
    timeZone: 'UTC',
    requests: 42,
    inputTokens: 120_000,
    outputTokens: 28_000,
    cachedTokens: 64_000,
    reasoningTokens: 4_500,
    totalTokens: 148_000,
    estimatedCostUsd: 0.84,
    failedRequests: 1,
    avgLatencyMs: 1180,
    byModel: [
      { model: 'claude-sonnet-4-5', requests: 30, totalTokens: 108_000, costUsd: 0.62 },
      { model: 'gpt-5', requests: 12, totalTokens: 40_000, costUsd: 0.22 },
    ],
  },
  catalogSync: {
    ok: true,
    providerId: 'prov-openai',
    syncedAtMs: BASE_TS,
    addedCount: 2,
    updatedCount: 4,
    totalCount: 12,
    modelIds: ['gpt-5', 'gpt-5-mini'],
    error: null,
  },
  modelTest: {
    ok: true,
    profileId: 'prof-claude',
    providerId: 'prov-anthropic',
    model: 'claude-sonnet-4-5',
    reply: 'OK',
    latencyMs: 312,
    ttftMs: 145,
    error: null,
    testedAtMs: BASE_TS,
  },
  autoApproveRules: [
    {
      id: 'rule-read-git',
      name: 'Allow read-only git status',
      enabled: true,
      action: 'allow',
      instruction: 'Allow git status and git diff commands without prompt',
      toolNames: ['bash'],
      priority: 10,
      createdAtMs: BASE_TS - 3_600_000,
      updatedAtMs: BASE_TS,
    },
  ],
  autoApproveAudit: [
    {
      id: 'audit-1',
      agentId: 'agent-default',
      requestId: 'apr-201',
      ruleId: 'rule-read-git',
      toolName: 'bash',
      command: 'git status --short',
      decision: 'allow',
      reason: 'Matched rule Allow read-only git status',
      decidedAtMs: BASE_TS,
    },
  ],
  backupBundle: {
    version: 1,
    exportedAt: '2026-12-13T00:00:00.000Z',
    hostVersion: '0.2.0',
    agentsCount: 2,
    includesCredentials: false,
    sections: {
      agents: [{ id: 'agent-default', name: 'RokBot Assistant', avatarStyle: 'orb' }],
      settings: { defaultBotAvatarStyle: 'orb' },
      connectors: [],
      skills: [],
      automations: [],
    },
    checksumSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
};

export const GOLDEN_PARITY: {
  skillRevision: SkillRevision;
  automationJob: AutomationJob;
  webhookLog: WebhookDeliveryLog;
  proactiveConfig: ProactiveBotConfig;
  connectUri: string;
} = {
  skillRevision: {
    id: 'skrev-1',
    skillId: 'skill-release-notes',
    version: 2,
    content: '# Release Notes\nSummarize merged PRs by scope.',
    summary: 'Add scope grouping',
    authorId: 'user-1',
    createdAtMs: BASE_TS,
    published: true,
  },
  automationJob: {
    id: 'job-1001',
    automationId: 'auto-daily-digest',
    agentId: 'agent-default',
    trigger: 'cron',
    status: 'succeeded',
    startedAtMs: BASE_TS - 4_000,
    finishedAtMs: BASE_TS,
    durationMs: 4_000,
    error: null,
    outputPreview: '3 PRs merged, CI green.',
  },
  webhookLog: {
    id: 'whlog-1',
    automationId: 'auto-daily-digest',
    requestId: 'req-wh-1',
    statusCode: 202,
    ok: true,
    sourceIp: '127.0.0.1',
    signatureValid: true,
    receivedAtMs: BASE_TS,
    latencyMs: 18,
    error: null,
  },
  proactiveConfig: {
    agentId: 'agent-default',
    enabled: true,
    mode: 'digest',
    cooldownMinutes: 60,
    quietHoursStart: '23:00',
    quietHoursEnd: '08:00',
    timeZone: 'Asia/Shanghai',
    topics: ['ci-failures', 'release-readiness'],
    maxDailyMessages: 5,
    updatedAtMs: BASE_TS,
  },
  connectUri:
    'rokbot-local://connect?url=https%3A%2F%2Fhost.example.com%3A18080&username=alice&password=secret-pass&token=tok-abc&auto=1&tab=connectors&theme=dark',
};
