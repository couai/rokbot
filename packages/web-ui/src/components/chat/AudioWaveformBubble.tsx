import React, { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AlertCircle, AlertTriangle, Check, Copy, Download, ListVideo, Loader2, Pause, Play, RefreshCw } from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { useUiStore } from '@/stores/ui-store';
import { registerWorkspaceCacheCleaner } from '@/stores/session-store';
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

  const releaseCaptureSafely = (target: HTMLDivElement, pointerId: number) => {
    try {
      if (typeof target.hasPointerCapture !== 'function' || target.hasPointerCapture(pointerId)) {
        target.releasePointerCapture?.(pointerId);
      }
    } catch {
      // ignore synthetic or already-released pointer capture
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const initialRatio = ratioFromClientX(e.clientX);
    pointerStartRef.current = { x: e.clientX, y: e.clientY, dragged: false, lastRatio: initialRatio };
    suppressNextClickRef.current = false;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore unsupported or synthetic pointer capture
    }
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
    releaseCaptureSafely(e.currentTarget, e.pointerId);
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    pointerStartRef.current = null;
    draggingRef.current = false;
    suppressNextClickRef.current = false;
    releaseCaptureSafely(e.currentTarget, e.pointerId);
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
      onPointerCancel={handlePointerCancel}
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

export interface AudioSessionSnapshot {
  playing: boolean;
  buffering: boolean;
  waitingForAudio: boolean;
  audioError: boolean;
  currentTime: number;
  mediaDuration: number;
  speed: WaveformSpeed;
  hasInteracted: boolean;
  pinnedLiveSrc: string | null;
}

export interface VoiceMemoPlaylistItem {
  id: string;
  agentId: string;
  src: string;
  liveStreamUrl?: string;
  audioStatus?: 'synthesizing' | 'ready' | 'failed';
  durationMs?: number;
  isUser?: boolean;
  sortOrder: number;
}

export interface AudioBubbleSyncConfig {
  agentId?: string;
  src: string;
  liveStreamUrl?: string;
  audioStatus?: 'synthesizing' | 'ready' | 'failed';
  voiceMemo: boolean;
  isUser: boolean;
  sortOrder?: number;
  hasExplicitDuration: boolean;
  autoPlayNext: boolean;
}

const DEFAULT_SESSION_SNAPSHOT: AudioSessionSnapshot = Object.freeze({
  playing: false,
  buffering: false,
  waitingForAudio: false,
  audioError: false,
  currentTime: 0,
  mediaDuration: 0,
  speed: 1,
  hasInteracted: false,
  pinnedLiveSrc: null,
});

interface AudioPlaybackSession {
  id: string;
  agentId?: string;
  seq: number;
  sortOrder?: number;
  mountedCount: number;
  audio: HTMLAudioElement | null;
  listenersCleanup: (() => void) | null;
  src: string;
  liveStreamUrl: string;
  pinnedLiveSrc: string | null;
  effectiveSrc: string;
  preload: 'none' | 'metadata';
  isAudioPending: boolean;
  isSynthesisFailed: boolean;
  audioStatus?: 'synthesizing' | 'ready' | 'failed';
  hasLiveStream: boolean;
  hasExplicitDuration: boolean;
  voiceMemo: boolean;
  isUser: boolean;
  autoPlayNext: boolean;
  playing: boolean;
  buffering: boolean;
  waitingForAudio: boolean;
  audioError: boolean;
  currentTime: number;
  mediaDuration: number;
  speed: WaveformSpeed;
  hasInteracted: boolean;
  isScrubbing: boolean;
  pendingSeekRatio: number | null;
  sawPendingAudio: boolean;
  suppressedAutoPlay: boolean;
  retriedFinalizedSrc: boolean;
  shouldReplayFinalized: boolean;
  playAttemptSeq: number;
  snapshot: AudioSessionSnapshot;
}

const SPEED_CACHE_LIMIT = 64;

function deriveAudioFlags(cfg: {
  src: string;
  liveStreamUrl?: string;
  audioStatus?: 'synthesizing' | 'ready' | 'failed';
  voiceMemo: boolean;
}) {
  const isSynthesisFailed = Boolean(cfg.voiceMemo && !cfg.src && cfg.audioStatus === 'failed');
  const isAudioPending = Boolean(
    cfg.voiceMemo && !cfg.src && !cfg.liveStreamUrl && !isSynthesisFailed,
  );
  const hasLiveStream = Boolean(
    cfg.voiceMemo && !cfg.src && cfg.liveStreamUrl && !isSynthesisFailed,
  );
  return { isSynthesisFailed, isAudioPending, hasLiveStream };
}

export class AudioPlaybackCoordinator {
  private activeId: string | null = null;
  private lastInteractedId: string | null = null;
  private autoAdvanceEnabled = false;
  private audioHost: HTMLDivElement | null = null;
  private entries = new Map<
    string,
    { pause: () => void; play: () => void; sortOrder?: number; seq: number }
  >();
  private sessions = new Map<string, AudioPlaybackSession>();
  private sessionListeners = new Map<string, Set<() => void>>();
  private playlistByAgent = new Map<string, VoiceMemoPlaylistItem[]>();
  private activeConsumers = new Map<string, Set<symbol>>();
  private inactiveConsumers = new Map<string, Set<symbol>>();
  private static readonly DEFAULT_CONSUMER_TOKEN = Symbol('default-audio-consumer');
  private speedCache = new Map<string, WaveformSpeed>();
  private order: string[] = [];
  private seqCounter = 0;
  private listeners = new Set<() => void>();
  private snapshot: AudioPlaybackCoordinatorSnapshot = {
    activeId: null,
    lastInteractedId: null,
    autoAdvanceEnabled: false,
  };

  private ensureAudioHost(): HTMLDivElement | null {
    if (typeof document === 'undefined' || !document.body) return null;
    if (this.audioHost && this.audioHost.parentNode) return this.audioHost;
    const host = document.createElement('div');
    host.setAttribute('data-rokbot-audio-host', 'true');
    host.hidden = true;
    document.body.appendChild(host);
    this.audioHost = host;
    return host;
  }

  private getSessionSnapshotObject(s: AudioPlaybackSession): AudioSessionSnapshot {
    const prev = s.snapshot;
    if (
      prev.playing === s.playing &&
      prev.buffering === s.buffering &&
      prev.waitingForAudio === s.waitingForAudio &&
      prev.audioError === s.audioError &&
      prev.currentTime === s.currentTime &&
      prev.mediaDuration === s.mediaDuration &&
      prev.speed === s.speed &&
      prev.hasInteracted === s.hasInteracted &&
      prev.pinnedLiveSrc === s.pinnedLiveSrc
    ) {
      return prev;
    }
    const next: AudioSessionSnapshot = {
      playing: s.playing,
      buffering: s.buffering,
      waitingForAudio: s.waitingForAudio,
      audioError: s.audioError,
      currentTime: s.currentTime,
      mediaDuration: s.mediaDuration,
      speed: s.speed,
      hasInteracted: s.hasInteracted,
      pinnedLiveSrc: s.pinnedLiveSrc,
    };
    s.snapshot = next;
    return next;
  }

  private notifySession(id: string): void {
    const s = this.sessions.get(id);
    if (s) this.getSessionSnapshotObject(s);
    const set = this.sessionListeners.get(id);
    if (!set || set.size === 0) return;
    for (const fn of set) {
      fn();
    }
  }

  private rememberSpeed(id: string, speed: WaveformSpeed): void {
    if (this.speedCache.has(id)) this.speedCache.delete(id);
    this.speedCache.set(id, speed);
    if (this.speedCache.size > SPEED_CACHE_LIMIT) {
      const oldest = this.speedCache.keys().next().value;
      if (oldest !== undefined) this.speedCache.delete(oldest);
    }
  }

  private rebuildOrder(): void {
    const combined = new Map<string, { sortOrder?: number; seq: number }>();
    for (const [id, entry] of this.entries) {
      combined.set(id, { sortOrder: entry.sortOrder, seq: entry.seq });
    }
    for (const [id, s] of this.sessions) {
      if (!combined.has(id)) {
        combined.set(id, { sortOrder: s.sortOrder, seq: s.seq });
      }
    }
    const items = Array.from(combined.entries());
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

  private disposeAudioElement(s: AudioPlaybackSession): void {
    if (s.listenersCleanup) {
      s.listenersCleanup();
      s.listenersCleanup = null;
    }
    if (s.audio) {
      try {
        if (!s.audio.paused) {
          s.audio.pause();
        }
      } catch {
        // ignore
      }
      s.audio.remove();
      s.audio = null;
    }
  }

  private computeEffectiveSrc(s: AudioPlaybackSession): string {
    return s.pinnedLiveSrc || s.src || (!s.isSynthesisFailed ? s.liveStreamUrl || '' : '');
  }

  private computePreload(s: AudioPlaybackSession): 'none' | 'metadata' {
    if (s.hasLiveStream && !s.pinnedLiveSrc && !s.hasInteracted) {
      return 'none';
    }
    if (s.hasInteracted || s.playing || (!s.hasLiveStream && s.mediaDuration <= 0 && !s.hasExplicitDuration)) {
      return 'metadata';
    }
    return 'none';
  }

  private syncAudioElement(s: AudioPlaybackSession): void {
    const nextSrc = this.computeEffectiveSrc(s);
    const nextPreload = this.computePreload(s);
    s.effectiveSrc = nextSrc;
    s.preload = nextPreload;

    if (!nextSrc) {
      if (s.audio && !s.playing && !s.buffering) {
        this.disposeAudioElement(s);
      }
      return;
    }

    if (typeof document === 'undefined') return;

    if (!s.audio) {
      const host = this.ensureAudioHost();
      if (!host) return;
      const el = document.createElement('audio');
      el.setAttribute('src', nextSrc);
      el.setAttribute('preload', nextPreload);
      el.setAttribute('data-rokbot-audio-id', s.id);
      this.attachElementListeners(s, el);
      host.appendChild(el);
      s.audio = el;
      return;
    }

    const currentAttr = s.audio.getAttribute('src');
    if (currentAttr !== nextSrc) {
      s.audio.setAttribute('src', nextSrc);
    }
    if (s.audio.getAttribute('preload') !== nextPreload) {
      s.audio.setAttribute('preload', nextPreload);
    }
  }

  private attachElementListeners(s: AudioPlaybackSession, el: HTMLAudioElement): void {
    const onLoadedMetadata = () => {
      if (s.audio !== el) return;
      const d = el.duration;
      if (Number.isFinite(d) && d > 0) {
        s.mediaDuration = d;
        if (s.pendingSeekRatio !== null) {
          const target = Math.min(d, Math.max(0, s.pendingSeekRatio * d));
          el.currentTime = target;
          s.currentTime = target;
          s.pendingSeekRatio = null;
        }
        this.notifySession(s.id);
      }
    };

    const onTimeUpdate = () => {
      if (s.audio !== el) return;
      if (!s.isScrubbing && s.pendingSeekRatio === null) {
        s.currentTime = el.currentTime;
        this.notifySession(s.id);
      }
    };

    const onWaiting = () => {
      if (s.audio !== el) return;
      s.buffering = true;
      this.notifySession(s.id);
    };

    const onCanPlay = () => {
      if (s.audio !== el) return;
      s.buffering = false;
      this.notifySession(s.id);
    };

    const onPlaying = () => {
      if (s.audio !== el) return;
      s.buffering = false;
      s.playing = true;
      this.notifySession(s.id);
    };

    const onPlay = () => {
      if (s.audio !== el) return;
      s.hasInteracted = true;
      s.audioError = false;
      s.playing = true;
      this.activate(s.id);
      this.notifySession(s.id);
    };

    const onPause = () => {
      if (s.audio !== el) return;
      s.playAttemptSeq += 1;
      s.buffering = false;
      s.playing = false;
      this.deactivate(s.id);
      if (s.mountedCount === 0 && !s.waitingForAudio && !s.shouldReplayFinalized) {
        this.disposeAudioElement(s);
        this.sessions.delete(s.id);
        this.rebuildOrder();
      }
      this.notifySession(s.id);
    };

    const onError = () => {
      if (s.audio !== el) return;
      s.playAttemptSeq += 1;
      s.buffering = false;
      s.playing = false;
      if (s.voiceMemo && s.pinnedLiveSrc && s.src && !s.retriedFinalizedSrc) {
        s.retriedFinalizedSrc = true;
        s.shouldReplayFinalized = true;
        s.pinnedLiveSrc = null;
        this.syncAudioElement(s);
        if (s.effectiveSrc === s.src && s.audio) {
          s.shouldReplayFinalized = false;
          this.activate(s.id);
          this.playAudioElement(s);
        }
        this.notifySession(s.id);
        return;
      }
      s.audioError = true;
      s.pendingSeekRatio = null;
      this.deactivate(s.id);
      if (s.mountedCount === 0) {
        this.disposeAudioElement(s);
        this.sessions.delete(s.id);
        this.rebuildOrder();
      }
      this.notifySession(s.id);
    };

    const onEnded = () => {
      if (s.audio !== el) return;
      s.playAttemptSeq += 1;
      s.buffering = false;
      s.playing = false;
      s.currentTime = 0;
      s.pendingSeekRatio = null;
      const hadPinnedLive = Boolean(s.pinnedLiveSrc);
      if (s.pinnedLiveSrc) {
        s.pinnedLiveSrc = null;
      }
      if (s.mountedCount > 0) {
        if (hadPinnedLive) {
          s.playAttemptSeq += 1;
          s.audioError = false;
        }
        this.syncAudioElement(s);
      } else {
        this.disposeAudioElement(s);
      }
      this.notifySession(s.id);
      if (s.voiceMemo) {
        const advanced = this.onPlaybackEnded(s.id);
        if (!advanced && s.mountedCount === 0) {
          this.cleanupDetachedIdleSession(s.id);
        }
      } else {
        this.deactivate(s.id);
        if (s.autoPlayNext) {
          this.playNext(s.id);
        }
        if (s.mountedCount === 0) {
          this.cleanupDetachedIdleSession(s.id);
        }
      }
    };

    el.addEventListener('loadedmetadata', onLoadedMetadata);
    el.addEventListener('timeupdate', onTimeUpdate);
    el.addEventListener('waiting', onWaiting);
    el.addEventListener('canplay', onCanPlay);
    el.addEventListener('playing', onPlaying);
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('error', onError);
    el.addEventListener('ended', onEnded);

    s.listenersCleanup = () => {
      el.removeEventListener('loadedmetadata', onLoadedMetadata);
      el.removeEventListener('timeupdate', onTimeUpdate);
      el.removeEventListener('waiting', onWaiting);
      el.removeEventListener('canplay', onCanPlay);
      el.removeEventListener('playing', onPlaying);
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('error', onError);
      el.removeEventListener('ended', onEnded);
    };
  }

  private cleanupDetachedIdleSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s || s.mountedCount > 0) return;
    if (s.playing || s.buffering || s.waitingForAudio || this.activeId === id) return;
    this.disposeAudioElement(s);
    this.sessions.delete(id);
    this.rebuildOrder();
  }

  private getOrCreateSession(id: string, sortOrder?: number): AudioPlaybackSession {
    let s = this.sessions.get(id);
    if (!s) {
      const rememberedSpeed = this.speedCache.get(id) ?? 1;
      s = {
        id,
        seq: this.seqCounter++,
        sortOrder,
        mountedCount: 0,
        audio: null,
        listenersCleanup: null,
        src: '',
        liveStreamUrl: '',
        pinnedLiveSrc: null,
        effectiveSrc: '',
        preload: 'none',
        isAudioPending: false,
        isSynthesisFailed: false,
        audioStatus: undefined,
        hasLiveStream: false,
        hasExplicitDuration: false,
        voiceMemo: true,
        isUser: false,
        autoPlayNext: false,
        playing: false,
        buffering: false,
        waitingForAudio: false,
        audioError: false,
        currentTime: 0,
        mediaDuration: 0,
        speed: rememberedSpeed,
        hasInteracted: false,
        isScrubbing: false,
        pendingSeekRatio: null,
        sawPendingAudio: false,
        suppressedAutoPlay: false,
        retriedFinalizedSrc: false,
        shouldReplayFinalized: false,
        playAttemptSeq: 0,
        snapshot: { ...DEFAULT_SESSION_SNAPSHOT, speed: rememberedSpeed },
      };
      this.sessions.set(id, s);
      this.rebuildOrder();
    } else if (sortOrder !== undefined && s.sortOrder !== sortOrder) {
      s.sortOrder = sortOrder;
      this.rebuildOrder();
    }
    return s;
  }

  private playAudioElement(
    s: AudioPlaybackSession,
    opts?: { ignoreNotAllowed?: boolean; clearWaiting?: boolean },
  ): void {
    const el = s.audio;
    if (!el) return;
    const seq = ++s.playAttemptSeq;
    let settled = false;
    el.playbackRate = s.speed;
    const playPromise = el.play();
    if (playPromise && typeof playPromise.then === 'function') {
      void playPromise
        .then(() => {
          settled = true;
          if (s.playAttemptSeq !== seq) return;
          s.buffering = false;
          if (opts?.clearWaiting) s.waitingForAudio = false;
          this.notifySession(s.id);
        })
        .catch((err) => {
          settled = true;
          if (s.playAttemptSeq !== seq) return;
          s.buffering = false;
          if (opts?.clearWaiting) s.waitingForAudio = false;
          if (
            !(
              opts?.ignoreNotAllowed &&
              err instanceof DOMException &&
              err.name === 'NotAllowedError'
            )
          ) {
            s.audioError = true;
          }
          s.playing = false;
          this.deactivate(s.id);
          if (s.mountedCount === 0) {
            this.cleanupDetachedIdleSession(s.id);
          }
          this.notifySession(s.id);
        });
    }
    if (el.readyState < 3) {
      void Promise.resolve().then(() => {
        if (!settled && s.playAttemptSeq === seq && s.audio === el && el.readyState < 3) {
          s.buffering = true;
          this.notifySession(s.id);
        }
      });
    }
  }

  private pauseSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.playAttemptSeq += 1;
    s.waitingForAudio = false;
    s.buffering = false;
    const el = s.audio;
    if (el && !el.paused) {
      el.pause();
    }
    s.playing = false;
    this.notifySession(id);
    if (s.mountedCount === 0) {
      this.cleanupDetachedIdleSession(id);
    }
  }

  private startSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) {
      this.deactivate(id);
      return;
    }
    if (s.isSynthesisFailed || s.audioStatus === 'failed') {
      this.deactivate(id);
      return;
    }
    if (s.isAudioPending) {
      s.hasInteracted = true;
      s.waitingForAudio = true;
      this.notifySession(id);
      return;
    }
    if (s.hasLiveStream && s.liveStreamUrl) {
      s.pinnedLiveSrc = s.liveStreamUrl;
    }
    this.syncAudioElement(s);
    if (!s.audio || !s.effectiveSrc) {
      this.deactivate(id);
      return;
    }
    s.hasInteracted = true;
    s.audioError = false;
    this.notifySession(id);
    this.playAudioElement(s);
  }

  setAgentActive(
    agentId: string,
    active: boolean,
    token: symbol = AudioPlaybackCoordinator.DEFAULT_CONSUMER_TOKEN,
  ): void {
    if (!agentId) return;
    if (active) {
      const inactiveSet = this.inactiveConsumers.get(agentId);
      if (inactiveSet) {
        inactiveSet.delete(token);
        if (inactiveSet.size === 0) this.inactiveConsumers.delete(agentId);
      }
      let activeSet = this.activeConsumers.get(agentId);
      if (!activeSet) {
        activeSet = new Set<symbol>();
        this.activeConsumers.set(agentId, activeSet);
      }
      activeSet.add(token);
    } else {
      const activeSet = this.activeConsumers.get(agentId);
      if (activeSet) {
        activeSet.delete(token);
        if (activeSet.size === 0) this.activeConsumers.delete(agentId);
      }
      let inactiveSet = this.inactiveConsumers.get(agentId);
      if (!inactiveSet) {
        inactiveSet = new Set<symbol>();
        this.inactiveConsumers.set(agentId, inactiveSet);
      }
      inactiveSet.add(token);
    }
  }

  unregisterAgentConsumer(
    agentId: string,
    token: symbol = AudioPlaybackCoordinator.DEFAULT_CONSUMER_TOKEN,
  ): void {
    if (!agentId) return;
    const activeSet = this.activeConsumers.get(agentId);
    if (activeSet) {
      activeSet.delete(token);
      if (activeSet.size === 0) this.activeConsumers.delete(agentId);
    }
    const inactiveSet = this.inactiveConsumers.get(agentId);
    if (inactiveSet) {
      inactiveSet.delete(token);
      if (inactiveSet.size === 0) this.inactiveConsumers.delete(agentId);
    }
  }

  private isAgentInactive(agentId?: string): boolean {
    if (!agentId) return false;
    if ((this.activeConsumers.get(agentId)?.size ?? 0) > 0) return false;
    return (this.inactiveConsumers.get(agentId)?.size ?? 0) > 0;
  }

  private applySourceTransitions(s: AudioPlaybackSession, prevEffectiveSrc: string): void {
    const agentInactive = this.isAgentInactive(s.agentId);
    const nextEffectiveSrc = this.computeEffectiveSrc(s);
    const srcChanged = nextEffectiveSrc !== prevEffectiveSrc;

    if (s.src) {
      s.retriedFinalizedSrc = false;
      if (s.pinnedLiveSrc && !s.playing && !s.buffering && !s.shouldReplayFinalized) {
        s.pinnedLiveSrc = null;
      }
    }

    this.syncAudioElement(s);

    if (srcChanged) {
      s.playAttemptSeq += 1;
      s.buffering = false;
      s.audioError = false;
      if (s.shouldReplayFinalized && s.effectiveSrc && s.effectiveSrc === s.src && s.audio) {
        s.shouldReplayFinalized = false;
        if (!agentInactive) {
          this.activate(s.id);
          this.playAudioElement(s);
          this.notifySession(s.id);
          return;
        }
      }
    }

    // Live-stream auto-play when auto-advance is enabled and idle
    if (
      !agentInactive &&
      s.hasLiveStream &&
      s.liveStreamUrl &&
      !s.isUser &&
      !s.suppressedAutoPlay &&
      !s.pinnedLiveSrc &&
      !s.playing &&
      !s.buffering &&
      !s.hasInteracted
    ) {
      if (this.claimAutoPlayIfIdle(s.id)) {
        s.pinnedLiveSrc = s.liveStreamUrl;
        this.syncAudioElement(s);
        if (s.audio) {
          s.audioError = false;
          s.hasInteracted = true;
          this.notifySession(s.id);
          this.playAudioElement(s, { ignoreNotAllowed: true, clearWaiting: true });
          return;
        }
        this.deactivate(s.id);
      }
    }

    if (s.isAudioPending) {
      s.sawPendingAudio = !agentInactive;
      this.notifySession(s.id);
      return;
    }

    if (s.isSynthesisFailed) {
      s.sawPendingAudio = false;
      s.suppressedAutoPlay = false;
      s.pinnedLiveSrc = null;
      if (s.waitingForAudio) {
        s.waitingForAudio = false;
        this.deactivate(s.id);
      }
      this.syncAudioElement(s);
      this.notifySession(s.id);
      return;
    }

    if (!s.src) {
      this.notifySession(s.id);
      return;
    }

    if (s.pinnedLiveSrc && (s.playing || s.buffering)) {
      // Do not cut off an actively playing live stream when finalized src arrives.
      s.sawPendingAudio = false;
      this.notifySession(s.id);
      return;
    }

    const wasPending = s.sawPendingAudio;
    s.sawPendingAudio = false;
    const wasSuppressed = s.suppressedAutoPlay;
    s.suppressedAutoPlay = false;

    const claimedAutoPlay =
      !agentInactive &&
      !s.waitingForAudio &&
      s.voiceMemo &&
      !s.isUser &&
      wasPending &&
      !wasSuppressed &&
      this.claimAutoPlayIfIdle(s.id);

    if (agentInactive && s.waitingForAudio) {
      s.waitingForAudio = false;
    }

    if (agentInactive || (!s.waitingForAudio && !claimedAutoPlay)) {
      this.notifySession(s.id);
      return;
    }

    this.syncAudioElement(s);
    const el = s.audio;
    if (!el) {
      if (claimedAutoPlay) {
        this.deactivate(s.id);
      }
      this.notifySession(s.id);
      return;
    }

    s.audioError = false;
    s.hasInteracted = true;
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
    if (s.pendingSeekRatio !== null && total > 0) {
      const target = Math.min(total, Math.max(0, s.pendingSeekRatio * total));
      el.currentTime = target;
      s.currentTime = target;
      s.pendingSeekRatio = null;
    }
    if (s.waitingForAudio) {
      this.activate(s.id);
    }
    this.notifySession(s.id);
    this.playAudioElement(s, { ignoreNotAllowed: true, clearWaiting: true });
  }

  attachBubble(id: string, cfg: AudioBubbleSyncConfig): void {
    const s = this.getOrCreateSession(id, cfg.sortOrder);
    s.mountedCount += 1;
    this.syncSessionConfig(s, cfg);
  }

  syncBubble(id: string, cfg: AudioBubbleSyncConfig): void {
    const s = this.getOrCreateSession(id, cfg.sortOrder);
    this.syncSessionConfig(s, cfg);
  }

  private syncSessionConfig(s: AudioPlaybackSession, cfg: AudioBubbleSyncConfig): void {
    const prevEffectiveSrc = s.effectiveSrc;
    const flags = deriveAudioFlags(cfg);
    s.agentId = cfg.agentId ?? s.agentId;
    s.src = cfg.src;
    s.liveStreamUrl = cfg.liveStreamUrl ?? '';
    s.audioStatus = cfg.audioStatus;
    s.isAudioPending = flags.isAudioPending;
    s.isSynthesisFailed = flags.isSynthesisFailed;
    s.hasLiveStream = flags.hasLiveStream;
    s.hasExplicitDuration = cfg.hasExplicitDuration;
    s.voiceMemo = cfg.voiceMemo;
    s.isUser = cfg.isUser;
    s.autoPlayNext = cfg.autoPlayNext;
    if (cfg.sortOrder !== undefined && s.sortOrder !== cfg.sortOrder) {
      s.sortOrder = cfg.sortOrder;
      this.rebuildOrder();
    }
    this.applySourceTransitions(s, prevEffectiveSrc);
  }

  detachBubble(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.mountedCount = Math.max(0, s.mountedCount - 1);
    if (s.mountedCount === 0) {
      // Keep audio alive and playing when scrolled out of view.
      if (s.playing || s.buffering || s.waitingForAudio || this.activeId === id) {
        return;
      }
      this.disposeAudioElement(s);
      this.sessions.delete(id);
      this.rebuildOrder();
    }
  }

  updatePlaylist(agentId: string, items: VoiceMemoPlaylistItem[]): void {
    this.playlistByAgent.set(agentId, items);
    for (const item of items) {
      const s = this.sessions.get(item.id);
      if (!s) continue;
      if (s.mountedCount > 0) continue;
      const prevEffectiveSrc = s.effectiveSrc;
      const flags = deriveAudioFlags({
        src: item.src,
        liveStreamUrl: item.liveStreamUrl,
        audioStatus: item.audioStatus,
        voiceMemo: true,
      });
      s.agentId = item.agentId;
      s.src = item.src;
      s.liveStreamUrl = item.liveStreamUrl ?? '';
      s.audioStatus = item.audioStatus;
      s.isAudioPending = flags.isAudioPending;
      s.isSynthesisFailed = flags.isSynthesisFailed;
      s.hasLiveStream = flags.hasLiveStream;
      s.isUser = Boolean(item.isUser);
      s.sortOrder = item.sortOrder;
      this.applySourceTransitions(s, prevEffectiveSrc);
    }
  }

  clearPlaylist(agentId: string): void {
    if ((this.activeConsumers.get(agentId)?.size ?? 0) > 0) return;
    this.playlistByAgent.delete(agentId);
  }

  togglePlay(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.isAudioPending) {
      if (s.waitingForAudio) {
        s.suppressedAutoPlay = true;
        s.waitingForAudio = false;
        this.deactivate(id);
      } else {
        s.suppressedAutoPlay = false;
        s.hasInteracted = true;
        s.waitingForAudio = true;
        this.activate(id);
      }
      this.notifySession(id);
      return;
    }
    if (s.isSynthesisFailed) {
      return;
    }
    this.syncAudioElement(s);
    const el = s.audio;
    if (!el || !s.effectiveSrc) return;
    s.audioError = false;
    s.hasInteracted = true;
    if (el.paused && !s.buffering) {
      if (s.hasLiveStream && s.liveStreamUrl && !s.pinnedLiveSrc) {
        s.suppressedAutoPlay = false;
        s.pinnedLiveSrc = s.liveStreamUrl;
        this.syncAudioElement(s);
      }
      this.activate(id);
      this.notifySession(id);
      this.playAudioElement(s);
    } else {
      s.playAttemptSeq += 1;
      s.buffering = false;
      el.pause();
      s.playing = false;
      this.deactivate(id);
      this.notifySession(id);
    }
  }

  setWaitingForRetry(id: string, waiting: boolean): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (waiting) {
      s.suppressedAutoPlay = false;
      s.hasInteracted = true;
      s.waitingForAudio = true;
      s.audioError = false;
      s.pinnedLiveSrc = null;
      this.activate(id);
    } else {
      s.waitingForAudio = false;
      this.deactivate(id);
    }
    this.syncAudioElement(s);
    this.notifySession(id);
  }

  retryLoad(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (!s.effectiveSrc) return;
    s.audioError = false;
    s.hasInteracted = true;
    if (s.pinnedLiveSrc && s.src) {
      s.pinnedLiveSrc = null;
      s.shouldReplayFinalized = true;
      this.syncAudioElement(s);
      if (s.effectiveSrc === s.src && s.audio) {
        s.shouldReplayFinalized = false;
        this.activate(id);
        this.playAudioElement(s);
      }
      this.notifySession(id);
      return;
    }
    this.syncAudioElement(s);
    const el = s.audio;
    if (!el) return;
    this.activate(id);
    el.load();
    this.notifySession(id);
    this.playAudioElement(s);
  }

  cycleSpeed(id: string): WaveformSpeed {
    const s = this.sessions.get(id);
    const current = s ? s.speed : (this.speedCache.get(id) ?? 1);
    const next = cycleWaveformSpeed(current);
    this.rememberSpeed(id, next);
    if (s) {
      s.speed = next;
      if (s.audio) s.audio.playbackRate = next;
      this.notifySession(id);
    }
    return next;
  }

  setScrubbing(id: string, scrubbing: boolean): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.isScrubbing = scrubbing;
    if (scrubbing) {
      s.pendingSeekRatio = null;
    }
  }

  seekByRatio(id: string, ratio: number, fallbackDuration = 0): void {
    const s = this.sessions.get(id);
    if (!s || !s.effectiveSrc) return;
    const clamped = Math.min(1, Math.max(0, ratio));
    if (s.pinnedLiveSrc && s.src) {
      s.pendingSeekRatio = clamped;
      s.pinnedLiveSrc = null;
      if (fallbackDuration > 0) {
        s.currentTime = clamped * fallbackDuration;
      }
      this.syncAudioElement(s);
      this.notifySession(id);
      return;
    }
    const el = s.audio;
    if (!el) return;
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
    if (total > 0) {
      const target = Math.min(total, Math.max(0, clamped * total));
      s.pendingSeekRatio = null;
      el.currentTime = target;
      s.currentTime = target;
      this.notifySession(id);
      return;
    }
    s.pendingSeekRatio = clamped;
    if (fallbackDuration > 0) {
      s.currentTime = clamped * fallbackDuration;
    }
    this.notifySession(id);
  }

  seekToRatioAndPlay(id: string, ratio: number, fallbackDuration = 0): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const clamped = Math.min(1, Math.max(0, ratio));
    if (s.isAudioPending) {
      s.suppressedAutoPlay = false;
      s.pendingSeekRatio = clamped;
      s.hasInteracted = true;
      if (fallbackDuration > 0) {
        s.currentTime = clamped * fallbackDuration;
      }
      s.waitingForAudio = true;
      this.activate(id);
      this.notifySession(id);
      return;
    }
    if (s.isSynthesisFailed) {
      s.pendingSeekRatio = clamped;
      this.notifySession(id);
      return;
    }
    if (!s.effectiveSrc) return;
    s.audioError = false;
    s.hasInteracted = true;
    if (s.pinnedLiveSrc && s.src) {
      s.pendingSeekRatio = clamped;
      s.shouldReplayFinalized = true;
      s.pinnedLiveSrc = null;
      if (fallbackDuration > 0) {
        s.currentTime = clamped * fallbackDuration;
      }
      this.syncAudioElement(s);
      if (s.effectiveSrc === s.src && s.audio) {
        s.shouldReplayFinalized = false;
        this.activate(id);
        this.playAudioElement(s);
      }
      this.notifySession(id);
      return;
    }
    this.syncAudioElement(s);
    const el = s.audio;
    if (!el) return;
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
    if (total > 0) {
      const target = Math.min(total, Math.max(0, clamped * total));
      s.pendingSeekRatio = null;
      el.currentTime = target;
      s.currentTime = target;
    } else {
      s.pendingSeekRatio = clamped;
      if (fallbackDuration > 0) {
        s.currentTime = clamped * fallbackDuration;
      }
    }
    this.activate(id);
    this.notifySession(id);
    if (el.paused && !s.buffering) {
      this.playAudioElement(s);
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeSession(id: string, listener: () => void): () => void {
    let set = this.sessionListeners.get(id);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(id, set);
    }
    set.add(listener);
    return () => {
      const cur = this.sessionListeners.get(id);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.sessionListeners.delete(id);
      }
    };
  }

  getSnapshot(): AudioPlaybackCoordinatorSnapshot {
    return this.snapshot;
  }

  getSessionSnapshot(id: string): AudioSessionSnapshot {
    const s = this.sessions.get(id);
    return s ? s.snapshot : DEFAULT_SESSION_SNAPSHOT;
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
      const prevId = this.activeId;
      const prevEntry = this.entries.get(prevId);
      if (prevEntry) {
        prevEntry.pause();
      } else {
        this.pauseSession(prevId);
      }
    }
    const changed = this.activeId !== id || this.lastInteractedId !== id;
    this.activeId = id;
    this.lastInteractedId = id;
    if (changed) {
      this.emit();
    }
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

  private isPlaylistItemPlayable(
    item: VoiceMemoPlaylistItem,
    existing?: AudioPlaybackSession,
  ): boolean {
    if (
      item.audioStatus === 'failed' ||
      existing?.isSynthesisFailed ||
      existing?.audioStatus === 'failed' ||
      Boolean(existing?.audioError)
    ) {
      return false;
    }
    if (
      item.src ||
      item.liveStreamUrl ||
      existing?.effectiveSrc ||
      existing?.src ||
      existing?.liveStreamUrl
    ) {
      return true;
    }
    return item.audioStatus === 'synthesizing' || existing?.audioStatus === 'synthesizing';
  }

  private isSessionPlayable(s: AudioPlaybackSession): boolean {
    if (s.isSynthesisFailed || s.audioStatus === 'failed' || Boolean(s.audioError)) {
      return false;
    }
    if (s.effectiveSrc || s.src || s.liveStreamUrl) {
      return true;
    }
    return s.audioStatus === 'synthesizing' || (s.isAudioPending && s.audioStatus !== 'ready');
  }

  ensurePlaying(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.playing || s.buffering || s.waitingForAudio) return;
    this.togglePlay(id);
  }

  playNext(currentId: string): boolean {
    // 1. Prefer chronological per-agent playlist so auto-advance works even when next item is scrolled off-screen.
    const curSession = this.sessions.get(currentId);
    if (curSession && this.isAgentInactive(curSession.agentId)) {
      this.deactivate(currentId);
      return false;
    }
    const agentId = curSession?.agentId;
    if (agentId) {
      const playlist = this.playlistByAgent.get(agentId);
      if (playlist && playlist.length > 0) {
        const pIdx = playlist.findIndex((item) => item.id === currentId);
        if (pIdx >= 0) {
          for (let i = pIdx + 1; i < playlist.length; i += 1) {
            const nextItem = playlist[i]!;
            const existing = this.sessions.get(nextItem.id);
            if (!this.isPlaylistItemPlayable(nextItem, existing)) {
              continue;
            }
            if (!existing) {
              const created = this.getOrCreateSession(nextItem.id, nextItem.sortOrder);
              const flags = deriveAudioFlags({
                src: nextItem.src,
                liveStreamUrl: nextItem.liveStreamUrl,
                audioStatus: nextItem.audioStatus,
                voiceMemo: true,
              });
              created.agentId = nextItem.agentId;
              created.src = nextItem.src;
              created.liveStreamUrl = nextItem.liveStreamUrl ?? '';
              created.audioStatus = nextItem.audioStatus;
              created.isAudioPending = flags.isAudioPending;
              created.isSynthesisFailed = flags.isSynthesisFailed;
              created.hasLiveStream = flags.hasLiveStream;
              created.hasExplicitDuration = Boolean(nextItem.durationMs && nextItem.durationMs > 0);
              created.isUser = Boolean(nextItem.isUser);
              created.voiceMemo = true;
              this.syncAudioElement(created);
            }
            this.activate(nextItem.id);
            const entry = this.entries.get(nextItem.id);
            if (entry) {
              entry.play();
            } else {
              this.startSession(nextItem.id);
            }
            return true;
          }
          this.deactivate(currentId);
          return false;
        }
      }
    }

    // 2. Fallback to registered/mounted order.
    const idx = this.order.indexOf(currentId);
    if (idx >= 0) {
      for (let i = idx + 1; i < this.order.length; i += 1) {
        const nextId = this.order[i]!;
        const nextSession = this.sessions.get(nextId);
        if (nextSession && !this.isSessionPlayable(nextSession)) {
          continue;
        }
        const entry = this.entries.get(nextId);
        if (entry) {
          this.activate(nextId);
          entry.play();
          return true;
        }
        if (nextSession) {
          this.activate(nextId);
          this.startSession(nextId);
          return true;
        }
      }
    }
    this.deactivate(currentId);
    return false;
  }

  claimAutoPlayIfIdle(id: string): boolean {
    const s = this.sessions.get(id);
    if (s && this.isAgentInactive(s.agentId)) return false;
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

  stopAgent(agentId: string): void {
    this.playlistByAgent.delete(agentId);
    let activeCleared = false;
    for (const [id, s] of Array.from(this.sessions.entries())) {
      if (s.agentId !== agentId) continue;
      s.playAttemptSeq += 1;
      s.waitingForAudio = false;
      s.buffering = false;
      s.playing = false;
      s.sawPendingAudio = false;
      s.shouldReplayFinalized = false;
      s.pinnedLiveSrc = null;
      s.suppressedAutoPlay = true;
      this.disposeAudioElement(s);
      if (this.activeId === id) {
        this.activeId = null;
        activeCleared = true;
      }
      if (this.lastInteractedId === id) {
        this.lastInteractedId = null;
        activeCleared = true;
      }
      this.notifySession(id);
      if (s.mountedCount === 0) {
        this.sessions.delete(id);
      }
    }
    this.rebuildOrder();
    if (activeCleared) this.emit();
  }

  stopAll(): void {
    for (const entry of this.entries.values()) {
      entry.pause();
    }
    for (const [id, s] of Array.from(this.sessions.entries())) {
      s.playAttemptSeq += 1;
      s.waitingForAudio = false;
      s.buffering = false;
      s.playing = false;
      s.sawPendingAudio = false;
      s.shouldReplayFinalized = false;
      s.pinnedLiveSrc = null;
      s.suppressedAutoPlay = true;
      this.disposeAudioElement(s);
      this.notifySession(id);
      if (s.mountedCount === 0) {
        this.sessions.delete(id);
      }
    }
    this.activeId = null;
    this.lastInteractedId = null;
    this.rebuildOrder();
    this.emit();
  }

  /** Stops all active audio and clears session-scoped playback state on account switch or logout. */
  resetForSessionSwitch(): void {
    this.stopAll();
    this.playlistByAgent.clear();
    this.speedCache.clear();
    if (this.autoAdvanceEnabled) {
      this.autoAdvanceEnabled = false;
      this.emit();
    }
  }

  reset(): void {
    for (const s of this.sessions.values()) {
      this.disposeAudioElement(s);
    }
    if (this.audioHost) {
      this.audioHost.remove();
      this.audioHost = null;
    }
    this.activeId = null;
    this.lastInteractedId = null;
    this.autoAdvanceEnabled = false;
    this.entries.clear();
    this.sessions.clear();
    this.sessionListeners.clear();
    this.playlistByAgent.clear();
    this.activeConsumers.clear();
    this.inactiveConsumers.clear();
    this.speedCache.clear();
    this.order = [];
    this.emit();
  }
}

export const audioPlaybackCoordinator = new AudioPlaybackCoordinator();

registerWorkspaceCacheCleaner(() => {
  audioPlaybackCoordinator.resetForSessionSwitch();
});

export interface AudioWaveformBubbleProps {
  src: string;
  liveStreamUrl?: string;
  name: string;
  playbackId?: string;
  agentId?: string;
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
  playbackId,
  agentId,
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
  const sessionId = playbackId || cacheKey || instanceId;
  const coordSnap = useSyncExternalStore(
    (cb) => audioPlaybackCoordinator.subscribe(cb),
    () => audioPlaybackCoordinator.getSnapshot(),
  );
  const subscribeSession = useCallback(
    (cb: () => void) => audioPlaybackCoordinator.subscribeSession(sessionId, cb),
    [sessionId],
  );
  const getSessionSnap = useCallback(
    () => audioPlaybackCoordinator.getSessionSnapshot(sessionId),
    [sessionId],
  );
  const sessionSnap = useSyncExternalStore(subscribeSession, getSessionSnap);
  const playing = sessionSnap.playing;
  const audioBuffering = sessionSnap.buffering;
  const audioError = sessionSnap.audioError;
  const waitingForAudio = sessionSnap.waitingForAudio;
  const hasInteracted = sessionSnap.hasInteracted;
  const pinnedLiveSrc = sessionSnap.pinnedLiveSrc;
  const currentTime = sessionSnap.currentTime;
  const speed = sessionSnap.speed;
  const [retryingSynthesis, setRetryingSynthesis] = useState(false);
  const [synthesisRetryError, setSynthesisRetryError] = useState<string | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubFraction, setScrubFraction] = useState(0);
  const [autoPlayNext, setAutoPlayNext] = useState(false);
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
  const [inlineModalOpen, setInlineModalOpen] = useState(false);
  const hadSelectionOnDownRef = useRef(false);
  const pointerDownSeenRef = useRef(false);
  const isSynthesisFailed = Boolean(voiceMemo && !src && audioStatus === 'failed');
  const isSynthesizing = Boolean(voiceMemo && !src && audioStatus === 'synthesizing');
  const isAudioPending = Boolean(voiceMemo && !src && !liveStreamUrl && !isSynthesisFailed);
  const hasLiveStream = Boolean(voiceMemo && !src && liveStreamUrl && !isSynthesisFailed);
  const effectiveSrc = pinnedLiveSrc || src || (!isSynthesisFailed ? liveStreamUrl || '' : '');
  const onRequestTranscriptRef = useRef(onRequestTranscript);
  onRequestTranscriptRef.current = onRequestTranscript;
  const lastCacheKeyRef = useRef(resolvedCacheKey);
  const duration =
    sessionSnap.mediaDuration > 0
      ? sessionSnap.mediaDuration
      : durationMs && Number.isFinite(durationMs) && durationMs > 0
        ? durationMs / 1000
        : 0;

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
  const hasExplicitDuration = Boolean(
    (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) ||
      estimateSpokenDurationMs(resolvedTranscript) > 0,
  );

  // Attach/detach persistent audio session without killing playback on scroll unmount.
  const latestSyncConfigRef = useRef<AudioBubbleSyncConfig>({
    agentId,
    src,
    liveStreamUrl,
    audioStatus,
    voiceMemo,
    isUser,
    sortOrder,
    hasExplicitDuration,
    autoPlayNext,
  });
  latestSyncConfigRef.current = {
    agentId,
    src,
    liveStreamUrl,
    audioStatus,
    voiceMemo,
    isUser,
    sortOrder,
    hasExplicitDuration,
    autoPlayNext,
  };

  useEffect(() => {
    audioPlaybackCoordinator.attachBubble(sessionId, latestSyncConfigRef.current);
    return () => {
      audioPlaybackCoordinator.setScrubbing(sessionId, false);
      audioPlaybackCoordinator.detachBubble(sessionId);
    };
  }, [sessionId]);

  useEffect(() => {
    audioPlaybackCoordinator.syncBubble(sessionId, {
      agentId,
      src,
      liveStreamUrl,
      audioStatus,
      voiceMemo,
      isUser,
      sortOrder,
      hasExplicitDuration,
      autoPlayNext,
    });
  }, [
    sessionId,
    agentId,
    src,
    liveStreamUrl,
    audioStatus,
    voiceMemo,
    isUser,
    sortOrder,
    hasExplicitDuration,
    autoPlayNext,
  ]);

  useEffect(() => {
    if (isSynthesisFailed && resolvedTranscript && !autoExpandedFailedRef.current) {
      autoExpandedFailedRef.current = true;
      setInlineTranscriptOpen(true);
    } else if (!isSynthesisFailed) {
      autoExpandedFailedRef.current = false;
    }
  }, [isSynthesisFailed, resolvedTranscript]);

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
    if (autoPlayAfter) {
      audioPlaybackCoordinator.setWaitingForRetry(sessionId, true);
    }
    try {
      await onRetrySynthesis();
    } catch (err) {
      audioPlaybackCoordinator.setWaitingForRetry(sessionId, false);
      setSynthesisRetryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetryingSynthesis(false);
    }
  };

  const togglePlay = () => {
    if (isSynthesisFailed) {
      if (onRetrySynthesis) {
        void handleRetrySynthesis(true);
      }
      return;
    }
    audioPlaybackCoordinator.togglePlay(sessionId);
  };

  const retryAudioLoad = () => {
    audioPlaybackCoordinator.retryLoad(sessionId);
  };

  const handleCycleSpeed = () => {
    audioPlaybackCoordinator.cycleSpeed(sessionId);
  };

  const seekByRatio = (ratio: number) => {
    audioPlaybackCoordinator.seekByRatio(sessionId, ratio, effectiveDuration);
  };

  const seekToTokenAndPlay = (tok: TranscriptSeekToken, clickDetail?: number) => {
    const hadSelectionOnDown = hadSelectionOnDownRef.current;
    hadSelectionOnDownRef.current = false;
    if (hadSelectionOnDown) return;
    if (typeof window !== 'undefined' && window.getSelection()?.toString()) return;
    if (clickDetail && clickDetail >= 2) return;
    const clamped = Math.min(1, Math.max(0, tok.startFraction));
    if (isSynthesisFailed) {
      if (onRetrySynthesis) {
        audioPlaybackCoordinator.seekToRatioAndPlay(sessionId, clamped, effectiveDuration);
        void handleRetrySynthesis(true);
      }
      return;
    }
    audioPlaybackCoordinator.seekToRatioAndPlay(sessionId, clamped, effectiveDuration);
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
      coordSnap.activeId === sessionId ||
      (hasInteracted && !effectivePlaying && coordSnap.lastInteractedId === sessionId);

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
                audioPlaybackCoordinator.setScrubbing(sessionId, true);
                setIsScrubbing(true);
              }}
              onScrubChange={(ratio) => {
                setScrubFraction(ratio);
              }}
              onScrubEnd={(ratio) => {
                audioPlaybackCoordinator.setScrubbing(sessionId, false);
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
                if (enabledNow && !effectivePlaying && !audioBuffering && !waitingForAudio) {
                  audioPlaybackCoordinator.ensurePlaying(sessionId);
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
