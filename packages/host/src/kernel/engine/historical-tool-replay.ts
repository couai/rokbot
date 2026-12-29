/**
 * Deterministic, lossy-safe plain-text degradation for historical tool calls that are not
 * callable in the current mode (e.g. dual-brain frontdesk replaying old box_* / plugin tool
 * calls, or retired tools after plugin uninstall / boxMode changes).
 *
 * The model must never see structured tool_calls or role:'tool' entries for tools that are
 * not in its current offered tool set (strict gateways silently strip them). SQLite transcript
 * entries remain untouched; only the LLM replay view is degraded.
 */

import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { truncateUtf16Safe } from '../../util/text-safe.js';
import { canonicalJsonStringify } from '../providers/canonical-json.js';
import type { ToolCall } from '../providers/types.js';
import { workspaceFileView } from '../workspace-tool-output.js';

export interface HistoricalToolResult {
  entry: TolerantTranscriptEntry;
  output: unknown;
  isError: boolean;
}

/** A provider can restart its call IDs on each sample. Pair results in
 * transcript order before regrouping parallel calls into model order. */
export function pairToolResults(entries: readonly TolerantTranscriptEntry[]) {
  const open = new Map<string, TolerantTranscriptEntry>();
  const paired = new Map<TolerantTranscriptEntry, HistoricalToolResult>();
  for (const entry of entries) {
    if (entry.kind !== 'tool-call' && entry.kind !== 'tool-result') continue;
    const id = entry.toolCallId;
    if (typeof id !== 'string' || !id || entry.branched) continue;
    if (entry.kind === 'tool-call') {
      open.set(id, entry);
      continue;
    }
    const call = open.get(id);
    if (!call || (call.requestId && entry.requestId && call.requestId !== entry.requestId)) continue;
    paired.set(call, { entry, output: entry.output, isError: Boolean(entry.isError) });
    open.delete(id);
  }
  return paired;
}

const DEFAULT_MAX_ARGS_CHARS = 240;
const DEFAULT_MAX_OUTPUT_CHARS = 500;
const DEFAULT_MAX_TOTAL_CHARS = 4_000;
const OMISSION_LINE_RE = /^\[\.\.\. (\d+) earlier historical tool execution\(s\) omitted \.\.\.\]$/;
const OMISSION_RESERVE_CHARS = 72;

function omissionMarker(omitted: number): string {
  return `[... ${omitted} earlier historical tool execution(s) omitted ...]`;
}

function parseDegradedContent(content: string): { lines: string[]; omitted: number } {
  const lines: string[] = [];
  let omitted = 0;
  for (const raw of content.split('\n')) {
    const l = raw.trimEnd();
    if (!l) continue;
    const match = OMISSION_LINE_RE.exec(l);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) omitted += parsed;
    } else {
      lines.push(l);
    }
  }
  return { lines, omitted };
}

function reflowDegradedLines(allLines: string[], priorOmitted: number, cap: number): string {
  const total = allLines.length + priorOmitted;
  if (allLines.length === 0) return '';
  const latest = allLines[allLines.length - 1]!;
  if (total <= 1) return truncatePreview(latest, cap);

  // Attempt 1: keep the oldest line plus as many recent complete lines as fit with the marker.
  if (allLines.length >= 2) {
    const first = allLines[0]!;
    let remaining = cap - OMISSION_RESERVE_CHARS - first.length;
    if (remaining > 0) {
      const keepTail: string[] = [];
      for (let i = allLines.length - 1; i >= 1; i--) {
        const candidate = allLines[i]!;
        const needed = candidate.length + (keepTail.length > 0 ? 1 : 0) + 1;
        if (needed > remaining) break;
        keepTail.unshift(candidate);
        remaining -= needed;
      }
      if (keepTail.length > 0) {
        const visible = 1 + keepTail.length;
        const omitted = total - visible;
        if (omitted <= 0) {
          const joined = [first, ...keepTail].join('\n');
          if (joined.length <= cap) return joined;
        } else {
          const rebuilt = `${first}\n${omissionMarker(omitted)}\n${keepTail.join('\n')}`;
          if (rebuilt.length <= cap) return rebuilt;
        }
      }
    }
  }

  // Attempt 2: keep the oldest line plus a truncated latest line, counting the middle as omitted.
  if (allLines.length >= 2) {
    const first = allLines[0]!;
    const omitted = total - 2;
    if (omitted > 0) {
      const marker = omissionMarker(omitted);
      const available = cap - first.length - 1 - marker.length - 1;
      if (available >= 1) {
        const rebuilt = `${first}\n${marker}\n${truncatePreview(latest, available)}`;
        if (rebuilt.length <= cap) return rebuilt;
      }
    } else {
      const available = cap - first.length - 1;
      if (available >= 1) {
        const rebuilt = `${first}\n${truncatePreview(latest, available)}`;
        if (rebuilt.length <= cap) return rebuilt;
      }
    }
  }

  // Attempt 3: keep only a truncated latest line plus the deterministic omission counter.
  const omitted = total - 1;
  if (omitted <= 0) return truncatePreview(latest, cap);
  const marker = omissionMarker(omitted);
  const available = cap - marker.length - 1;
  if (available >= 1) {
    return `${marker}\n${truncatePreview(latest, available)}`;
  }
  return truncatePreview(latest, cap);
}

function truncatePreview(text: string, maxChars: number): string {
  const limit = Math.max(1, Math.floor(maxChars));
  if (text.length <= limit) return text;
  if (limit === 1) return '…';
  return `${truncateUtf16Safe(text, limit - 1)}…`;
}

function stringifyToolArguments(args: unknown): string {
  try {
    const serialized = canonicalJsonStringify(args ?? {});
    return typeof serialized === 'string' ? serialized : String(serialized);
  } catch {
    try {
      return JSON.stringify(args ?? {});
    } catch {
      return String(args ?? '');
    }
  }
}

function stringifyToolOutput(output: unknown): string {
  let raw: string;
  if (typeof output === 'string') {
    raw = output;
  } else if (output === undefined || output === null) {
    raw = '';
  } else {
    try {
      raw = canonicalJsonStringify(output);
    } catch {
      raw = String(output);
    }
  }
  return raw.replace(/\s+/g, ' ').trim();
}

export function formatDegradedHistoricalToolCall(
  call: ToolCall,
  result: { output: unknown; isError: boolean },
  opts?: { maxArgsChars?: number; maxOutputChars?: number },
): string {
  const maxArgsChars = opts?.maxArgsChars ?? DEFAULT_MAX_ARGS_CHARS;
  const maxOutputChars = opts?.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const argsText = truncatePreview(stringifyToolArguments(call.arguments), maxArgsChars);
  const view = workspaceFileView(call.name, result.output);
  const outputText = truncatePreview(stringifyToolOutput(view), maxOutputChars) || '(empty)';
  const resultKind = result.isError ? 'error' : 'output';
  return `[Historical tool execution (not directly callable in current mode) — action: ${call.name} | input: ${argsText} | ${resultKind}: ${outputText}]`;
}

/**
 * Append a degraded tool summary line into one assistant message with a deterministic total
 * length cap. When the cap is exceeded, keeps the first line plus as many of the most recent
 * lines as fit and inserts an omission counter for the dropped middle lines.
 */
export function appendDegradedToolSummary(
  existingContent: string,
  newLine: string,
  maxTotalChars = DEFAULT_MAX_TOTAL_CHARS,
): string {
  const cap = Math.max(64, Math.floor(maxTotalChars));
  const line = newLine.trim();
  if (!line) return existingContent;
  const incomingLines = line
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0 && !OMISSION_LINE_RE.test(l));
  if (incomingLines.length === 0) return existingContent;
  if (!existingContent) {
    const joined = incomingLines.join('\n');
    return joined.length <= cap ? joined : reflowDegradedLines(incomingLines, 0, cap);
  }
  const combined = `${existingContent}\n${line}`;
  if (combined.length <= cap) return combined;
  const parsed = parseDegradedContent(existingContent);
  return reflowDegradedLines([...parsed.lines, ...incomingLines], parsed.omitted, cap);
}
