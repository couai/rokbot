import { z } from 'zod';
import { NotificationSoundSchema } from './common.js';

export const BOT_AVATAR_STYLE_IDS = ['orb', 'chassis', 'antenna', 'visor', 'pixel', 'official'] as const;
const BotAvatarStyleEnum = z.enum(BOT_AVATAR_STYLE_IDS);
export const BotAvatarStyleSchema = BotAvatarStyleEnum.default('orb');
export type BotAvatarStyle = z.infer<typeof BotAvatarStyleEnum>;

export const PendingActionKindSchema = z.enum(['question', 'approval']);
export type PendingActionKind = z.infer<typeof PendingActionKindSchema>;

export const PendingActionSchema = z.object({
  kind: PendingActionKindSchema,
  since: z.number(),
  entryId: z.string().nullable(),
});
export type PendingAction = z.infer<typeof PendingActionSchema>;

export const AttachmentKindCountSchema = z.object({
  kind: z.string(),
  count: z.number().int().nonnegative(),
});

export const LastEntrySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    text: z.string(),
  }),
  z.object({
    kind: z.literal('attachment'),
    count: z.number().int().nonnegative(),
    kinds: z.array(AttachmentKindCountSchema),
  }),
]);
export type LastEntry = z.infer<typeof LastEntrySchema>;

export const AgentAuthorSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  kind: z.string().optional(),
});
export type AgentAuthor = z.infer<typeof AgentAuthorSchema>;

export const PushMessageContentSchema = z.object({
  v: z.literal(1),
  predecessorMessageId: z.string(),
  message: z.object({
    kind: z.literal('send-message'),
    id: z.string(),
    message: z.record(z.string(), z.unknown()),
    author: AgentAuthorSchema.optional(),
    replyTo: z.string().optional(),
    batchId: z.string().optional(),
    timestampMs: z.number().optional(),
  }),
});
export type PushMessageContent = z.infer<typeof PushMessageContentSchema>;

const nullToUndef = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === null ? undefined : v), schema.optional());

const nullToDefault = <T extends z.ZodTypeAny>(schema: T, fallback: z.output<T>) =>
  z.preprocess((v) => (v === null || v === undefined ? fallback : v), schema);

function parseTimestampValue(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v;
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return undefined;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

const tolerantTimestampOpt = () =>
  z.preprocess((v) => parseTimestampValue(v), z.number().optional());

const tolerantTimestampNull = () =>
  z.preprocess((v) => (v === null || v === undefined ? null : (parseTimestampValue(v) ?? null)), z.number().nullable().optional());

const tolerantTimestampDefault = (fallback: number) =>
  z.preprocess((v) => parseTimestampValue(v) ?? fallback, z.number());

const tolerantBool = (fallback: boolean) =>
  z.preprocess((v) => (typeof v === 'boolean' ? v : fallback), z.boolean());

const tolerantNonNegInt = (fallback: number) =>
  z.preprocess((v) => {
    if (typeof v === 'number' && Number.isFinite(v)) {
      return Math.max(0, Math.floor(v));
    }
    return fallback;
  }, z.number().int().nonnegative());

const tolerantNullableString = () =>
  z.preprocess((v) => (typeof v === 'string' ? v : null), z.string().nullable());

const tolerantPendingAction = z.preprocess((v) => {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object') return null;
  const rec = v as Record<string, unknown>;
  if (typeof rec.kind !== 'string') return null;
  const kind = rec.kind.toLowerCase().includes('approval') ? 'approval' : 'question';
  const since = parseTimestampValue(rec.since) ?? 0;
  const entryId = typeof rec.entryId === 'string' ? rec.entryId : null;
  return { kind, since, entryId };
}, PendingActionSchema.nullable().optional());

const tolerantPushMessageContent = z.preprocess((v) => {
  if (v === null || v === undefined) return null;
  const res = PushMessageContentSchema.safeParse(v);
  return res.success ? res.data : null;
}, PushMessageContentSchema.nullable().optional());

export const AgentSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  title: nullToDefault(z.string(), ''),
  description: nullToDefault(z.string(), ''),
  role: nullToDefault(z.string(), 'assistant'),
  avatarDataUrl: tolerantNullableString().optional(),
  avatarUrl: tolerantNullableString().optional(),
  avatarVersion: z.preprocess(
    (v) => (typeof v === 'number' || typeof v === 'string' ? v : null),
    z.union([z.number(), z.string()]).nullable().optional(),
  ),
  avatarShape: nullToUndef(z.string()),
  avatarColor: nullToUndef(z.string()),
  avatarStyle: nullToUndef(z.string()),
  createdAt: tolerantTimestampOpt(),
  updatedAt: tolerantTimestampOpt(),
  createdAtMs: tolerantTimestampDefault(0),
  updatedAtMs: tolerantTimestampDefault(0),
  isActive: tolerantBool(false).default(false),
  isRunning: tolerantBool(false).default(false),
  isComposingMessage: tolerantBool(false).default(false),
  lastEntry: z.preprocess((v) => {
    if (v === null || v === undefined) return null;
    const parsed = LastEntrySchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  }, LastEntrySchema.nullable()).default(null),
  lastMessageId: tolerantNullableString().default(null),
  lastMessagePreview: tolerantNullableString().default(null),
  lastMessagePreviewSource: tolerantNullableString().default(null),
  lastMessageAuthorId: tolerantNullableString().default(null),
  lastMessageAt: tolerantTimestampNull(),
  pushMessageContent: tolerantPushMessageContent,
  newestEntryId: tolerantNullableString().default(null),
  hasUnread: tolerantBool(false).default(false),
  unreadCount: tolerantNonNegInt(0).default(0),
  unreadThreadCount: z.preprocess(
    (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : undefined),
    z.number().int().nonnegative().optional(),
  ),
  snapshotEpoch: z.preprocess(
    (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : undefined),
    z.number().int().nonnegative().optional(),
  ),
  snapshotSeq: z.preprocess(
    (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : undefined),
    z.number().int().nonnegative().optional(),
  ),
  lastViewedAt: tolerantTimestampDefault(0),
  lastActivityAt: tolerantTimestampDefault(0),
  awaitingUserResponse: z.unknown().nullable().default(null),
  pendingAction: tolerantPendingAction,
  activeProgress: z.unknown().nullable().optional(),
  notificationsEnabled: tolerantBool(false).default(false),
  notifyOnUpdatesEnabled: tolerantBool(true).default(true),
  isHiddenFromSidebar: tolerantBool(false).default(false),
  origin: nullToDefault(z.string(), 'user'),
  isMain: z.preprocess((v) => (typeof v === 'boolean' ? v : undefined), z.boolean().optional()),
  isGroup: tolerantBool(false).default(false),
  memberIds: z.preprocess(
    (v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []),
    z.array(z.string()),
  ),
  ownerUserId: z.preprocess((v) => (typeof v === 'string' && v ? v : undefined), z.string().optional()),
  ownerUsername: z.preprocess((v) => (typeof v === 'string' && v ? v : undefined), z.string().optional()),
  ownerDisplayName: z.preprocess((v) => (typeof v === 'string' && v ? v : undefined), z.string().optional()),
}).passthrough();
export type AgentSummary = z.infer<typeof AgentSummarySchema>;

export function parseTolerantAgentSummary(raw: unknown): AgentSummary | null {
  const direct = AgentSummarySchema.safeParse(raw);
  if (direct.success) {
    return direct.data;
  }
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id : '';
  const name = typeof rec.name === 'string' ? rec.name : '';
  if (!id || !name) return null;
  const fallbackObj: Record<string, unknown> = {
    id,
    name,
    ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
    ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
    ...(typeof rec.role === 'string' ? { role: rec.role } : {}),
    ...(typeof rec.avatarDataUrl === 'string' ? { avatarDataUrl: rec.avatarDataUrl } : {}),
    ...(typeof rec.avatarUrl === 'string' ? { avatarUrl: rec.avatarUrl } : {}),
    ...(typeof rec.avatarVersion === 'string' || typeof rec.avatarVersion === 'number'
      ? { avatarVersion: rec.avatarVersion }
      : {}),
    ...(typeof rec.avatarShape === 'string' ? { avatarShape: rec.avatarShape } : {}),
    ...(typeof rec.avatarColor === 'string' ? { avatarColor: rec.avatarColor } : {}),
    ...(typeof rec.avatarStyle === 'string' ? { avatarStyle: rec.avatarStyle } : {}),
    ...(typeof rec.isActive === 'boolean' ? { isActive: rec.isActive } : {}),
    ...(typeof rec.isRunning === 'boolean' ? { isRunning: rec.isRunning } : {}),
    ...(typeof rec.isComposingMessage === 'boolean' ? { isComposingMessage: rec.isComposingMessage } : {}),
    ...(typeof rec.hasUnread === 'boolean' ? { hasUnread: rec.hasUnread } : {}),
    ...(typeof rec.unreadCount === 'number' ? { unreadCount: rec.unreadCount } : {}),
    ...(typeof rec.lastMessagePreview === 'string' ? { lastMessagePreview: rec.lastMessagePreview } : {}),
    ...(typeof rec.lastMessageId === 'string' ? { lastMessageId: rec.lastMessageId } : {}),
    ...(typeof rec.lastMessageAuthorId === 'string' ? { lastMessageAuthorId: rec.lastMessageAuthorId } : {}),
    ...(typeof rec.lastMessagePreviewSource === 'string' ? { lastMessagePreviewSource: rec.lastMessagePreviewSource } : {}),
    lastMessageAt: parseTimestampValue(rec.lastMessageAt) ?? null,
    lastViewedAt: parseTimestampValue(rec.lastViewedAt) ?? 0,
    lastActivityAt: parseTimestampValue(rec.lastActivityAt) ?? 0,
    lastEntry: rec.lastEntry,
    pendingAction: rec.pendingAction,
    awaitingUserResponse: rec.awaitingUserResponse ?? null,
    ...('activeProgress' in rec ? { activeProgress: rec.activeProgress ?? null } : {}),
    ...(typeof rec.isHiddenFromSidebar === 'boolean' ? { isHiddenFromSidebar: rec.isHiddenFromSidebar } : {}),
    ...(typeof rec.notificationsEnabled === 'boolean' ? { notificationsEnabled: rec.notificationsEnabled } : {}),
    ...(typeof rec.notifyOnUpdatesEnabled === 'boolean' ? { notifyOnUpdatesEnabled: rec.notifyOnUpdatesEnabled } : {}),
    ...(typeof rec.isGroup === 'boolean' ? { isGroup: rec.isGroup } : {}),
    ...(typeof rec.isMain === 'boolean' ? { isMain: rec.isMain } : {}),
    ...(typeof rec.ownerUserId === 'string' ? { ownerUserId: rec.ownerUserId } : {}),
    ...(typeof rec.ownerUsername === 'string' ? { ownerUsername: rec.ownerUsername } : {}),
    ...(typeof rec.ownerDisplayName === 'string' ? { ownerDisplayName: rec.ownerDisplayName } : {}),
    memberIds: rec.memberIds,
  };
  const recovered = AgentSummarySchema.safeParse(fallbackObj);
  return recovered.success ? recovered.data : null;
}

export const AutoReviewInstructionsSchema = z.object({
  isEnabled: z.boolean(),
  allowInstructions: z.array(z.string().max(2000)).max(200),
  blockInstructions: z.array(z.string().max(2000)).max(200),
});

export const LocalToolPermissionSchema = z.enum(['always', 'ask', 'never']);
export type LocalToolPermission = z.infer<typeof LocalToolPermissionSchema>;

export const SidebarSectionSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(32).optional(),
  title: z.string().min(1).max(32).optional(),
  agentIds: z.array(z.string().max(256)).max(1000),
  collapsed: z.boolean().optional(),
}).passthrough();
export type SidebarSection = z.infer<typeof SidebarSectionSchema>;

export const HostSettingsSchema = z.object({
  notifications: z
    .object({
      isEnabled: z.boolean(),
    })
    .optional(),
  selectedTeamId: z.number().int().positive().optional(),
  mcpCustomInstructionsAccountScope: z.string().max(256).optional(),
  mcpCustomInstructions: z.record(z.string().max(256), z.string().max(32 * 1024)).optional(),
  mcpCustomInstructionsByServerId: z.record(z.string().max(256), z.string().max(32 * 1024)).optional(),
  mcpDisabledToolsByServerId: z.record(z.string().max(256), z.array(z.string().max(256)).max(500)).optional(),
  mcpHeldAccountScopes: z.array(z.string().max(256)).max(500).optional(),
  mcpBoxServers: z.array(z.string().max(256)).max(500).optional(),
  userTimeZone: z.string().max(128).optional(),
  userTimeZoneOverride: z.union([z.boolean(), z.string().max(128)]).optional(),
  osLocale: z.string().max(32).optional(),
  agentDefaultModel: z.record(z.string(), z.unknown()).optional(),
  computerUseModel: z.record(z.string(), z.unknown()).optional(),
  autoReviewInstructions: AutoReviewInstructionsSchema.optional(),
  localToolPermission: LocalToolPermissionSchema.optional(),
  localToolPermissionByMachineId: z
    .record(z.string().min(1).max(128), LocalToolPermissionSchema)
    .refine((m) => Object.keys(m).length <= 500, 'localToolPermissionByMachineId must have at most 500 entries')
    .optional(),
  highRiskCommandApprovalEnabled: z.boolean().optional(),
  webauthnProxyEnabled: z.boolean().optional(),
  pinnedAgentIds: z.array(z.string().max(256)).max(1000).optional(),
  sidebarSections: z.array(SidebarSectionSchema).max(64).optional(),
  collapsedSectionIds: z.array(z.string().max(80)).max(128).optional(),
  hapticFeedbackEnabled: z.boolean().optional(),
  botColorInChatEnabled: z.boolean().optional(),
  streamingReplies: z.boolean().optional(),
  notificationSound: NotificationSoundSchema.optional(),
  playNotificationSound: z.boolean().optional(),
  publicCanvasSharingEnabled: z.boolean().optional(),
  hasSeenOnboarding: z.boolean().optional(),
  mainAgentId: z.string().max(256).nullable().optional(),
  defaultBotAvatarStyle: nullToUndef(z.string().max(64)),
}).passthrough();
export type HostSettings = z.infer<typeof HostSettingsSchema>;

export const CreateAgentRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  title: z.string().max(200).optional(),
  description: z.string().max(1000).optional(),
  avatarShape: z.string().min(1).max(40).optional(),
  avatarColor: z.string().min(1).max(40).optional(),
  avatarStyle: BotAvatarStyleEnum.optional(),
  clientNonce: z.string().max(256).optional(),
});
export type CreateAgentRequest = z.infer<typeof CreateAgentRequestSchema>;

export const CreateGroupRequestSchema = z.object({
  name: z.string().max(120).optional(),
  description: z.string().max(1000).optional(),
  memberAgentIds: z.array(z.string().min(1).max(256)).min(1).max(6),
});
export type CreateGroupRequest = z.infer<typeof CreateGroupRequestSchema>;

export const SetGroupMembersRequestSchema = z.object({
  id: z.string().min(1).max(256),
  memberAgentIds: z.array(z.string().min(1).max(256)).min(1).max(6),
  requesterAgentId: z.string().max(256).optional(),
});
export type SetGroupMembersRequest = z.infer<typeof SetGroupMembersRequestSchema>;

export const UpdateAgentRequestSchema = z.object({
  id: z.string().min(1).max(256),
  profile: z
    .object({
      name: z.string().trim().min(1).max(120).optional(),
      title: z.string().max(200).optional(),
      description: z.string().max(1000).optional(),
      avatarShape: z.string().min(1).max(40).optional(),
      avatarColor: z.string().min(1).max(40).optional(),
      avatarStyle: BotAvatarStyleEnum.optional(),
    })
    .optional(),
  avatarStyle: BotAvatarStyleEnum.optional(),
});
export type UpdateAgentRequest = z.infer<typeof UpdateAgentRequestSchema>;

export const DeleteAgentsRequestSchema = z.object({
  ids: z.array(z.string().min(1).max(256)).min(1).max(500),
});
export type DeleteAgentsRequest = z.infer<typeof DeleteAgentsRequestSchema>;

export const DeleteAgentsResponseSchema = z.object({
  ok: z.boolean(),
  deletedIds: z.array(z.string()),
}).passthrough();
export type DeleteAgentsResponse = z.infer<typeof DeleteAgentsResponseSchema>;

export const SearchBotSummarySchema = z.object({
  agentId: z.string().min(1),
  name: z.string(),
  title: z.string().default(''),
  description: z.string().default(''),
  avatarUrl: z.string().nullable().optional(),
  avatarShape: z.string().optional(),
  avatarColor: z.string().optional(),
  avatarStyle: BotAvatarStyleEnum.optional(),
  isGroup: z.boolean().default(false),
  updatedAtMs: z.number(),
}).passthrough();
export type SearchBotSummary = z.infer<typeof SearchBotSummarySchema>;

export const SearchHitSchema = z.object({
  kind: z.enum(['message', 'agent']).optional(),
  agentId: z.string(),
  agentName: z.string().optional(),
  entryId: z.string().optional(),
  seq: z.number().int().nonnegative().optional(),
  role: z.enum(['user', 'assistant']).optional(),
  snippet: z.string().optional(),
  matchStart: z.number().int().nonnegative().optional(),
  matchEnd: z.number().int().nonnegative().optional(),
  timestamp: z.number().optional(),
  timestampMs: z.number().optional(),
}).passthrough();
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const SearchCoverageSchema = z.object({
  kind: z.enum(['complete', 'recent', 'resumable']),
  scannedUntilMs: z.number().optional(),
  continuation: z.string().optional(),
}).passthrough();
export type SearchCoverage = z.infer<typeof SearchCoverageSchema>;

export const SearchMessagesRequestSchema = z.object({
  query: z.string().max(1024),
  agentId: z.string().min(1).max(256).optional(),
  limit: z.number().int().positive().max(200).optional(),
  cursor: z.string().max(256).optional(),
  includeBots: z.boolean().optional(),
});
export type SearchMessagesRequest = z.infer<typeof SearchMessagesRequestSchema>;

export const SearchAgentsResponseSchema = z.object({
  ok: z.boolean().optional(),
  query: z.string().optional(),
  bots: z.array(SearchBotSummarySchema).optional(),
  items: z.array(SearchHitSchema).optional(),
  matches: z.array(SearchHitSchema).optional(),
  nextCursor: z.string().optional(),
  coverage: SearchCoverageSchema.optional(),
}).passthrough();
export type SearchAgentsResponse = z.infer<typeof SearchAgentsResponseSchema>;
export const SearchMessagesResponseSchema = SearchAgentsResponseSchema;
export type SearchMessagesResponse = SearchAgentsResponse;
