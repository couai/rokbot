import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { BoxManager } from '../box/client.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  ToolJournalPersistenceError,
  formatSpillText,
  type SpillRecord,
  type ToolJournalRunResult,
  type ToolSpillStore,
} from './engine/index.js';
import { sliceEndUtf16Safe, truncateUtf16Safe } from '../util/text-safe.js';
import type { ToolExecutionResult } from './tools.js';
import { workspaceFileView, workspaceReadSpill, workspaceRows, workspaceSpill, WORKSPACE_PREVIEW_BYTES, type WorkspaceRows } from './workspace-tool-output.js';

const LIVE_TOOL_RESULT_MAX_BYTES = 16_384;
/** Command streams repeat heavily and are fully searchable once spilled, so digest them early. */
const COMMAND_TOOL_RESULT_SPILL_BYTES = 8_192;
/** Semantic compression is the only step that costs a model call; keep it for genuinely huge output. */
export const SEMANTIC_COMPRESS_MIN_BYTES = 64 * 1024;
const COMPRESS_INPUT_HEAD_CHARS = 48_000;
const COMPRESS_INPUT_TAIL_CHARS = 16_000;
const COMPRESS_TIMEOUT_MS = 20_000;
const COMPRESS_CONCLUSION_MAX_CHARS = 2_000;
export const COMMAND_DIAGNOSTIC_MAX_LINES = 20;
/** A clean command run shows its newest lines instead of nothing at all. */
const COMMAND_TAIL_PREVIEW_LINES = 15;
const COMMAND_TAIL_PREVIEW_CHARS = 512;
const DIAGNOSTIC_LINE_CHARS = 200;
const DIAGNOSTIC_LINE_RE = /error|fail|warn/i;

export const TOOL_RESULT_COMPRESS_SYSTEM_PROMPT = [
  'You compress a tool result produced in the current turn, before the AI coding agent has read any of it.',
  'Your conclusion is the part of the output the agent sees first, so keep every detail it needs in order to act next.',
  'Reply in plain text with at most 6 short lines: first the outcome (what ran, exit status, failures, key numbers),',
  'then the few facts a developer needs to decide what to do next.',
  'Never invent facts that are not in the output. No preamble.',
].join(' ');

export function isCommandToolName(toolName: string | undefined): boolean {
  return toolName === 'box_exec' || toolName === 'await_shell';
}

interface ToolResultView {
  text: string;
  bytes: number;
  rows?: WorkspaceRows;
}

function serializeToolResult(toolName: string | undefined, raw: unknown): ToolResultView {
  const rows = workspaceRows(toolName, raw);
  const view = rows ? { ...rows.header, [rows.field]: rows.rows } : workspaceFileView(toolName, raw);
  const text = typeof view === 'string' ? view : JSON.stringify(view ?? '');
  return { text, bytes: Buffer.byteLength(text), rows };
}

/** Byte budget a result must exceed before the live loop spills it to disk. */
function spillThreshold(toolName: string | undefined, rows?: WorkspaceRows): number {
  if (rows) return WORKSPACE_PREVIEW_BYTES;
  return isCommandToolName(toolName) ? COMMAND_TOOL_RESULT_SPILL_BYTES : LIVE_TOOL_RESULT_MAX_BYTES;
}

function spillTextFor(toolName: string | undefined, raw: unknown, view: ToolResultView) {
  const workspace = view.rows ? workspaceSpill(view.rows) : workspaceReadSpill(toolName, raw);
  return { text: workspace?.text ?? formatSpillText(raw, view.text), workspace };
}

interface SpillLookupOptions { spillStore?: ToolSpillStore; agentId?: string; toolName?: string }

/** Read-only: replaying must never recreate an expired file or evict newer spills. */
function findReplayedSpill(text: string, opts: SpillLookupOptions): SpillRecord | undefined {
  if (!opts.spillStore || !opts.agentId) return undefined;
  try {
    return opts.spillStore.findExisting(opts.agentId, opts.toolName || 'tool', text);
  } catch {
    return undefined;
  }
}

function readNumberField(raw: unknown, key: string): number | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = (raw as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function commandFacts(raw: unknown, rec: SpillRecord): string {
  const exitCode = readNumberField(raw, 'exitCode');
  const durationMs = readNumberField(raw, 'durationMs');
  return [
    rec.toolName,
    exitCode !== undefined ? `exit=${exitCode}` : '',
    durationMs !== undefined ? `${Math.round(durationMs)}ms` : '',
    `${rec.lineCount} lines`,
    `${(rec.byteLength / 1024).toFixed(1)} KB`,
  ].filter(Boolean).join(' · ');
}

/** Outcome-bearing lines of a spilled text, numbered as ReadSpilledOutput offsets. */
export function extractDiagnosticLines(text: string, maxLines = COMMAND_DIAGNOSTIC_MAX_LINES): { shown: string[]; total: number } {
  const shown: string[] = [];
  let total = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!DIAGNOSTIC_LINE_RE.test(lines[i]!)) continue;
    total += 1;
    if (shown.length < maxLines) shown.push(`L${i + 1}: ${truncateUtf16Safe(lines[i]!.trim(), DIAGNOSTIC_LINE_CHARS)}`);
  }
  return { shown, total };
}

function formatDiagnosticLines(diagnostics: { shown: string[]; total: number }): string {
  if (diagnostics.total === 0) return 'No lines matched error|fail|warn.';
  const count = `showing ${diagnostics.shown.length} of ${diagnostics.total}`;
  return `Lines matching error|fail|warn (${count}):\n${diagnostics.shown.map((line) => `  ${line}`).join('\n')}`;
}

function formatSpillPointer(rec: SpillRecord): string {
  return `Full output: spillId="${rec.spillId}". Call ReadSpilledOutput({ spillId: "${rec.spillId}", offset, limit, grep }) to inspect specific sections.`;
}

/** Newest non-blank lines of a spilled text, oldest first, numbered as ReadSpilledOutput offsets. */
function tailPreviewLines(text: string): string[] {
  const lines = text.split('\n');
  const shown: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0 && shown.length < COMMAND_TAIL_PREVIEW_LINES; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const numbered = `L${i + 1}: ${truncateUtf16Safe(line, DIAGNOSTIC_LINE_CHARS)}`;
    if (shown.length > 0 && used + numbered.length + 1 > COMMAND_TAIL_PREVIEW_CHARS) break;
    shown.push(numbered);
    used += numbered.length + 1;
  }
  return shown.reverse();
}

function formatTailPreview(text: string): string {
  const shown = tailPreviewLines(text);
  return `Last ${shown.length} lines:\n${shown.map((line) => `  ${line}`).join('\n')}`;
}

/** Current-turn digest for a spilled command: status, duration, size, diagnostic lines, spill handle. */
function formatCommandDigest(raw: unknown, text: string, rec: SpillRecord): string {
  const diagnostics = extractDiagnosticLines(text);
  // A clean run has no diagnostic lines to quote; inline its tail so reading the outcome
  // does not cost an extra ReadSpilledOutput round-trip.
  const body = diagnostics.total === 0
    ? `${formatDiagnosticLines(diagnostics)}\n${formatTailPreview(text)}`
    : formatDiagnosticLines(diagnostics);
  return `[${commandFacts(raw, rec)}]\n${body}\n${formatSpillPointer(rec)}`;
}

function formatCompressedResult(raw: unknown, text: string, rec: SpillRecord, conclusion: string, isError: boolean): string {
  const status = isError ? ' · ERROR' : '';
  return [
    `[${commandFacts(raw, rec)} · compressed${status}]`,
    'Conclusion:',
    truncateUtf16Safe(conclusion, COMPRESS_CONCLUSION_MAX_CHARS),
    formatDiagnosticLines(extractDiagnosticLines(text)),
    formatSpillPointer(rec),
  ].join('\n');
}

function compressorInput(text: string): string {
  if (text.length <= COMPRESS_INPUT_HEAD_CHARS + COMPRESS_INPUT_TAIL_CHARS) return text;
  const omitted = text.length - COMPRESS_INPUT_HEAD_CHARS - COMPRESS_INPUT_TAIL_CHARS;
  return `${truncateUtf16Safe(text, COMPRESS_INPUT_HEAD_CHARS)}\n...[${omitted} chars omitted]...\n${sliceEndUtf16Safe(text, COMPRESS_INPUT_TAIL_CHARS)}`;
}

export function capToolResultContent(
  raw: unknown,
  spillOpts?: SpillLookupOptions & { onSpill?: () => void; replay?: boolean },
): string {
  const view = serializeToolResult(spillOpts?.toolName, raw);
  if (view.bytes <= spillThreshold(spillOpts?.toolName, view.rows)) return view.text;
  if (spillOpts?.spillStore && spillOpts.agentId) {
    try {
      const { text, workspace } = spillTextFor(spillOpts.toolName, raw, view);
      const { spillStore, agentId, toolName = 'tool', replay } = spillOpts;
      const rec = replay ? spillStore.findExisting(agentId, toolName, text) : spillStore.save(agentId, toolName, text);
      if (rec) {
        if (!replay) spillOpts.onSpill?.();
        if (workspace) return workspace.preview(rec.spillId);
        // Command logs often repeat for thousands of lines. Keep the exit/session
        // metadata and final diagnostics inline, with the full log searchable by ID.
        if (isCommandToolName(rec.toolName)) return formatCommandDigest(raw, text, rec);
        return spillStore.formatPreview(text, rec);
      }
    } catch {
      // fall through to inline truncation
    }
  }
  if (view.bytes <= LIVE_TOOL_RESULT_MAX_BYTES) return view.text;
  return `${truncateUtf16Safe(view.text, 12_000)}\n...[truncated at 16 KB]...\n${sliceEndUtf16Safe(view.text, 4_000)}`;
}

export interface ToolResultCompressInput {
  agentId: string;
  toolName: string;
  systemPrompt: string;
  text: string;
  byteLength: number;
  spillId: string;
  spillPath: string;
  signal: AbortSignal;
}

/** Returns a short conclusion, or null/empty when compression is unavailable. */
export type ToolResultCompressor = (input: ToolResultCompressInput) => Promise<string | null | undefined>;

/** Adapter over the summarizer's one-shot text stream, typed structurally to keep this module kernel-agnostic. */
export function toolResultCompressorFrom(
  stream: (p: { agentId: string; systemPrompt: string; transcriptText: string; signal: AbortSignal }) => Promise<string>,
): ToolResultCompressor {
  return ({ agentId, systemPrompt, text, signal }) => stream({ agentId, systemPrompt, transcriptText: text, signal });
}

export interface ToolResultCapOptions extends SpillLookupOptions {
  onSpill?: () => void;
  replay?: boolean;
  isError?: boolean;
  signal?: AbortSignal;
  compress?: ToolResultCompressor;
}

/**
 * Live-turn cap with optional semantic compression. Outputs at or below SEMANTIC_COMPRESS_MIN_BYTES
 * never reach the model: they take the same local path as capToolResultContent.
 */
export async function capToolResultContentAsync(raw: unknown, opts: ToolResultCapOptions = {}): Promise<string> {
  const view = serializeToolResult(opts.toolName, raw);
  // Command tools already answer with a deterministic digest (#4) and a workspace read spill with
  // its byte range and sha256; only shapeless large output is worth a model call.
  if (!opts.compress || opts.replay || opts.signal?.aborted || view.rows || isCommandToolName(opts.toolName) ||
      workspaceReadSpill(opts.toolName, raw) ||
      !opts.spillStore || !opts.agentId || view.bytes <= SEMANTIC_COMPRESS_MIN_BYTES) {
    return capToolResultContent(raw, opts);
  }
  let rec: SpillRecord;
  let text: string;
  try {
    ({ text } = spillTextFor(opts.toolName, raw, view));
    rec = opts.spillStore.save(opts.agentId, opts.toolName || 'tool', text);
  } catch {
    return capToolResultContent(raw, opts);
  }
  opts.onSpill?.();
  const signal = AbortSignal.any([
    ...(opts.signal ? [opts.signal] : []),
    AbortSignal.timeout(COMPRESS_TIMEOUT_MS),
  ]);
  let conclusion: string | null = null;
  try {
    conclusion = (await opts.compress({
      agentId: opts.agentId, toolName: rec.toolName, systemPrompt: TOOL_RESULT_COMPRESS_SYSTEM_PROMPT,
      text: compressorInput(text), byteLength: rec.byteLength, spillId: rec.spillId, spillPath: rec.path, signal,
    }))?.trim() || null;
  } catch {
    conclusion = null;
  }
  // The spill is already on disk and in hand; re-running the local cap would hand the store a
  // second save of the same payload.
  if (!conclusion) return opts.spillStore.formatPreview(text, rec);
  const isError = Boolean(opts.isError);
  const compressed = formatCompressedResult(raw, text, rec, conclusion, isError);
  try {
    opts.spillStore.saveCompressedPreview(opts.agentId, rec.spillId, compressed, isError);
  } catch {
    // Best-effort sidecar persistence; never fail live turn output.
  }
  return compressed;
}

export interface HistoricalToolStubOptions extends SpillLookupOptions { isError?: boolean }

/** Replays a tool result from an earlier turn. Only output the live loop already persisted in
 * the spill store is replaced by a pointer; everything else — 1–16 KB results that never spilled,
 * command digests (sub-2 KB), and workspace read/search digests (<= 4 KB with sha256/range) —
 * replays the live preview byte-for-byte, so a warm prefix cache is never rewritten and no
 * metadata or payload is silently lost. */
export function formatHistoricalToolStub(raw: unknown, opts: HistoricalToolStubOptions = {}): string {
  const view = serializeToolResult(opts.toolName, raw);
  const isAlreadyDigest =
    isCommandToolName(opts.toolName) ||
    Boolean(view.rows) ||
    Boolean(workspaceReadSpill(opts.toolName, raw));
  // Stubbing a digest that is already small saves little context while stripping metadata
  // (such as sha256/range) and rewriting the warm KV prefix.
  const rec = !isAlreadyDigest && view.bytes > spillThreshold(opts.toolName, view.rows)
    ? findReplayedSpill(spillTextFor(opts.toolName, raw, view).text, opts)
    : undefined;
  // Nothing was persisted, or the live loop already emitted a compact digest: replay the live
  // preview byte-for-byte instead of dropping metadata or payload the model may still need.
  if (!rec) {
    const { spillStore, agentId, toolName } = opts;
    return capToolResultContent(raw, { spillStore, agentId, toolName, replay: true });
  }
  if (opts.spillStore && opts.agentId) {
    try {
      const compressed = opts.spillStore.findCompressedPreview(opts.agentId, rec.spillId, Boolean(opts.isError));
      if (compressed) return compressed;
    } catch {
      // Fall back to the standard omitted stub if the sidecar cannot be read.
    }
  }
  const facts: string[] = [];
  const exitCode = readNumberField(raw, 'exitCode');
  if (exitCode !== undefined) facts.push(`exit=${exitCode}`);
  facts.push(`${rec.lineCount} lines`, `${(view.bytes / 1024).toFixed(1)} KB`);
  if (opts.isError) facts.push('isError=true');
  facts.push(`spillId=${rec.spillId}`);
  return `[tool ${opts.toolName || 'tool'}: ${facts.join(', ')}] Output from an earlier turn omitted; ` +
    `call ReadSpilledOutput({ spillId: "${rec.spillId}", offset, limit, grep }) to read it back.`;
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

  /** Rollback keeps the old branch on disk and soft-archive keeps old epochs on disk.
   * Cleanup must never upsert archived/branched entries back into active view. */
  hasActiveEntry(agentId: string, entryId: string): boolean {
    if (!this.deps.db.db.open) return false;
    const row = this.deps.db.getTranscriptEntry(agentId, entryId);
    if (!row || (row as { branched?: boolean }).branched) return false;
    const entryEpoch = this.deps.db.getTranscriptEntryTopicEpoch(agentId, entryId);
    if (entryEpoch !== null && entryEpoch !== this.deps.db.getCurrentTopicEpoch(agentId)) {
      return false;
    }
    return true;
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
      const suppressDuplicateDocumentFile =
        execRes.renderedCard?.cardType === 'document-card' &&
        typeof execRes.renderedCard.data?.path === 'string' &&
        execRes.renderedCard.data.path === execRes.fileAttachment.path;
      if (!suppressDuplicateDocumentFile) {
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
