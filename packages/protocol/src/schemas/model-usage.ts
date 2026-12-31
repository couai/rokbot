import { z } from 'zod';
import { ApiFormatSchema, EffortLevelSchema } from './common.js';

export const ScenarioKeySchema = z.enum([
  'suggestions',
  'summarization',
  'compaction',
  'memoryExtraction',
  'memory',
  'autoReview',
  'decisionGate',
  'subagent',
  'automation',
  'proactive',
  'voiceCall',
  'computerUse',
  'review',
]);
export type ScenarioKey = z.infer<typeof ScenarioKeySchema>;

export const AdaptiveTierSchema = z.enum(['simple', 'medium', 'complex']);
export type AdaptiveTier = z.infer<typeof AdaptiveTierSchema>;

export const ModelProviderAuthTypeSchema = z.enum(['api-key', 'oauth', 'none']);
export type ModelProviderAuthType = z.infer<typeof ModelProviderAuthTypeSchema>;

export const ModelOAuthStatusSchema = z.enum(['connected', 'expired', 'error']);
export type ModelOAuthStatus = z.infer<typeof ModelOAuthStatusSchema>;

export const ProviderApiKeyEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  apiKey: z.string().optional(),
  keyPreview: z.string().optional(),
  hasApiKey: z.boolean().optional(),
  protocol: z.enum(['any', 'openai', 'openai-responses', 'anthropic']).optional(),
  concurrencyLimit: z.number().int().nonnegative().optional(),
  spendLimitUsd: z.number().nonnegative().optional(),
  active: z.boolean().optional(),
});
export type ProviderApiKeyEntry = z.infer<typeof ProviderApiKeyEntrySchema>;

export const ModelPricingPerMillionSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
  reasoning: z.number().nonnegative().optional(),
  currency: z.enum(['USD', 'CNY']).optional(),
  source: z.enum(['custom', 'openrouter', 'models.dev', 'builtin']).optional(),
});
export type ModelPricingPerMillion = z.infer<typeof ModelPricingPerMillionSchema>;

export const ModelProviderSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  apiFormat: ApiFormatSchema,
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  keyPreview: z.string().optional(),
  hasApiKey: z.boolean().optional(),
  apiKeys: z.array(ProviderApiKeyEntrySchema).optional(),
  authType: ModelProviderAuthTypeSchema.optional(),
  oauthProviderId: z.string().min(1).optional(),
  oauthAccountId: z.string().min(1).optional(),
  accountLabel: z.string().optional(),
  oauthStatus: ModelOAuthStatusSchema.optional(),
  oauthExpiresAtMs: z.number().optional(),
  enabled: z.boolean().optional(),
  planType: z.string().optional(),
  websiteUrl: z.string().optional(),
  defaultContextWindowTokens: z.number().int().positive().optional(),
  defaultMaxOutputTokens: z.number().int().positive().optional(),
  modelContextWindows: z.record(z.string(), z.number().int().positive()).optional(),
  defaultSummaryThresholdTokens: z.number().int().positive().optional(),
  modelSummaryThresholds: z.record(z.string(), z.number().int().positive()).optional(),
  defaultMaxImagesPerRequest: z.number().int().positive().optional(),
  modelMaxImagesPerRequest: z.record(z.string(), z.number().int().positive()).optional(),
  enabledMediaModels: z.record(z.string(), z.array(z.string())).optional(),
  fetchModelsList: z.boolean().optional(),
  streamEnabled: z.boolean().optional(),
  errorHandling: z.enum(['host', 'passthrough']).optional(),
  iconKey: z.string().optional(),
  iconDataUrl: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  extraEndpoints: z.record(z.string(), z.string()).optional(),
  modelMaxOutputTokens: z.record(z.string(), z.number().int().positive()).optional(),
  fallbackProfileId: z.string().optional(),
  onlyViaRouting: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
  modelPricing: z.record(z.string(), ModelPricingPerMillionSchema).optional(),
  billingCurrency: z.enum(['USD', 'CNY']).optional(),
});
export type ModelProvider = z.infer<typeof ModelProviderSchema>;

/** `inherit` follows the global `compaction.defaults`; it is also what legacy profiles without a mode mean. */
export const ContextModeSchema = z.enum(['inherit', 'auto', 'manual']);
export type ContextMode = z.infer<typeof ContextModeSchema>;

export const ModelProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  providerId: z.string().min(1),
  model: z.string().min(1),
  supportsVision: z.boolean().optional(),
  efforts: z.array(EffortLevelSchema).optional(),
  effortsMode: z.enum(['auto', 'manual']).optional(),
  contextWindowTokens: z.number().int().nonnegative().optional(),
  summaryThresholdTokens: z.number().int().nonnegative().optional(),
  contextMode: ContextModeSchema.optional(),
  pricing: ModelPricingPerMillionSchema.optional(),
});
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export const CompactionDefaultsSchema = z.object({
  mode: z.enum(['auto', 'manual']).optional(),
  thresholdTokens: z.number().int().nonnegative().optional(),
});
export type CompactionDefaults = z.infer<typeof CompactionDefaultsSchema>;

export const ModelCompactionConfigSchema = z.object({
  defaults: CompactionDefaultsSchema.optional(),
});
export type ModelCompactionConfig = z.infer<typeof ModelCompactionConfigSchema>;

export const RouteFallbackSchema = z.object({
  profileId: z.string().min(1),
  effort: EffortLevelSchema.default('default'),
  order: z.number().int().nonnegative().optional(),
});
export type RouteFallback = z.infer<typeof RouteFallbackSchema>;

export const ModelRouteSchema = z.object({
  profileId: z.string().min(1),
  effort: EffortLevelSchema.default('default'),
  fallbacks: z.array(RouteFallbackSchema).max(12).default([]),
});
export type ModelRoute = z.infer<typeof ModelRouteSchema>;

export const ScenarioRouteSchema = z.object({
  profileId: z.string().min(1),
  effort: EffortLevelSchema.default('default'),
});
export type ScenarioRoute = z.infer<typeof ScenarioRouteSchema>;

export const AdaptiveRoutingSchema = z.object({
  enabled: z.boolean(),
  classifierModel: z.string().min(1),
  classifierProviderId: z.string().min(1).optional(),
  tiers: z
    .partialRecord(
      AdaptiveTierSchema,
      z.object({
        profileId: z.string().min(1),
        effort: EffortLevelSchema.default('auto'),
      }),
    )
    .nullable(),
});
export type AdaptiveRouting = z.infer<typeof AdaptiveRoutingSchema>;

export const ModelRoutingConfigSchema = z.object({
  version: z.literal(1),
  providers: z.array(ModelProviderSchema),
  profiles: z.array(ModelProfileSchema),
  defaultRoute: ModelRouteSchema.nullable(),
  botRoutes: z.record(z.string(), ModelRouteSchema).default({}),
  botVoiceRoutes: z.record(z.string(), ScenarioRouteSchema).optional(),
  botReviewRoutes: z.record(z.string(), ScenarioRouteSchema).optional(),
  scenarioRoutes: z.partialRecord(ScenarioKeySchema, ScenarioRouteSchema).default({}),
  adaptiveRouting: AdaptiveRoutingSchema.optional(),
  compaction: ModelCompactionConfigSchema.optional(),
  migrateLegacyRouting: z.boolean().optional(),
});
export type ModelRoutingConfig = z.infer<typeof ModelRoutingConfigSchema>;

export const ModelReloadStatusSchema = z.object({
  revision: z.string(),
  status: z.enum(['applied', 'pending', 'failed']),
  error: z.string().nullable(),
  updatedAt: z.string(),
});
export type ModelReloadStatus = z.infer<typeof ModelReloadStatusSchema>;

export const LocalModelResponseSchema = z.object({
  ok: z.boolean(),
  config: ModelRoutingConfigSchema,
  configured: z.boolean(),
  needsModel: z.boolean(),
  routingMigrated: z.boolean().optional(),
  reload: ModelReloadStatusSchema,
  canConfigureModel: z.boolean(),
});
export type LocalModelResponse = z.infer<typeof LocalModelResponseSchema>;

export const ModelCatalogEntrySchema = z.object({
  id: z.string().min(1),
  efforts: z.array(EffortLevelSchema),
  source: z.enum(['provider', 'reference']).or(z.string()),
  contextWindowTokens: z.number().int().nonnegative().optional(),
  summaryThresholdTokens: z.number().int().nonnegative().optional(),
});

export const ModelCatalogResponseSchema = z.object({
  ok: z.boolean(),
  models: z.array(ModelCatalogEntrySchema),
});
export type ModelCatalogResponse = z.infer<typeof ModelCatalogResponseSchema>;

export const ModelTestResponseSchema = z.object({
  ok: z.boolean(),
  profileId: z.string(),
  model: z.string(),
  reply: z.string(),
  latencyMs: z.number().nonnegative(),
  message: z.string().optional(),
});
export type ModelTestResponse = z.infer<typeof ModelTestResponseSchema>;

export const ModelSummaryProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  providerId: z.string().min(1),
  providerName: z.string().min(1),
  model: z.string().min(1),
  authType: ModelProviderAuthTypeSchema.default('api-key'),
  accountLabel: z.string().optional(),
  oauthStatus: ModelOAuthStatusSchema.optional(),
  oauthExpiresAtMs: z.number().optional(),
  efforts: z.array(EffortLevelSchema).optional(),
  contextWindowTokens: z.number().int().nonnegative().optional(),
  summaryThresholdTokens: z.number().int().nonnegative().optional(),
});
export type ModelSummaryProfile = z.infer<typeof ModelSummaryProfileSchema>;

export const ModelSummaryResponseSchema = z.object({
  ok: z.boolean(),
  revision: z.string(),
  defaultRoute: ModelRouteSchema.nullable(),
  botRoutes: z.record(z.string(), ModelRouteSchema).default({}),
  voiceCallRoute: ScenarioRouteSchema.nullable().optional(),
  botVoiceRoutes: z.record(z.string(), ScenarioRouteSchema).optional(),
  botReviewRoutes: z.record(z.string(), ScenarioRouteSchema).optional(),
  profiles: z.array(ModelSummaryProfileSchema),
  canEditDefaultRoute: z.boolean(),
});
export type ModelSummaryResponse = z.infer<typeof ModelSummaryResponseSchema>;

export const SetBotModelRouteSchema = z.object({
  profileId: z.string().min(1).nullable(),
  effort: EffortLevelSchema.optional(),
  fallbacks: z.array(RouteFallbackSchema).optional(),
});
export type SetBotModelRoute = z.infer<typeof SetBotModelRouteSchema>;

export const SetBotModelRouteResponseSchema = z.object({
  ok: z.boolean(),
  agentId: z.string().min(1),
  applied: z.enum(['immediate', 'next_turn']),
  wasBusy: z.boolean(),
  route: ModelRouteSchema.nullable(),
  revision: z.string(),
});
export type SetBotModelRouteResponse = z.infer<typeof SetBotModelRouteResponseSchema>;

export const SetBotVoiceModelRouteSchema = z.object({
  profileId: z.string().min(1).nullable(),
  effort: EffortLevelSchema.optional(),
});
export type SetBotVoiceModelRoute = z.infer<typeof SetBotVoiceModelRouteSchema>;

export const SetBotVoiceModelRouteResponseSchema = z.object({
  ok: z.boolean(),
  agentId: z.string().min(1),
  route: ScenarioRouteSchema.nullable(),
  revision: z.string(),
});
export type SetBotVoiceModelRouteResponse = z.infer<typeof SetBotVoiceModelRouteResponseSchema>;

export const SetVoiceCallModelRouteSchema = z.object({
  profileId: z.string().min(1).nullable(),
  effort: EffortLevelSchema.optional(),
});
export type SetVoiceCallModelRoute = z.infer<typeof SetVoiceCallModelRouteSchema>;

export const SetVoiceCallModelRouteResponseSchema = z.object({
  ok: z.boolean(),
  voiceCallRoute: ScenarioRouteSchema.nullable(),
  revision: z.string(),
});
export type SetVoiceCallModelRouteResponse = z.infer<typeof SetVoiceCallModelRouteResponseSchema>;

export const SetDefaultModelRouteSchema = z.object({
  profileId: z.string().min(1).nullable(),
  effort: EffortLevelSchema.optional(),
});
export type SetDefaultModelRoute = z.infer<typeof SetDefaultModelRouteSchema>;

export const SetDefaultModelRouteResponseSchema = z.object({
  ok: z.boolean(),
  defaultRoute: ModelRouteSchema.nullable(),
  revision: z.string(),
});
export type SetDefaultModelRouteResponse = z.infer<typeof SetDefaultModelRouteResponseSchema>;

export const OAuthProviderCatalogItemSchema = z.object({
  oauthProviderId: z.string().min(1),
  displayName: z.string().min(1),
  flowType: z.enum(['pkce', 'device', 'custom']).or(z.string().min(1)),
  apiFormat: ApiFormatSchema,
  defaultBaseUrl: z.string().optional(),
  suggestedModels: z.array(z.string().min(1)).default([]),
  supportsManualPaste: z.boolean().default(true),
  supportsCustomEndpoints: z.boolean().default(false),
  supportsClientSecret: z.boolean().default(false),
  defaultScopes: z.array(z.string()).default([]),
});
export type OAuthProviderCatalogItem = z.infer<typeof OAuthProviderCatalogItemSchema>;

export const OAuthAccountSummarySchema = z
  .object({
    id: z.string().min(1),
    providerId: z.string().min(1),
    oauthProviderId: z.string().min(1),
    accountLabel: z.string(),
    authMode: z.enum(['pkce', 'device', 'token']),
    clientId: z.string().nullable().optional(),
    scopes: z.array(z.string()).default([]),
    status: z.enum(['connected', 'expiring', 'expired', 'error']).default('connected'),
    expiresAtMs: z.number().nullable().optional(),
    lastError: z.string().nullable().optional(),
    planType: z.string().nullable().optional(),
    isActive: z.boolean().optional(),
    chatgptAccountId: z.string().nullable().optional(),
    policy: z.record(z.string(), z.unknown()).optional(),
    createdAtMs: z.number(),
    updatedAtMs: z.number(),
  })
  .strict();
export type OAuthAccountSummary = z.infer<typeof OAuthAccountSummarySchema>;

export const ModelModalitySchema = z.enum([
  'chat',
  'image',
  'stt',
  'tts',
  'realtime',
  'embedding',
  'video',
  'decision',
]);
export type ModelModality = z.infer<typeof ModelModalitySchema>;

export const SyncedModelEntrySchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  modality: ModelModalitySchema,
  contextWindowTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  efforts: z.array(z.string()).optional(),
  inputModalities: z.array(z.string()).optional(),
  outputModalities: z.array(z.string()).optional(),
  supportedVoices: z.array(z.string()).optional(),
  isFree: z.boolean().optional(),
  vendor: z.string().optional(),
  pricing: z
    .object({
      prompt: z.string().optional(),
      completion: z.string().optional(),
      request: z.string().optional(),
      imageOutput: z.string().optional(),
    })
    .optional(),
  costPerMillion: ModelPricingPerMillionSchema.optional(),
  videoMeta: z
    .object({
      resolutions: z.array(z.string()).optional(),
      aspectRatios: z.array(z.string()).optional(),
      durations: z.array(z.number()).optional(),
      generateAudio: z.boolean().optional(),
    })
    .optional(),
  family: z.string().optional(),
  source: z.enum(['live', 'builtin', 'manual', 'fallback']).optional(),
  hidden: z.boolean().optional(),
});
export type SyncedModelEntry = z.infer<typeof SyncedModelEntrySchema>;

export const OAuthQuotaWindowSchema = z.object({
  name: z.string(),
  labelZh: z.string().optional(),
  usedPercent: z.number(),
  remainingPercent: z.number(),
  resetsAtMs: z.number().nullable().optional(),
  startsAtMs: z.number().nullable().optional(),
  spanSec: z.number().nullable().optional(),
  paceDelta: z.number().nullable().optional(),
  elapsedPercent: z.number().nullable().optional(),
  forecast: z.enum(['insufficient', 'on_track', 'will_exhaust']).optional(),
  unlimited: z.boolean().optional(),
  display: z.string().optional(),
});
export type OAuthQuotaWindow = z.infer<typeof OAuthQuotaWindowSchema>;

export const OAuthQuotaHistoryPointSchema = z.object({
  atMs: z.number(),
  usedPercent: z.number(),
  remainingPercent: z.number(),
});
export type OAuthQuotaHistoryPoint = z.infer<typeof OAuthQuotaHistoryPointSchema>;

export const OAuthQuotaCardSchema = z.object({
  accountId: z.string().min(1),
  providerId: z.string().min(1),
  oauthProviderId: z.string().min(1),
  providerName: z.string(),
  accountLabel: z.string(),
  planType: z.string().nullable().optional(),
  status: z.enum(['connected', 'expiring', 'expired', 'error']),
  isActive: z.boolean(),
  creditsBalance: z.number().nullable().optional(),
  creditsUnlimited: z.boolean().optional(),
  creditsLabel: z.string().nullable().optional(),
  windows: z.array(OAuthQuotaWindowSchema),
  history: z.array(OAuthQuotaHistoryPointSchema),
  policy: z.record(z.string(), z.unknown()),
  fetchedAtMs: z.number(),
  error: z.string().nullable().optional(),
});
export type OAuthQuotaCard = z.infer<typeof OAuthQuotaCardSchema>;

// Usage Report
export const UsageRangeIdSchema = z.enum(['today', '7d', '30d', 'all', 'custom']);
export type UsageRangeId = z.infer<typeof UsageRangeIdSchema>;

export const UsageDimensionSchema = z.enum([
  'model',
  'provider',
  'profile',
  'kind',
  'agent',
  'user',
]);
export type UsageDimension = z.infer<typeof UsageDimensionSchema>;

export const UsageTotalsSchema = z.object({
  requests: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cached: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  reasoning: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  statusRecorded: z.number().int().nonnegative(),
  durationRecorded: z.number().int().nonnegative(),
  ttftRecorded: z.number().int().nonnegative(),
  avgDurationMs: z.number().nullable(),
  p50DurationMs: z.number().nullable(),
  p95DurationMs: z.number().nullable(),
  avgTtftMs: z.number().nullable(),
  p50TtftMs: z.number().nullable(),
  outputTokensPerSec: z.number().nullable(),
  totalTokensPerSec: z.number().nullable(),
  failureRate: z.number().nullable(),
  cacheHitRate: z.number().nullable(),
  cost: z.number().nullable(),
  costRecorded: z.number().int().nonnegative(),
});
export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

export const UsageBucketSchema = z.object({
  start: z.string(),
  requests: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cached: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  reasoning: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  avgDurationMs: z.number().nullable(),
  p50DurationMs: z.number().nullable(),
  p95DurationMs: z.number().nullable(),
  avgTtftMs: z.number().nullable(),
  p50TtftMs: z.number().nullable(),
  outputTokensPerSec: z.number().nullable(),
  totalTokensPerSec: z.number().nullable(),
  cacheHitRate: z.number().nullable(),
  cost: z.number().nullable(),
  models: z.array(z.object({ model: z.string(), total: z.number().int().nonnegative() })),
});
export type UsageBucket = z.infer<typeof UsageBucketSchema>;

export const UsageBreakdownItemSchema = UsageTotalsSchema.extend({
  key: z.string(),
  label: z.string().nullable(),
  share: z.number(),
});
export type UsageBreakdownItem = z.infer<typeof UsageBreakdownItemSchema>;

export const UsageFilterOptionSchema = z.object({
  key: z.string(),
  label: z.string().nullable(),
  requests: z.number().int().nonnegative(),
});

export const UsageRequestItemSchema = z.object({
  id: z.string(),
  at: z.string(),
  kind: z.string().nullable(),
  role: z.string().nullable().optional(),
  subagentId: z.string().nullable().optional(),
  model: z.string().nullable(),
  agentId: z.string().nullable(),
  agent: z.string().nullable(),
  userId: z.string().nullable(),
  user: z.string().nullable(),
  profileId: z.string().nullable(),
  profile: z.string().nullable(),
  providerId: z.string().nullable(),
  provider: z.string().nullable(),
  effort: z.string().nullable(),
  input: z.number().int().nonnegative(),
  cached: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  reasoning: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  durationMs: z.number().nullable(),
  ttftMs: z.number().nullable(),
  generationMs: z.number().nullable(),
  cacheHitRate: z.number().nullable(),
  outputTokensPerSec: z.number().nullable(),
  totalTokensPerSec: z.number().nullable(),
  status: z.string().nullable(),
  error: z.string().nullable(),
  cost: z.number().nullable(),
  requestId: z.string().nullable(),
});
export type UsageRequestItem = z.infer<typeof UsageRequestItemSchema>;

export const UsageRoleBreakdownItemSchema = UsageTotalsSchema.extend({
  role: z.string(),
  labelZh: z.string(),
  labelEn: z.string(),
  share: z.number(),
});
export type UsageRoleBreakdownItem = z.infer<typeof UsageRoleBreakdownItemSchema>;

export const UsageReportResponseSchema = z.object({
  version: z.literal(2),
  timeZone: z.string(),
  generatedAt: z.string(),
  today: z.string(),
  range: z.object({
    id: UsageRangeIdSchema,
    from: z.string(),
    to: z.string(),
    days: z.number().int().positive(),
    unit: z.enum(['hour', 'day', 'month']),
  }),
  previous: z.object({ from: z.string(), to: z.string() }).nullable(),
  filters: z.record(z.string(), z.string()),
  priced: z.boolean(),
  currency: z.string().nullable(),
  totals: UsageTotalsSchema,
  previousTotals: UsageTotalsSchema.nullable(),
  changes: z.record(z.string(), z.number().nullable()).nullable(),
  series: z.array(z.string()),
  buckets: z.array(UsageBucketSchema),
  dimensions: z.record(UsageDimensionSchema, z.array(UsageBreakdownItemSchema)),
  roleBreakdown: z.array(UsageRoleBreakdownItemSchema).optional(),
  options: z.record(z.string(), z.array(UsageFilterOptionSchema)),
  recorded: z.object({
    rows: z.number().int().nonnegative(),
    agent: z.number().int().nonnegative(),
    duration: z.number().int().nonnegative(),
    status: z.number().int().nonnegative(),
    profile: z.number().int().nonnegative(),
  }),
  requests: z.object({
    total: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    items: z.array(UsageRequestItemSchema),
  }),
});
export type UsageReportResponse = z.infer<typeof UsageReportResponseSchema>;

export const UsageSummaryResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  period: z.string(),
  timeZone: z.string(),
});
export type UsageSummaryResponse = z.infer<typeof UsageSummaryResponseSchema>;
