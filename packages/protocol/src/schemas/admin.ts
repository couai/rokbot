import { z } from 'zod';

export const TokenUsageModelBreakdownSchema = z
  .object({
    model: z.string().min(1),
    requests: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    costUsd: z.number().nullable().optional(),
  })
  .passthrough();
export type TokenUsageModelBreakdown = z.infer<typeof TokenUsageModelBreakdownSchema>;

export const TokenUsageSummarySchema = z
  .object({
    period: z.string().min(1),
    timeZone: z.string().default('UTC'),
    requests: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cachedTokens: z.number().int().nonnegative().default(0),
    reasoningTokens: z.number().int().nonnegative().default(0),
    totalTokens: z.number().int().nonnegative(),
    estimatedCostUsd: z.number().nonnegative().nullable().optional(),
    failedRequests: z.number().int().nonnegative().default(0),
    avgLatencyMs: z.number().nonnegative().nullable().optional(),
    byModel: z.array(TokenUsageModelBreakdownSchema).default([]),
  })
  .passthrough();
export type TokenUsageSummary = z.infer<typeof TokenUsageSummarySchema>;

export const ModelCatalogSyncResultSchema = z
  .object({
    ok: z.boolean(),
    providerId: z.string().optional(),
    syncedAtMs: z.number(),
    addedCount: z.number().int().nonnegative().default(0),
    updatedCount: z.number().int().nonnegative().default(0),
    totalCount: z.number().int().nonnegative(),
    modelIds: z.array(z.string()).default([]),
    error: z.string().nullable().optional(),
  })
  .passthrough();
export type ModelCatalogSyncResult = z.infer<typeof ModelCatalogSyncResultSchema>;

export const ModelTestResultSchema = z
  .object({
    ok: z.boolean(),
    profileId: z.string().min(1),
    providerId: z.string().optional(),
    model: z.string().min(1),
    reply: z.string().default(''),
    latencyMs: z.number().nonnegative(),
    ttftMs: z.number().nonnegative().optional(),
    error: z.string().nullable().optional(),
    testedAtMs: z.number().optional(),
  })
  .passthrough();
export type ModelTestResult = z.infer<typeof ModelTestResultSchema>;

export const AutoApproveRuleSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    enabled: z.boolean().default(true),
    action: z.enum(['allow', 'block', 'ask']).default('allow'),
    instruction: z.string().min(1),
    agentIds: z.array(z.string()).optional(),
    toolNames: z.array(z.string()).optional(),
    priority: z.number().int().default(0),
    createdAtMs: z.number().optional(),
    updatedAtMs: z.number().optional(),
  })
  .passthrough();
export type AutoApproveRule = z.infer<typeof AutoApproveRuleSchema>;

export const AutoApproveAuditEntrySchema = z
  .object({
    id: z.string().min(1),
    agentId: z.string().min(1),
    requestId: z.string().optional(),
    ruleId: z.string().nullable().optional(),
    toolName: z.string().min(1),
    command: z.string().optional(),
    decision: z.enum(['allow', 'deny', 'ask']),
    reason: z.string().optional(),
    decidedAtMs: z.number(),
  })
  .passthrough();
export type AutoApproveAuditEntry = z.infer<typeof AutoApproveAuditEntrySchema>;

export const BackupExportBundleSchema = z
  .object({
    version: z.literal(1),
    exportedAt: z.string().min(1),
    hostVersion: z.string().optional(),
    agentsCount: z.number().int().nonnegative().default(0),
    includesCredentials: z.boolean().default(false),
    sections: z
      .object({
        agents: z.array(z.record(z.string(), z.unknown())).optional(),
        settings: z.record(z.string(), z.unknown()).optional(),
        modelRouting: z.record(z.string(), z.unknown()).optional(),
        connectors: z.array(z.record(z.string(), z.unknown())).optional(),
        skills: z.array(z.record(z.string(), z.unknown())).optional(),
        automations: z.array(z.record(z.string(), z.unknown())).optional(),
      })
      .passthrough(),
    checksumSha256: z.string().optional(),
  })
  .passthrough();
export type BackupExportBundle = z.infer<typeof BackupExportBundleSchema>;
