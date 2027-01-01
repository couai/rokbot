import type { PendingAction } from './schemas/agent.js';
import {
  ApprovalTypeSchema,
  type ApprovalSource,
  type ApprovalStatus,
  type ApprovalTranscriptEntry,
  type ApprovalType,
  type FormField,
  type FormTranscriptEntry,
  type RenderCardTranscriptEntry,
  type SendMessageTranscriptEntry,
  type TolerantTranscriptEntry,
  type WidgetStep,
} from './schemas/transcript.js';

const APPROVAL_TYPE_SET = new Set<string>(ApprovalTypeSchema.options);

const NON_DELETABLE_KINDS = new Set([
  'request-id',
  'tool-call',
  'tool-result',
  'reasoning',
  'thinking',
  'status',
  'context-compaction',
  'memory-extraction',
  'introduction-pending',
  'runner-event',
  'turn-started',
  'turn-ended',
  'approval',
  'form',
  'handoff',
  'subagent',
  'render-card',
]);

const CHAT_ENTRY_KINDS = new Set(['message', 'send-message', 'user-attachment', 'approval', 'form', 'render-card']);
const QUESTION_SUPERSEDED_MS = 120_000;

const canonicalEntries = new WeakSet<object>();
const canonicalTranscripts = new WeakSet<readonly TolerantTranscriptEntry[]>();

function readRecord(val: unknown): Record<string, unknown> | undefined {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function readString(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  const val = obj?.[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readNumber(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  const val = obj?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function readApprovalSource(
  box: Record<string, unknown> | undefined,
  msg: Record<string, unknown>,
): ApprovalSource | undefined {
  const raw = readRecord(box?.source) ?? readRecord(msg.source);
  const kind = readString(raw, 'kind');
  if (!kind) return undefined;
  return {
    kind,
    ...(readString(raw, 'subagentId') ? { subagentId: readString(raw, 'subagentId') } : {}),
    ...(readString(raw, 'subagentType') ? { subagentType: readString(raw, 'subagentType') } : {}),
    ...(readString(raw, 'workerName') ? { workerName: readString(raw, 'workerName') } : {}),
    ...(readString(raw, 'taskSummary') ? { taskSummary: readString(raw, 'taskSummary') } : {}),
  };
}

function approvalContainer(entry: SendMessageTranscriptEntry, type: ApprovalType): Record<string, unknown> | undefined {
  const msg = entry.message;
  if (type === 'local-tool-permission' || type === 'connector-grant') return readRecord(msg.ask);
  if (type === 'x-money-challenge') return readRecord(msg.challenge);
  if (type === 'credential-request') return readRecord(msg.credentialRequest);
  return readRecord(msg.approval);
}

function mapApprovalStatus(
  rawStatus: string | undefined,
  expiresAtMs: number | undefined,
  now: number,
  credentialResolution?: Record<string, unknown> | null,
): ApprovalStatus {
  if (credentialResolution) return 'approved';
  if (rawStatus === 'approved' || rawStatus === 'allowed') return 'approved';
  if (rawStatus === 'always' || rawStatus === 'always-allowed') return 'always-allowed';
  if (rawStatus === 'denied' || rawStatus === 'rejected') return 'denied';
  if (rawStatus === 'expired') return 'expired';
  if (expiresAtMs !== undefined && now >= expiresAtMs) return 'expired';
  return 'pending';
}

function resolveWireApprovalStatus(
  send: SendMessageTranscriptEntry,
  approvalType: ApprovalType,
  now: number,
  box = approvalContainer(send, approvalType),
): ApprovalStatus {
  const expiresAtMs = readNumber(box, 'expiresAtMs') ?? readNumber(box, 'expiresAt');
  return mapApprovalStatus(readString(box, 'status'), expiresAtMs, now, send.credentialResolution);
}

function isWireFormResolved(
  send: SendMessageTranscriptEntry,
  formType: 'widget' | 'user-form',
): boolean {
  return formType === 'widget'
    ? send.respondedValue != null || send.widgetDismissed === true
    : send.formResolution != null;
}

function getWidgetContainer(
  send: SendMessageTranscriptEntry,
  formType: 'widget' | 'user-form',
): Record<string, unknown> | undefined {
  return formType === 'widget'
    ? (readRecord(send.message.widget) ?? readRecord(send.message))
    : (readRecord(send.message.form) ?? readRecord(send.message));
}

function extractFormPrompt(
  send: SendMessageTranscriptEntry,
  container: Record<string, unknown> | undefined,
): string {
  return (
    readString(container, 'prompt') ??
    readString(send.message, 'title') ??
    readString(send.message, 'content') ??
    ''
  );
}

function hasValidWidgetSteps(steps: unknown): boolean {
  if (!Array.isArray(steps)) return false;
  for (let i = 0; i < steps.length; i += 1) {
    const rec = readRecord(steps[i]);
    if (rec && readString(rec, 'prompt')) return true;
  }
  return false;
}

/**
 * Normalises a wire transcript entry into the canonical 14-kind view per API_CONTRACT §6.2.
 * - Converts approval `send-message` cards into `{ kind: 'approval', ... }`
 * - Converts `widget` / `user-form` `send-message` cards into `{ kind: 'form', ... }`
 * - Maps legacy `thinking` to `reasoning`
 * - Preserves unknown and internal kinds unchanged
 */
export function normaliseTranscriptEntry(
  entry: TolerantTranscriptEntry,
  now = Date.now(),
): TolerantTranscriptEntry {
  if (!entry || typeof entry !== 'object') return entry;

  if (entry.kind !== 'thinking' && entry.kind !== 'send-message') {
    return entry;
  }

  if (canonicalEntries.has(entry)) {
    return entry;
  }

  if (entry.kind === 'thinking') {
    const rec = entry as Record<string, unknown>;
    return {
      ...rec,
      kind: 'reasoning',
      id: typeof rec.id === 'string' ? rec.id : 'thinking-entry',
      timestampMs: typeof rec.timestampMs === 'number' ? rec.timestampMs : now,
      content:
        typeof rec.content === 'string'
          ? rec.content
          : typeof rec.text === 'string'
            ? rec.text
            : '',
    } as TolerantTranscriptEntry;
  }

  const send = entry as SendMessageTranscriptEntry;
  const msgType = send.message?.type;

  if (typeof msgType === 'string' && APPROVAL_TYPE_SET.has(msgType)) {
    const approvalType = msgType as ApprovalType;
    const box = approvalContainer(send, approvalType);
    const expiresAtMs = readNumber(box, 'expiresAtMs') ?? readNumber(box, 'expiresAt');
    const requestId = readString(box, 'requestId') ?? readString(send.message, 'requestId') ?? send.requestId ?? send.id;
    const status = resolveWireApprovalStatus(send, approvalType, now, box);
    const title =
      readString(box, 'title') ??
      readString(box, 'summary') ??
      readString(send.message, 'title') ??
      readString(box, 'toolName') ??
      approvalType;
    const source = readApprovalSource(box, send.message);

    const normalised: ApprovalTranscriptEntry = {
      id: send.id,
      ...(send.seq !== undefined ? { seq: send.seq } : {}),
      timestampMs: send.timestampMs,
      ...(send.batchId !== undefined ? { batchId: send.batchId } : {}),
      ...(send.clientNonce !== undefined ? { clientNonce: send.clientNonce } : {}),
      ...(send.branched !== undefined ? { branched: send.branched } : {}),
      kind: 'approval',
      requestId,
      approvalType,
      status,
      ...(readString(box, 'toolName') ? { toolName: readString(box, 'toolName') } : {}),
      title,
      ...(readString(box, 'subtitle') ? { subtitle: readString(box, 'subtitle') } : {}),
      ...(readString(box, 'command') || readString(box, 'detail')
        ? { detail: readString(box, 'detail') ?? readString(box, 'command') }
        : {}),
      ...(readString(box, 'reason') ? { reason: readString(box, 'reason') } : {}),
      ...(readString(box, 'command') ? { command: readString(box, 'command') } : {}),
      ...(readString(box, 'caution') ?? readString(send.message, 'caution')
        ? { caution: readString(box, 'caution') ?? readString(send.message, 'caution') }
        : {}),
      ...(readString(box, 'rulePreview') ?? readString(send.message, 'rulePreview')
        ? { rulePreview: readString(box, 'rulePreview') ?? readString(send.message, 'rulePreview') }
        : {}),
      ...(readString(box, 'surface') ?? readString(send.message, 'surface')
        ? { surface: readString(box, 'surface') ?? readString(send.message, 'surface') }
        : {}),
      ...(readString(box, 'approvalGroupId') ?? readString(send.message, 'approvalGroupId')
        ? { approvalGroupId: readString(box, 'approvalGroupId') ?? readString(send.message, 'approvalGroupId') }
        : {}),
      ...(source ? { source } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      actions: [
        { id: 'deny', label: 'Deny' },
        { id: 'allow-once', label: 'Allow once' },
        { id: 'always', label: 'Always allow' },
      ],
    };
    return normalised;
  }

  if (msgType === 'widget' || msgType === 'user-form') {
    const container = getWidgetContainer(send, msgType);
    const prompt = extractFormPrompt(send, container);
    const rawFields = Array.isArray(container?.fields) ? (container.fields as FormField[]) : [];
    const rawOptions = Array.isArray(container?.options) ? container.options : undefined;
    const rawSteps = Array.isArray(container?.steps)
      ? container.steps
          .map((s): WidgetStep | null => {
            const rec = readRecord(s);
            const stepPrompt = readString(rec, 'prompt');
            if (!rec || !stepPrompt) return null;
            return {
              ...rec,
              prompt: stepPrompt,
              options: Array.isArray(rec.options) ? rec.options : [],
              ...(rec.multiSelect === true ? { multiSelect: true } : {}),
              ...(rec.allowCustom === true ? { allowCustom: true } : {}),
            };
          })
          .filter((s): s is WidgetStep => s !== null)
      : undefined;
    const multiSelect = container?.multiSelect === true;
    const allowCustom = container?.allowCustom === true;
    const resolved = isWireFormResolved(send, msgType);

    const normalised: FormTranscriptEntry = {
      id: send.id,
      ...(send.seq !== undefined ? { seq: send.seq } : {}),
      timestampMs: send.timestampMs,
      ...(send.batchId !== undefined ? { batchId: send.batchId } : {}),
      ...(send.clientNonce !== undefined ? { clientNonce: send.clientNonce } : {}),
      ...(send.branched !== undefined ? { branched: send.branched } : {}),
      kind: 'form',
      requestId: readString(container, 'requestId') ?? send.requestId ?? send.id,
      formType: msgType,
      prompt,
      ...(readString(container, 'helpText') ? { helpText: readString(container, 'helpText') } : {}),
      ...(readString(container, 'title') ? { title: readString(container, 'title') } : {}),
      ...(readString(container, 'description')
        ? { description: readString(container, 'description') }
        : {}),
      fields: rawFields,
      ...(rawOptions ? { options: rawOptions } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
      ...(allowCustom ? { allowCustom: true } : {}),
      ...(rawSteps && rawSteps.length > 0 ? { steps: rawSteps } : {}),
      status: send.widgetDismissed ? 'dismissed' : resolved ? 'submitted' : 'pending',
      resolved,
      ...(send.respondedValue !== undefined ? { value: send.respondedValue } : {}),
      ...(send.formResolution !== undefined ? { resolution: send.formResolution } : {}),
    };
    return normalised;
  }

  if (msgType === 'render-card' || readRecord(send.message.card)) {
    const card = readRecord(send.message.card) ?? readRecord(send.message);
    const cardType = readString(card, 'cardType') ?? readString(send.message, 'cardType') ?? 'mcp-app';
    const data = readRecord(card?.data) ?? {};
    const normalised: RenderCardTranscriptEntry = {
      id: send.id,
      ...(send.seq !== undefined ? { seq: send.seq } : {}),
      timestampMs: send.timestampMs,
      ...(send.batchId !== undefined ? { batchId: send.batchId } : {}),
      ...(send.clientNonce !== undefined ? { clientNonce: send.clientNonce } : {}),
      ...(send.branched !== undefined ? { branched: send.branched } : {}),
      kind: 'render-card',
      cardType,
      ...(readString(card, 'title') ?? readString(send.message, 'title')
        ? { title: readString(card, 'title') ?? readString(send.message, 'title') }
        : {}),
      ...(readString(card, 'subtitle') ? { subtitle: readString(card, 'subtitle') } : {}),
      ...(readString(card, 'summary') ? { summary: readString(card, 'summary') } : {}),
      data,
    };
    return normalised;
  }

  canonicalEntries.add(entry);
  return entry;
}

export function normaliseTranscript(
  entries: readonly TolerantTranscriptEntry[],
  now = Date.now(),
): TolerantTranscriptEntry[] {
  if (entries.length === 0) {
    return entries as TolerantTranscriptEntry[];
  }
  if (canonicalTranscripts.has(entries)) {
    return entries as TolerantTranscriptEntry[];
  }

  let out: TolerantTranscriptEntry[] | null = null;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const norm = normaliseTranscriptEntry(entry, now);
    if (out !== null) {
      out.push(norm);
    } else if (norm !== entry) {
      out = entries.slice(0, i);
      out.push(norm);
    }
  }

  if (out !== null) {
    Object.freeze(out);
    canonicalTranscripts.add(out);
    return out;
  }

  // Only memoize caller-provided arrays that are already frozen so in-place
  // mutations or same-length ring shifts on mutable arrays are never skipped.
  if (Object.isFrozen(entries)) {
    canonicalTranscripts.add(entries);
  }
  return entries as TolerantTranscriptEntry[];
}

/**
 * Returns true if the transcript entry is user-deletable per API_CONTRACT §6.4.
 */
export function isEntryDeletable(entry: TolerantTranscriptEntry): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.id !== 'string' || entry.id.trim().length === 0) return false;
  if (NON_DELETABLE_KINDS.has(entry.kind)) return false;
  if (entry.kind === 'message') {
    const role = (entry as { role?: unknown }).role;
    return role === 'user' || role === 'assistant';
  }
  if (entry.kind === 'send-message') {
    const msg = readRecord((entry as { message?: unknown }).message);
    const msgType = readString(msg, 'type');
    if (msgType && (APPROVAL_TYPE_SET.has(msgType) || msgType === 'widget' || msgType === 'user-form')) {
      return false;
    }
    return true;
  }
  return entry.kind === 'agent-message' || entry.kind === 'user-attachment';
}

/**
 * Derives `pendingAction` from a transcript tail per API_CONTRACT §6.3.
 */
export function derivePendingAction(
  entries: readonly TolerantTranscriptEntry[],
  now = Date.now(),
): PendingAction | null {
  let settledQuestions = false;
  let latestBotAt: number | null = null;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const raw = entries[i];
    if (!raw || typeof raw !== 'object' || !CHAT_ENTRY_KINDS.has(raw.kind)) continue;
    if ((raw as { branched?: boolean }).branched === true) continue;

    const ts = typeof raw.timestampMs === 'number' ? raw.timestampMs : 0;

    if (raw.kind === 'user-attachment') {
      settledQuestions = true;
      continue;
    }

    if (raw.kind === 'message') {
      if ((raw as { role?: string }).role === 'user') {
        settledQuestions = true;
        continue;
      }
    } else if (raw.kind === 'approval') {
      const apr = raw as ApprovalTranscriptEntry;
      if (apr.status === 'pending') {
        return { kind: 'approval', since: ts, entryId: apr.id };
      }
    } else if (raw.kind === 'form') {
      const form = raw as FormTranscriptEntry;
      if (form.resolved) {
        settledQuestions = true;
      } else {
        const superseded = latestBotAt !== null && latestBotAt - ts > QUESTION_SUPERSEDED_MS;
        const hasPrompt =
          form.formType === 'user-form' ||
          (form.prompt?.trim().length ?? 0) > 0 ||
          (form.steps?.length ?? 0) > 0;
        if (!settledQuestions && !superseded && hasPrompt) {
          return { kind: 'question', since: ts, entryId: form.id };
        }
      }
    } else if (raw.kind === 'send-message') {
      const send = raw as SendMessageTranscriptEntry;
      const msgType = send.message?.type;
      if (typeof msgType === 'string') {
        if (APPROVAL_TYPE_SET.has(msgType)) {
          if (resolveWireApprovalStatus(send, msgType as ApprovalType, now) === 'pending') {
            return { kind: 'approval', since: ts, entryId: send.id };
          }
        } else if (msgType === 'widget' || msgType === 'user-form') {
          if (isWireFormResolved(send, msgType)) {
            settledQuestions = true;
          } else {
            const superseded = latestBotAt !== null && latestBotAt - ts > QUESTION_SUPERSEDED_MS;
            let hasPrompt = msgType === 'user-form';
            if (!hasPrompt) {
              const container = getWidgetContainer(send, 'widget');
              hasPrompt =
                extractFormPrompt(send, container).trim().length > 0 ||
                hasValidWidgetSteps(container?.steps);
            }
            if (!settledQuestions && !superseded && hasPrompt) {
              return { kind: 'question', since: ts, entryId: send.id };
            }
          }
        }
      }
    }

    if (ts > 0 && latestBotAt === null) {
      latestBotAt = ts;
    }
  }

  return null;
}
