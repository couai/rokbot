import { z } from 'zod';

export const SkillRevisionSchema = z
  .object({
    id: z.string().min(1),
    skillId: z.string().min(1),
    version: z.number().int().positive(),
    content: z.string(),
    summary: z.string().optional(),
    authorId: z.string().optional(),
    createdAtMs: z.number(),
    published: z.boolean().default(false),
  })
  .passthrough();
export type SkillRevision = z.infer<typeof SkillRevisionSchema>;

export const AutomationJobSchema = z
  .object({
    id: z.string().min(1),
    automationId: z.string().min(1),
    agentId: z.string().min(1),
    trigger: z.enum(['cron', 'interval', 'webhook', 'manual']).or(z.string()),
    status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
    startedAtMs: z.number(),
    finishedAtMs: z.number().nullable().optional(),
    durationMs: z.number().nonnegative().nullable().optional(),
    error: z.string().nullable().optional(),
    outputPreview: z.string().optional(),
  })
  .passthrough();
export type AutomationJob = z.infer<typeof AutomationJobSchema>;

export const WebhookDeliveryLogSchema = z
  .object({
    id: z.string().min(1),
    automationId: z.string().min(1),
    requestId: z.string().optional(),
    statusCode: z.number().int().nonnegative(),
    ok: z.boolean(),
    sourceIp: z.string().optional(),
    signatureValid: z.boolean().optional(),
    receivedAtMs: z.number(),
    latencyMs: z.number().nonnegative().optional(),
    error: z.string().nullable().optional(),
  })
  .passthrough();
export type WebhookDeliveryLog = z.infer<typeof WebhookDeliveryLogSchema>;

export const ProactiveModeSchema = z.enum([
  'inherit',
  'off',
  'task_only',
  'full',
  'silent',
  'digest',
  'active',
]);
export type ProactiveMode = z.infer<typeof ProactiveModeSchema>;

export const ProactiveBotConfigSchema = z
  .object({
    agentId: z.string().min(1),
    enabled: z.boolean().default(false),
    mode: ProactiveModeSchema.default('inherit'),
    styleOverride: z.enum(['auto', 'executive', 'companion', 'coach', 'researcher', 'concise']).default('auto').optional(),
    proactiveCallMode: z.enum(['inherit', 'on', 'off']).default('inherit').optional(),
    cooldownMinutes: z.number().int().nonnegative().default(60),
    quietHoursStart: z.string().optional(),
    quietHoursEnd: z.string().optional(),
    quietHours: z
      .object({
        mode: z.enum(['inherit', 'custom', 'off']).optional(),
        enabled: z.boolean().optional(),
        start: z.string().optional(),
        end: z.string().optional(),
      })
      .passthrough()
      .optional(),
    timeZone: z.string().optional(),
    customHint: z.string().optional(),
    topics: z.array(z.string()).default([]),
    maxDailyMessages: z.number().int().nonnegative().default(5),
    updatedAtMs: z.number().optional(),
  })
  .passthrough();
export type ProactiveBotConfig = z.infer<typeof ProactiveBotConfigSchema>;

export const TaskStatusSchema = z.enum(['queued', 'in_progress', 'for_review', 'done', 'canceled']);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const AgentTaskItemSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  agentId: z.string().min(1).optional(),
  title: z.string(),
  status: TaskStatusSchema,
  notes: z.string().default(''),
  done: z.boolean(),
  read: z.boolean(),
  pinned: z.boolean(),
  updatedAtMs: z.number(),
}).passthrough();
export type AgentTaskItem = z.infer<typeof AgentTaskItemSchema>;

export const TaskWorkerSummarySchema = z.object({
  kind: z.string(),
  workId: z.string(),
  title: z.string(),
  status: z.string(),
  elapsedMs: z.number().nonnegative(),
  toolCallCount: z.number().int().nonnegative(),
  lastActivity: z.string(),
  stalled: z.boolean(),
}).passthrough();
export type TaskWorkerSummary = z.infer<typeof TaskWorkerSummarySchema>;

export const TaskActivityItemSchema = z.object({
  kind: z.string(),
  label: z.string(),
  atMs: z.number(),
}).passthrough();
export type TaskActivityItem = z.infer<typeof TaskActivityItemSchema>;

export const ActiveProgressKindSchema = z.enum([
  'needs_you',
  'goal',
  'plan',
  'workers',
  'live_step',
  'tasks',
  'idle',
]);
export type ActiveProgressKind = z.infer<typeof ActiveProgressKindSchema>;

export const ActiveProgressLaneSchema = z.enum(['main', 'worker', 'hybrid']);
export type ActiveProgressLane = z.infer<typeof ActiveProgressLaneSchema>;

export const ActiveProgressLiveStepSchema = z
  .object({
    stepIndex: z.number().int().nonnegative(),
    toolName: z.string().optional(),
    detail: z.string().optional(),
    startedAtMs: z.number().nonnegative(),
  })
  .passthrough();
export type ActiveProgressLiveStep = z.infer<typeof ActiveProgressLiveStepSchema>;

export const ActiveProgressWorkerPreviewSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    activity: z.string().optional(),
    model: z.string().optional(),
    steps: z.number().int().nonnegative().optional(),
    startedAtMs: z.number().nonnegative().optional(),
    kind: z.enum(['subagent', 'job', 'acp']).optional(),
    acpProfileId: z.string().optional(),
    acpMode: z.string().optional(),
    acpPlan: z
      .array(
        z.object({
          content: z.string(),
          status: z.string().optional(),
          priority: z.string().optional(),
        }),
      )
      .optional(),
    acpRecentTools: z
      .array(
        z.object({
          title: z.string(),
          kind: z.string().optional(),
          status: z.string().optional(),
        }),
      )
      .optional(),
  })
  .passthrough();
export type ActiveProgressWorkerPreview = z.infer<typeof ActiveProgressWorkerPreviewSchema>;

export const ActiveProgressSummarySchema = z.object({
  title: z.string().optional(),
  summary: z.string(),
  currentStep: z.string().optional(),
  phase: z.enum(['idle', 'waiting', 'working', 'blocked']),
  kind: ActiveProgressKindSchema.optional(),
  lane: ActiveProgressLaneSchema.optional(),
  workerModel: z.string().optional(),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  runningWorkers: z.number().int().nonnegative(),
  runningJobs: z.number().int().nonnegative().optional(),
  pendingApprovals: z.number().int().nonnegative().optional(),
  planStatus: z.string().optional(),
  planTitle: z.string().optional(),
  goalStatus: z.string().optional(),
  goalObjective: z.string().optional(),
  goalRound: z.number().int().nonnegative().optional(),
  goalMaxRounds: z.number().int().nonnegative().optional(),
  touchedFilesCount: z.number().int().nonnegative().optional(),
  lastVerificationPassed: z.boolean().nullable().optional(),
  liveStep: ActiveProgressLiveStepSchema.optional(),
  workersPreview: z.array(ActiveProgressWorkerPreviewSchema).optional(),
}).passthrough();
export type ActiveProgressSummary = z.infer<typeof ActiveProgressSummarySchema>;

export const TaskProgressOverviewItemSchema = z.object({
  agentId: z.string().min(1),
  name: z.string(),
  isRunning: z.boolean(),
  isGroup: z.boolean(),
  openTaskCount: z.number().int().nonnegative(),
  blockedTaskCount: z.number().int().nonnegative(),
  runningWorkerCount: z.number().int().nonnegative(),
  activeProgress: ActiveProgressSummarySchema.nullable(),
}).passthrough();
export type TaskProgressOverviewItem = z.infer<typeof TaskProgressOverviewItemSchema>;

export const TaskProgressOverviewResponseSchema = z.object({
  ok: z.boolean(),
  items: z.array(TaskProgressOverviewItemSchema),
}).passthrough();
export type TaskProgressOverviewResponse = z.infer<typeof TaskProgressOverviewResponseSchema>;

export const AgentProgressSnapshotSchema = z.object({
  agentId: z.string().min(1),
  name: z.string(),
  isRunning: z.boolean(),
  activeProgress: ActiveProgressSummarySchema.nullable(),
  tasks: z.array(AgentTaskItemSchema),
  workers: z.array(TaskWorkerSummarySchema),
  activity: z.array(TaskActivityItemSchema),
}).passthrough();
export type AgentProgressSnapshot = z.infer<typeof AgentProgressSnapshotSchema>;

export const AgentProgressSnapshotResponseSchema = z.object({
  ok: z.boolean(),
  snapshot: AgentProgressSnapshotSchema,
}).passthrough();
export type AgentProgressSnapshotResponse = z.infer<typeof AgentProgressSnapshotResponseSchema>;

export const TaskMutateRequestSchema = z.object({
  op: z.enum(['create', 'update', 'delete', 'mark_done', 'mark_read', 'clear_done']),
  id: z.string().max(256).optional(),
  key: z.string().max(256).optional(),
  title: z.string().max(1000).optional(),
  status: TaskStatusSchema.optional(),
  notes: z.string().max(16 * 1024).optional(),
  done: z.boolean().optional(),
  read: z.boolean().optional(),
  pinned: z.boolean().optional(),
}).passthrough();
export type TaskMutateRequest = z.infer<typeof TaskMutateRequestSchema>;

export const ProactiveSettingsBundleSchema = z.object({
  ok: z.boolean().optional(),
  settings: z.object({
    defaults: z.record(z.string(), z.unknown()),
    bots: z.record(z.string(), z.record(z.string(), z.unknown())),
  }).passthrough(),
  bots: z.array(z.record(z.string(), z.unknown())),
}).passthrough();
export type ProactiveSettingsBundle = z.infer<typeof ProactiveSettingsBundleSchema>;

export const ProactiveHistoryItemSchema = z.object({
  agentId: z.string().min(1),
  botName: z.string().optional(),
  trigger: z.string(),
  archetype: z.string().optional(),
  decision: z.enum(['sent', 'silent', 'superseded']).or(z.string()),
  preview: z.string().optional(),
  manualTest: z.boolean().optional(),
  atMs: z.number(),
}).passthrough();
export type ProactiveHistoryItem = z.infer<typeof ProactiveHistoryItemSchema>;

export const ProactiveHistoryResponseSchema = z.object({
  ok: z.boolean(),
  items: z.array(ProactiveHistoryItemSchema),
}).passthrough();
export type ProactiveHistoryResponse = z.infer<typeof ProactiveHistoryResponseSchema>;

export const TrayItemSchema = z.object({
  id: z.string().min(1),
  category: z.enum(['automation_failure', 'connector_error', 'update', 'system', 'approval']).or(z.string()),
  severity: z.enum(['info', 'warning', 'error']).default('warning'),
  title: z.string(),
  body: z.string().default(''),
  agentId: z.string().nullable().optional(),
  resourceId: z.string().nullable().optional(),
  actionLabel: z.string().nullable().optional(),
  deepLink: z.string().nullable().optional(),
  dismissed: z.boolean().default(false),
  createdAtMs: z.number(),
}).passthrough();
export type TrayItem = z.infer<typeof TrayItemSchema>;

export const TraysListResponseSchema = z.object({
  ok: z.boolean().default(true),
  trays: z.array(TrayItemSchema),
}).passthrough();
export type TraysListResponse = z.infer<typeof TraysListResponseSchema>;

export const MainAgentResponseSchema = z.object({
  ok: z.boolean().default(true),
  mainAgentId: z.string().nullable(),
}).passthrough();
export type MainAgentResponse = z.infer<typeof MainAgentResponseSchema>;

export const ThreadSummarySchema = z.object({
  rootEntryId: z.string().min(1),
  agentId: z.string().min(1),
  agentName: z.string().optional(),
  rootPreview: z.string().default(''),
  replyCount: z.number().int().nonnegative().default(0),
  unreadCount: z.number().int().nonnegative().default(0),
  lastReplyAtMs: z.number(),
}).passthrough();
export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;

export const ThreadsListResponseSchema = z.object({
  ok: z.boolean().default(true),
  threads: z.array(ThreadSummarySchema),
}).passthrough();
export type ThreadsListResponse = z.infer<typeof ThreadsListResponseSchema>;
