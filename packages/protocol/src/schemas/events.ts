import { z } from 'zod';
import { AgentSummarySchema, HostSettingsSchema, parseTolerantAgentSummary } from './agent.js';
import { NotificationItemSchema, SendToUserReasonSchema, WorkerOutcomeReasonSchema } from './common.js';
import { TolerantTranscriptEntrySchema } from './transcript.js';

export const SseChannelSchema = z.enum([
  'agents',
  'agent-upserted',
  'agent-deleted',
  'transcript',
  'host-settings',
  'model-config',
  'box-disk-pressure',
  'forever-box',
  'automations',
  'workflows',
  'outline',
  'todos',
  'reasoning',
  'task-progress',
  'voice-call-nudge',
  'incoming-call',
  'activity-inbox',
  'mcp-servers',
  'mcp-auth',
  'messages-grants',
  'teach-recording',
  'tray',
  'skills-review',
  'voice-transfer',
  'cloud-agent-update',
  'coordinator-transport-state',
  'transport-connected',
  'agent-run',
  'agent-transcript',
  'agent-state',
  'profile',
  'notifications-read',
  'app-update',
  'web-updated',
  'host-updating',
  'desktop-update-status',
  'desktop-update-command',
  'box-updating',
  'agents-changed',
  'memory-updated',
]);
export type SseChannel = z.infer<typeof SseChannelSchema>;
export const SseEventTypeSchema = SseChannelSchema;
export type SseEventType = SseChannel;

export const TranscriptSsePayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('appended'),
    agentId: z.string().min(1),
    entry: TolerantTranscriptEntrySchema,
  }),
  z.object({
    type: z.literal('updated'),
    agentId: z.string().min(1),
    entry: TolerantTranscriptEntrySchema,
  }),
  z.object({
    type: z.literal('snapshot'),
    activeAgentId: z.string().nullable().optional().default('').transform((v) => v ?? ''),
    entries: z.array(TolerantTranscriptEntrySchema),
    nextBeforeSeq: z.number().int().nonnegative().nullable().optional(),
  }),
  z.object({
    type: z.literal('removed'),
    agentId: z.string().min(1),
    entryIds: z.array(z.string().min(1)),
  }),
]);
export type TranscriptSsePayload = z.infer<typeof TranscriptSsePayloadSchema>;

const optNullableStr = () =>
  z.preprocess((v) => (v === null ? undefined : v), z.string().optional());

export const HostSseEnvelopeSchema = z.discriminatedUnion('channel', [
  z.object({
    channel: z.literal('agents'),
    payload: z.object({
      agents: z.array(AgentSummarySchema),
      activeAgentId: optNullableStr(),
    }).passthrough(),
  }),
  z.object({
    channel: z.literal('agent-upserted'),
    payload: z.object({
      activeAgentId: optNullableStr(),
      agent: AgentSummarySchema,
    }).passthrough(),
  }),
  z.object({
    channel: z.literal('agent-deleted'),
    payload: z.object({
      id: z.string().min(1),
    }).passthrough(),
  }),
  z.object({
    channel: z.literal('memory-updated'),
    payload: z.object({
      agentId: optNullableStr(),
      userId: optNullableStr(),
      scope: z.string().optional(),
      action: z.string().optional(),
      source: z.string().optional(),
    }).passthrough(),
  }),
  z.object({
    channel: z.literal('transcript'),
    payload: TranscriptSsePayloadSchema,
  }),
  z.object({
    channel: z.literal('host-settings'),
    payload: z.union([
      HostSettingsSchema,
      z.object({ fields: z.array(z.string()) }),
    ]),
  }),
  z.object({
    channel: z.literal('model-config'),
    payload: z
      .object({
        revision: optNullableStr(),
        updatedAt: optNullableStr(),
        changedAgentId: optNullableStr(),
        scope: z.preprocess(
          (v) => (v === null ? undefined : v),
          z.enum(['all', 'models', 'api', 'media']).optional(),
        ),
      })
      .passthrough(),
  }),
  z.object({
    channel: z.literal('box-disk-pressure'),
    payload: z
      .object({
        level: optNullableStr(),
        freeBytes: z.number().optional(),
        totalBytes: z.number().optional(),
      })
      .passthrough()
      .nullable(),
  }),
  z.object({
    channel: z.literal('forever-box'),
    payload: z.object({ agentId: z.string(), state: z.string() }).passthrough(),
  }),
  z.object({
    channel: z.literal('automations'),
    payload: z.object({ agentId: optNullableStr() }).passthrough(),
  }),
  z.object({
    channel: z.literal('workflows'),
    payload: z.object({ agentId: optNullableStr() }).passthrough(),
  }),
  z.object({
    channel: z.literal('outline'),
    payload: z.object({ agentId: z.string() }).passthrough(),
  }),
  z.object({
    channel: z.literal('todos'),
    payload: z.object({ agentId: z.string(), items: z.array(z.unknown()).optional() }).passthrough(),
  }),
  z.object({
    channel: z.literal('reasoning'),
    payload: z.object({ agentId: z.string(), entryId: z.string(), delta: z.string() }).passthrough(),
  }),
  z.object({
    channel: z.literal('task-progress'),
    payload: z.object({ agentId: z.string(), snapshot: z.unknown() }).passthrough(),
  }),
  z.object({
    channel: z.literal('voice-call-nudge'),
    payload: z.object({ agentId: optNullableStr() }).passthrough(),
  }),
  z.object({
    channel: z.literal('incoming-call'),
    payload: z
      .object({
        action: z.enum(['ringing', 'accepted', 'declined', 'missed', 'cancelled']),
        callId: z.string().min(1),
        agentId: z.string().min(1),
        agentName: optNullableStr(),
        agentTitle: optNullableStr(),
        avatarColor: optNullableStr(),
        avatarShape: optNullableStr(),
        avatarStyle: optNullableStr(),
        avatarUrl: z.string().nullable().optional(),
        reason: optNullableStr(),
        openingLine: optNullableStr(),
        urgent: z.boolean().optional(),
        createdAtMs: z.number().optional(),
        expiresAtMs: z.number().optional(),
        acceptedByDeviceId: z.string().nullable().optional(),
      })
      .passthrough(),
  }),
  z.object({
    channel: z.literal('activity-inbox'),
    payload: z
      .object({
        action: z.enum(['created', 'updated', 'read-all']).optional(),
        itemId: optNullableStr(),
        agentId: z.string().nullable().optional(),
        statusHint: WorkerOutcomeReasonSchema.optional(),
        reason: SendToUserReasonSchema.optional(),
        needsAttention: z.boolean().optional(),
      })
      .passthrough(),
  }),
  z.object({
    channel: z.literal('mcp-servers'),
    payload: z.record(z.string(), z.unknown()),
  }),
  z.object({
    channel: z.literal('mcp-auth'),
    payload: z.record(z.string(), z.unknown()),
  }),
  z.object({
    channel: z.literal('messages-grants'),
    payload: z.record(z.string(), z.unknown()),
  }),
  z.object({
    channel: z.literal('teach-recording'),
    payload: z.object({ agentId: optNullableStr(), state: optNullableStr() }).passthrough(),
  }),
  z.object({
    channel: z.literal('tray'),
    payload: z.object({ trays: z.array(z.unknown()).optional() }).passthrough(),
  }),
  z.object({
    channel: z.literal('skills-review'),
    payload: z.object({ agentId: optNullableStr(), reviewId: optNullableStr(), status: optNullableStr() }).passthrough(),
  }),
  z.object({
    channel: z.literal('voice-transfer'),
    payload: z.object({
      callId: optNullableStr(),
      fromAgentId: optNullableStr(),
      toAgentId: optNullableStr(),
      handoffGreeting: optNullableStr(),
    }).passthrough(),
  }),
  z.object({
    channel: z.literal('cloud-agent-update'),
    payload: z.record(z.string(), z.unknown()),
  }),
  z.object({
    channel: z.literal('coordinator-transport-state'),
    payload: z.object({ state: z.string() }),
  }),
  z.object({
    channel: z.literal('transport-connected'),
    payload: z.object({ generation: z.number() }),
  }),
  z.object({
    channel: z.literal('agent-run'),
    payload: z.object({
      agentId: z.string(),
      runId: z.string(),
      status: z.string(),
      prompt: z.string().optional(),
      attachmentPaths: z.array(z.string()).optional(),
    }),
  }),
  z.object({
    channel: z.literal('agent-transcript'),
    payload: z.object({
      agentId: z.string(),
      runId: z.string(),
      messageId: z.string(),
      role: z.string(),
      delta: z.string(),
      done: z.boolean(),
    }),
  }),
  z.object({
    channel: z.literal('agent-state'),
    payload: z.object({
      agentId: z.string(),
      status: z.string(),
    }),
  }),
  z.object({
    channel: z.literal('profile'),
    payload: z.record(z.string(), z.unknown()),
  }),
  z.object({
    channel: z.literal('notifications-read'),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    channel: z.literal('app-update'),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    channel: z.literal('web-updated'),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    channel: z.literal('host-updating'),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    channel: z.literal('desktop-update-status'),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    channel: z.literal('desktop-update-command'),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    channel: z.literal('box-updating'),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    channel: z.literal('agents-changed'),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
]);
export type HostSseEnvelope = z.infer<typeof HostSseEnvelopeSchema>;

export function parseHostSseEnvelope(
  raw: unknown,
  fallbackChannel?: string,
): HostSseEnvelope | null {
  let candidate: Record<string, unknown> | null = null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.channel === 'string' && rec.channel.trim()) {
      candidate = rec;
    }
  }
  if (!candidate && fallbackChannel && fallbackChannel !== 'message') {
    candidate = { channel: fallbackChannel, payload: raw };
  }
  if (!candidate) return null;

  const strict = HostSseEnvelopeSchema.safeParse(candidate);
  if (strict.success) {
    return strict.data;
  }

  const ch = typeof candidate.channel === 'string' ? candidate.channel : '';
  const payload = candidate.payload;

  if (ch === 'agents') {
    const payloadRec = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
    const rawList = Array.isArray(payload)
      ? payload
      : Array.isArray(payloadRec?.agents)
        ? payloadRec.agents
        : null;
    if (rawList) {
      const agents = rawList
        .map((item) => parseTolerantAgentSummary(item))
        .filter((a): a is NonNullable<typeof a> => a !== null);
      const activeAgentId =
        typeof payloadRec?.activeAgentId === 'string' ? payloadRec.activeAgentId : undefined;
      return {
        channel: 'agents',
        payload: {
          agents,
          ...(activeAgentId !== undefined ? { activeAgentId } : {}),
        },
      };
    }
  }

  if (ch === 'agent-upserted') {
    const payloadRec = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
    const rawAgent = payloadRec && 'agent' in payloadRec ? payloadRec.agent : payload;
    const agent = parseTolerantAgentSummary(rawAgent);
    if (agent) {
      const activeAgentId =
        typeof payloadRec?.activeAgentId === 'string' ? payloadRec.activeAgentId : undefined;
      return {
        channel: 'agent-upserted',
        payload: {
          agent,
          ...(activeAgentId !== undefined ? { activeAgentId } : {}),
        },
      };
    }
  }

  if (ch === 'agent-deleted') {
    const payloadRec = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
    const rawId = payloadRec?.id ?? payloadRec?.agentId;
    if (typeof rawId === 'string' && rawId.trim()) {
      return {
        channel: 'agent-deleted',
        payload: { id: rawId },
      };
    }
  }

  return null;
}

export const NotificationSseEventSchema = NotificationItemSchema;
export type NotificationSseEvent = z.infer<typeof NotificationSseEventSchema>;
