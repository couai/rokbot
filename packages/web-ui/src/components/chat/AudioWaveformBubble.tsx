import React, { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AlertCircle, AlertTriangle, Check, Copy, Download, ListVideo, Loader2, Pause, Play, RefreshCw } from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { useUiStore } from '@/stores/ui-store';
import { Modal } from '@/components/common/Modal';
import { MarkdownContent } from './MarkdownContent';

export const WAVEFORM_BARS_44: number[] = Array.from({ length: 44 }, (_, i) => {
  const seed = [
    0.34, 0.58, 0.42, 0.86, 0.65, 0.48, 0.92, 0.74, 0.52, 0.38, 0.79, 0.95,
    0.62, 0.44, 0.84, 0.68, 0.51, 0.89, 0.71, 0.46, 0.63, 0.49,
  ];
  return seed[i % seed.length]!;
});

export const WAVEFORM_BARS = WAVEFORM_BARS_44;

export function resampleWaveformBars(peaks: number[] | undefined, targetCount = 44): number[] {
  if (!peaks || peaks.length === 0) return WAVEFORM_BARS_44;
  if (peaks.length === targetCount) {
    return peaks.map((p) => (Number.isFinite(p) ? Math.min(1, Math.max(0.08, p)) : 0.2));
  }
  return Array.from({ length: targetCount }, (_, i) => {
    const srcIdx = Math.min(peaks.length - 1, Math.floor((i / targetCount) * peaks.length));
    const p = peaks[srcIdx] ?? 0.2;
    return Number.isFinite(p) ? Math.min(1, Math.max(0.08, p)) : 0.2;
  });
}

const AUDIO_WORD_SEGMENTER: { segment: (input: string) => Iterable<{ segment: string }> } | null = (() => {
  const IntlAny = Intl as unknown as {
    Segmenter?: new (
      locale?: string,
      opts?: { granularity: 'grapheme' | 'word' | 'sentence' },
    ) => { segment: (input: string) => Iterable<{ segment: string }> };
  };
  if (typeof Intl !== 'undefined' && typeof IntlAny.Segmenter === 'function') {
    try {
      return new IntlAny.Segmenter(undefined, { granularity: 'word' });
    } catch {
      return null;
    }
  }
  return null;
})();

/** CJK-safe word/character segmentation for karaoke transcript highlighting. */
export function segmentTranscriptWords(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (AUDIO_WORD_SEGMENTER) {
    const tokens: string[] = [];
    for (const part of AUDIO_WORD_SEGMENTER.segment(trimmed)) {
      if (part.segment) tokens.push(part.segment);
    }
    return tokens;
  }
  return trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[^\s\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+|\s+/g) ?? [trimmed];
}

export type WaveformSpeed = 1 | 1.5 | 2;

export interface TranscriptSeekToken {
  text: string;
  tokenIdx: number;
  charStart: number;
  startFraction: number;
  endFraction: number;
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;

/** Estimates spoken duration immediately from transcript text so voice memos never show 0:00. */
export function estimateSpokenDurationMs(text?: string): number {
  const clean = text?.trim() ?? '';
  if (!clean) return 0;
  let cjkCount = 0;
  let nonCjkChars = 0;
  for (const ch of clean) {
    if (/\s/.test(ch)) continue;
    if (CJK_CHAR_RE.test(ch)) {
      cjkCount += 1;
    } else {
      nonCjkChars += 1;
    }
  }
  const wordCount =
    nonCjkChars > 0
      ? clean.split(/\s+/).filter((part) => {
          for (const ch of part) {
            if ((ch.codePointAt(0) ?? 0) < 0x2e80 && /[A-Za-z0-9]/.test(ch)) return true;
          }
          return false;
        }).length
      : 0;
  const cjkMs = cjkCount * 240;
  const wordMs = Math.max(wordCount * 380, nonCjkChars * 75);
  return Math.min(600_000, Math.max(1000, cjkMs + wordMs));
}

function tokenSpokenWeight(token: string): number {
  let weight = 0;
  for (const ch of token) {
    if (CJK_CHAR_RE.test(ch)) {
      weight += 3;
    } else if (LETTER_OR_DIGIT_RE.test(ch)) {
      weight += 1;
    } else {
      weight += 0.8;
    }
  }
  return Math.max(0.8, weight);
}

/** Builds verbatim transcript tokens with CJK-weighted seek fractions in [0, 1]. */
export function buildTranscriptSeekTokens(text: string): TranscriptSeekToken[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const rawSegments = segmentTranscriptWords(trimmed);
  if (rawSegments.length === 0) return [];

  const meta: Array<{ text: string; tokenIdx: number; charStart: number; weight: number }> = [];
  let charCursor = 0;
  let nonSpaceIdx = 0;
  let totalWeight = 0;

  for (const seg of rawSegments) {
    const isSpace = /^\s+$/.test(seg);
    const weight = isSpace ? 0 : tokenSpokenWeight(seg);
    meta.push({
      text: seg,
      tokenIdx: isSpace ? -1 : nonSpaceIdx++,
      charStart: charCursor,
      weight,
    });
    charCursor += seg.length;
    totalWeight += weight;
  }

  if (totalWeight <= 0) return [];

  let cursor = 0;
  let lastNonSpacePos = -1;
  const tokens: TranscriptSeekToken[] = meta.map((item, idx) => {
    if (item.tokenIdx < 0) {
      return {
        text: item.text,
        tokenIdx: -1,
        charStart: item.charStart,
        startFraction: cursor,
        endFraction: cursor,
      };
    }
    lastNonSpacePos = idx;
    const startFraction = cursor;
    const endFraction = Math.min(1, cursor + item.weight / totalWeight);
    cursor = endFraction;
    return {
      text: item.text,
      tokenIdx: item.tokenIdx,
      charStart: item.charStart,
      startFraction,
      endFraction,
    };
  });

  if (lastNonSpacePos >= 0) {
    tokens[lastNonSpacePos] = { ...tokens[lastNonSpacePos]!, endFraction: 1 };
  }
  return tokens;
}

/** Resolves the active non-whitespace token index for a normalized playback progress in [0, 1]. */
export function resolveActiveTranscriptTokenIndex(
  tokens: TranscriptSeekToken[],
  progress: number,
): number {
  const nonSpace = tokens.filter((t) => t.tokenIdx >= 0);
  if (nonSpace.length === 0) return -1;
  if (!Number.isFinite(progress)) return nonSpace[0]!.tokenIdx;
  const clamped = Math.min(1, Math.max(0, progress));
  const hit = nonSpace.find((t) => clamped <= t.endFraction);
  return (hit ?? nonSpace[nonSpace.length - 1]!).tokenIdx;
}

export type VoiceMemoTranscriptResult =
  | { state: 'ready'; transcript: string }
  | { state: 'gone' }
  | { state: 'failed'; error?: string };

const VOICE_MEMO_TRANSCRIPT_CACHE_LIMIT = 64;
const voiceMemoTranscriptCache = new Map<string, string>();

export function getCachedVoiceMemoTranscript(key?: string): string | undefined {
  if (!key) return undefined;
  const val = voiceMemoTranscriptCache.get(key);
  if (val !== undefined) {
    voiceMemoTranscriptCache.delete(key);
    voiceMemoTranscriptCache.set(key, val);
  }
  return val;
}

export function setCachedVoiceMemoTranscript(key: string | undefined, text: string): void {
  if (!key) return;
  const clean = text.trim();
  if (!clean) return;
  if (voiceMemoTranscriptCache.has(key)) {
    voiceMemoTranscriptCache.delete(key);
  }
  voiceMemoTranscriptCache.set(key, clean);
  if (voiceMemoTranscriptCache.size > VOICE_MEMO_TRANSCRIPT_CACHE_LIMIT) {
    const oldest = voiceMemoTranscriptCache.keys().next().value;
    if (oldest !== undefined) voiceMemoTranscriptCache.delete(oldest);
  }
}

export function clearVoiceMemoTranscriptCache(): void {
  voiceMemoTranscriptCache.clear();
}

export function formatMediaClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatWaveformSpeed(speed: WaveformSpeed): string {
  return `${speed}×`;
}

export function cycleWaveformSpeed(speed: WaveformSpeed): WaveformSpeed {
  return speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1;
}

export type VoiceMemoTranscriptState = 'loading' | 'ready' | 'failed' | 'gone';

export interface VoiceMemoTranscriptModalProps {
  open: boolean;
  onClose: () => void;
  state: VoiceMemoTranscriptState;
  transcript?: string;
  error?: string;
  onRetry?: () => void;
  lang?: import('@/lib/i18n').Lang;
}

export const VoiceMemoTranscriptModal: React.FC<VoiceMemoTranscriptModalProps> = ({
  open,
  onClose,
  state,
  transcript = '',
  error,
  onRetry,
  lang = 'zh',
}) => {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) setCopied(false);
  }, [open]);

  const handleCopy = async () => {
    if (!transcript) return;
    try {
      await copyTextToClipboard(transcript);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={bi('语音转文字', 'Voice Transcript', lang)}
      maxWidthClass="max-w-lg"
      testId="voice-memo-transcript-modal"
    >
      <div className="p-4 sm:p-5">
        {state === 'loading' && (
          <div
            data-testid="voice-memo-transcript-loading"
            className="py-10 flex flex-col items-center justify-center gap-3 text-[var(--rok-text-secondary)]"
          >
            <Loader2 className="w-6 h-6 animate-spin text-[var(--rok-blue-accent)]" />
            <span className="text-[14px]">
              {bi('正在转写语音内容…', 'Transcribing voice memo…', lang)}
            </span>
          </div>
        )}

        {state === 'ready' && (
          <div data-testid="voice-memo-transcript-ready" className="space-y-4">
            <div className="max-h-[52vh] overflow-y-auto rounded-[14px] bg-[var(--rok-bg-surface-2)]/65 p-3.5 text-[15px] leading-[1.6] text-[var(--rok-text-primary)] select-text">
              <MarkdownContent
                content={
                  transcript.trim()
                    ? transcript
                    : bi('（未识别到语音文字）', '(No speech detected)', lang)
                }
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="voice-memo-transcript-copy"
                disabled={!transcript.trim()}
                onClick={() => void handleCopy()}
                className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer hover:opacity-90 transition disabled:opacity-40"
              >
                {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>
                  {copied ? bi('已复制', 'Copied', lang) : bi('复制文本', 'Copy', lang)}
                </span>
              </button>
            </div>
          </div>
        )}

        {state === 'failed' && (
          <div
            data-testid="voice-memo-transcript-failed"
            className="py-8 flex flex-col items-center text-center gap-3"
          >
            <div className="w-10 h-10 rounded-full bg-[var(--rok-danger)]/12 text-[var(--rok-danger)] flex items-center justify-center">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <p className="text-[15px] font-semibold text-[var(--rok-text-primary)]">
                {bi('转写失败', 'Transcription failed', lang)}
              </p>
              <p className="text-[13px] text-[var(--rok-text-secondary)]">
                {error || bi('请检查网络或 Host 语音服务后重试。', 'Check connection or Host transcription service and try again.', lang)}
              </p>
            </div>
            {onRetry && (
              <button
                type="button"
                data-testid="voice-memo-transcript-retry"
                onClick={onRetry}
                className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer hover:opacity-90 transition"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{bi('重试', 'Retry', lang)}</span>
              </button>
            )}
          </div>
        )}

        {state === 'gone' && (
          <div
            data-testid="voice-memo-transcript-gone"
            className="py-8 flex flex-col items-center text-center gap-3"
          >
            <div className="w-10 h-10 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center">
              <AlertCircle className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <p className="text-[15px] font-semibold text-[var(--rok-text-primary)]">
                {bi('音频不可用', 'Audio unavailable', lang)}
              </p>
              <p className="text-[13px] text-[var(--rok-text-secondary)]">
                {bi('原音频文件已被清理或不存在，无法获取转写内容。', 'The original audio file is no longer available to transcribe.', lang)}
              </p>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};

interface WaveformBarsProps {
  progress: number;
  bars?: number[];
  label: string;
  playing?: boolean;
  tone?: 'accent' | 'textPrimary';
  onSeekRatio?: (ratio: number) => void;
  onScrubStart?: () => void;
  onScrubChange?: (ratio: number) => void;
  onScrubEnd?: (ratio: number) => void;
  onTap?: () => void;
  heightClass?: string;
}

export const WaveformScrubBars: React.FC<WaveformBarsProps> = ({
  progress,
  bars = WAVEFORM_BARS,
  label,
  playing = false,
  tone = 'accent',
  onSeekRatio,
  onScrubStart,
  onScrubChange,
  onScrubEnd,
  onTap,
  heightClass = 'h-5',
}) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const pointerStartRef = useRef<{ x: number; y: number; dragged: boolean; lastRatio: number } | null>(null);
  const suppressNextClickRef = useRef(false);

  const ratioFromClientX = useCallback((clientX: number): number => {
    const el = trackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  }, []);

  const canScrub = Boolean(onSeekRatio || onScrubChange || onScrubEnd);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const initialRatio = ratioFromClientX(e.clientX);
    pointerStartRef.current = { x: e.clientX, y: e.clientY, dragged: false, lastRatio: initialRatio };
    suppressNextClickRef.current = false;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    if (!onTap && canScrub) {
      draggingRef.current = true;
      onScrubStart?.();
      if (onScrubChange) {
        onScrubChange(initialRatio);
      } else {
        onSeekRatio?.(initialRatio);
      }
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    if (!start || !canScrub) return;
    if (!start.dragged && Math.abs(e.clientX - start.x) >= 6) {
      start.dragged = true;
      draggingRef.current = true;
      onScrubStart?.();
    }
    if (draggingRef.current) {
      const ratio = ratioFromClientX(e.clientX);
      start.lastRatio = ratio;
      if (onScrubChange) {
        onScrubChange(ratio);
      } else {
        onSeekRatio?.(ratio);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = pointerStartRef.current;
    pointerStartRef.current = null;
    if (draggingRef.current || start?.dragged) {
      suppressNextClickRef.current = true;
      const el = trackRef.current;
      const rect = el?.getBoundingClientRect();
      const finalRatio =
        rect && rect.width > 0 ? ratioFromClientX(e.clientX) : (start?.lastRatio ?? 0);
      if (onScrubEnd) {
        onScrubEnd(finalRatio);
      } else {
        onSeekRatio?.(finalRatio);
      }
    }
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const clamped = Math.min(1, Math.max(0, progress));

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={canScrub || onTap ? 0 : undefined}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped * 100)}
      data-testid="waveform-scrub-track"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onClick={(e) => {
        if (!onTap) return;
        e.stopPropagation();
        if (suppressNextClickRef.current) {
          suppressNextClickRef.current = false;
          return;
        }
        onTap();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (onTap) {
            e.preventDefault();
            onTap();
            return;
          }
        }
        if (!onSeekRatio) return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          onSeekRatio(Math.min(1, clamped + 0.1));
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          onSeekRatio(Math.max(0, clamped - 0.1));
        }
      }}
      className={`flex items-center gap-[2px] ${heightClass} select-none touch-none ${
        canScrub || onTap ? 'cursor-pointer' : ''
      }`}
    >
      {bars.map((amp, i) => {
        const barRatio = (i + 0.5) / bars.length;
        const active = barRatio <= clamped;
        return (
          <button
            key={i}
            type="button"
            tabIndex={-1}
            data-testid={`waveform-bar-${i}`}
            data-active={active ? 'true' : 'false'}
            onClick={(e) => {
              e.stopPropagation();
              if (onTap) {
                if (suppressNextClickRef.current) {
                  suppressNextClickRef.current = false;
                  return;
                }
                onTap();
                return;
              }
              onSeekRatio?.(barRatio);
            }}
            style={{ height: `${Math.round(3 + amp * 17)}px` }}
            className={`w-[2px] rounded-full transition-colors duration-150 shrink-0 ${
              tone === 'textPrimary'
                ? active
                  ? 'bg-current'
                  : 'bg-current opacity-35'
                : active
                  ? 'bg-[var(--rok-blue-accent)]'
                  : playing
                    ? 'bg-[var(--rok-text-muted)]/45'
                    : 'bg-[var(--rok-text-muted)]/35'
            } ${canScrub || onTap ? 'cursor-pointer' : ''}`}
          />
        );
      })}
    </div>
  );
};

export interface AudioPlaybackCoordinatorSnapshot {
  activeId: string | null;
  lastInteractedId: string | null;
  autoAdvanceEnabled: boolean;
}

export class AudioPlaybackCoordinator {
  private activeId: string | null = null;
  private lastInteractedId: string | null = null;
  private autoAdvanceEnabled = false;
  private entries = new Map<
    string,
    { pause: () => void; play: () => void; sortOrder?: number; seq: number }
  >();
  private order: string[] = [];
  private seqCounter = 0;
  private listeners = new Set<() => void>();
  private snapshot: AudioPlaybackCoordinatorSnapshot = {
    activeId: null,
    lastInteractedId: null,
    autoAdvanceEnabled: false,
  };

  private rebuildOrder(): void {
    const items = Array.from(this.entries.entries());
    const hasSortOrder = items.some(([, entry]) => entry.sortOrder !== undefined);
    if (hasSortOrder) {
      items.sort(([, a], [, b]) => {
        if (a.sortOrder !== undefined && b.sortOrder !== undefined && a.sortOrder !== b.sortOrder) {
          return a.sortOrder - b.sortOrder;
        }
        return a.seq - b.seq;
      });
    } else {
      items.sort(([, a], [, b]) => a.seq - b.seq);
    }
    this.order = items.map(([id]) => id);
  }

  private emit(): void {
    this.snapshot = {
      activeId: this.activeId,
      lastInteractedId: this.lastInteractedId,
      autoAdvanceEnabled: this.autoAdvanceEnabled,
    };
    for (const fn of this.listeners) {
      fn();
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): AudioPlaybackCoordinatorSnapshot {
    return this.snapshot;
  }

  register(
    id: string,
    handlers: { pause: () => void; play: () => void },
    sortOrder?: number,
  ): () => void {
    const existing = this.entries.get(id);
    const seq = existing ? existing.seq : this.seqCounter++;
    this.entries.set(id, { ...handlers, sortOrder, seq });
    this.rebuildOrder();
    return () => {
      this.entries.delete(id);
      this.rebuildOrder();
      let changed = false;
      if (this.activeId === id) {
        this.activeId = null;
        changed = true;
      }
      if (this.lastInteractedId === id) {
        this.lastInteractedId = null;
        changed = true;
      }
      if (changed) {
        this.emit();
      }
    };
  }

  activate(id: string): void {
    if (this.activeId && this.activeId !== id) {
      const prev = this.entries.get(this.activeId);
      prev?.pause();
    }
    this.activeId = id;
    this.lastInteractedId = id;
    this.emit();
  }

  deactivate(id: string): void {
    if (this.activeId === id) {
      this.activeId = null;
      this.emit();
    }
  }

  onPlaybackEnded(id: string): boolean {
    if (this.activeId === id) {
      this.activeId = null;
    }
    if (!this.autoAdvanceEnabled) {
      this.emit();
      return false;
    }
    const advanced = this.playNext(id);
    if (!advanced) {
      this.emit();
    }
    return advanced;
  }

  playNext(currentId: string): boolean {
    const idx = this.order.indexOf(currentId);
    if (idx < 0 || idx + 1 >= this.order.length) return false;
    const nextId = this.order[idx + 1]!;
    const next = this.entries.get(nextId);
    if (!next) return false;
    this.activate(nextId);
    next.play();
    return true;
  }

  claimAutoPlayIfIdle(id: string): boolean {
    if (!this.autoAdvanceEnabled || this.activeId !== null) return false;
    this.activeId = id;
    this.lastInteractedId = id;
    this.emit();
    return true;
  }

  setAutoAdvanceEnabled(enabled: boolean): void {
    if (this.autoAdvanceEnabled === enabled) return;
    this.autoAdvanceEnabled = enabled;
    this.emit();
  }

  toggleAutoAdvance(): boolean {
    this.autoAdvanceEnabled = !this.autoAdvanceEnabled;
    this.emit();
    return this.autoAdvanceEnabled;
  }

  getAutoAdvanceEnabled(): boolean {
    return this.autoAdvanceEnabled;
  }

  getLastInteractedId(): string | null {
    return this.lastInteractedId;
  }

  getActiveId(): string | null {
    return this.activeId;
  }

  reset(): void {
    this.activeId = null;
    this.lastInteractedId = null;
    this.autoAdvanceEnabled = false;
    this.entries.clear();
    this.order = [];
    this.emit();
  }
}

export const audioPlaybackCoordinator = new AudioPlaybackCoordinator();

export interface AudioWaveformBubbleProps {
  src: string;
  liveStreamUrl?: string;
  name: string;
  isUser?: boolean;
  durationMs?: number;
  peaks?: number[];
  voiceMemo?: boolean;
  transcript?: string;
  cacheKey?: string;
  sortOrder?: number;
  lang?: import('@/lib/i18n').Lang;
  audioStatus?: 'synthesizing' | 'ready' | 'failed';
  audioError?: string;
  onRetrySynthesis?: () => Promise<void> | void;
  onOpenTranscript?: () => void;
  onRequestTranscript?: () => Promise<VoiceMemoTranscriptResult>;
  onDownload?: () => void;
}

export const AudioWaveformBubble: React.FC<AudioWaveformBubbleProps> = ({
  src,
  liveStreamUrl,
  name,
  isUser = false,
  durationMs,
  peaks,
  voiceMemo = false,
  transcript,
  cacheKey,
  sortOrder,
  lang = 'zh',
  audioStatus,
  audioError: audioErrorProp,
  onRetrySynthesis,
  onOpenTranscript,
  onRequestTranscript,
  onDownload,
}) => {
  const instanceId = useId();
  const audioRef = useRef<HTMLAudioElement>(null);
  const coordSnap = useSyncExternalStore(
    (cb) => audioPlaybackCoordinator.subscribe(cb),
    () => audioPlaybackCoordinator.getSnapshot(),
  );
  const [playing, setPlaying] = useState(false);
  const [audioBuffering, setAudioBuffering] = useState(false);
  const [audioError, setAudioError] = useState(false);
  const [waitingForAudio, setWaitingForAudio] = useState(false);
  const playAttemptSeqRef = useRef(0);
  const [retryingSynthesis, setRetryingSynthesis] = useState(false);
  const [synthesisRetryError, setSynthesisRetryError] = useState<string | null>(null);
  const [hasInteracted, setHasInteracted] = useState(false);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const isScrubbingRef = useRef(false);
  const [scrubFraction, setScrubFraction] = useState(0);
  const pendingSeekRatioRef = useRef<number | null>(null);
  const [autoPlayNext, setAutoPlayNext] = useState(false);
  const autoPlayNextRef = useRef(false);
  autoPlayNextRef.current = autoPlayNext;
  const resolvedCacheKey = cacheKey || src || undefined;
  const resolveInitialInlineState = (): { state: VoiceMemoTranscriptState; text: string } => {
    const inline = transcript?.trim();
    if (inline) return { state: 'ready', text: inline };
    const cached = getCachedVoiceMemoTranscript(resolvedCacheKey);
    if (cached) return { state: 'ready', text: cached };
    return { state: 'loading', text: '' };
  };
  const initialInlineState = resolveInitialInlineState();
  const autoExpandedFailedRef = useRef(
    Boolean(voiceMemo && !src && audioStatus === 'failed' && initialInlineState.text.length > 0),
  );
  const [inlineTranscriptOpen, setInlineTranscriptOpen] = useState(
    () => Boolean(voiceMemo && !src && audioStatus === 'failed' && initialInlineState.text.length > 0),
  );
  const [inlineTranscriptState, setInlineTranscriptState] = useState<VoiceMemoTranscriptState>(
    () => initialInlineState.state,
  );
  const [inlineTranscriptText, setInlineTranscriptText] = useState<string>(
    () => initialInlineState.text,
  );
  const [inlineTranscriptError, setInlineTranscriptError] = useState<string | undefined>(undefined);
  const [transcriptReloadNonce, setTranscriptReloadNonce] = useState(0);
  const [transcriptCopied, setTranscriptCopied] = useState(false);
  const [duration, setDuration] = useState(() =>
    durationMs && Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : 0,
  );
  const [currentTime, setCurrentTime] = useState(0);
  const [speed, setSpeed] = useState<WaveformSpeed>(1);
  const [inlineModalOpen, setInlineModalOpen] = useState(false);
  const speedRef = useRef<WaveformSpeed>(1);
  speedRef.current = speed;
  const hadSelectionOnDownRef = useRef(false);
  const pointerDownSeenRef = useRef(false);
  const [pinnedLiveSrc, setPinnedLiveSrc] = useState<string | null>(null);
  const retriedFinalizedSrcRef = useRef(false);
  const shouldReplayFinalizedRef = useRef(false);
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const isSynthesisFailed = Boolean(voiceMemo && !src && audioStatus === 'failed');
  const isSynthesizing = Boolean(voiceMemo && !src && audioStatus === 'synthesizing');
  const isAudioPending = Boolean(voiceMemo && !src && !liveStreamUrl && !isSynthesisFailed);
  const hasLiveStream = Boolean(voiceMemo && !src && liveStreamUrl && !isSynthesisFailed);
  const effectiveSrc = pinnedLiveSrc || src || (!isSynthesisFailed ? liveStreamUrl || '' : '');
  const srcRef = useRef(effectiveSrc);
  srcRef.current = effectiveSrc;
  const onRequestTranscriptRef = useRef(onRequestTranscript);
  onRequestTranscriptRef.current = onRequestTranscript;
  const lastCacheKeyRef = useRef(resolvedCacheKey);

  useEffect(() => {
    if (lastCacheKeyRef.current !== resolvedCacheKey) {
      lastCacheKeyRef.current = resolvedCacheKey;
      autoExpandedFailedRef.current = false;
      const next = resolveInitialInlineState();
      setInlineTranscriptState(next.state);
      setInlineTranscriptText(next.text);
      setInlineTranscriptError(undefined);
      return;
    }
    const cleanProp = transcript?.trim();
    if (cleanProp) {
      setInlineTranscriptText(cleanProp);
      setInlineTranscriptState('ready');
      setInlineTranscriptError(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedCacheKey, transcript]);

  useEffect(() => {
    if (!transcriptCopied) return;
    const timer = setTimeout(() => setTranscriptCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [transcriptCopied]);

  useEffect(() => {
    if (!voiceMemo || !inlineTranscriptOpen || inlineTranscriptState !== 'loading') return;
    const requester = onRequestTranscriptRef.current;
    if (!requester) {
      setInlineTranscriptState('gone');
      return;
    }
    let cancelled = false;
    void requester()
      .then((res) => {
        if (cancelled) return;
        if (res.state === 'ready') {
          const clean = res.transcript.trim();
          if (clean) {
            setCachedVoiceMemoTranscript(resolvedCacheKey, clean);
            setInlineTranscriptText(clean);
            setInlineTranscriptError(undefined);
            setInlineTranscriptState('ready');
          } else {
            setInlineTranscriptError(bi('未能识别出语音内容', 'No speech detected in audio', lang));
            setInlineTranscriptState('failed');
          }
        } else if (res.state === 'gone') {
          setInlineTranscriptState('gone');
        } else {
          setInlineTranscriptError(res.error);
          setInlineTranscriptState('failed');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setInlineTranscriptError(err instanceof Error ? err.message : undefined);
        setInlineTranscriptState('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [voiceMemo, inlineTranscriptOpen, inlineTranscriptState, transcriptReloadNonce, resolvedCacheKey, lang]);

  const resolvedTranscript =
    inlineTranscriptState === 'ready' && inlineTranscriptText
      ? inlineTranscriptText
      : (transcript?.trim() ?? '');
  transcriptRef.current = resolvedTranscript || transcript;

  const isAudioPendingRef = useRef(isAudioPending);
  isAudioPendingRef.current = isAudioPending;
  const isSynthesisFailedRef = useRef(isSynthesisFailed);
  isSynthesisFailedRef.current = isSynthesisFailed;
  const hasLiveStreamRef = useRef(hasLiveStream);
  hasLiveStreamRef.current = hasLiveStream;
  const liveStreamUrlRef = useRef(liveStreamUrl);
  liveStreamUrlRef.current = liveStreamUrl;
  const pinnedLiveSrcRef = useRef(pinnedLiveSrc);
  pinnedLiveSrcRef.current = pinnedLiveSrc;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const audioBufferingRef = useRef(audioBuffering);
  audioBufferingRef.current = audioBuffering;
  const waitingForAudioRef = useRef(waitingForAudio);
  waitingForAudioRef.current = waitingForAudio;
  const sawPendingAudioRef = useRef(isAudioPending);
  const suppressedAutoPlayRef = useRef(false);

  const playAudioElement = useCallback(
    (
      el: HTMLAudioElement,
      opts?: { ignoreNotAllowed?: boolean; clearWaiting?: boolean },
    ) => {
      const seq = ++playAttemptSeqRef.current;
      let settled = false;
      el.playbackRate = speedRef.current;
      const playPromise = el.play();
      if (playPromise && typeof playPromise.then === 'function') {
        void playPromise
          .then(() => {
            settled = true;
            if (playAttemptSeqRef.current !== seq) return;
            setAudioBuffering(false);
            if (opts?.clearWaiting) setWaitingForAudio(false);
          })
          .catch((err) => {
            settled = true;
            if (playAttemptSeqRef.current !== seq) return;
            setAudioBuffering(false);
            if (opts?.clearWaiting) setWaitingForAudio(false);
            if (
              !(
                opts?.ignoreNotAllowed &&
                err instanceof DOMException &&
                err.name === 'NotAllowedError'
              )
            ) {
              setAudioError(true);
            }
            setPlaying(false);
            audioPlaybackCoordinator.deactivate(instanceId);
          });
      }
      if (el.readyState < 3) {
        void Promise.resolve().then(() => {
          if (
            !settled &&
            playAttemptSeqRef.current === seq &&
            audioRef.current === el &&
            el.readyState < 3
          ) {
            setAudioBuffering(true);
          }
        });
      }
    },
    [instanceId],
  );

  const pauseInstance = useCallback(() => {
    playAttemptSeqRef.current += 1;
    setWaitingForAudio(false);
    setAudioBuffering(false);
    const el = audioRef.current;
    if (el && !el.paused) {
      el.pause();
    }
    setPlaying(false);
  }, []);

  const startInstance = useCallback(() => {
    const curSrc = srcRef.current;
    if (isAudioPendingRef.current) {
      setHasInteracted(true);
      setWaitingForAudio(true);
      return;
    }
    if (isSynthesisFailedRef.current) {
      return;
    }
    if (hasLiveStreamRef.current && liveStreamUrlRef.current) {
      setPinnedLiveSrc(liveStreamUrlRef.current);
    }
    const el = audioRef.current;
    if (!el || !curSrc) return;
    setHasInteracted(true);
    setAudioError(false);
    playAudioElement(el);
  }, [playAudioElement]);

  useEffect(() => {
    return audioPlaybackCoordinator.register(
      instanceId,
      {
        pause: pauseInstance,
        play: startInstance,
      },
      sortOrder,
    );
  }, [instanceId, pauseInstance, startInstance, sortOrder]);

  useEffect(() => {
    playAttemptSeqRef.current += 1;
    setAudioBuffering(false);
    setAudioError(false);
    if (shouldReplayFinalizedRef.current && effectiveSrc && effectiveSrc === src) {
      shouldReplayFinalizedRef.current = false;
      const el = audioRef.current;
      if (el) {
        audioPlaybackCoordinator.activate(instanceId);
        playAudioElement(el);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveSrc]);

  useEffect(() => {
    if (src) {
      retriedFinalizedSrcRef.current = false;
      if (pinnedLiveSrc && !playing && !audioBuffering && !shouldReplayFinalizedRef.current) {
        setPinnedLiveSrc(null);
      }
    }
  }, [src, pinnedLiveSrc, playing, audioBuffering]);

  useEffect(() => {
    if (isSynthesisFailed && resolvedTranscript && !autoExpandedFailedRef.current) {
      autoExpandedFailedRef.current = true;
      setInlineTranscriptOpen(true);
    } else if (!isSynthesisFailed) {
      autoExpandedFailedRef.current = false;
    }
  }, [isSynthesisFailed, resolvedTranscript]);

  useEffect(() => {
    if (durationMs && Number.isFinite(durationMs) && durationMs > 0) {
      const el = audioRef.current;
      const hasLoadedMediaDuration = Boolean(el && Number.isFinite(el.duration) && el.duration > 0);
      if (!hasLoadedMediaDuration) {
        setDuration(durationMs / 1000);
      }
    }
  }, [durationMs]);

  useEffect(() => {
    if (!hasLiveStream || !liveStreamUrl) return;
    if (isUser || suppressedAutoPlayRef.current || pinnedLiveSrc || playing || audioBuffering || hasInteracted) {
      return;
    }
    if (!audioPlaybackCoordinator.claimAutoPlayIfIdle(instanceId)) {
      return;
    }
    const el = audioRef.current;
    if (!el) {
      audioPlaybackCoordinator.deactivate(instanceId);
      return;
    }
    setPinnedLiveSrc(liveStreamUrl);
    setAudioError(false);
    setSynthesisRetryError(null);
    setHasInteracted(true);
    playAudioElement(el, { ignoreNotAllowed: true, clearWaiting: true });
  }, [hasLiveStream, liveStreamUrl, isUser, pinnedLiveSrc, playing, audioBuffering, hasInteracted, instanceId, playAudioElement]);

  useEffect(() => {
    if (isAudioPending) {
      sawPendingAudioRef.current = true;
      return;
    }
    if (isSynthesisFailed) {
      sawPendingAudioRef.current = false;
      suppressedAutoPlayRef.current = false;
      setPinnedLiveSrc(null);
      if (waitingForAudio) {
        setWaitingForAudio(false);
        audioPlaybackCoordinator.deactivate(instanceId);
      }
      return;
    }
    if (!src) return;
    if (pinnedLiveSrcRef.current && (playingRef.current || audioBufferingRef.current)) {
      // Do not cut off an actively playing live stream when finalized src arrives.
      sawPendingAudioRef.current = false;
      return;
    }

    const wasPending = sawPendingAudioRef.current;
    sawPendingAudioRef.current = false;
    const wasSuppressed = suppressedAutoPlayRef.current;
    suppressedAutoPlayRef.current = false;

    const claimedAutoPlay =
      !waitingForAudio &&
      voiceMemo &&
      !isUser &&
      wasPending &&
      !wasSuppressed &&
      audioPlaybackCoordinator.claimAutoPlayIfIdle(instanceId);

    if (!waitingForAudio && !claimedAutoPlay) return;

    const el = audioRef.current;
    if (!el) {
      if (claimedAutoPlay) {
        audioPlaybackCoordinator.deactivate(instanceId);
      }
      return;
    }
    setAudioError(false);
    setSynthesisRetryError(null);
    setHasInteracted(true);
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
    if (pendingSeekRatioRef.current !== null && total > 0) {
      const target = Math.min(total, Math.max(0, pendingSeekRatioRef.current * total));
      el.currentTime = target;
      setCurrentTime(target);
      pendingSeekRatioRef.current = null;
    }
    if (waitingForAudio) {
      audioPlaybackCoordinator.activate(instanceId);
    }
    playAudioElement(el, { ignoreNotAllowed: true, clearWaiting: true });
  }, [
    src,
    waitingForAudio,
    isAudioPending,
    isSynthesisFailed,
    voiceMemo,
    isUser,
    instanceId,
    playAudioElement,
  ]);

  const resolvedBars = useMemo(() => resampleWaveformBars(peaks, 44), [peaks]);
  const canPlay = Boolean(effectiveSrc || isAudioPending || (isSynthesisFailed && onRetrySynthesis));
  const effectivePlaying = playing;
  const estimatedFallbackSec = useMemo(
    () => estimateSpokenDurationMs(resolvedTranscript) / 1000,
    [resolvedTranscript],
  );
  const effectiveDuration = duration > 0 ? duration : estimatedFallbackSec;

  const handleRetrySynthesis = async (autoPlayAfter: boolean) => {
    if (!onRetrySynthesis || retryingSynthesis) return;
    setRetryingSynthesis(true);
    setSynthesisRetryError(null);
    setAudioError(false);
    setPinnedLiveSrc(null);
    if (autoPlayAfter) {
      suppressedAutoPlayRef.current = false;
      setHasInteracted(true);
      setWaitingForAudio(true);
      audioPlaybackCoordinator.activate(instanceId);
    }
    try {
      await onRetrySynthesis();
    } catch (err) {
      setWaitingForAudio(false);
      audioPlaybackCoordinator.deactivate(instanceId);
      setSynthesisRetryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetryingSynthesis(false);
    }
  };

  const togglePlay = () => {
    if (isAudioPending) {
      if (waitingForAudio) {
        suppressedAutoPlayRef.current = true;
        setWaitingForAudio(false);
        audioPlaybackCoordinator.deactivate(instanceId);
      } else {
        suppressedAutoPlayRef.current = false;
        setHasInteracted(true);
        setWaitingForAudio(true);
        audioPlaybackCoordinator.activate(instanceId);
      }
      return;
    }
    if (isSynthesisFailed) {
      if (onRetrySynthesis) {
        void handleRetrySynthesis(true);
      }
      return;
    }
    const el = audioRef.current;
    if (!el || !effectiveSrc) return;
    setAudioError(false);
    setHasInteracted(true);
    if (el.paused && !audioBuffering) {
      if (hasLiveStream && liveStreamUrl && !pinnedLiveSrc) {
        suppressedAutoPlayRef.current = false;
        setPinnedLiveSrc(liveStreamUrl);
      }
      audioPlaybackCoordinator.activate(instanceId);
      playAudioElement(el);
    } else {
      playAttemptSeqRef.current += 1;
      setAudioBuffering(false);
      el.pause();
      setPlaying(false);
      audioPlaybackCoordinator.deactivate(instanceId);
    }
  };

  const retryAudioLoad = () => {
    const el = audioRef.current;
    if (!el || !effectiveSrc) return;
    setAudioError(false);
    setHasInteracted(true);
    if (pinnedLiveSrc && src) {
      setPinnedLiveSrc(null);
      shouldReplayFinalizedRef.current = true;
      return;
    }
    audioPlaybackCoordinator.activate(instanceId);
    el.load();
    playAudioElement(el);
  };

  const handleCycleSpeed = () => {
    const next = cycleWaveformSpeed(speed);
    setSpeed(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  };

  const seekByRatio = (ratio: number) => {
    const clamped = Math.min(1, Math.max(0, ratio));
    const el = audioRef.current;
    if (!el || !effectiveSrc) return;
    if (pinnedLiveSrc && src) {
      pendingSeekRatioRef.current = clamped;
      setPinnedLiveSrc(null);
      if (effectiveDuration > 0) {
        setCurrentTime(clamped * effectiveDuration);
      }
      return;
    }
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
    if (total > 0) {
      const target = Math.min(total, Math.max(0, clamped * total));
      pendingSeekRatioRef.current = null;
      el.currentTime = target;
      setCurrentTime(target);
      return;
    }
    pendingSeekRatioRef.current = clamped;
    if (effectiveDuration > 0) {
      setCurrentTime(clamped * effectiveDuration);
    }
  };

  const seekToTokenAndPlay = (tok: TranscriptSeekToken, clickDetail?: number) => {
    const hadSelectionOnDown = hadSelectionOnDownRef.current;
    hadSelectionOnDownRef.current = false;
    if (hadSelectionOnDown) return;
    if (typeof window !== 'undefined' && window.getSelection()?.toString()) return;
    if (clickDetail && clickDetail >= 2) return;
    const clamped = Math.min(1, Math.max(0, tok.startFraction));
    if (isAudioPending) {
      suppressedAutoPlayRef.current = false;
      pendingSeekRatioRef.current = clamped;
      setHasInteracted(true);
      if (effectiveDuration > 0) {
        setCurrentTime(clamped * effectiveDuration);
      }
      setWaitingForAudio(true);
      audioPlaybackCoordinator.activate(instanceId);
      return;
    }
    if (isSynthesisFailed) {
      if (onRetrySynthesis) {
        pendingSeekRatioRef.current = clamped;
        void handleRetrySynthesis(true);
      }
      return;
    }
    const el = audioRef.current;
    if (!el || !effectiveSrc) return;
    setAudioError(false);
    setHasInteracted(true);
    if (pinnedLiveSrc && src) {
      pendingSeekRatioRef.current = clamped;
      shouldReplayFinalizedRef.current = true;
      setPinnedLiveSrc(null);
      if (effectiveDuration > 0) {
        setCurrentTime(clamped * effectiveDuration);
      }
      return;
    }
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
    if (total > 0) {
      const target = Math.min(total, Math.max(0, clamped * total));
      pendingSeekRatioRef.current = null;
      el.currentTime = target;
      setCurrentTime(target);
    } else {
      pendingSeekRatioRef.current = clamped;
      if (effectiveDuration > 0) {
        setCurrentTime(clamped * effectiveDuration);
      }
    }
    audioPlaybackCoordinator.activate(instanceId);
    if (el.paused && !audioBuffering) {
      playAudioElement(el);
    }
  };

  const handleCopyInlineTranscript = async () => {
    const text = resolvedTranscript;
    if (!text) return;
    try {
      await copyTextToClipboard(text);
      setTranscriptCopied(true);
    } catch {
      useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  const handleWaveformTap = voiceMemo
    ? onOpenTranscript &&
      !onRequestTranscript &&
      transcript === undefined &&
      !getCachedVoiceMemoTranscript(resolvedCacheKey)
      ? onOpenTranscript
      : () => setInlineTranscriptOpen((v) => !v)
    : (onOpenTranscript ?? (transcript !== undefined ? () => setInlineModalOpen(true) : undefined));

  const playbackProgress =
    effectiveDuration > 0 ? Math.min(1, Math.max(0, currentTime / effectiveDuration)) : 0;
  const displayProgress = isScrubbing ? scrubFraction : playbackProgress;
  const displayTimeSec =
    isScrubbing && effectiveDuration > 0 ? scrubFraction * effectiveDuration : currentTime;
  const progress = duration > 0 ? Math.min(1, currentTime / duration) : 0;
  const seekTokens = useMemo(
    () =>
      resolvedTranscript && (inlineTranscriptOpen || inlineModalOpen)
        ? buildTranscriptSeekTokens(resolvedTranscript)
        : [],
    [resolvedTranscript, inlineTranscriptOpen, inlineModalOpen],
  );
  const isHighlightActive = effectivePlaying || displayProgress > 0;
  const activeTokenIdx = useMemo(
    () =>
      isHighlightActive && seekTokens.length > 0
        ? resolveActiveTranscriptTokenIndex(seekTokens, displayProgress)
        : -1,
    [isHighlightActive, seekTokens, displayProgress],
  );

  if (voiceMemo) {
    const remainingSec =
      effectiveDuration > 0 ? Math.max(0, effectiveDuration - displayTimeSec) : 0;
    const countdownText =
      isSynthesizing && !playing && !audioBuffering && currentTime <= 0
        ? bi('合成中…', 'Generating…', lang)
        : isAudioPending
          ? bi('加载中…', 'Loading…', lang)
          : isSynthesisFailed
            ? '--:--'
            : formatMediaClock(remainingSec);
    const speedHighlighted = speed > 1;
    const showAutoAdvanceChip =
      effectivePlaying ||
      coordSnap.activeId === instanceId ||
      (hasInteracted && !effectivePlaying && coordSnap.lastInteractedId === instanceId);

    return (
      <div
        data-testid="audio-waveform-bubble"
        data-voice-memo="true"
        data-pellet="true"
        data-audio-status={audioStatus}
        data-audio-pending={isAudioPending ? 'true' : undefined}
        data-synthesizing={isSynthesizing ? 'true' : undefined}
        data-waiting-for-audio={waitingForAudio || audioBuffering ? 'true' : undefined}
        className="flex flex-col gap-1 min-w-[260px] max-w-[360px]"
      >
        {effectiveSrc && (
          <audio
            ref={audioRef}
            src={effectiveSrc}
            preload={
              hasLiveStream && !pinnedLiveSrc && !hasInteracted
                ? 'none'
                : hasInteracted || effectivePlaying || (!hasLiveStream && effectiveDuration <= 0)
                  ? 'metadata'
                  : 'none'
            }
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) {
                setDuration(d);
                if (pendingSeekRatioRef.current !== null) {
                  const target = Math.min(d, Math.max(0, pendingSeekRatioRef.current * d));
                  e.currentTarget.currentTime = target;
                  setCurrentTime(target);
                  pendingSeekRatioRef.current = null;
                }
              }
            }}
            onTimeUpdate={(e) => {
              if (!isScrubbingRef.current && pendingSeekRatioRef.current === null) {
                setCurrentTime(e.currentTarget.currentTime);
              }
            }}
            onWaiting={() => {
              setAudioBuffering(true);
            }}
            onCanPlay={() => {
              setAudioBuffering(false);
            }}
            onPlaying={() => {
              setAudioBuffering(false);
              setPlaying(true);
            }}
            onPlay={() => {
              setHasInteracted(true);
              audioPlaybackCoordinator.activate(instanceId);
              setAudioError(false);
              setPlaying(true);
            }}
            onPause={() => {
              playAttemptSeqRef.current += 1;
              setAudioBuffering(false);
              setPlaying(false);
              audioPlaybackCoordinator.deactivate(instanceId);
            }}
            onError={() => {
              playAttemptSeqRef.current += 1;
              setAudioBuffering(false);
              setPlaying(false);
              if (pinnedLiveSrc && src && !retriedFinalizedSrcRef.current) {
                retriedFinalizedSrcRef.current = true;
                shouldReplayFinalizedRef.current = true;
                setPinnedLiveSrc(null);
                return;
              }
              setAudioError(true);
              pendingSeekRatioRef.current = null;
              audioPlaybackCoordinator.deactivate(instanceId);
            }}
            onEnded={() => {
              playAttemptSeqRef.current += 1;
              setAudioBuffering(false);
              setPlaying(false);
              setCurrentTime(0);
              pendingSeekRatioRef.current = null;
              if (pinnedLiveSrc) {
                setPinnedLiveSrc(null);
              }
              audioPlaybackCoordinator.onPlaybackEnded(instanceId);
            }}
          />
        )}

        {/* Voice Pellet matching Android */}
        <div
          data-testid="voice-memo-pellet"
          className="flex items-center gap-2 rounded-[26px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs pl-[9px] pr-[13px] py-[9px]"
        >
          {/* 38px transparent ghost play button */}
          <button
            type="button"
            data-testid="audio-waveform-play-btn"
            onClick={togglePlay}
            disabled={!canPlay}
            aria-label={
              waitingForAudio || retryingSynthesis || audioBuffering
                ? isSynthesizing || retryingSynthesis
                  ? bi('正在合成语音，点击取消播放', 'Synthesizing audio, click to cancel', lang)
                  : bi('正在加载语音，点击取消播放', 'Loading audio, click to cancel', lang)
                : effectivePlaying
                  ? 'Pause'
                  : 'Play'
            }
            className="w-[38px] h-[38px] rounded-full bg-transparent hover:bg-black/5 dark:hover:bg-white/10 active:opacity-75 flex items-center justify-center shrink-0 cursor-pointer transition disabled:opacity-40 disabled:cursor-default"
          >
            {waitingForAudio || retryingSynthesis || audioBuffering ? (
              <Loader2 data-testid="audio-waveform-loading-spinner" className="w-[18px] h-[18px] animate-spin" />
            ) : effectivePlaying ? (
              <Pause className="w-[18px] h-[18px]" />
            ) : (
              <Play className="w-[18px] h-[18px] ml-0.5" />
            )}
          </button>

          <div
            className={`flex-1 min-w-0 overflow-hidden ${handleWaveformTap ? 'cursor-pointer' : ''} ${
              isAudioPending ? 'animate-pulse' : ''
            }`}
            title={
              isSynthesizing
                ? bi('语音正在合成，点按查看文字', 'Synthesizing audio, click for transcript', lang)
                : isAudioPending
                  ? bi('语音正在加载，点按查看文字', 'Loading audio, click for transcript', lang)
                  : bi('点击展开/收起语音文字，左右拖动调节进度', 'Click for transcript, drag to scrub', lang)
            }
          >
            <WaveformScrubBars
              progress={displayProgress}
              bars={resolvedBars}
              label={name}
              playing={effectivePlaying}
              tone="textPrimary"
              heightClass="h-9"
              onSeekRatio={src ? seekByRatio : undefined}
              onScrubStart={() => {
                isScrubbingRef.current = true;
                pendingSeekRatioRef.current = null;
                setIsScrubbing(true);
              }}
              onScrubChange={(ratio) => {
                setScrubFraction(ratio);
              }}
              onScrubEnd={(ratio) => {
                isScrubbingRef.current = false;
                setIsScrubbing(false);
                if (src) seekByRatio(ratio);
              }}
              onTap={handleWaveformTap}
            />
          </div>

          {/* Vertical speed + countdown stack */}
          <div className="flex flex-col items-center justify-center gap-[1px] shrink-0">
            <button
              type="button"
              data-testid="audio-waveform-speed-btn"
              onClick={handleCycleSpeed}
              className={`min-w-[38px] h-5 px-1.5 rounded-full text-[11px] font-mono tabular-nums font-semibold cursor-pointer transition-colors ${
                speedHighlighted
                  ? 'bg-[var(--rok-text-primary)]/14'
                  : 'bg-[var(--rok-quaternary-fill,var(--rok-bg-surface-2))] hover:opacity-80'
              }`}
            >
              {formatWaveformSpeed(speed)}
            </button>
            <span
              data-testid="audio-waveform-timer"
              className={`whitespace-nowrap text-[var(--rok-text-muted)] leading-tight ${
                isAudioPending
                  ? 'text-[10.5px] font-sans'
                  : 'text-[11.5px] font-mono tabular-nums'
              }`}
            >
              {countdownText}
            </span>
          </div>
        </div>

        {/* Inline expandable transcript card directly below the voice pellet */}
        {inlineTranscriptOpen && (
          <div
            data-testid="voice-memo-karaoke-view"
            className="rounded-[16px] bg-[var(--rok-bg-surface-2)]/75 text-[var(--rok-text-primary)] rok-transcript-card-reveal"
          >
            {inlineTranscriptState === 'loading' && (
              <div
                data-testid="voice-memo-inline-loading"
                className="px-3 py-2.5 flex items-center gap-2 text-[12.5px] text-[var(--rok-text-muted)]"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                <span>{bi('正在转文字…', 'Transcribing…', lang)}</span>
              </div>
            )}

            {inlineTranscriptState === 'ready' && (
              <div
                data-testid="voice-memo-inline-ready"
                className="pl-3 pr-1.5 py-2 flex items-start gap-1"
              >
                <div
                  className="flex-1 min-w-0 text-[13.5px] leading-[1.45] select-text break-words"
                  onPointerDown={() => {
                    pointerDownSeenRef.current = true;
                    hadSelectionOnDownRef.current = Boolean(
                      typeof window !== 'undefined' && window.getSelection()?.toString(),
                    );
                  }}
                  onMouseDown={() => {
                    if (!pointerDownSeenRef.current) {
                      hadSelectionOnDownRef.current = Boolean(
                        typeof window !== 'undefined' && window.getSelection()?.toString(),
                      );
                    }
                  }}
                  onPointerUp={() => {
                    pointerDownSeenRef.current = false;
                  }}
                  onMouseUp={() => {
                    pointerDownSeenRef.current = false;
                  }}
                >
                  {seekTokens.map((tok, idx) => {
                    if (tok.tokenIdx < 0) {
                      return <React.Fragment key={idx}>{tok.text}</React.Fragment>;
                    }
                    const isCurrent = isHighlightActive && tok.tokenIdx === activeTokenIdx;
                    const isSpoken = isHighlightActive && tok.tokenIdx < activeTokenIdx;
                    return (
                      <span
                        key={idx}
                        role="button"
                        tabIndex={0}
                        data-testid={`karaoke-word-${tok.tokenIdx}`}
                        onClick={(e) => seekToTokenAndPlay(tok, e.detail)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            seekToTokenAndPlay(tok);
                          }
                        }}
                        className={`cursor-pointer rounded-[4px] transition-colors ${
                          !isHighlightActive
                            ? 'text-[var(--rok-text-primary)] hover:bg-[var(--rok-text-primary)]/8'
                            : isCurrent
                              ? 'text-[var(--rok-text-primary)] font-semibold bg-[var(--rok-text-primary)]/10'
                              : isSpoken
                                ? 'text-[var(--rok-text-primary)] font-medium hover:bg-[var(--rok-text-primary)]/8'
                                : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-text-primary)]/8'
                        }`}
                      >
                        {tok.text}
                      </span>
                    );
                  })}
                </div>
                <button
                  type="button"
                  data-testid="voice-memo-inline-copy"
                  onClick={() => void handleCopyInlineTranscript()}
                  aria-label={bi('复制转写文本', 'Copy transcript', lang)}
                  title={transcriptCopied ? bi('已复制', 'Copied', lang) : bi('复制', 'Copy', lang)}
                  className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer hover:bg-black/5 dark:hover:bg-white/10 transition text-[var(--rok-text-secondary)]"
                >
                  {transcriptCopied ? (
                    <Check className="w-3.5 h-3.5 text-[var(--rok-text-primary)]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            )}

            {inlineTranscriptState === 'gone' && (
              <div
                data-testid="voice-memo-inline-gone"
                className="px-3 py-[9px] text-[12.5px] text-[var(--rok-text-muted)]"
              >
                {bi('语音文件已不可用', 'Audio file unavailable', lang)}
              </div>
            )}

            {inlineTranscriptState === 'failed' && (
              <div
                data-testid="voice-memo-inline-failed"
                className="pl-3 pr-1.5 py-[7px] flex items-center gap-1.5"
              >
                <span className="flex-1 min-w-0 text-[12.5px] text-[var(--rok-text-muted)] truncate">
                  {inlineTranscriptError || bi('语音转写失败，请重试', 'Transcription failed, please try again', lang)}
                </span>
                <button
                  type="button"
                  data-testid="voice-memo-inline-retry"
                  onClick={() => {
                    setInlineTranscriptError(undefined);
                    setInlineTranscriptState('loading');
                    setTranscriptReloadNonce((n) => n + 1);
                  }}
                  aria-label={bi('重试', 'Retry', lang)}
                  className="w-7 h-7 rounded-full flex items-center justify-center shrink-0 cursor-pointer hover:bg-black/5 dark:hover:bg-white/10 transition text-[var(--rok-text-secondary)]"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Monochrome auto-play chip on active / playing / last-interacted voice memo */}
        {showAutoAdvanceChip && (
          <div className="flex items-center justify-end px-1">
            <button
              type="button"
              data-testid="voice-memo-autoplay-toggle"
              aria-pressed={coordSnap.autoAdvanceEnabled}
              onClick={() => {
                const enabledNow = audioPlaybackCoordinator.toggleAutoAdvance();
                if (enabledNow && !effectivePlaying) {
                  audioPlaybackCoordinator.activate(instanceId);
                  startInstance();
                }
              }}
              className={`h-6 px-[9px] rounded-full text-[11px] font-medium inline-flex items-center gap-[3px] cursor-pointer transition ${
                coordSnap.autoAdvanceEnabled
                  ? 'bg-[var(--rok-text-primary)] text-[var(--rok-bg-card)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
              }`}
            >
              <ListVideo className="w-[13px] h-[13px]" />
              <span>
                {coordSnap.autoAdvanceEnabled
                  ? bi('自动连播 · 开', 'Auto-play · On', lang)
                  : bi('自动连播', 'Auto-play', lang)}
              </span>
            </button>
          </div>
        )}

        {(audioError || isSynthesisFailed || synthesisRetryError) && (
          <div
            data-testid="voice-memo-error-row"
            onClick={
              isSynthesisFailed || synthesisRetryError
                ? onRetrySynthesis
                  ? () => void handleRetrySynthesis(true)
                  : undefined
                : retryAudioLoad
            }
            title={audioErrorProp || synthesisRetryError || undefined}
            className="flex items-center gap-1.5 px-2.5 text-[11.5px] text-[var(--rok-danger)] cursor-pointer"
          >
            <AlertCircle className="w-[13px] h-[13px] shrink-0" />
            <span className="truncate">
              {isSynthesisFailed || synthesisRetryError
                ? bi('语音合成失败', 'Voice synthesis failed', lang)
                : bi('音频加载失败', 'Audio playback failed', lang)}
            </span>
            {((isSynthesisFailed || synthesisRetryError) ? Boolean(onRetrySynthesis) : true) && (
              <button
                type="button"
                data-testid="voice-memo-retry-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  if (isSynthesisFailed || synthesisRetryError) {
                    void handleRetrySynthesis(true);
                  } else {
                    retryAudioLoad();
                  }
                }}
                className="inline-flex items-center gap-1 font-semibold cursor-pointer shrink-0"
              >
                <RefreshCw className="w-[13px] h-[13px]" />
                <span>{bi('重试', 'Retry', lang)}</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div
        data-testid="audio-waveform-bubble"
        className="flex items-center gap-2.5 px-2.5 py-2 rounded-[26px] w-fit min-w-[244px] max-w-[356px] border bg-[var(--rok-bg-card)] border-[var(--rok-border)] text-[var(--rok-text-primary)] shadow-xs"
      >
        {src && (
          <audio
            ref={audioRef}
            src={src}
            preload={hasInteracted || effectivePlaying || effectiveDuration <= 0 ? 'metadata' : 'none'}
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setDuration(d);
            }}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onPlay={() => {
              audioPlaybackCoordinator.activate(instanceId);
              setPlaying(true);
            }}
            onPause={() => {
              setPlaying(false);
              audioPlaybackCoordinator.deactivate(instanceId);
            }}
            onError={() => {
              setPlaying(false);
              setAudioError(true);
              audioPlaybackCoordinator.deactivate(instanceId);
            }}
            onEnded={() => {
              setPlaying(false);
              setCurrentTime(0);
              audioPlaybackCoordinator.deactivate(instanceId);
              if (autoPlayNextRef.current) {
                audioPlaybackCoordinator.playNext(instanceId);
              }
            }}
          />
        )}

        <button
          type="button"
          data-testid="audio-waveform-play-btn"
          onClick={togglePlay}
          disabled={!src}
          aria-label={playing ? 'Pause' : 'Play'}
          className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer transition active:scale-95 bg-[var(--rok-accent)] text-[var(--rok-accent-text)] hover:opacity-90 disabled:opacity-40 disabled:cursor-default"
        >
          {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
        </button>

        <div
          className={`flex-1 min-w-0 ${handleWaveformTap ? 'cursor-pointer' : ''}`}
          title={handleWaveformTap ? bi('点击查看语音转文字', 'Tap for transcript', lang) : undefined}
        >
          <WaveformScrubBars
            progress={progress}
            bars={resolvedBars}
            label={name}
            playing={playing}
            onSeekRatio={src ? seekByRatio : undefined}
            onTap={handleWaveformTap}
          />
          <div
            onClick={(e) => {
              if (!handleWaveformTap) return;
              e.stopPropagation();
              handleWaveformTap();
            }}
            className="flex items-center justify-between text-[10.5px] text-[var(--rok-text-muted)] font-mono tabular-nums mt-0.5"
          >
            <span data-testid="audio-waveform-timer" className="tabular-nums">
              {formatMediaClock(currentTime)}
              {duration > 0 ? ` / ${formatMediaClock(duration)}` : ''}
            </span>
            <span className="truncate max-w-[115px] ml-2 font-sans">{name}</span>
          </div>
          {effectivePlaying && (
            <div className="mt-1 px-1 flex items-center justify-end">
              <button
                type="button"
                data-testid="voice-memo-autoplay-toggle"
                aria-pressed={autoPlayNext}
                onClick={() => setAutoPlayNext((v) => !v)}
                className={`h-5 px-2 rounded-full text-[10.5px] font-medium cursor-pointer transition ${
                  autoPlayNext
                    ? 'bg-[var(--rok-blue-accent)]/15 text-[var(--rok-blue-accent)]'
                    : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                }`}
              >
                {bi('连续播放下一条', 'Auto-play next', lang)}
              </button>
            </div>
          )}

          {audioError && (
            <button
              type="button"
              data-testid="voice-memo-retry-btn"
              onClick={retryAudioLoad}
              className="mt-1 inline-flex items-center gap-1 text-[11px] text-[var(--rok-danger)] underline cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              <span>{bi('重试播放', 'Retry audio', lang)}</span>
            </button>
          )}
        </div>

        <button
          type="button"
          data-testid="audio-waveform-speed-btn"
          onClick={handleCycleSpeed}
          className="h-6 px-2 rounded-full text-[10.5px] font-mono tabular-nums font-semibold shrink-0 cursor-pointer bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:opacity-80 transition"
        >
          {formatWaveformSpeed(speed)}
        </button>

        {onDownload && (
          <button
            type="button"
            onClick={onDownload}
            aria-label="Download audio"
            className="w-6 h-6 rounded-full flex items-center justify-center text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] shrink-0 cursor-pointer transition"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {!onOpenTranscript && (transcript !== undefined || voiceMemo) && (
        <VoiceMemoTranscriptModal
          open={inlineModalOpen}
          onClose={() => setInlineModalOpen(false)}
          state={transcript !== undefined ? 'ready' : 'gone'}
          transcript={transcript}
          lang={lang}
        />
      )}
    </>
  );
};

export const VoiceMemoPellet: React.FC<Omit<AudioWaveformBubbleProps, 'voiceMemo'>> = (props) => (
  <AudioWaveformBubble {...props} voiceMemo />
);
