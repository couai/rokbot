import { z } from 'zod';
import { httpUrlSchema } from './common.js';

// Plugins
export const PluginSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().default(''),
  icon: z.string().optional(),
  category: z.string().optional(),
  version: z.string(),
  experimental: z.boolean().optional(),
  enabled: z.boolean(),
  running: z.boolean(),
  hasUi: z.boolean().default(false),
  engines: z.record(z.string(), z.unknown()).optional(),
});
export type PluginSummary = z.infer<typeof PluginSummarySchema>;

export const PluginMachineSchema = z.object({
  machineId: z.string().min(1),
  hostname: z.string(),
  platform: z.string(),
  connected: z.boolean(),
  plugins: z.array(PluginSummarySchema),
});
export type PluginMachine = z.infer<typeof PluginMachineSchema>;

export const PluginListResponseSchema = z.object({
  ok: z.boolean(),
  machines: z.array(PluginMachineSchema),
});
export type PluginListResponse = z.infer<typeof PluginListResponseSchema>;

export const PluginCommandRequestSchema = z.object({
  command: z.string().min(1).max(160),
  args: z.record(z.string(), z.unknown()).optional(),
});
export type PluginCommandRequest = z.infer<typeof PluginCommandRequestSchema>;

export const PluginCommandResponseSchema = z.object({
  ok: z.boolean(),
  data: z.unknown(),
});
export type PluginCommandResponse = z.infer<typeof PluginCommandResponseSchema>;

export const PluginUiTicketResponseSchema = z.object({
  ok: z.boolean(),
  ticket: z.string().min(1),
  url: z.string().min(1),
  expiresAt: z.number(),
});
export type PluginUiTicketResponse = z.infer<typeof PluginUiTicketResponseSchema>;

export const PluginSseEventSchema = z.object({
  type: z.string().min(1),
  machineId: z.string().optional(),
  pluginId: z.string().optional(),
  sessionId: z.string().optional(),
  timestampMs: z.number().optional(),
  payload: z.unknown().optional(),
});
export type PluginSseEvent = z.infer<typeof PluginSseEventSchema>;

// Canvas
export const CanvasVisibilitySchema = z.enum(['private', 'public']);
export type CanvasVisibility = z.infer<typeof CanvasVisibilitySchema>;

export const CanvasMetadataSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1).optional(),
  title: z.string().optional(),
  visibility: CanvasVisibilitySchema,
  appUrl: z.string(),
  publicUrl: z.string().nullable().optional(),
  createdAtMs: z.number().optional(),
  updatedAtMs: z.number().optional(),
});
export type CanvasMetadata = z.infer<typeof CanvasMetadataSchema>;

export const CanvasListResponseSchema = z.object({
  canvases: z.array(CanvasMetadataSchema),
  nextCursor: z.string().nullable().optional(),
  total: z.number().int().nonnegative().optional(),
}).passthrough();
export type CanvasListResponse = z.infer<typeof CanvasListResponseSchema>;

export const CanvasDetailResponseSchema = z.object({
  canvas: CanvasMetadataSchema,
}).passthrough();
export type CanvasDetailResponse = z.infer<typeof CanvasDetailResponseSchema>;

export const CreateCanvasRequestSchema = z.object({
  agentId: z.string().min(1),
  title: z.string().min(1).max(200),
  html: z.string().max(4 * 1024 * 1024),
  visibility: CanvasVisibilitySchema.optional(),
});
export type CreateCanvasRequest = z.infer<typeof CreateCanvasRequestSchema>;

export const UpdateCanvasRequestSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  html: z.string().max(4 * 1024 * 1024).optional(),
});
export type UpdateCanvasRequest = z.infer<typeof UpdateCanvasRequestSchema>;

// Library Pins & Docs
export const LibraryPinTargetKindSchema = z.enum(['file', 'doc', 'canvas', 'message', 'link']);
export type LibraryPinTargetKind = z.infer<typeof LibraryPinTargetKindSchema>;

export const LibraryPinSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  userId: z.string().min(1).optional(),
  targetKind: LibraryPinTargetKindSchema,
  targetId: z.string().min(1),
  title: z.string().default(''),
  subtitle: z.string().default(''),
  metadata: z.record(z.string(), z.unknown()).optional(),
  pinnedAtMs: z.number(),
}).passthrough();
export type LibraryPin = z.infer<typeof LibraryPinSchema>;

export const LibraryPinsResponseSchema = z.object({
  ok: z.boolean().optional(),
  pins: z.array(LibraryPinSchema),
}).passthrough();
export type LibraryPinsResponse = z.infer<typeof LibraryPinsResponseSchema>;

export const SetLibraryPinRequestSchema = z.object({
  agentId: z.string().min(1),
  targetKind: LibraryPinTargetKindSchema,
  targetId: z.string().min(1),
  pinned: z.boolean(),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type SetLibraryPinRequest = z.infer<typeof SetLibraryPinRequestSchema>;

export const LibraryDocSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  userId: z.string().min(1).optional(),
  title: z.string(),
  content: z.string().optional(),
  format: z.string().default('markdown'),
  version: z.number().int().positive().default(1),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
}).passthrough();
export type LibraryDoc = z.infer<typeof LibraryDocSchema>;

export const LibraryDocsListResponseSchema = z.object({
  ok: z.boolean().optional(),
  docs: z.array(LibraryDocSchema),
  nextCursor: z.string().nullable().optional(),
  total: z.number().int().nonnegative().optional(),
}).passthrough();
export type LibraryDocsListResponse = z.infer<typeof LibraryDocsListResponseSchema>;

export const LibraryDocDetailResponseSchema = z.object({
  ok: z.boolean().optional(),
  doc: LibraryDocSchema,
}).passthrough();
export type LibraryDocDetailResponse = z.infer<typeof LibraryDocDetailResponseSchema>;

export const CreateLibraryDocRequestSchema = z.object({
  agentId: z.string().min(1),
  title: z.string().min(1).max(200),
  content: z.string().max(2 * 1024 * 1024),
  format: z.string().optional(),
});
export type CreateLibraryDocRequest = z.infer<typeof CreateLibraryDocRequestSchema>;

export const UpdateLibraryDocRequestSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  content: z.string().max(2 * 1024 * 1024).optional(),
  format: z.string().optional(),
});
export type UpdateLibraryDocRequest = z.infer<typeof UpdateLibraryDocRequestSchema>;

// Library Links, Unified Library & Pages
export const LibraryLinkSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  url: z.string().min(1),
  title: z.string().default(''),
  description: z.string().default(''),
  hostname: z.string().default(''),
  siteName: z.string().default(''),
  faviconDataUrl: z.string().nullable().optional(),
  imageDataUrl: z.string().nullable().optional(),
  sourceEntryId: z.string().nullable().optional(),
  createdAtMs: z.number(),
}).passthrough();
export type LibraryLink = z.infer<typeof LibraryLinkSchema>;

export const LibraryLinksResponseSchema = z.object({
  ok: z.boolean().default(true),
  links: z.array(LibraryLinkSchema),
  nextCursor: z.string().nullable().optional(),
}).passthrough();
export type LibraryLinksResponse = z.infer<typeof LibraryLinksResponseSchema>;

export const CreateLibraryLinkRequestSchema = z.object({
  agentId: z.string().min(1).max(256),
  url: z.string().trim().min(1).max(2048).pipe(httpUrlSchema),
  title: z.string().max(500).optional(),
  description: z.string().max(2000).optional(),
  sourceEntryId: z.string().max(256).optional(),
});
export type CreateLibraryLinkRequest = z.infer<typeof CreateLibraryLinkRequestSchema>;

export const LibraryPageSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  slug: z.string().min(1),
  title: z.string(),
  content: z.string().default(''),
  public: z.boolean().default(false),
  publicUrl: z.string().nullable().optional(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
}).passthrough();
export type LibraryPage = z.infer<typeof LibraryPageSchema>;

export const LibraryPagesResponseSchema = z.object({
  ok: z.boolean().default(true),
  pages: z.array(LibraryPageSchema),
  nextCursor: z.string().nullable().optional(),
}).passthrough();
export type LibraryPagesResponse = z.infer<typeof LibraryPagesResponseSchema>;

export const LibraryUnifiedItemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['file', 'doc', 'canvas', 'link', 'page']).or(z.string()),
  agentId: z.string().min(1),
  title: z.string(),
  subtitle: z.string().optional(),
  pinned: z.boolean().default(false),
  mimeType: z.string().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  url: z.string().nullable().optional(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
}).passthrough();
export type LibraryUnifiedItem = z.infer<typeof LibraryUnifiedItemSchema>;

export const LibraryUnifiedResponseSchema = z.object({
  ok: z.boolean().default(true),
  items: z.array(LibraryUnifiedItemSchema),
  counts: z.record(z.string(), z.number().int().nonnegative()).optional(),
  nextCursor: z.string().nullable().optional(),
}).passthrough();
export type LibraryUnifiedResponse = z.infer<typeof LibraryUnifiedResponseSchema>;

// Link Preview Unfurl
export const LinkPreviewSchema = z.object({
  url: httpUrlSchema,
  canonicalUrl: httpUrlSchema,
  title: z.string(),
  description: z.string(),
  siteName: z.string(),
  hostname: z.string(),
  imageDataUrl: z.string().nullable(),
  faviconDataUrl: z.string().nullable(),
  fetchedAt: z.number(),
}).passthrough();
export type LinkPreview = z.infer<typeof LinkPreviewSchema>;

export const LinkPreviewRequestSchema = z.object({
  url: z.string().trim().min(1).max(2048).pipe(httpUrlSchema),
  cacheOnly: z.boolean().optional(),
  beforeHover: z.boolean().optional(),
});
export type LinkPreviewRequest = z.infer<typeof LinkPreviewRequestSchema>;

export const LinkPreviewResponseSchema = z.object({
  ok: z.boolean(),
  cached: z.boolean(),
  preview: LinkPreviewSchema.nullable(),
}).passthrough();
export type LinkPreviewResponse = z.infer<typeof LinkPreviewResponseSchema>;

// Automations & Workflows
export const AutomationScheduleSchema = z.object({
  kind: z.enum(['cron', 'interval', 'webhook', 'manual', 'event']).or(z.string()),
  cron: z.string().optional(),
  timeZone: z.string().optional(),
  intervalMs: z.number().int().positive().optional(),
}).passthrough();
export type AutomationSchedule = z.infer<typeof AutomationScheduleSchema>;

export const AutomationSummarySchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  name: z.string(),
  prompt: z.string(),
  enabled: z.boolean(),
  paused: z.boolean().optional(),
  triggerType: z.enum(['cron', 'webhook', 'event', 'manual']).or(z.string()).optional(),
  schedule: AutomationScheduleSchema.optional(),
  cron: z.string().optional(),
  timeZone: z.string().optional(),
  scheduleMeta: z.record(z.string(), z.unknown()).optional(),
  triggerPresentation: z.string().optional(),
  triggerDescription: z.string().optional(),
  eventTrigger: z.record(z.string(), z.unknown()).optional(),
  deliveryTarget: z.string().optional(),
  unattendedPolicy: z.enum(['ask', 'allow-read-only', 'allow-all', 'skip']).optional(),
  extraAllowedTools: z.array(z.string()).optional(),
  lastRunAt: z.number().nullable().optional(),
  nextRunAt: z.number().nullable().optional(),
  lastRunAtMs: z.number().nullable().optional(),
  nextRunAtMs: z.number().nullable().optional(),
  lastStatus: z.enum(['ok', 'error', 'running', 'succeeded', 'failed']).nullable().optional(),
  webhook: z.object({ id: z.string().min(1) }).optional(),
}).passthrough();
export type AutomationSummary = z.infer<typeof AutomationSummarySchema>;

export const AutomationRunSchema = z.object({
  id: z.string().min(1),
  automationId: z.string().min(1),
  agentId: z.string().min(1),
  trigger: z.string(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']).or(z.string()),
  startedAtMs: z.number(),
  finishedAtMs: z.number().nullable().optional(),
  durationMs: z.number().nonnegative().nullable().optional(),
  error: z.string().nullable().optional(),
  outputPreview: z.string().optional(),
  entryId: z.string().nullable().optional(),
}).passthrough();
export type AutomationRun = z.infer<typeof AutomationRunSchema>;

export const AutomationRunsPageSchema = z.object({
  ok: z.boolean().default(true),
  runs: z.array(AutomationRunSchema),
  nextCursor: z.string().nullable().optional(),
  total: z.number().int().nonnegative().optional(),
}).passthrough();
export type AutomationRunsPage = z.infer<typeof AutomationRunsPageSchema>;

// Skills & Skill Reviews
export const SkillEvalResultSchema = z.object({
  status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']),
  ran: z.number().int().nonnegative().default(0),
  baselineToolCalls: z.number().int().nonnegative().default(0),
  candidateToolCalls: z.number().int().nonnegative().default(0),
  toolCallsDelta: z.number().int().default(0),
  newTools: z.array(z.string()).default([]),
  removedTools: z.array(z.string()).default([]),
  flagged: z.array(z.string()).default([]),
  model: z.string().optional(),
  error: z.string().optional(),
  updatedAtMs: z.number(),
}).passthrough();
export type SkillEvalResult = z.infer<typeof SkillEvalResultSchema>;

export const SkillSummarySchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  content: z.string().default(''),
  published: z.boolean().optional(),
  status: z.enum(['active', 'draft']).optional(),
  eval: SkillEvalResultSchema.nullable().optional(),
  version: z.number().int().positive().default(1),
  authorType: z.enum(['user', 'agent', 'system']).or(z.string()).default('user'),
  turnId: z.string().nullable().optional(),
  pendingReviewCount: z.number().int().nonnegative().default(0),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
}).passthrough();
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const SkillsListResponseSchema = z.object({
  ok: z.boolean().default(true),
  skills: z.array(SkillSummarySchema),
}).passthrough();
export type SkillsListResponse = z.infer<typeof SkillsListResponseSchema>;

export const SkillDiffResponseSchema = z.object({
  ok: z.boolean().default(true),
  skillId: z.string().min(1),
  fromVersion: z.number().int().nonnegative(),
  toVersion: z.number().int().nonnegative(),
  fromContent: z.string(),
  toContent: z.string(),
  diffUnified: z.string().optional(),
}).passthrough();
export type SkillDiffResponse = z.infer<typeof SkillDiffResponseSchema>;

export const SkillReviewItemSchema = z.object({
  id: z.string().min(1),
  skillId: z.string().nullable().optional(),
  agentId: z.string().min(1),
  skillName: z.string().min(1),
  description: z.string().default(''),
  proposedContent: z.string(),
  previousContent: z.string().default(''),
  reason: z.string().default(''),
  authorType: z.string().default('agent'),
  turnId: z.string().nullable().optional(),
  status: z.enum(['pending', 'approved', 'rejected']).default('pending'),
  createdAtMs: z.number(),
  resolvedAtMs: z.number().nullable().optional(),
}).passthrough();
export type SkillReviewItem = z.infer<typeof SkillReviewItemSchema>;

export const SkillReviewsResponseSchema = z.object({
  ok: z.boolean().default(true),
  reviews: z.array(SkillReviewItemSchema),
}).passthrough();
export type SkillReviewsResponse = z.infer<typeof SkillReviewsResponseSchema>;

export const AutomationWebhookCredentialSchema = z.object({
  automationId: z.string().min(1),
  webhookId: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  webhookUrl: z.string().min(1),
  secret: z.string().optional(),
  key: z.string().optional(),
  header: z.string().optional(),
  inboundTokenHeader: z.string().nullable().optional(),
  inboundSignatureHeader: z.string().nullable().optional(),
  hasSecret: z.boolean().optional(),
}).passthrough();
export type AutomationWebhookCredential = z.infer<typeof AutomationWebhookCredentialSchema>;

export const WorkflowSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  publishedByCurrentUser: z.boolean(),
});
export type WorkflowSummary = z.infer<typeof WorkflowSummarySchema>;

// Voice
export const VoicePreferenceSchema = z.object({
  id: z.string().min(1).optional(),
  voiceId: z.string().min(1).optional(),
  speed: z.number().min(0.5).max(2.0).optional(),
}).passthrough();
export type VoicePreference = z.infer<typeof VoicePreferenceSchema>;

export const VoiceSessionRequestSchema = z.object({
  agentId: z.string().min(1).default('agent-default'),
  audioProcessing: z.string().optional(),
  voice: VoicePreferenceSchema.optional(),
  incomingCallId: z.string().min(1).optional(),
});
export type VoiceSessionRequest = z.infer<typeof VoiceSessionRequestSchema>;

export const IncomingVoiceCallSchema = z.object({
  callId: z.string().min(1),
  agentId: z.string().min(1),
  userId: z.string().min(1).optional(),
  agentName: z.string().optional(),
  agentTitle: z.string().optional(),
  avatarColor: z.string().optional(),
  avatarShape: z.string().optional(),
  avatarStyle: z.string().optional(),
  avatarUrl: z.string().nullable().optional(),
  reason: z.string().optional(),
  openingLine: z.string().optional(),
  urgent: z.boolean().optional(),
  status: z.enum(['ringing', 'accepted', 'declined', 'missed', 'cancelled']),
  createdAtMs: z.number(),
  expiresAtMs: z.number(),
  acceptedByDeviceId: z.string().nullable().optional(),
}).passthrough();
export type IncomingVoiceCall = z.infer<typeof IncomingVoiceCallSchema>;

export const ActiveIncomingCallResponseSchema = z.object({
  ok: z.boolean().default(true),
  call: IncomingVoiceCallSchema.nullable(),
}).passthrough();
export type ActiveIncomingCallResponse = z.infer<typeof ActiveIncomingCallResponseSchema>;

export const RespondIncomingCallRequestSchema = z.object({
  action: z.enum(['accept', 'decline']),
});
export type RespondIncomingCallRequest = z.infer<typeof RespondIncomingCallRequestSchema>;

export const VoiceOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  language: z.string().optional(),
  previewText: z.string().optional(),
}).passthrough();
export type VoiceOption = z.infer<typeof VoiceOptionSchema>;

export const VoiceOptionsResponseSchema = z.object({
  automatic: z.boolean().optional(),
  voices: z.array(VoiceOptionSchema),
  speed: z
    .object({
      min: z.number(),
      max: z.number(),
      default: z.number(),
    })
    .optional(),
  speeds: z.array(z.number()),
  defaults: z.object({
    voiceId: z.string(),
    speed: z.number(),
  }),
}).passthrough();
export type VoiceOptionsResponse = z.infer<typeof VoiceOptionsResponseSchema>;

export const VoicePreferenceRequestSchema = z.object({
  agentId: z.string().min(1),
  voice: VoicePreferenceSchema,
});
export type VoicePreferenceRequest = z.infer<typeof VoicePreferenceRequestSchema>;

export const VoicePreferenceResponseSchema = z.object({
  ok: z.boolean(),
  applied: z.boolean(),
  voice: VoicePreferenceSchema,
}).passthrough();
export type VoicePreferenceResponse = z.infer<typeof VoicePreferenceResponseSchema>;

export const VoiceReplayRequestSchema = z.object({
  agentId: z.string().min(1),
  speaker: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(64 * 1024),
  voice: VoicePreferenceSchema.optional(),
  callId: z.string().optional(),
});
export type VoiceReplayRequest = z.infer<typeof VoiceReplayRequestSchema>;

export const VoiceReplayResponseSchema = z.object({
  ok: z.boolean().optional(),
  audioBase64: z.string().min(1),
  audio: z.string().min(1).optional(),
  mimeType: z.string(),
  source: z.enum(['cache', 'tts']).optional(),
  durationMs: z.number().nonnegative().optional(),
  streamUrl: z.string().optional(),
}).passthrough();
export type VoiceReplayResponse = z.infer<typeof VoiceReplayResponseSchema>;

export const AudioStreamTicketResponseSchema = z.object({
  ok: z.boolean().optional(),
  streamUrl: z.string().min(1),
  mimeType: z.string().optional(),
  source: z.enum(['cache', 'tts']).optional(),
  durationMs: z.number().nonnegative().optional(),
  expiresAtMs: z.number().nonnegative().optional(),
}).passthrough();
export type AudioStreamTicketResponse = z.infer<typeof AudioStreamTicketResponseSchema>;

export const VoiceCallRecordSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  userId: z.string().min(1).optional(),
  startedAtMs: z.number(),
  endedAtMs: z.number().nullable().optional(),
  durationMs: z.number().nonnegative(),
  status: z.enum(['active', 'completed', 'failed']),
  turns: z.array(z.record(z.string(), z.unknown())).default([]),
  summary: z.string().optional(),
  receiptEntryId: z.string().nullable().optional(),
  createdAtMs: z.number().optional(),
}).passthrough();
export type VoiceCallRecord = z.infer<typeof VoiceCallRecordSchema>;

export const RecordVoiceCallRequestSchema = z.object({
  id: z.string().min(1).max(256).optional(),
  agentId: z.string().min(1).max(256).optional(),
  callId: z.string().min(1).max(256).optional(),
  startedAtMs: z.number().nonnegative().finite(),
  endedAtMs: z.number().nonnegative().finite().optional(),
  durationMs: z.number().nonnegative().finite().optional(),
  turns: z.array(z.record(z.string(), z.unknown())).max(5000).optional(),
  summary: z.string().max(32 * 1024).optional(),
  audioBase64: z.string().max(26 * 1024 * 1024).optional(),
}).passthrough();
export type RecordVoiceCallRequest = z.infer<typeof RecordVoiceCallRequestSchema>;

export const GetVoiceCallResponseSchema = z.object({
  active: z.boolean(),
  callId: z.string().optional(),
  startedAt: z.number().optional(),
  lastCall: VoiceCallRecordSchema.nullable().optional(),
}).passthrough();
export type GetVoiceCallResponse = z.infer<typeof GetVoiceCallResponseSchema>;

export const VoiceSessionResponseSchema = z.object({
  clientSecret: z.string().min(1),
  websocketUrl: z.string(),
  model: z.string(),
  expiresAtUnixSeconds: z.number().int().positive(),
  callId: z.string().optional(),
  voice: z.union([z.string(), VoicePreferenceSchema]).optional(),
  transferTargets: z.array(z.object({
    agentId: z.string(),
    name: z.string(),
    role: z.string().optional(),
  }).passthrough()).optional(),
  instructions: z.string().optional(),
  tools: z.array(z.unknown()).optional(),
  handoffGreeting: z.string().optional(),
}).passthrough();
export type VoiceSessionResponse = z.infer<typeof VoiceSessionResponseSchema>;

export const VoiceTransferRequestSchema = z.object({
  callId: z.string().min(1),
  fromAgentId: z.string().min(1),
  toAgentId: z.string().min(1),
  reason: z.string().optional(),
  turns: z.array(z.record(z.string(), z.unknown())).optional(),
});
export type VoiceTransferRequest = z.infer<typeof VoiceTransferRequestSchema>;

export const VoiceTransferResponseSchema = z.object({
  ok: z.boolean(),
  callId: z.string().min(1),
  fromAgentId: z.string().min(1),
  toAgentId: z.string().min(1),
  toAgentName: z.string().optional(),
  handoffGreeting: z.string().optional(),
}).passthrough();
export type VoiceTransferResponse = z.infer<typeof VoiceTransferResponseSchema>;

export const VoiceStatusResponseSchema = z.object({
  enabled: z.boolean(),
  configured: z.boolean(),
  activeSessions: z.number().int().nonnegative(),
});
export type VoiceStatusResponse = z.infer<typeof VoiceStatusResponseSchema>;

export const VoiceTranscriptionRequestSchema = z.object({
  audioBase64: z.string().min(1).max(26 * 1024 * 1024),
  mimeType: z.string().optional(),
  language: z.string().optional(),
});
export type VoiceTranscriptionRequest = z.infer<typeof VoiceTranscriptionRequestSchema>;

export const VoiceTranscriptionResponseSchema = z.object({
  text: z.string(),
  duration: z.number().nonnegative(),
  language: z.string(),
});
export type VoiceTranscriptionResponse = z.infer<typeof VoiceTranscriptionResponseSchema>;

export const VoiceRealtimeClientEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session.update'), session: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('input_audio_buffer.append'), audio: z.string() }),
  z.object({ type: z.literal('input_audio_buffer.commit') }),
  z.object({ type: z.literal('response.cancel') }),
  z.object({ type: z.literal('session.close') }),
]);
export type VoiceRealtimeClientEvent = z.infer<typeof VoiceRealtimeClientEventSchema>;

export const VoiceRealtimeServerEventSchema = z.discriminatedUnion('type', [
  z.object({
    event_id: z.string(),
    type: z.literal('session.created'),
    session: z.record(z.string(), z.unknown()),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('session.updated'),
    session: z.record(z.string(), z.unknown()),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('conversation.created'),
    conversation: z.object({ id: z.string(), object: z.string() }),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('input_audio_buffer.speech_started'),
    item_id: z.string(),
    audio_start_ms: z.number(),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('input_audio_buffer.speech_stopped'),
    item_id: z.string(),
    audio_end_ms: z.number(),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('conversation.item.input_audio_transcription.completed'),
    item_id: z.string(),
    content_index: z.number().int(),
    transcript: z.string(),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('response.created'),
    response: z.record(z.string(), z.unknown()),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('response.output_item.added'),
    response_id: z.string(),
    output_index: z.number().int(),
    item: z.record(z.string(), z.unknown()),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('response.audio_transcript.delta'),
    response_id: z.string(),
    item_id: z.string(),
    delta: z.string(),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('response.audio.delta'),
    response_id: z.string(),
    item_id: z.string(),
    delta: z.string(),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('response.audio.done'),
    response_id: z.string(),
    item_id: z.string(),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('response.done'),
    response: z.record(z.string(), z.unknown()),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('response.cancelled'),
    response: z.record(z.string(), z.unknown()),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('voice.ended'),
    callId: z.string().optional(),
    agentId: z.string().optional(),
    endedBy: z.enum(['agent', 'user', 'system']).optional(),
    reason: z.string().optional(),
    waitForPlayback: z.boolean().optional(),
    item_id: z.string().optional(),
  }),
  z.object({
    event_id: z.string(),
    type: z.literal('error'),
    error: z.object({
      type: z.string(),
      code: z.string(),
      message: z.string(),
    }),
  }),
]);
export type VoiceRealtimeServerEvent = z.infer<typeof VoiceRealtimeServerEventSchema>;

// Attachments, Library, ForeverBox, Suggestions
export const UploadAttachmentRequestSchema = z.object({
  agentId: z.string().min(1),
  filename: z.string().min(1).max(220),
  bytesBase64: z.string().min(1).max(40 * 1024 * 1024),
});
export type UploadAttachmentRequest = z.infer<typeof UploadAttachmentRequestSchema>;

export const UploadAttachmentChunkRequestSchema = z.object({
  agentId: z.string().min(1).max(256),
  uploadId: z.string().min(1).max(256),
  filename: z.string().min(1).max(220),
  offset: z.number().int().nonnegative().max(1024 * 1024 * 1024),
  totalSize: z.number().int().positive().max(1024 * 1024 * 1024),
  bytesBase64: z.string().min(1).max(40 * 1024 * 1024),
}).refine((v) => v.offset <= v.totalSize, 'offset must not exceed totalSize');
export type UploadAttachmentChunkRequest = z.infer<typeof UploadAttachmentChunkRequestSchema>;

export const LibraryFileSchema = z.object({
  name: z.string(),
  path: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  contentType: z.string(),
  updatedAtMs: z.number(),
  etag: z.string(),
});
export type LibraryFile = z.infer<typeof LibraryFileSchema>;

export const LibraryListResponseSchema = z.object({
  files: z.array(LibraryFileSchema),
  totalBytes: z.number().int().nonnegative(),
  canEdit: z.boolean(),
});
export type LibraryListResponse = z.infer<typeof LibraryListResponseSchema>;

export const BoxModeSchema = z.enum(['local', 'remote', 'host', 'none']);
export type BoxMode = z.infer<typeof BoxModeSchema>;

export const ForeverBoxStatusResponseSchema = z.object({
  agentId: z.string().min(1),
  state: z.string(),
  mode: BoxModeSchema.optional(),
  workspaceRoot: z.string().optional(),
  hostname: z.string().optional(),
  guiAvailable: z.boolean().optional(),
  vncAvailable: z.boolean().optional(),
  reason: z.string().optional(),
  vncUrl: z.string().nullable().optional(),
  windows: z.array(z.object({ windowIndex: z.number().int(), vncUrl: z.string() })).optional(),
  imageUpdateAvailable: z.boolean().optional(),
  hostVersion: z.string().optional(),
  hostUpdateAvailable: z.boolean().optional(),
  handoff: z.unknown().nullable().optional(),
});
export type ForeverBoxStatusResponse = z.infer<typeof ForeverBoxStatusResponseSchema>;

export const QuickPhraseSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
});
export type QuickPhrase = z.infer<typeof QuickPhraseSchema>;

export const SuggestionsDisplayStyleSchema = z.enum(['popover', 'strip']);
export type SuggestionsDisplayStyle = z.infer<typeof SuggestionsDisplayStyleSchema>;

export const SuggestionsSettingsSchema = z.object({
  enabled: z.boolean(),
  aiEnabled: z.boolean(),
  completionEnabled: z.boolean(),
  learningEnabled: z.boolean(),
  localCompletionEnabled: z.boolean(),
  runningChipsEnabled: z.boolean().optional(),
  displayStyle: SuggestionsDisplayStyleSchema.optional(),
  aiPrompt: z.string().optional(),
  completionPrompt: z.string().optional(),
  tenantAiPrompt: z.string().optional(),
  tenantCompletionPrompt: z.string().optional(),
  effectiveAiPrompt: z.string().optional(),
  effectiveCompletionPrompt: z.string().optional(),
  quickPhrases: z.array(QuickPhraseSchema),
  updatedAt: z.string().nullable(),
});
export type SuggestionsSettings = z.infer<typeof SuggestionsSettingsSchema>;

export const SuggestionItemSchema = z.object({
  type: z.enum(['phrase', 'ai', 'frequent']),
  id: z.string().optional(),
  text: z.string(),
});

export const SuggestionsResponseSchema = z.object({
  enabled: z.boolean(),
  aiEnabled: z.boolean(),
  completionEnabled: z.boolean().optional(),
  runningChipsEnabled: z.boolean().optional(),
  quickPhrases: z.array(QuickPhraseSchema),
  aiSuggestions: z.array(z.string()),
  frequentSuggestions: z.array(z.string()).optional(),
  completionCandidates: z.array(z.string()).optional(),
  learningEnabled: z.boolean().optional(),
  localCompletionEnabled: z.boolean().optional(),
  displayStyle: SuggestionsDisplayStyleSchema.optional(),
  suggestions: z.array(z.string()),
  items: z.array(SuggestionItemSchema),
  source: z.string(),
  cached: z.boolean(),
  stale: z.boolean().optional(),
  refreshing: z.boolean().optional(),
  lang: z.string(),
  agentId: z.string(),
  requestId: z.string(),
  historyId: z.string(),
  contextDigest: z.string().optional(),
  draft: z.string().optional(),
});
export type SuggestionsResponse = z.infer<typeof SuggestionsResponseSchema>;

export const SuggestionQuoteInputSchema = z.union([
  z.string().max(4000),
  z
    .object({
      id: z.string().max(256).optional(),
      text: z.string().max(4000).optional(),
      excerpt: z.string().max(4000).optional(),
    })
    .passthrough(),
]);

export const SuggestionsRequestSchema = z.object({
  agentId: z.string().min(1).max(256),
  lastEntryId: z.string().max(256).optional(),
  locale: z.string().max(32).optional(),
  requestId: z.string().max(256).optional(),
  draft: z.string().max(4000).optional(),
  prefetch: z.boolean().optional(),
  allowStale: z.boolean().optional(),
  refresh: z.boolean().optional(),
  force: z.boolean().optional(),
  excludeSuggestions: z.array(z.string().max(500)).max(32).optional(),
  quotes: z.array(SuggestionQuoteInputSchema).max(32).optional(),
  recentMessages: z.array(z.record(z.string(), z.unknown())).max(64).optional(),
}).passthrough();
export type SuggestionsRequest = z.infer<typeof SuggestionsRequestSchema>;

export const SuggestionHabitSchema = z.object({
  id: z.string().optional(),
  agentId: z.string().optional(),
  text: z.string(),
  tapCount: z.number().int().nonnegative().default(0),
  sendCount: z.number().int().nonnegative().default(0),
  dismissCount: z.number().int().nonnegative().default(0),
  lastUsedAtMs: z.number(),
}).passthrough();
export type SuggestionHabit = z.infer<typeof SuggestionHabitSchema>;

export const SuggestionHabitsResponseSchema = z.object({
  ok: z.boolean().optional(),
  items: z.array(SuggestionHabitSchema),
  total: z.number().int().nonnegative().optional(),
}).passthrough();
export type SuggestionHabitsResponse = z.infer<typeof SuggestionHabitsResponseSchema>;

export const InlineCompletionResponseSchema = z.object({
  enabled: z.boolean(),
  text: z.string(),
  completion: z.string(),
  source: z.string(),
  cached: z.boolean(),
  lang: z.string().optional(),
});
export type InlineCompletionResponse = z.infer<typeof InlineCompletionResponseSchema>;
