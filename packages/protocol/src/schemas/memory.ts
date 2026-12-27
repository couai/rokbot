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
]);
export type ExternalMemoryProviderKind = z.infer<typeof ExternalMemoryProviderKindSchema>;

export const ExternalMemoryProviderModeSchema = z.enum(['recall_only', 'recall_and_write']);
export type ExternalMemoryProviderMode = z.infer<typeof ExternalMemoryProviderModeSchema>;

export const ExternalMemoryProviderConfigSchema = z
  .object({
    provider: ExternalMemoryProviderKindSchema.default('none'),
    mode: ExternalMemoryProviderModeSchema.default('recall_only'),
    baseUrl: z.string().default(''),
    hasApiKey: z.boolean().default(false),
    apiKeyMasked: z.string().default(''),
    namespace: z.string().default(''),
    timeoutMs: z.number().int().min(2000).max(30000).default(15000),
    allowLocalhost: z.boolean().default(true),
    headers: z.record(z.string(), z.string()).default({}),
  })
  .passthrough();
export type ExternalMemoryProviderConfig = z.infer<typeof ExternalMemoryProviderConfigSchema>;

export const MemoryExtractionSettingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    fallbackToChatModel: z.boolean().default(true),
    extractFromCron: z.boolean().default(false),
    extractFromGroupChat: z.boolean().default(true),
    minNewTurns: z.number().int().min(1).max(20).default(3),
    idleSeconds: z.number().int().min(10).max(3600).default(90),
    preCompactionFlush: z.boolean().default(true),
    autoDreamEnabled: z.boolean().default(true),
    dreamIdleMinutes: z.number().int().min(5).max(1440).default(120),
    dreamIntervalHours: z.number().int().min(1).max(168).default(24),
    dreamMinNewItems: z.number().int().min(2).max(200).default(12),
    promptBudgetChars: z.number().int().min(500).max(16000).default(4000),
    perBotDisabledAgentIds: z.array(z.string()).default([]),
    externalProvider: ExternalMemoryProviderConfigSchema.default({
      provider: 'none',
      mode: 'recall_only',
      baseUrl: '',
      hasApiKey: false,
      apiKeyMasked: '',
      namespace: '',
      timeoutMs: 15000,
      allowLocalhost: true,
      headers: {},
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
    learnEnabled: z.boolean().optional(),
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
