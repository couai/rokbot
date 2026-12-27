/**
 * Watch-Along Continuous Screen Memory for live voice calls.
 *
 * Keeps bounded, session-scoped memory of everything seen on screen during a call:
 * - Tier 1: Small RAM ring buffer (`hotKeyframes`) + FIFO-bounded ephemeral disk archive
 *   (`os.tmpdir()/rokbot-voice-timeline/<safeCallId>`), wiped immediately on `clear()` / `dispose()`.
 * - Tier 2: Serialized background Vision Observer batching changed frames into compact
 *   `SceneLogEntry` records (`summary`, `subtitles`, `entities`, `frameIds`), hierarchically
 *   compacted into `ChapterSummaryEntry` records so a 2+ hour movie fits easily in context.
 * - Tier 3: Hybrid retrieval combining CJK-bigram/English lexical overlap + relative/clock
 *   time hints ("开头", "刚才", "20分钟前", "00:15:30"), plus pixel-level keyframe reload from RAM/disk.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface TimelineFrame {
  id: string;
  seq: number;
  capturedAtMs: number;
  elapsedMs: number;
  elapsedLabel: string;
  mimeType: string;
  base64: string;
  note?: string;
}

export interface SceneDigestResult {
  summary: string;
  subtitles?: string;
  entities?: string[];
}

export interface SceneLogEntry {
  id: string;
  startMs: number;
  endMs: number;
  startLabel: string;
  endLabel: string;
  summary: string;
  subtitles?: string;
  entities: string[];
  note?: string;
  frameIds: string[];
}

export interface ChapterSummaryEntry {
  index: number;
  startMs: number;
  endMs: number;
  startLabel: string;
  endLabel: string;
  summary: string;
  sceneCount: number;
}

export interface RecalledKeyframe {
  frameId: string;
  label: string;
  capturedAtMs: number;
  elapsedLabel: string;
  note?: string;
  mimeType: string;
  base64: string;
}

export interface TimelineRecallResult {
  hasHistory: boolean;
  totalScenes: number;
  totalChapters: number;
  chaptersText: string;
  matchedScenesText: string;
  recentTimelineText: string;
  recalledFrames: RecalledKeyframe[];
}

export interface VoiceScreenTimelineOptions {
  callId: string;
  archiveDir?: string | null;
  maxHotKeyframes?: number;
  maxArchivedFrames?: number;
  maxArchiveBytes?: number;
  batchFrameThreshold?: number;
  batchFlushIntervalMs?: number;
  chapterStride?: number;
  maxObserverCalls?: number;
  summarizeBatch?: (params: {
    frames: TimelineFrame[];
    recentEntries: SceneLogEntry[];
    signal?: AbortSignal;
  }) => Promise<SceneDigestResult | null>;
  compactChapter?: (params: {
    entries: SceneLogEntry[];
    chapterIndex: number;
    signal?: AbortSignal;
  }) => Promise<string | null>;
  now?: () => number;
}

interface ArchivedFrameMeta {
  filePath: string;
  sizeBytes: number;
  mimeType: string;
  capturedAtMs: number;
  elapsedLabel: string;
  note?: string;
}

const DEFAULT_MAX_HOT_KEYFRAMES = 12;
const DEFAULT_MAX_ARCHIVED_FRAMES = 600;
const DEFAULT_MAX_ARCHIVE_BYTES = 120 * 1024 * 1024;
const DEFAULT_BATCH_FRAME_THRESHOLD = 4;
const DEFAULT_BATCH_FLUSH_INTERVAL_MS = 12_000;
const DEFAULT_CHAPTER_STRIDE = 12;
const DEFAULT_MAX_OBSERVER_CALLS = 900;
const MAX_PENDING_BATCH_FRAMES = 6;
const MAX_CHAPTERS_TEXT_CHARS = 4_000;

export function formatElapsedClock(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function computeSampledFingerprint(base64: string, samples = 256): Uint8Array {
  const len = base64.length;
  if (len === 0) return new Uint8Array(0);
  const count = Math.max(16, Math.min(samples, len));
  const out = new Uint8Array(count);
  const step = len / count;
  for (let i = 0; i < count; i++) {
    out[i] = base64.charCodeAt(Math.min(len - 1, Math.floor(i * step))) & 0xff;
  }
  return out;
}

export function isSignificantVisualChange(
  prev: { fp: Uint8Array; len: number } | null,
  next: { fp: Uint8Array; len: number },
  byteThreshold = 4,
  ratioThreshold = 0.02,
): boolean {
  if (!prev || prev.len === 0 || prev.fp.length === 0) return next.len > 0;
  if (next.len === 0) return false;
  const sizeDelta = Math.abs(next.len - prev.len) / prev.len;
  if (sizeDelta > 0.015) return true;
  if (prev.fp.length !== next.fp.length) return true;
  let changed = 0;
  for (let i = 0; i < prev.fp.length; i++) {
    if (Math.abs((prev.fp[i] ?? 0) - (next.fp[i] ?? 0)) > byteThreshold) {
      changed += 1;
    }
  }
  return changed / prev.fp.length > ratioThreshold;
}

function extractTokensAndBigrams(text: string): Set<string> {
  const cleaned = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
  const out = new Set<string>();
  if (!cleaned) return out;
  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue;
    if (part.length >= 2) out.add(part);
    if (/[\u4e00-\u9fff]/.test(part) || part.length >= 4) {
      for (let i = 0; i < part.length - 1; i++) {
        out.add(part.slice(i, i + 2));
      }
    }
  }
  return out;
}

const CJK_NUM_MAP: Record<string, number> = {
  半: 0.5,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  十五: 15,
  二十: 20,
  三十: 30,
};

function parseLooseNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return CJK_NUM_MAP[s] ?? null;
}

export type QueryTimeHint =
  | { mode: 'none' }
  | { mode: 'start' }
  | { mode: 'recent'; windowMs: number }
  | { mode: 'around'; targetMs: number; radiusMs: number };

export function parseQueryTimeHint(
  query: string,
  sessionStartMs: number | null,
  nowMs: number,
): QueryTimeHint {
  const text = String(query ?? '').trim();
  if (!text) return { mode: 'none' };

  if (/(?:开头|一开始|最开始|片头|前面刚开始|最早|\b(?:beginning|start|opening|at first)\b)/i.test(text)) {
    return { mode: 'start' };
  }

  // Explicit clock timestamp like "00:15:30" or "第12:40"
  const clockMatch = /(?:第\s*)?(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?/.exec(text);
  if (clockMatch && sessionStartMs !== null) {
    const a = Number(clockMatch[1]);
    const b = Number(clockMatch[2]);
    const c = clockMatch[3] !== undefined ? Number(clockMatch[3]) : null;
    if (Number.isFinite(a) && Number.isFinite(b) && b < 60 && (c === null || c < 60)) {
      const elapsedSec = c !== null ? a * 3600 + b * 60 + c : a * 60 + b;
      return {
        mode: 'around',
        targetMs: sessionStartMs + elapsedSec * 1000,
        radiusMs: 90_000,
      };
    }
  }

  // Explicit relative offset like "20分钟前" / "半小时前" / "5 mins ago"
  const relMatch =
    /(\d+(?:\.\d+)?|半|十五|二十|三十|一|二|两|三|四|五|六|七|八|九|十)\s*(分钟|分|小时|秒钟|秒|minutes?|mins?|hours?|hrs?|seconds?|secs?)\s*(?:前|之前|ago)/i.exec(
      text,
    );
  if (relMatch) {
    const val = parseLooseNumber(relMatch[1]!);
    const unit = relMatch[2]!.toLowerCase();
    if (val !== null && val > 0) {
      const multMs =
        unit.startsWith('小时') || unit.startsWith('hour') || unit.startsWith('hr')
          ? 3_600_000
          : unit.startsWith('秒') || unit.startsWith('sec')
            ? 1_000
            : 60_000;
      const offsetMs = val * multMs;
      return {
        mode: 'around',
        targetMs: nowMs - offsetMs,
        radiusMs: Math.max(90_000, offsetMs * 0.35),
      };
    }
  }

  if (/(?:刚才|刚刚|几秒前|上一幕|上一个画面|刚闪过|\b(?:just now|seconds ago|a moment ago|previous scene|just flashed)\b)/i.test(text)) {
    return { mode: 'recent', windowMs: 90_000 };
  }

  return { mode: 'none' };
}

function selectRepresentativeFrames(frames: TimelineFrame[], maxCount = 3): TimelineFrame[] {
  if (frames.length <= maxCount) return frames.slice();
  if (maxCount <= 1) return [frames[frames.length - 1]!];
  if (maxCount === 2) return [frames[0]!, frames[frames.length - 1]!];
  const mid = Math.floor((frames.length - 1) / 2);
  return [frames[0]!, frames[mid]!, frames[frames.length - 1]!];
}

function mimeToExt(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  return 'jpg';
}

function sanitizeCallId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function formatSceneLine(entry: SceneLogEntry): string {
  const range =
    entry.startLabel === entry.endLabel
      ? `[${entry.startLabel}]`
      : `[${entry.startLabel}–${entry.endLabel}]`;
  const parts = [entry.summary.trim()];
  if (entry.subtitles?.trim()) {
    parts.push(`Subtitles: "${entry.subtitles.trim().slice(0, 180)}"`);
  }
  if (entry.note?.trim()) {
    const cleanNote = entry.note.replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!parts[0]?.includes(cleanNote)) {
      parts.push(`(${cleanNote})`);
    }
  }
  return `${range} ${parts.join(' | ')}`;
}

function truncateChaptersText(chapters: ChapterSummaryEntry[], maxChars: number): string {
  if (chapters.length === 0) return '';
  const lines = chapters.map((ch) => `[${ch.startLabel}–${ch.endLabel}] ${ch.summary.trim()}`);
  const full = lines.join('\n');
  if (full.length <= maxChars || lines.length <= 2) return full;

  // Always preserve Chapter 1 (opening) and the latest chapters, eliding middle if needed.
  const first = lines[0]!;
  const keptTail: string[] = [];
  let tailLen = first.length + 32;
  for (let i = lines.length - 1; i >= 1; i--) {
    const line = lines[i]!;
    if (tailLen + line.length + 1 > maxChars) break;
    keptTail.unshift(line);
    tailLen += line.length + 1;
  }
  const omitted = lines.length - 1 - keptTail.length;
  if (omitted <= 0) return full;
  return [first, `... (${omitted} earlier chapter(s) omitted) ...`, ...keptTail].join('\n');
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export class VoiceScreenTimeline {
  private readonly callId: string;
  private readonly archiveDir: string | null;
  private readonly maxHotKeyframes: number;
  private readonly maxArchivedFrames: number;
  private readonly maxArchiveBytes: number;
  private readonly batchFrameThreshold: number;
  private readonly batchFlushIntervalMs: number;
  private readonly chapterStride: number;
  private readonly maxObserverCalls: number;
  private readonly summarizeBatchFn?: VoiceScreenTimelineOptions['summarizeBatch'];
  private readonly compactChapterFn?: VoiceScreenTimelineOptions['compactChapter'];
  private readonly now: () => number;

  private disposed = false;
  private sessionStartMs: number | null = null;
  private latestFrame: TimelineFrame | null = null;
  private lastFp: { fp: Uint8Array; len: number } | null = null;
  private lastNote: string | null = null;

  private hotKeyframes: TimelineFrame[] = [];
  private archivedMeta = new Map<string, ArchivedFrameMeta>();
  private archiveOrder: string[] = [];
  private archiveBytes = 0;

  private pendingBatch: TimelineFrame[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private scenes: SceneLogEntry[] = [];
  private chapters: ChapterSummaryEntry[] = [];
  private compactedSceneCount = 0;
  private observerCalls = 0;
  private sceneSeq = 0;

  private processingPromise: Promise<void> | null = null;
  private abortController = new AbortController();

  constructor(opts: VoiceScreenTimelineOptions) {
    this.callId = sanitizeCallId(opts.callId);
    if (opts.archiveDir === null) {
      this.archiveDir = null;
    } else if (typeof opts.archiveDir === 'string' && opts.archiveDir.trim()) {
      this.archiveDir = opts.archiveDir.trim();
    } else {
      this.archiveDir = path.join(os.tmpdir(), 'rokbot-voice-timeline', this.callId);
    }
    this.maxHotKeyframes = Math.max(2, opts.maxHotKeyframes ?? DEFAULT_MAX_HOT_KEYFRAMES);
    this.maxArchivedFrames = Math.max(0, opts.maxArchivedFrames ?? DEFAULT_MAX_ARCHIVED_FRAMES);
    this.maxArchiveBytes = Math.max(0, opts.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES);
    this.batchFrameThreshold = Math.max(1, opts.batchFrameThreshold ?? DEFAULT_BATCH_FRAME_THRESHOLD);
    this.batchFlushIntervalMs = Math.max(500, opts.batchFlushIntervalMs ?? DEFAULT_BATCH_FLUSH_INTERVAL_MS);
    this.chapterStride = Math.max(2, opts.chapterStride ?? DEFAULT_CHAPTER_STRIDE);
    this.maxObserverCalls = Math.max(1, opts.maxObserverCalls ?? DEFAULT_MAX_OBSERVER_CALLS);
    this.summarizeBatchFn = opts.summarizeBatch;
    this.compactChapterFn = opts.compactChapter;
    this.now = opts.now ?? (() => Date.now());
  }

  getArchiveDir(): string | null {
    return this.archiveDir;
  }

  hasHistory(): boolean {
    return (
      this.hotKeyframes.length > 0 ||
      this.scenes.length > 0 ||
      this.chapters.length > 0 ||
      this.archivedMeta.size > 0
    );
  }

  getStats(): {
    hotKeyframes: number;
    archivedFrames: number;
    scenes: number;
    chapters: number;
    pendingBatch: number;
    observerCalls: number;
  } {
    return {
      hotKeyframes: this.hotKeyframes.length,
      archivedFrames: this.archivedMeta.size,
      scenes: this.scenes.length,
      chapters: this.chapters.length,
      pendingBatch: this.pendingBatch.length,
      observerCalls: this.observerCalls,
    };
  }

  ingestFrame(input: {
    mimeType: string;
    base64: string;
    note?: string;
    capturedAtMs?: number;
    seq: number;
  }): { accepted: boolean; reason?: 'disposed' | 'empty' | 'unchanged'; frameId?: string } {
    if (this.disposed) return { accepted: false, reason: 'disposed' };
    if (!input.base64) return { accepted: false, reason: 'empty' };

    const ts = input.capturedAtMs ?? this.now();
    if (this.sessionStartMs === null) {
      this.sessionStartMs = ts;
    }
    const elapsedMs = Math.max(0, ts - this.sessionStartMs);
    const elapsedLabel = formatElapsedClock(elapsedMs);
    const cleanNote = input.note?.trim() || undefined;
    const fp = {
      fp: computeSampledFingerprint(input.base64),
      len: input.base64.length,
    };

    const visualChanged = isSignificantVisualChange(this.lastFp, fp);
    const noteChanged = Boolean(cleanNote && cleanNote !== this.lastNote);

    const frameId = `f-${input.seq}-${ts}`;
    const frame: TimelineFrame = {
      id: frameId,
      seq: input.seq,
      capturedAtMs: ts,
      elapsedMs,
      elapsedLabel,
      mimeType: input.mimeType || 'image/jpeg',
      base64: input.base64,
      ...(cleanNote ? { note: cleanNote } : {}),
    };
    this.latestFrame = frame;

    if (!visualChanged && !noteChanged && this.hotKeyframes.length > 0) {
      return { accepted: false, reason: 'unchanged' };
    }

    const hadPending = this.pendingBatch.length > 0;
    const prevNote = this.lastNote;
    this.lastFp = fp;
    if (cleanNote !== undefined) {
      this.lastNote = cleanNote;
    }

    this.hotKeyframes.push(frame);
    while (this.hotKeyframes.length > this.maxHotKeyframes) {
      this.hotKeyframes.shift();
    }

    this.archiveFrame(frame);

    this.pendingBatch.push(frame);
    while (this.pendingBatch.length > MAX_PENDING_BATCH_FRAMES) {
      // Keep the oldest frame + newest frames so transition continuity survives slow observers
      this.pendingBatch.splice(1, 1);
    }

    const windowSwitched = Boolean(cleanNote && prevNote && cleanNote !== prevNote && hadPending);
    if (this.pendingBatch.length >= this.batchFrameThreshold || windowSwitched) {
      this.clearFlushTimer();
      this.kickBackgroundProcessing();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (!this.disposed && this.pendingBatch.length > 0) {
          this.kickBackgroundProcessing();
        }
      }, this.batchFlushIntervalMs);
      this.flushTimer.unref?.();
    }

    return { accepted: true, frameId };
  }

  private archiveFrame(frame: TimelineFrame): void {
    if (!this.archiveDir || this.maxArchivedFrames <= 0 || this.maxArchiveBytes <= 0) return;
    try {
      const buf = Buffer.from(frame.base64, 'base64');
      if (buf.length === 0 || buf.length > this.maxArchiveBytes) return;
      fs.mkdirSync(this.archiveDir, { recursive: true });
      const ext = mimeToExt(frame.mimeType);
      const filePath = path.join(this.archiveDir, `${frame.id}.${ext}`);
      fs.writeFileSync(filePath, buf);
      this.archivedMeta.set(frame.id, {
        filePath,
        sizeBytes: buf.length,
        mimeType: frame.mimeType,
        capturedAtMs: frame.capturedAtMs,
        elapsedLabel: frame.elapsedLabel,
        ...(frame.note ? { note: frame.note } : {}),
      });
      this.archiveOrder.push(frame.id);
      this.archiveBytes += buf.length;
      while (
        this.archiveOrder.length > this.maxArchivedFrames ||
        this.archiveBytes > this.maxArchiveBytes
      ) {
        const oldestId = this.archiveOrder.shift();
        if (!oldestId) break;
        const meta = this.archivedMeta.get(oldestId);
        if (!meta) continue;
        this.archivedMeta.delete(oldestId);
        this.archiveBytes = Math.max(0, this.archiveBytes - meta.sizeBytes);
        try {
          fs.rmSync(meta.filePath, { force: true });
        } catch {
          // ignore unlink failure
        }
      }
    } catch {
      // Best-effort disk archive; RAM ring buffer still works.
    }
  }

  readFrameById(frameId: string): { mimeType: string; base64: string; capturedAtMs: number; elapsedLabel: string; note?: string } | null {
    const hot = this.hotKeyframes.find((f) => f.id === frameId);
    if (hot) {
      return {
        mimeType: hot.mimeType,
        base64: hot.base64,
        capturedAtMs: hot.capturedAtMs,
        elapsedLabel: hot.elapsedLabel,
        ...(hot.note ? { note: hot.note } : {}),
      };
    }
    const meta = this.archivedMeta.get(frameId);
    if (!meta) return null;
    try {
      const buf = fs.readFileSync(meta.filePath);
      if (buf.length === 0) return null;
      return {
        mimeType: meta.mimeType,
        base64: buf.toString('base64'),
        capturedAtMs: meta.capturedAtMs,
        elapsedLabel: meta.elapsedLabel,
        ...(meta.note ? { note: meta.note } : {}),
      };
    } catch {
      return null;
    }
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private kickBackgroundProcessing(): void {
    if (this.disposed || this.processingPromise) return;
    const myAc = this.abortController;
    this.processingPromise = (async () => {
      try {
        while (!this.disposed && !myAc.signal.aborted && this.pendingBatch.length > 0) {
          const batch = this.pendingBatch.splice(0, MAX_PENDING_BATCH_FRAMES);
          if (batch.length === 0) break;
          await this.processSingleBatch(batch, myAc.signal);
          await this.maybeCompactChapters(myAc.signal);
        }
      } catch {
        // Never allow background observer errors to reject unhandled
      } finally {
        this.processingPromise = null;
      }
    })();
  }

  private async processSingleBatch(batch: TimelineFrame[], signal: AbortSignal): Promise<void> {
    if (this.disposed || signal.aborted) return;
    const first = batch[0]!;
    const last = batch[batch.length - 1]!;
    const repFrames = selectRepresentativeFrames(batch, 3);
    const frameIds =
      repFrames.length <= 2
        ? repFrames.map((f) => f.id)
        : [repFrames[0]!.id, repFrames[repFrames.length - 1]!.id];
    const combinedNote = last.note ?? first.note;

    if (!this.summarizeBatchFn || this.observerCalls >= this.maxObserverCalls) {
      if (combinedNote) {
        this.scenes.push({
          id: `sc-${++this.sceneSeq}`,
          startMs: first.capturedAtMs,
          endMs: last.capturedAtMs,
          startLabel: first.elapsedLabel,
          endLabel: last.elapsedLabel,
          summary: `Active window: ${combinedNote.replace(/\s+/g, ' ').slice(0, 120)}`,
          entities: [],
          note: combinedNote,
          frameIds,
        });
      }
      return;
    }

    this.observerCalls += 1;
    const recentEntries = this.scenes.slice(-2);
    const digest = await this.summarizeBatchFn({
      frames: repFrames,
      recentEntries,
      signal,
    }).catch(() => null);

    if (this.disposed || signal.aborted) return;
    if (digest && digest.summary.trim()) {
      this.scenes.push({
        id: `sc-${++this.sceneSeq}`,
        startMs: first.capturedAtMs,
        endMs: last.capturedAtMs,
        startLabel: first.elapsedLabel,
        endLabel: last.elapsedLabel,
        summary: digest.summary.trim().slice(0, 400),
        ...(digest.subtitles?.trim() ? { subtitles: digest.subtitles.trim().slice(0, 300) } : {}),
        entities: Array.isArray(digest.entities)
          ? digest.entities.map((e) => String(e).trim()).filter(Boolean).slice(0, 10)
          : [],
        ...(combinedNote ? { note: combinedNote } : {}),
        frameIds,
      });
    } else if (combinedNote) {
      this.scenes.push({
        id: `sc-${++this.sceneSeq}`,
        startMs: first.capturedAtMs,
        endMs: last.capturedAtMs,
        startLabel: first.elapsedLabel,
        endLabel: last.elapsedLabel,
        summary: `Active window: ${combinedNote.replace(/\s+/g, ' ').slice(0, 120)}`,
        entities: [],
        note: combinedNote,
        frameIds,
      });
    }
  }

  private async maybeCompactChapters(signal: AbortSignal): Promise<void> {
    while (
      !this.disposed &&
      !signal.aborted &&
      this.scenes.length - this.compactedSceneCount >= this.chapterStride
    ) {
      const startIdx = this.compactedSceneCount;
      const slice = this.scenes.slice(startIdx, startIdx + this.chapterStride);
      if (slice.length < this.chapterStride) break;
      const chapterIndex = this.chapters.length + 1;
      let summary = '';
      if (this.compactChapterFn) {
        const res = await this.compactChapterFn({
          entries: slice,
          chapterIndex,
          signal,
        }).catch(() => null);
        if (this.disposed || signal.aborted) return;
        if (res?.trim()) summary = res.trim().slice(0, 600);
      }
      if (!summary) {
        summary = slice
          .map((s) => s.summary.replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .join('; ')
          .slice(0, 500);
      }
      const first = slice[0]!;
      const last = slice[slice.length - 1]!;
      this.chapters.push({
        index: chapterIndex,
        startMs: first.startMs,
        endMs: last.endMs,
        startLabel: first.startLabel,
        endLabel: last.endLabel,
        summary,
        sceneCount: slice.length,
      });
      this.compactedSceneCount += slice.length;
    }
  }

  async flushPending(maxWaitMs = 700): Promise<void> {
    if (this.disposed) return;
    if (this.pendingBatch.length > 0 && !this.processingPromise) {
      this.clearFlushTimer();
      this.kickBackgroundProcessing();
    }
    if (this.processingPromise) {
      await Promise.race([this.processingPromise, sleepMs(Math.max(50, maxWaitMs))]);
    }
  }

  buildRollingContextSnippet(maxChars = 500): string {
    if (!this.hasHistory()) return '';
    const lines: string[] = [];
    const latestChapter = this.chapters[this.chapters.length - 1];
    if (latestChapter) {
      lines.push(`Earlier [${latestChapter.startLabel}–${latestChapter.endLabel}]: ${latestChapter.summary}`);
    }
    for (const s of this.scenes.slice(-3)) {
      lines.push(formatSceneLine(s));
    }
    const joined = lines.join('\n').trim();
    if (!joined) return '';
    return joined.length > maxChars ? `${joined.slice(0, maxChars)}…` : joined;
  }

  buildRecallContext(params: {
    query: string;
    nowMs?: number;
    maxFrames?: number;
    excludeLatestFrame?: boolean;
  }): TimelineRecallResult {
    const nowMs = params.nowMs ?? this.now();
    const maxFrames = Math.max(0, params.maxFrames ?? 2);
    const hasHistory = this.hasHistory();
    if (!hasHistory) {
      return {
        hasHistory: false,
        totalScenes: 0,
        totalChapters: 0,
        chaptersText: '',
        matchedScenesText: '',
        recentTimelineText: '',
        recalledFrames: [],
      };
    }

    const timeHint = parseQueryTimeHint(params.query, this.sessionStartMs, nowMs);
    const queryTokens = extractTokensAndBigrams(params.query);

    const scoredScenes = this.scenes.map((scene, idx) => {
      let score = 0;
      if (queryTokens.size > 0) {
        const hay = `${scene.summary} ${scene.subtitles ?? ''} ${scene.entities.join(' ')} ${scene.note ?? ''}`;
        const sceneTokens = extractTokensAndBigrams(hay);
        let hits = 0;
        for (const tok of queryTokens) {
          if (sceneTokens.has(tok)) hits += 1;
        }
        score += hits / Math.sqrt(Math.max(1, sceneTokens.size));
      }
      if (timeHint.mode === 'start') {
        const frac = this.scenes.length > 1 ? 1 - idx / (this.scenes.length - 1) : 1;
        score += frac * 2.5;
        if (idx < 3) score += 1.5;
      } else if (timeHint.mode === 'recent') {
        const ageMs = Math.max(0, nowMs - scene.endMs);
        if (ageMs <= timeHint.windowMs) {
          score += 2.0 * (1 - ageMs / timeHint.windowMs) + 0.5;
        }
      } else if (timeHint.mode === 'around') {
        const midMs = (scene.startMs + scene.endMs) / 2;
        const dist = Math.abs(midMs - timeHint.targetMs);
        if (dist <= timeHint.radiusMs) {
          score += 3.0 * (1 - dist / timeHint.radiusMs);
        }
      }
      return { scene, idx, score };
    });

    const topMatched = scoredScenes
      .filter((x) => x.score > 0 || timeHint.mode !== 'none')
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .slice(0, 6)
      .sort((a, b) => a.idx - b.idx);

    const recentSlice = this.scenes.slice(-5);
    const recentIds = new Set(recentSlice.map((s) => s.id));
    const uniqueMatched = topMatched
      .map((x) => x.scene)
      .filter((s) => !recentIds.has(s.id));

    const chaptersText = truncateChaptersText(this.chapters, MAX_CHAPTERS_TEXT_CHARS);
    const matchedScenesText = (uniqueMatched.length > 0 ? uniqueMatched : topMatched.map((x) => x.scene))
      .map(formatSceneLine)
      .join('\n');
    const recentTimelineText = recentSlice.map(formatSceneLine).join('\n');

    const recalledFrames: RecalledKeyframe[] = [];
    const pickedIds = new Set<string>();
    const latestId = params.excludeLatestFrame ? this.latestFrame?.id : undefined;

    const pushFrameById = (frameId: string, labelPrefix = 'Historical frame') => {
      if (recalledFrames.length >= maxFrames || pickedIds.has(frameId) || frameId === latestId) return;
      const loaded = this.readFrameById(frameId);
      if (!loaded) return;
      pickedIds.add(frameId);
      recalledFrames.push({
        frameId,
        label: `[${labelPrefix} at ${loaded.elapsedLabel}]`,
        capturedAtMs: loaded.capturedAtMs,
        elapsedLabel: loaded.elapsedLabel,
        ...(loaded.note ? { note: loaded.note } : {}),
        mimeType: loaded.mimeType,
        base64: loaded.base64,
      });
    };

    if (maxFrames > 0) {
      if (timeHint.mode === 'recent' || this.scenes.length === 0) {
        const candidates = this.hotKeyframes
          .filter((f) => f.id !== latestId)
          .slice(-maxFrames);
        for (const f of candidates) {
          pushFrameById(f.id, 'Recent frame');
        }
      } else {
        for (const item of topMatched) {
          if (recalledFrames.length >= maxFrames) break;
          const repId = item.scene.frameIds[0] ?? item.scene.frameIds[item.scene.frameIds.length - 1];
          if (repId) pushFrameById(repId, 'Historical frame');
        }
        if (recalledFrames.length < maxFrames) {
          const fallbackHot = this.hotKeyframes
            .filter((f) => f.id !== latestId)
            .slice(-maxFrames);
          for (const f of fallbackHot) {
            pushFrameById(f.id, 'Recent frame');
          }
        }
      }
      recalledFrames.sort((a, b) => a.capturedAtMs - b.capturedAtMs);
    }

    return {
      hasHistory,
      totalScenes: this.scenes.length,
      totalChapters: this.chapters.length,
      chaptersText,
      matchedScenesText,
      recentTimelineText,
      recalledFrames,
    };
  }

  private removeArchiveDir(): void {
    if (!this.archiveDir) return;
    try {
      fs.rmSync(this.archiveDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  clear(): void {
    this.clearFlushTimer();
    this.abortController.abort();
    this.abortController = new AbortController();
    this.processingPromise = null;
    this.sessionStartMs = null;
    this.latestFrame = null;
    this.lastFp = null;
    this.lastNote = null;
    this.hotKeyframes = [];
    this.archivedMeta.clear();
    this.archiveOrder = [];
    this.archiveBytes = 0;
    this.pendingBatch = [];
    this.scenes = [];
    this.chapters = [];
    this.compactedSceneCount = 0;
    this.sceneSeq = 0;
    this.removeArchiveDir();
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}
