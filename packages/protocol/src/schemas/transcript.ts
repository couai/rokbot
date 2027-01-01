import { z } from 'zod';
import { AgentAuthorSchema } from './agent.js';
import { RenderCardPayloadSchema } from './cards.js';
import { SendToUserReasonSchema } from './common.js';

export const TranscriptEntryKindSchema = z.enum([
  'message',
  'send-message',
  'agent-message',
  'user-attachment',
  'reasoning',
  'tool-call',
  'tool-result',
  'approval',
  'form',
  'handoff',
  'subagent',
  'context-compaction',
  'turn-started',
  'turn-ended',
]);
export type TranscriptEntryKind = z.infer<typeof TranscriptEntryKindSchema>;

export const IgnoredWireKindSchema = z.enum([
  'request-id',
  'thinking',
  'status',
  'memory-extraction',
  'introduction-pending',
  'runner-event',
]);
export type IgnoredWireKind = z.infer<typeof IgnoredWireKindSchema>;

const BaseTranscriptFields = {
  id: z.string().min(1),
  seq: z.number().int().nonnegative().optional(),
  timestampMs: z.number().nonnegative(),
  createdAtMs: z.number().nonnegative().optional(),
  batchId: z.string().optional(),
  clientNonce: z.string().optional(),
  requestId: z.string().optional(),
  branched: z.boolean().optional(),
  author: AgentAuthorSchema.optional(),
  replyTo: z.string().optional(),
  senderName: z.string().optional(),
  /** emoji -> userIds who reacted with it (persisted by reactToMessage). */
  reactions: z.record(z.string(), z.array(z.string())).optional(),
  /** Thumbs vote persisted by voteFeedback. */
  feedback: z.enum(['up', 'down']).nullable().optional(),
  /** Epoch ms when a user message was edited. */
  editedAtMs: z.number().nonnegative().optional(),
  /** Original entry id when an assistant turn was regenerated. */
  regeneratedFromEntryId: z.string().optional(),
  /** True when this entry represents a voice memo message. */
  voice_memo: z.boolean().optional(),
  /** Topic epoch number (>= 0) assigned when soft-archiving conversations. */
  topicEpoch: z.number().int().nonnegative().optional(),
};

export const TranscriptAttachmentSchema = z
  .object({
    sizeBytes: z.number().nonnegative().optional(),
    durationMs: z.number().nonnegative().optional(),
    width: z.number().nonnegative().optional(),
    height: z.number().nonnegative().optional(),
    peaks: z.array(z.number()).optional(),
    transcript: z.string().optional(),
    caption: z.string().optional(),
    audioStatus: z.enum(['synthesizing', 'ready', 'failed']).optional(),
    audioError: z.string().optional(),
    liveStreamUrl: z.string().optional(),
  })
  .passthrough();
export type TranscriptAttachment = z.infer<typeof TranscriptAttachmentSchema>;

export const AgentPeerRefSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().optional(),
  kind: z.enum(['agent', 'cloud-agent', 'subagent']).or(z.string()).optional(),
}).passthrough();
export type AgentPeerRef = z.infer<typeof AgentPeerRefSchema>;

// 1. message (wire)
export const MessageTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('message'),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  isStreaming: z.boolean().optional(),
  channel: z.string().optional(),
  fromAgent: AgentPeerRefSchema.optional(),
  toAgent: AgentPeerRefSchema.optional(),
  message: z.record(z.string(), z.unknown()).optional(),
  attachments: z.array(TranscriptAttachmentSchema).optional(),
  selectedImages: z.array(z.record(z.string(), z.unknown())).optional(),
  images: z.array(z.record(z.string(), z.unknown())).optional(),
  media: z.array(z.record(z.string(), z.unknown())).optional(),
  files: z.array(z.record(z.string(), z.unknown())).optional(),
}).passthrough();
export type MessageTranscriptEntry = z.infer<typeof MessageTranscriptEntrySchema>;

// 2. send-message (wire)
export const SendMessagePayloadSchema = z
  .object({
    type: z.string().min(1),
    content: z.string().optional(),
    text: z.string().optional(),
    title: z.string().optional(),
    caption: z.string().optional(),
    channel: z.string().optional(),
    approval: z.record(z.string(), z.unknown()).optional(),
    ask: z.record(z.string(), z.unknown()).optional(),
    challenge: z.record(z.string(), z.unknown()).optional(),
    widget: z.record(z.string(), z.unknown()).optional(),
    form: z.record(z.string(), z.unknown()).optional(),
    credentialRequest: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const SendMessageTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('send-message'),
  streaming: z.boolean().optional(),
  interjectionTargetId: z.string().optional(),
  reason: SendToUserReasonSchema.optional(),
  message: SendMessagePayloadSchema,
  formResolution: z.record(z.string(), z.unknown()).nullable().optional(),
  credentialResolution: z.record(z.string(), z.unknown()).nullable().optional(),
  respondedValue: z.unknown().nullable().optional(),
  widgetDismissed: z.boolean().optional(),
}).passthrough();
export type SendMessageTranscriptEntry = z.infer<typeof SendMessageTranscriptEntrySchema>;

// 3. agent-message (wire)
export const AgentMessageTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('agent-message'),
  role: z.enum(['user', 'assistant']).optional(),
  content: z.string().optional(),
  fromAgent: AgentPeerRefSchema.optional(),
  toAgent: AgentPeerRefSchema.optional(),
  message: SendMessagePayloadSchema.optional(),
}).passthrough();
export type AgentMessageTranscriptEntry = z.infer<typeof AgentMessageTranscriptEntrySchema>;

// 4. user-attachment (wire; snake_case file_path / file_name)
export const UserAttachmentTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('user-attachment'),
  file_path: z.string().min(1),
  file_name: z.string().min(1),
  mimeType: z.string().optional(),
  mime_type: z.string().optional(),
  type: z.string().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  width: z.number().nonnegative().optional(),
  height: z.number().nonnegative().optional(),
  peaks: z.array(z.number()).optional(),
  transcript: z.string().optional(),
}).passthrough();
export type UserAttachmentTranscriptEntry = z.infer<typeof UserAttachmentTranscriptEntrySchema>;

// 5. reasoning (wire)
export const ReasoningTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('reasoning'),
  content: z.string().optional(),
  text: z.string().optional(),
  summary: z.string().optional(),
  isStreaming: z.boolean().optional(),
  durationMs: z.number().nonnegative().optional(),
}).refine(
  (v) => typeof v.content === 'string' || typeof v.text === 'string',
  'Reasoning entry requires content or text',
);
export type ReasoningTranscriptEntry = z.infer<typeof ReasoningTranscriptEntrySchema>;

// 6. tool-call (wire)
export const ToolCallTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('tool-call'),
  toolCallId: z.string().min(1).optional(),
  callId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  toolName: z.string().min(1).optional(),
  title: z.string().optional(),
  status: z.enum(['pending', 'running', 'done', 'completed', 'error', 'failed', 'cancelled']).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type ToolCallTranscriptEntry = z.infer<typeof ToolCallTranscriptEntrySchema>;

// 7. tool-result (wire)
export const ToolResultTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('tool-result'),
  toolCallId: z.string().min(1).optional(),
  callId: z.string().min(1).optional(),
  toolName: z.string().min(1).optional(),
  isError: z.boolean().default(false),
  output: z.unknown().optional(),
  error: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
}).passthrough();
export type ToolResultTranscriptEntry = z.infer<typeof ToolResultTranscriptEntrySchema>;

// 8. approval (normalised view per API_CONTRACT §6.2)
export const ApprovalTypeSchema = z.enum([
  'auto-review-approval',
  'local-tool-permission',
  'connector-grant',
  'virtual-card-approval',
  'meeting-join-consent',
  'cookie-origin-approval',
  'publish-approval',
  'x-money-challenge',
  'credential-request',
]);
export type ApprovalType = z.infer<typeof ApprovalTypeSchema>;

export const ApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'denied',
  'expired',
  'always-allowed',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalActionSchema = z.object({
  id: z.enum(['deny', 'allow-once', 'always']),
  label: z.string(),
});
export type ApprovalAction = z.infer<typeof ApprovalActionSchema>;

export const ApprovalSourceSchema = z.object({
  kind: z.string().min(1),
  subagentId: z.string().optional(),
  subagentType: z.string().optional(),
  workerName: z.string().optional(),
  taskSummary: z.string().optional(),
}).passthrough();
export type ApprovalSource = z.infer<typeof ApprovalSourceSchema>;

export const ApprovalTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('approval'),
  requestId: z.string().min(1),
  approvalType: ApprovalTypeSchema,
  status: ApprovalStatusSchema,
  toolName: z.string().optional(),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  detail: z.string().optional(),
  reason: z.string().optional(),
  command: z.string().optional(),
  caution: z.string().optional(),
  rulePreview: z.string().optional(),
  surface: z.string().optional(),
  approvalGroupId: z.string().optional(),
  source: ApprovalSourceSchema.optional(),
  expiresAtMs: z.number().nonnegative().optional(),
  decisionAtMs: z.number().nonnegative().optional(),
  actions: z.array(ApprovalActionSchema).optional(),
}).passthrough();
export type ApprovalTranscriptEntry = z.infer<typeof ApprovalTranscriptEntrySchema>;

// 9. form (normalised view per API_CONTRACT §6.2)
export const FormFieldSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  type: z.enum(['text', 'textarea', 'select', 'multi-select', 'boolean', 'number', 'secret']),
  required: z.boolean().optional(),
  placeholder: z.string().optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  defaultValue: z.unknown().optional(),
});
export type FormField = z.infer<typeof FormFieldSchema>;

export const WidgetStepSchema = z.object({
  id: z.string().optional(),
  prompt: z.string(),
  helpText: z.string().optional(),
  description: z.string().optional(),
  options: z.array(z.unknown()).default([]),
  multiSelect: z.boolean().optional(),
  allowCustom: z.boolean().optional(),
}).passthrough();
export type WidgetStep = z.infer<typeof WidgetStepSchema>;

export const FormTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('form'),
  requestId: z.string().min(1),
  formType: z.enum(['widget', 'user-form']).default('user-form'),
  formId: z.string().optional(),
  prompt: z.string().optional(),
  helpText: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  fields: z.array(FormFieldSchema).default([]),
  options: z.array(z.unknown()).optional(),
  multiSelect: z.boolean().optional(),
  allowCustom: z.boolean().optional(),
  steps: z.array(WidgetStepSchema).optional(),
  status: z.enum(['pending', 'submitted', 'dismissed']).default('pending'),
  resolved: z.boolean().default(false),
  value: z.unknown().optional(),
  resolution: z.record(z.string(), z.unknown()).nullable().optional(),
}).passthrough();
export type FormTranscriptEntry = z.infer<typeof FormTranscriptEntrySchema>;

// 10. handoff (normalised view per API_CONTRACT §6.2)
export const HandoffTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('handoff'),
  boxId: z.string().optional(),
  target: z.enum(['box', 'user']).default('user'),
  vncUrl: z.string().optional(),
  reason: z.string(),
  status: z.enum(['pending', 'active', 'resolved']).default('active'),
  resolved: z.boolean().default(false),
}).passthrough();
export type HandoffTranscriptEntry = z.infer<typeof HandoffTranscriptEntrySchema>;

// 11. subagent (normalised view per API_CONTRACT §6.2)
export const SubagentTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('subagent'),
  workId: z.string().min(1),
  subagentId: z.string().optional(),
  name: z.string().optional(),
  title: z.string(),
  status: z.enum(['running', 'done', 'completed', 'error', 'failed', 'cancelled']),
  elapsedMs: z.number().nonnegative().optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
  stalled: z.boolean().optional(),
  lastActivity: z.string().optional(),
  summary: z.string().optional(),
}).passthrough();
export type SubagentTranscriptEntry = z.infer<typeof SubagentTranscriptEntrySchema>;

// 12. context-compaction (wire)
export const AnchoredCompactionSummarySchema = z.object({
  standing: z.array(z.string()).default([]),
  decisions: z.array(z.string()).default([]),
  facts: z.array(z.string()).default([]),
  recent: z.string().default(''),
});
export type AnchoredCompactionSummary = z.infer<typeof AnchoredCompactionSummarySchema>;

export const ContextCompactionTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('context-compaction'),
  summary: z.string().optional(),
  anchoredSummary: AnchoredCompactionSummarySchema.optional(),
  compactedEntriesCount: z.number().int().nonnegative().optional(),
  tokensBefore: z.number().int().nonnegative().optional(),
  tokensAfter: z.number().int().nonnegative().optional(),
  forced: z.boolean().optional(),
}).passthrough();
export type ContextCompactionTranscriptEntry = z.infer<
  typeof ContextCompactionTranscriptEntrySchema
>;

// 13. turn-started (wire)
export const TurnStartedTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('turn-started'),
  turnId: z.string().optional(),
  model: z.string().optional(),
  profileId: z.string().optional(),
  steeredEntryIds: z.array(z.string()).optional(),
  targetUserSeq: z.number().int().positive().optional(),
}).passthrough();
export type TurnStartedTranscriptEntry = z.infer<typeof TurnStartedTranscriptEntrySchema>;

// 14. turn-ended (wire)
export const TurnEndedTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('turn-ended'),
  turnId: z.string().optional(),
  status: z.enum(['ok', 'completed', 'error', 'cancelled', 'interrupted']),
  error: z.string().optional(),
  reportReason: SendToUserReasonSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
  steeredEntryIds: z.array(z.string()).optional(),
  targetUserSeq: z.number().int().positive().optional(),
  usage: z
    .object({
      input: z.number().int().nonnegative(),
      output: z.number().int().nonnegative(),
      cached: z.number().int().nonnegative().optional(),
      reasoning: z.number().int().nonnegative().optional(),
      total: z.number().int().nonnegative(),
    })
    .optional(),
}).passthrough();
export type TurnEndedTranscriptEntry = z.infer<typeof TurnEndedTranscriptEntrySchema>;

// 15. render-card (structured rich domain card)
export const RenderCardTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('render-card'),
  cardType: z.string().min(1),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  summary: z.string().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
  card: RenderCardPayloadSchema.optional(),
}).passthrough();
export type RenderCardTranscriptEntry = z.infer<typeof RenderCardTranscriptEntrySchema>;

// 16. topic-divider (soft-archive topic boundary marker)
export const TopicDividerTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('topic-divider'),
  epoch: z.number().int().nonnegative(),
  previousEpoch: z.number().int().nonnegative(),
  carrySummary: z.boolean().optional(),
  carriedSummaryPreview: z.string().optional(),
  title: z.string().optional(),
}).passthrough();
export type TopicDividerTranscriptEntry = z.infer<typeof TopicDividerTranscriptEntrySchema>;

export const TranscriptEntrySchema = z.discriminatedUnion('kind', [
  MessageTranscriptEntrySchema,
  SendMessageTranscriptEntrySchema,
  AgentMessageTranscriptEntrySchema,
  UserAttachmentTranscriptEntrySchema,
  ReasoningTranscriptEntrySchema,
  ToolCallTranscriptEntrySchema,
  ToolResultTranscriptEntrySchema,
  ApprovalTranscriptEntrySchema,
  FormTranscriptEntrySchema,
  HandoffTranscriptEntrySchema,
  SubagentTranscriptEntrySchema,
  ContextCompactionTranscriptEntrySchema,
  TurnStartedTranscriptEntrySchema,
  TurnEndedTranscriptEntrySchema,
]);
export type TranscriptEntry = z.infer<typeof TranscriptEntrySchema>;

/** Tolerant wire entry schema: keeps unknown kinds and ignored internal kinds for forward-compatibility. */
export const UnknownWireTranscriptEntrySchema = z
  .object({
    kind: z.string().min(1),
    id: z.string().min(1).optional(),
    seq: z.number().optional(),
    timestampMs: z.number().optional(),
  })
  .passthrough();
export type UnknownWireTranscriptEntry = z.infer<typeof UnknownWireTranscriptEntrySchema>;

export const TolerantTranscriptEntrySchema = z.union([
  TranscriptEntrySchema,
  RenderCardTranscriptEntrySchema,
  TopicDividerTranscriptEntrySchema,
  UnknownWireTranscriptEntrySchema,
]);
export type TolerantTranscriptEntry = z.infer<typeof TolerantTranscriptEntrySchema>;

export const SendPromptRequestSchema = z.object({
  agentId: z.string().min(1),
  clientNonce: z.string().min(1),
  prompt: z.string().max(256 * 1024).default(''),
  attachmentPaths: z.array(z.string()).max(64).optional(),
  attachmentNames: z.array(z.string()).max(64).optional(),
  directAddressedAcceptance: z.boolean().optional(),
  replyTo: z.string().optional(),
});
export type SendPromptRequest = z.infer<typeof SendPromptRequestSchema>;

export const SendPromptResponseSchema = z.object({
  accepted: z.boolean(),
  nonce: z.string().optional(),
  messageId: z.string().optional(),
  entries: z.array(z.unknown()).optional(),
}).passthrough();
export type SendPromptResponse = z.infer<typeof SendPromptResponseSchema>;

export const TranscriptWindowRequestSchema = z.object({
  id: z.string().min(1).max(256),
  beforeSeq: z.number().int().nonnegative().optional(),
  afterSeq: z.number().int().nonnegative().optional(),
  threadRootId: z.string().min(1).max(256).optional(),
  limit: z.number().int().positive().max(5000).optional(),
});
export type TranscriptWindowRequest = z.infer<typeof TranscriptWindowRequestSchema>;

export const TranscriptWindowResponseSchema = z.object({
  entries: z.array(TolerantTranscriptEntrySchema),
  nextBeforeSeq: z.number().nullable().optional(),
  hasMoreBefore: z.boolean().optional(),
  unreadCount: z.number().int().nonnegative().optional(),
  lastReadEntryId: z.string().nullable().optional(),
  threadCounts: z.record(z.string(), z.number().int().nonnegative()).optional(),
  cloudAgentPeerIds: z.array(z.string()).optional(),
}).passthrough();
export type TranscriptWindowResponse = z.infer<typeof TranscriptWindowResponseSchema>;

export const ResolveApprovalRequestSchema = z.object({
  agentId: z.string().min(1),
  entryId: z.string().min(1),
  approvalType: ApprovalTypeSchema,
  requestId: z.string().min(1).optional(),
  decision: z.enum(['allow', 'allow-once', 'deny', 'always']),
});
export type ResolveApprovalRequest = z.infer<typeof ResolveApprovalRequestSchema>;

export const SubmitUserFormRequestSchema = z.object({
  agentId: z.string().min(1).max(256),
  entryId: z.string().min(1).max(256),
  requestId: z.string().min(1).max(256).optional(),
  values: z
    .record(z.string().min(1).max(256), z.unknown())
    .refine(
      (obj) =>
        Object.keys(obj).length <= 256 &&
        Object.values(obj).every((v) => typeof v !== 'string' || v.length <= 64 * 1024),
      'values must have at most 256 keys and string values <= 64 KiB',
    ),
});
export type SubmitUserFormRequest = z.infer<typeof SubmitUserFormRequestSchema>;

export const VoiceCallTurnSchema = z.object({
  speaker: z.enum(['user', 'assistant']),
  text: z.string(),
  timestampMs: z.number().nonnegative(),
  hasCachedAudio: z.boolean().optional(),
}).passthrough();
export type VoiceCallTurn = z.infer<typeof VoiceCallTurnSchema>;

export const VoiceCallReceiptTranscriptEntrySchema = z.object({
  ...BaseTranscriptFields,
  kind: z.literal('voice-call'),
  callId: z.string().min(1),
  startedAtMs: z.number().nonnegative(),
  endedAtMs: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  turns: z.array(VoiceCallTurnSchema).default([]),
  summary: z.string().optional(),
  message: z
    .object({
      type: z.literal('voice-call-receipt'),
      callId: z.string().min(1),
      startedAtMs: z.number().nonnegative(),
      endedAtMs: z.number().nonnegative(),
      durationMs: z.number().nonnegative(),
      turns: z.array(VoiceCallTurnSchema).default([]),
      summary: z.string().optional(),
    })
    .passthrough()
    .optional(),
}).passthrough();
export type VoiceCallReceiptTranscriptEntry = z.infer<typeof VoiceCallReceiptTranscriptEntrySchema>;

export const EditMessageRequestSchema = z.object({
  agentId: z.string().min(1),
  entryId: z.string().min(1),
  content: z.string().min(1).max(256 * 1024),
  rerun: z.boolean().optional(),
});
export type EditMessageRequest = z.infer<typeof EditMessageRequestSchema>;

export const EditMessageResponseSchema = z.object({
  ok: z.boolean(),
  agentId: z.string().min(1),
  entry: TolerantTranscriptEntrySchema,
  rerun: z.boolean(),
  branchedIds: z.array(z.string()),
}).passthrough();
export type EditMessageResponse = z.infer<typeof EditMessageResponseSchema>;

export const RegenerateMessageRequestSchema = z.object({
  agentId: z.string().min(1),
  entryId: z.string().min(1).optional(),
});
export type RegenerateMessageRequest = z.infer<typeof RegenerateMessageRequestSchema>;

export const RegenerateMessageResponseSchema = z.object({
  ok: z.boolean(),
  accepted: z.boolean(),
  agentId: z.string().min(1),
  branchedIds: z.array(z.string()),
}).passthrough();
export type RegenerateMessageResponse = z.infer<typeof RegenerateMessageResponseSchema>;

export const BranchConversationRequestSchema = z.object({
  id: z.string().min(1),
  toEntryId: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
});
export type BranchConversationRequest = z.infer<typeof BranchConversationRequestSchema>;
