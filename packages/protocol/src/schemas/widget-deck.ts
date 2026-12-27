import { z } from 'zod';

export const WidgetDeckContextSchema = z.enum(['default', 'audio', 'work_focus']);
export type WidgetDeckContext = z.infer<typeof WidgetDeckContextSchema>;

export const WidgetDeckTimeBucketSchema = z.enum(['morning', 'workday', 'evening', 'night']);
export type WidgetDeckTimeBucket = z.infer<typeof WidgetDeckTimeBucketSchema>;

export const WidgetDeckTierSchema = z.enum(['attention', 'running', 'unread', 'scene', 'frequent']);
export type WidgetDeckTier = z.infer<typeof WidgetDeckTierSchema>;

export const WidgetDeckStatusKindSchema = z.enum(['pending', 'running', 'unread', 'idle']);
export type WidgetDeckStatusKind = z.infer<typeof WidgetDeckStatusKindSchema>;

export const WidgetDeckReasonCodeSchema = z.enum([
  'pending_approval',
  'pending_question',
  'box_handoff',
  'running',
  'unread',
  'routine_soon',
  'audio_voice',
  'desktop_work',
  'time_habit',
  'persona_slot',
  'pinned',
  'recent',
]);
export type WidgetDeckReasonCode = z.infer<typeof WidgetDeckReasonCodeSchema>;

export const WidgetDeckProgressSchema = z.object({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  currentStep: z.string().nullable().optional(),
  kind: z.enum(['needs_you', 'goal', 'plan', 'workers', 'live_step', 'tasks', 'idle']).optional(),
  lane: z.enum(['main', 'worker', 'hybrid']).optional(),
  runningWorkers: z.number().int().nonnegative().optional(),
  runningJobs: z.number().int().nonnegative().optional(),
  workerModel: z.string().optional(),
  startedAtMs: z.number().nonnegative().optional(),
  planStatus: z.string().optional(),
  goalRound: z.number().int().nonnegative().optional(),
  goalMaxRounds: z.number().int().nonnegative().optional(),
});
export type WidgetDeckProgress = z.infer<typeof WidgetDeckProgressSchema>;

export const WidgetDeckItemSchema = z.object({
  agentId: z.string().min(1),
  name: z.string(),
  title: z.string().default(''),
  isGroup: z.boolean().default(false),
  avatarShape: z.string().default('blob'),
  avatarColor: z.string().default('blue'),
  avatarUrl: z.string().nullable().default(null),
  tier: WidgetDeckTierSchema,
  statusKind: WidgetDeckStatusKindSchema,
  reasonCode: WidgetDeckReasonCodeSchema,
  reasonLabelZh: z.string(),
  reasonLabelEn: z.string(),
  preview: z.string(),
  score: z.number(),
  relevanceScore: z.number().min(0).max(100),
  progress: WidgetDeckProgressSchema.nullable().default(null),
  unreadCount: z.number().int().nonnegative().default(0),
  lastActivityAtMs: z.number().nonnegative().default(0),
  voiceEnabled: z.boolean().default(true),
  deepLink: z.string(),
  voiceDeepLink: z.string().nullable().default(null),
});
export type WidgetDeckItem = z.infer<typeof WidgetDeckItemSchema>;

export const WidgetDeckCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  attention: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
});
export type WidgetDeckCounts = z.infer<typeof WidgetDeckCountsSchema>;

export const WidgetDeckResponseSchema = z.object({
  ok: z.literal(true),
  v: z.literal(1),
  generatedAtMs: z.number(),
  suggestedRefreshSec: z.number().int().positive(),
  context: WidgetDeckContextSchema,
  timeBucket: WidgetDeckTimeBucketSchema,
  desktopActive: z.boolean(),
  counts: WidgetDeckCountsSchema,
  hero: WidgetDeckItemSchema.nullable(),
  quickJump: z.array(WidgetDeckItemSchema),
  items: z.array(WidgetDeckItemSchema),
});
export type WidgetDeckResponse = z.infer<typeof WidgetDeckResponseSchema>;
