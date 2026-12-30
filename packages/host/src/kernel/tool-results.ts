import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { BoxManager } from '../box/client.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  ToolJournalPersistenceError,
  formatSpillText,
  type ToolJournalRunResult,
  type ToolSpillStore,
} from './engine/index.js';
import { sliceEndUtf16Safe, truncateUtf16Safe } from '../util/text-safe.js';
import type { ToolExecutionResult } from './tools.js';
import { workspaceFileView, workspaceReadSpill, workspaceRows, workspaceSpill, WORKSPACE_PREVIEW_BYTES } from './workspace-tool-output.js';

const LIVE_TOOL_RESULT_MAX_BYTES = 32_768;

export function capToolResultContent(
  raw: unknown,
  spillOpts?: { spillStore?: ToolSpillStore; agentId?: string; toolName?: string; onSpill?: () => void; replay?: boolean },
): string {
  const rows = workspaceRows(spillOpts?.toolName, raw);
  const view = rows ? { ...rows.header, [rows.field]: rows.rows } : workspaceFileView(spillOpts?.toolName, raw);
  const s = typeof view === 'string' ? view : JSON.stringify(view ?? '');
  const bytes = Buffer.byteLength(s);
  if (bytes <= (rows ? WORKSPACE_PREVIEW_BYTES : LIVE_TOOL_RESULT_MAX_BYTES)) return s;
  if (spillOpts?.spillStore && spillOpts.agentId) {
    try {
      const workspace = rows ? workspaceSpill(rows) : workspaceReadSpill(spillOpts.toolName, raw);
      const text = workspace?.text ?? formatSpillText(raw, s);
      const { spillStore, agentId, toolName = 'tool', replay } = spillOpts;
      const rec = replay ? spillStore.findExisting(agentId, toolName, text) : spillStore.save(agentId, toolName, text);
      if (rec) {
        if (!replay) spillOpts.onSpill?.();
        if (workspace) return workspace.preview(rec.spillId);
        // Command logs often repeat for thousands of lines. Keep the exit/session
        // metadata and final diagnostics inline, with the full log searchable by ID.
        const command = rec.toolName === 'box_exec' || rec.toolName === 'await_shell';
        return spillStore.formatPreview(text, rec, command ? { headChars: 256, tailChars: 256 } : {});
      }
    } catch {
      // fall through to inline truncation
    }
  }
  if (bytes <= LIVE_TOOL_RESULT_MAX_BYTES) return s;
  return `${truncateUtf16Safe(s, 24_000)}\n...[truncated at 32 KB]...\n${sliceEndUtf16Safe(s, 4_000)}`;
}

export function journalFailure(err: ToolJournalPersistenceError) {
  return {
    ok: false, error: err.message, code: err.code, phase: err.phase,
    executionStatus: err.executionStatus, automaticReplayBlocked: err.automaticReplayBlocked,
  };
}

/** Preserve the recovery policy in the tool result seen by the model and transcript.
 * Keep storage diagnostics (which can contain SQL or local paths) inside the Host. */
export async function journaledToolResult(
  pending: Promise<ToolJournalRunResult<ToolExecutionResult>>,
  steered?: () => boolean,
): Promise<ToolExecutionResult> {
  try {
    const result = await pending;
    if (result.status !== 'unknown') return result.value;
    if (steered?.()) {
      return {
        output: {
          ok: false, cancelledByUserSteer: true,
          error: 'This tool call was interrupted immediately because the user sent a stop/redirect directive. Read the user message next and adjust your approach.',
        },
        isError: true,
      };
    }
    return {
      output: { error: result.value.message, executionStatus: 'unknown', automaticReplayBlocked: true },
      isError: true,
    };
  } catch (err) {
    if (!(err instanceof ToolJournalPersistenceError)) throw err;
    return { output: journalFailure(err), isError: true };
  }
}

export function interruptedToolReceipt(pivoted = false) {
  return {
    ok: false, interrupted: true, ...(pivoted ? { cancelledByUserSteer: true } : {}),
    error: 'Interrupted. Verify external state before repeating this action.',
  };
}

interface ToolResultPublisherDeps {
  db: HostDatabase;
  bus: EventBus;
  boxManager: BoxManager;
}

/** Publish tool artifacts and interrupted receipts against the active transcript branch. */
export class ToolResultPublisher {
  constructor(private readonly deps: ToolResultPublisherDeps) {}

  /** Rollback keeps the old branch on disk. Cleanup must never upsert it back into view. */
  hasActiveEntry(agentId: string, entryId: string): boolean {
    if (!this.deps.db.db.open) return false;
    const row = this.deps.db.getTranscriptEntry(agentId, entryId);
    return Boolean(row && !(row as { branched?: boolean }).branched);
  }

  closeInterruptedCall(
    agentId: string, ownerUserId: string, requestId: string, toolCallId: string,
    entry: TolerantTranscriptEntry, receipt = interruptedToolReceipt(),
  ): void {
    if (!entry.id || !this.hasActiveEntry(agentId, entry.id)) return;
    const stopped = this.deps.db.updateTranscriptEntry(agentId, { ...entry, status: 'error' });
    const result = this.deps.db.appendTranscriptEntry(agentId, {
      kind: 'tool-result', id: `tr-${uuid().slice(0, 12)}`, toolCallId,
      ...(entry.kind === 'tool-call' && entry.groupSpeakerId ? { groupSpeakerId: entry.groupSpeakerId } : {}),
      output: receipt, isError: true, requestId, timestampMs: Date.now(),
    });
    const scope = { ownerUserId, agentId };
    this.deps.bus.publish('transcript', { type: 'updated', agentId, entry: stopped }, scope);
    this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: result }, scope);
  }

  async publishToolArtifacts(
    agentId: string,
    ownerUserId: string,
    requestId: string,
    execRes: ToolExecutionResult,
    author?: { id: string; name: string; kind: 'agent' },
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    if (execRes.imageAttachment) {
      const captionText = execRes.imageAttachment.caption?.trim() ?? '';
      const imgEntry = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'send-message',
        id: `img-${uuid().slice(0, 12)}`,
        streaming: false,
        requestId,
        ...(author ? { author } : {}),
        message: {
          type: 'image',
          content: captionText,
          attachments: [
            {
              kind: 'image',
              path: execRes.imageAttachment.path,
              fileName: execRes.imageAttachment.fileName,
              mimeType: execRes.imageAttachment.mimeType,
              width: execRes.imageAttachment.width,
              height: execRes.imageAttachment.height,
              sizeBytes: execRes.imageAttachment.sizeBytes,
              ...(captionText ? { caption: captionText } : {}),
            },
          ],
        },
        timestampMs: Date.now(),
      });
      this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: imgEntry }, { ownerUserId, agentId });
    }

    if (execRes.fileAttachment) {
      const fileEntry = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'send-message',
        id: `file-${uuid().slice(0, 12)}`,
        streaming: false,
        requestId,
        ...(author ? { author } : {}),
        message: {
          type: 'file',
          content: execRes.fileAttachment.caption ?? '',
          attachments: [
            {
              kind: 'file',
              path: execRes.fileAttachment.path,
              fileName: execRes.fileAttachment.fileName,
              mimeType: execRes.fileAttachment.mimeType,
              sizeBytes: execRes.fileAttachment.sizeBytes,
            },
          ],
        },
        timestampMs: Date.now(),
      });
      this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: fileEntry }, { ownerUserId, agentId });
    }

    if (execRes.voiceAttachment) {
      const voiceEntry = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'send-message',
        id: `voice-${uuid().slice(0, 12)}`,
        streaming: false,
        requestId,
        voice_memo: true,
        ...(author ? { author } : {}),
        message: {
          type: 'voice',
          voice_memo: true,
          content: '',
          attachments: [
            {
              kind: 'audio',
              path: execRes.voiceAttachment.path,
              fileName: execRes.voiceAttachment.fileName,
              mimeType: execRes.voiceAttachment.mimeType,
              sizeBytes: execRes.voiceAttachment.sizeBytes,
              durationMs: execRes.voiceAttachment.durationMs,
              transcript: execRes.voiceAttachment.transcript,
              audioStatus: 'ready',
            },
          ],
        },
        timestampMs: Date.now(),
      });
      this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: voiceEntry }, { ownerUserId, agentId });
    }

    if (execRes.videoAttachment) {
      const captionText = execRes.videoAttachment.caption?.trim() ?? '';
      const videoEntry = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'send-message',
        id: `vid-${uuid().slice(0, 12)}`,
        streaming: false,
        requestId,
        ...(author ? { author } : {}),
        message: {
          type: 'video',
          content: captionText,
          attachments: [
            {
              kind: 'video',
              path: execRes.videoAttachment.path,
              fileName: execRes.videoAttachment.fileName,
              mimeType: execRes.videoAttachment.mimeType,
              sizeBytes: execRes.videoAttachment.sizeBytes,
              ...(captionText ? { caption: captionText } : {}),
            },
          ],
        },
        timestampMs: Date.now(),
      });
      this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: videoEntry }, { ownerUserId, agentId });
    }

    if (execRes.handoffCard) {
      const handoffEntry = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'handoff',
        id: `hoff-${uuid().slice(0, 12)}`,
        boxId: execRes.handoffCard.boxId,
        target: 'user',
        vncUrl: execRes.handoffCard.vncUrl,
        reason: execRes.handoffCard.reason,
        status: 'active',
        resolved: false,
        requestId,
        ...(author ? { author } : {}),
        timestampMs: Date.now(),
      });
      this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: handoffEntry }, { ownerUserId, agentId });
      const boxStatus = await this.deps.boxManager.getStatus(agentId);
      if (signal?.aborted) return;
      this.deps.bus.publish('forever-box', boxStatus, { ownerUserId, agentId });
    }

    if (execRes.renderedCard) {
      const cardEntry = this.deps.db.appendTranscriptEntry(agentId, {
        kind: 'render-card',
        id: `card-${uuid().slice(0, 12)}`,
        cardType: execRes.renderedCard.cardType,
        ...(execRes.renderedCard.title ? { title: execRes.renderedCard.title } : {}),
        ...(execRes.renderedCard.subtitle ? { subtitle: execRes.renderedCard.subtitle } : {}),
        ...(execRes.renderedCard.summary ? { summary: execRes.renderedCard.summary } : {}),
        data: execRes.renderedCard.data,
        requestId,
        ...(author ? { author } : {}),
        timestampMs: Date.now(),
      });
      this.deps.bus.publish('transcript', { type: 'appended', agentId, entry: cardEntry }, { ownerUserId, agentId });
    }
  }
}
