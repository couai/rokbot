import { z } from 'zod';

export const MemoryCategorySchema = z.enum([
  'profile',
  'preference',
  'feedback',
  'project',
  'fact',
  'reference',
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemoryStatusSchema = z.enum(['active', 'superseded', 'archived', 'rejected']);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MemoryScopeSchema = z.enum(['agent', 'user']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryItemSchema = z
  .object({
    id: z.string().min(1),
    scope: MemoryScopeSchema,
    ownerId: z.string().min(1),
    category: MemoryCategorySchema.default('fact'),
    status: MemoryStatusSchema.default('active'),
    title: z.string().default(''),
    content: z.string(),
    tags: z.array(z.string()).default([]),
    importance: z.number().default(1.0),
    confidence: z.number().default(1.0),
    pinned: z.boolean().default(false),
    source: z.string().default('manual'),
    evidenceCount: z.number().int().min(1).default(1),
    supersededBy: z.string().nullable().optional(),
    validAtMs: z.number().nullable().optional(),
    invalidAtMs: z.number().nullable().optional(),
    sourceEntryIds: z.array(z.string()).default([]),
    createdAtMs: z.number(),
    updatedAtMs: z.number(),
  })
  .passthrough();
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const ExternalMemoryProviderKindSchema = z.enum([
  'none',
  'mem0',
  'supermemory',
  'honcho',
  'hindsight',
  'http_custom',
  'plugin',
  'mcp',
]);
export type ExternalMemoryProviderKind = z.infer<typeof ExternalMemoryProviderKindSchema>;

export const ExternalMemoryProviderModeSchema = z.enum(['recall_only', 'recall_and_write']);
export type ExternalMemoryProviderMode = z.infer<typeof ExternalMemoryProviderModeSchema>;

export const ExternalMemoryScopePolicySchema = z.enum(['both', 'agent_only', 'user_only']);
export type ExternalMemoryScopePolicy = z.infer<typeof ExternalMemoryScopePolicySchema>;

export const AgentSharedMemoryAccessSchema = z.enum(['read_write', 'read_only', 'disabled']);
export type AgentSharedMemoryAccess = z.infer<typeof AgentSharedMemoryAccessSchema>;

export const AgentMemoryPolicySchema = z
  .object({
    learnEnabled: z.boolean().default(false),
    sharedMemoryAccess: AgentSharedMemoryAccessSchema.default('read_write'),
    externalProviderEnabled: z.boolean().default(true),
  })
  .passthrough();
export type AgentMemoryPolicy = z.infer<typeof AgentMemoryPolicySchema>;

export const ExternalMemoryMcpToolsSchema = z
  .object({
    recall: z.string().default(''),
    retain: z.string().default(''),
    forget: z.string().default(''),
    prefetch: z.string().default(''),
  })
  .passthrough();
export type ExternalMemoryMcpTools = z.infer<typeof ExternalMemoryMcpToolsSchema>;

export const ExternalMemoryCustomEndpointsSchema = z
  .object({
    health: z.string().default('/health'),
    prefetch: z.string().default('/prefetch'),
    recall: z.string().default('/recall'),
    retain: z.string().default('/retain'),
    forget: z.string().default('/forget'),
    syncTurn: z.string().default('/sync-turn'),
  })
  .passthrough();
export type ExternalMemoryCustomEndpoints = z.infer<typeof ExternalMemoryCustomEndpointsSchema>;

export const MemoryProviderDescriptorSchema = z
  .object({
    id: z.string().min(1),
    kind: ExternalMemoryProviderKindSchema,
    name: z.string(),
    description: z.string().default(''),
    available: z.boolean().default(true),
    scopeSupport: ExternalMemoryScopePolicySchema.default('both'),
    capabilities: z.array(z.string()).default([]),
    tools: z.array(z.string()).default([]),
  })
  .passthrough();
export type MemoryProviderDescriptor = z.infer<typeof MemoryProviderDescriptorSchema>;

export const MemoryProvidersListResponseSchema = z
  .object({
    ok: z.boolean().default(true),
    providers: z.array(MemoryProviderDescriptorSchema).default([]),
    activeKind: ExternalMemoryProviderKindSchema.default('none'),
    activeLabel: z.string().default(''),
  })
  .passthrough();
export type MemoryProvidersListResponse = z.infer<typeof MemoryProvidersListResponseSchema>;

export const ExternalMemoryProviderConfigSchema = z
  .object({
    provider: ExternalMemoryProviderKindSchema.default('none'),
    mode: ExternalMemoryProviderModeSchema.default('recall_only'),
    baseUrl: z.string().default(''),
    hasApiKey: z.boolean().default(false),
    apiKeyMasked: z.string().default(''),
    namespace: z.string().default(''),
    timeoutMs: z.number().int().min(2000).max(30000).default(15000),
    retainTimeoutMs: z.number().int().min(5000).max(120000).default(60000),
    allowLocalhost: z.boolean().default(true),
    allowPrivateNetworks: z.boolean().default(false),
    headers: z.record(z.string(), z.string()).default({}),
    pluginId: z.string().default(''),
    mcpConnectorId: z.string().default(''),
    mcpTools: ExternalMemoryMcpToolsSchema.default({ recall: '', retain: '', forget: '', prefetch: '' }),
    scopePolicy: ExternalMemoryScopePolicySchema.default('both'),
    prefetchEnabled: z.boolean().default(false),
    prefetchTimeoutMs: z.number().int().min(200).max(5000).default(1200),
    syncTurnEnabled: z.boolean().default(false),
    forgetEnabled: z.boolean().default(true),
    customEndpoints: ExternalMemoryCustomEndpointsSchema.optional(),
  })
  .passthrough();
export type ExternalMemoryProviderConfig = z.infer<typeof ExternalMemoryProviderConfigSchema>;

export const MemoryExtractionSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    fallbackToChatModel: z.boolean().default(true),
    extractFromCron: z.boolean().default(false),
    extractFromGroupChat: z.boolean().default(false),
    minNewTurns: z.number().int().min(1).max(20).default(3),
    idleSeconds: z.number().int().min(10).max(3600).default(90),
    preCompactionFlush: z.boolean().default(false),
    autoDreamEnabled: z.boolean().default(false),
    dreamIdleMinutes: z.number().int().min(5).max(1440).default(120),
    dreamIntervalHours: z.number().int().min(1).max(168).default(24),
    dreamMinNewItems: z.number().int().min(2).max(200).default(12),
    writeGuardEnabled: z.boolean().default(true),
    agentBudgetChars: z.number().int().min(500).max(16000).default(3000),
    userBudgetChars: z.number().int().min(500).max(16000).default(2000),
    promptBudgetChars: z.number().int().min(500).max(16000).default(3000),
    perBotDisabledAgentIds: z.array(z.string()).default([]),
    perBotEnabledAgentIds: z.array(z.string()).default([]),
    perBotPolicies: z.record(z.string(), AgentMemoryPolicySchema).default({}),
    externalProvider: ExternalMemoryProviderConfigSchema.default({
      provider: 'none',
      mode: 'recall_only',
      baseUrl: '',
      hasApiKey: false,
      apiKeyMasked: '',
      namespace: '',
      timeoutMs: 15000,
      retainTimeoutMs: 60000,
      allowLocalhost: true,
      allowPrivateNetworks: false,
      headers: {},
      pluginId: '',
      mcpConnectorId: '',
      mcpTools: { recall: '', retain: '', forget: '', prefetch: '' },
      scopePolicy: 'both',
      prefetchEnabled: false,
      prefetchTimeoutMs: 1200,
      syncTurnEnabled: false,
      forgetEnabled: true,
    }),
  })
  .passthrough();
export type MemoryExtractionSettings = z.infer<typeof MemoryExtractionSettingsSchema>;

export const MemoryItemsListResponseSchema = z
  .object({
    ok: z.boolean().default(true),
    items: z.array(MemoryItemSchema),
  })
  .passthrough();
export type MemoryItemsListResponse = z.infer<typeof MemoryItemsListResponseSchema>;

export const MemoryItemMutationResponseSchema = z
  .object({
    ok: z.boolean().default(true),
    item: MemoryItemSchema,
  })
  .passthrough();
export type MemoryItemMutationResponse = z.infer<typeof MemoryItemMutationResponseSchema>;

export const CreateMemoryItemRequestSchema = z.object({
  scope: MemoryScopeSchema.default('agent'),
  agentId: z.string().min(1).optional(),
  category: MemoryCategorySchema.optional(),
  title: z.string().max(160).optional(),
  content: z.string().trim().min(1).max(2000),
  tags: z.array(z.string()).max(20).optional(),
  importance: z.number().min(0.1).max(2.0).optional(),
  pinned: z.boolean().optional(),
});
export type CreateMemoryItemRequest = z.infer<typeof CreateMemoryItemRequestSchema>;

export const UpdateMemoryItemRequestSchema = z.object({
  category: MemoryCategorySchema.optional(),
  status: MemoryStatusSchema.optional(),
  title: z.string().max(160).optional(),
  content: z.string().trim().min(1).max(2000).optional(),
  tags: z.array(z.string()).max(20).optional(),
  importance: z.number().min(0.1).max(2.0).optional(),
  pinned: z.boolean().optional(),
});
export type UpdateMemoryItemRequest = z.infer<typeof UpdateMemoryItemRequestSchema>;

export const MemoryDocumentResponseSchema = z
  .object({
    ok: z.boolean().default(true),
    agentId: z.string().optional(),
    userId: z.string().optional(),
    content: z.string().default(''),
    entries: z.array(MemoryItemSchema).default([]),
    activeCount: z.number().int().default(0),
    archivedCount: z.number().int().default(0),
    budgetChars: z.number().int().optional(),
    usedChars: z.number().int().optional(),
    usagePct: z.number().optional(),
    learnEnabled: z.boolean().optional(),
    policy: AgentMemoryPolicySchema.optional(),
    externalProviderKind: z.string().optional(),
    externalProviderLabel: z.string().optional(),
    lastExtractedAtMs: z.number().nullable().optional(),
    lastDreamAtMs: z.number().nullable().optional(),
    updatedAtMs: z.number().default(0),
  })
  .passthrough();
export type MemoryDocumentResponse = z.infer<typeof MemoryDocumentResponseSchema>;

export const MemoryExtractResponseSchema = z
  .object({
    ok: z.boolean(),
    added: z.number().int().default(0),
    superseded: z.number().int().default(0),
    reinforced: z.number().int().default(0),
    archived: z.number().int().default(0),
    skippedReason: z.string().optional(),
  })
  .passthrough();
export type MemoryExtractResponse = z.infer<typeof MemoryExtractResponseSchema>;

export const MemoryDreamResponseSchema = z
  .object({
    ok: z.boolean(),
    scannedAgents: z.number().int().default(0),
    merged: z.number().int().default(0),
    superseded: z.number().int().default(0),
    archived: z.number().int().default(0),
    skippedReason: z.string().optional(),
  })
  .passthrough();
export type MemoryDreamResponse = z.infer<typeof MemoryDreamResponseSchema>;
